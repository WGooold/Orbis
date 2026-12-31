package com.orbising.orbis

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Archive
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Unarchive
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.FilterList
import androidx.compose.material.icons.rounded.HistoryEdu
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.HorizontalDivider
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import com.orbising.orbis.NeumorphTextField as OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.key
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class DrawerAgentFilter(
    val key: String,
    private val kind: String?,
) {
    All("all", null),
    Pi("pi", "pi"),
    Codex("codex", "codex"),
    CodexDesktop("codexDesktop", "codexDesktop"),
    DeepSeek("dsh", "dsh"),
    DeepSeekDesktop("dshDesktop", "dshDesktop"),
    Claude("claude", "claude"),
    OpenClaw("openclaw", "openclaw"),
    Kimi(KIMI_CODE_KIND, KIMI_CODE_KIND),
    KimiDesktop(KIMI_CODE_DESKTOP_KIND, KIMI_CODE_DESKTOP_KIND),
    Hermes("hermes", "hermes"),
    OpenCode("opencode", "opencode"),
    Agy(AGY_KIND, AGY_KIND),
    AgyDesktop(AGY_DESKTOP_KIND, AGY_DESKTOP_KIND),
    GeminiWeb(GEMINI_WEB_KIND, GEMINI_WEB_KIND);

    fun matches(row: CachedSessionRow): Boolean = kind == null || when (kind) {
        KIMI_CODE_KIND, KIMI_CODE_DESKTOP_KIND -> kimiKind(row.agentKind, row.sessionId) == kind
        GEMINI_WEB_KIND -> row.agentKind == GEMINI_WEB_KIND || row.sessionId.startsWith("gemini-web:")
        "pi" -> row.agentKind == "pi" || row.agentKind == "unknown"
        else -> row.agentKind == kind
    }
    val label: String get() = when (kind) {
        null -> L10n.tr("全部")
        KIMI_CODE_KIND -> L10n.tr("Kimi Code Web")
        else -> L10n.tr(AgentCatalog.drawerFilterTitle(kind) ?: agentTitle(kind))
    }
    val hasProviderFilter: Boolean get() = this == Codex || this == CodexDesktop

    companion object {
        val orderedEntries: List<DrawerAgentFilter> by lazy {
            val byKey = entries.associateBy { it.key }
            listOf(All) + AgentCatalog.drawerFilterOrder.mapNotNull(byKey::get)
        }
    }
}

internal fun drawerAgentFilter(key: String): DrawerAgentFilter =
    DrawerAgentFilter.values().firstOrNull { it.key == key } ?: DrawerAgentFilter.All

internal fun RemoteState.drawerEnabledAgentKinds(): Set<String>? = enabledAgentKinds()?.let { kinds ->
    if (unifiedCodexHistory && "codexDesktop" in kinds) kinds - "codexDesktop" + "codex" else kinds
}

internal fun effectiveDrawerAgentFilterKey(
    savedAgentFilterKey: String,
    state: RemoteState,
    enabledAgentKinds: Set<String>? = state.drawerEnabledAgentKinds(),
): String {
    val selection = if (state.unifiedCodexHistory && savedAgentFilterKey == "codexDesktop") "codex" else savedAgentFilterKey
    return selection.takeUnless {
        it != DrawerAgentFilter.All.key && enabledAgentKinds?.contains(it) == false ||
            it == KIMI_CODE_KIND && !state.kimiCodeSupported ||
            it == KIMI_CODE_DESKTOP_KIND && !state.kimiCodeDesktopSupported ||
            it == "openclaw" && !state.openClawNegotiated ||
            it == AGY_DESKTOP_KIND && !state.agyDesktopNegotiated ||
            it == GEMINI_WEB_KIND && !state.geminiWebNegotiated ||
            AgentCatalog.isExtKind(it) && (!state.extAgentsNegotiated || it !in visibleExtDrawerFilterKinds(state, enabledAgentKinds = enabledAgentKinds))
    } ?: DrawerAgentFilter.All.key
}

internal fun visibleExtDrawerFilterKinds(
    state: RemoteState,
    @Suppress("UNUSED_PARAMETER") selectedKey: String = DrawerAgentFilter.All.key,
    enabledAgentKinds: Set<String>? = state.drawerEnabledAgentKinds(),
): List<String> {
    if (!state.extAgentsNegotiated) return emptyList()
    val candidates = buildList {
        addAll(state.customAgents.map { it.kind })
        state.supportedAgents?.filterTo(this, AgentCatalog::isExtKind)
        state.launchableAgents?.filterTo(this, AgentCatalog::isExtKind)
        state.sessions.values.mapNotNullTo(this) { it.agentKind?.takeIf(AgentCatalog::isExtKind) }
        state.runtimes.values.mapNotNullTo(this) { it.agentKind?.takeIf(AgentCatalog::isExtKind) }
    }
    return candidates.distinct().filter { enabledAgentKinds?.contains(it) != false }
}

internal fun visibleDrawerAgentFilters(
    selected: DrawerAgentFilter,
    desktopDeepSeek: Boolean = false,
    kimiCode: Boolean = false,
    desktopKimi: Boolean = false,
    openClaw: Boolean = false,
    openClawNegotiated: Boolean = openClaw,
    hermes: Boolean = false,
    agy: Boolean = false,
    agyDesktop: Boolean = false,
    agyDesktopNegotiated: Boolean = agyDesktop,
    openCode: Boolean = false,
    enabledAgentKinds: Set<String>? = null,
    unifiedCodex: Boolean = false,
    geminiWeb: Boolean = false,
    geminiWebNegotiated: Boolean = geminiWeb,
): List<DrawerAgentFilter> = DrawerAgentFilter.orderedEntries.filter { filter ->
    if (filter != DrawerAgentFilter.All && enabledAgentKinds?.contains(filter.key) == false) return@filter false
    if (unifiedCodex && filter == DrawerAgentFilter.CodexDesktop) return@filter false
    when (filter) {
        DrawerAgentFilter.DeepSeekDesktop -> desktopDeepSeek || filter == selected
        DrawerAgentFilter.Kimi -> kimiCode
        DrawerAgentFilter.KimiDesktop -> desktopKimi || filter == selected
        DrawerAgentFilter.Agy -> agy || filter == selected
        DrawerAgentFilter.AgyDesktop -> agyDesktop || (agyDesktopNegotiated && filter == selected)
        DrawerAgentFilter.GeminiWeb -> geminiWeb || (geminiWebNegotiated && filter == selected)
        DrawerAgentFilter.Hermes -> hermes || filter == selected
        DrawerAgentFilter.OpenClaw -> openClaw || (openClawNegotiated && filter == selected)
        DrawerAgentFilter.OpenCode -> openCode || filter == selected
        else -> true
    }
}

internal fun visibleDrawerAgentFilters(
    state: RemoteState,
    selected: DrawerAgentFilter = DrawerAgentFilter.All,
    enabledAgentKinds: Set<String>? = state.drawerEnabledAgentKinds(),
): List<DrawerAgentFilter> {
    fun hasAgentOrSession(kind: String): Boolean =
        listOfNotNull(state.launchableAgents, state.supportedAgents).any { kind in it } ||
            state.sessions.values.any { it.agentKind == kind } ||
            state.runtimes.values.any { it.agentKind == kind }
    return visibleDrawerAgentFilters(
        selected = selected,
        desktopDeepSeek = hasAgentOrSession("dshDesktop"),
        kimiCode = state.kimiCodeSupported,
        desktopKimi = state.kimiCodeDesktopSupported,
        openClaw = state.openClawNegotiated && hasAgentOrSession("openclaw"),
        openClawNegotiated = state.openClawNegotiated,
        hermes = hasAgentOrSession("hermes"),
        agy = hasAgentOrSession(AGY_KIND),
        agyDesktop = state.agyDesktopNegotiated && hasAgentOrSession(AGY_DESKTOP_KIND),
        agyDesktopNegotiated = state.agyDesktopNegotiated,
        geminiWeb = state.geminiWebNegotiated && hasAgentOrSession(GEMINI_WEB_KIND),
        geminiWebNegotiated = state.geminiWebNegotiated,
        openCode = state.openCodeAvailability != null || hasAgentOrSession("opencode"),
        enabledAgentKinds = enabledAgentKinds,
        unifiedCodex = state.unifiedCodexHistory,
    )
}

@Composable
private fun DrawerAgentFilterMenu(
    selected: DrawerAgentFilter,
    selectedKey: String,
    onSelectKey: (String) -> Unit,
    providerOptions: List<CodexProviderOption>,
    providerFilterKey: String,
    onSelectProvider: (String) -> Unit,
    onRequestProviders: () -> Unit,
    visibleFilters: List<DrawerAgentFilter>,
    visibleExtKinds: List<String> = emptyList(),
    unifiedCodex: Boolean = false,
) {
    var expanded by remember { mutableStateOf(false) }
    var showProviders by remember { mutableStateOf(false) }
    val isExtSelected = AgentCatalog.isExtKind(selectedKey)
    val selectedLabel = when {
        isExtSelected -> AgentCatalog.drawerFilterTitle(selectedKey) ?: agentTitle(selectedKey)
        unifiedCodex && selected == DrawerAgentFilter.Codex -> "Codex"
        else -> selected.label
    }
    val filterLabel = if (!isExtSelected && selected.hasProviderFilter) {
        L10n.tr("{0}，{1}", selectedLabel, providerOptions.firstOrNull { it.key == providerFilterKey }?.label.orEmpty())
    } else selectedLabel
    Box {
        NeumorphIconButton(
            onClick = { showProviders = false; expanded = true; if (!isExtSelected && selected.hasProviderFilter) onRequestProviders() },
            icon = OrbisSymbols.FilterList,
            contentDescription = L10n.tr("筛选会话：{0}", filterLabel),
            tint = if (!isExtSelected && selected == DrawerAgentFilter.All) {
                MaterialTheme.colorScheme.onSurfaceVariant
            } else {
                MaterialTheme.colorScheme.primary
            },
        )
        NeumorphMenu(expanded = expanded, onDismissRequest = { expanded = false },
            page = if (showProviders) listOf("providers") else emptyList(),
            onBack = { showProviders = false }) { renderedPage ->
            if (renderedPage.isNotEmpty()) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("{0}，provider", selectedLabel)) },
                    leadingIcon = { Icon(OrbisSymbols.ArrowBack, contentDescription = L10n.tr("返回会话筛选"), modifier = Modifier.size(18.dp)) },
                    onClick = { showProviders = false },
                )
                providerOptions.forEach { option ->
                    NeumorphMenuItem(
                        text = { Text(option.label) },
                        onClick = { onSelectProvider(option.key); expanded = false },
                        trailingIcon = if (option.key == providerFilterKey) {
                            { Icon(OrbisSymbols.Check, contentDescription = L10n.tr("当前 provider 筛选"), tint = MaterialTheme.colorScheme.primary) }
                        } else null,
                    )
                }
            } else {
            // The Desktop entry is listed only where this Host offers it (ADR-0076).
            visibleFilters.forEach { filter ->
                NeumorphMenuItem(
                    text = { Text(if (unifiedCodex && filter == DrawerAgentFilter.Codex) "Codex" else filter.label) },
                    onClick = {
                        onSelectKey(filter.key)
                        if (filter.hasProviderFilter) { showProviders = true; onRequestProviders() } else expanded = false
                    },
                    leadingIcon = {
                        if (filter == DrawerAgentFilter.All) {
                            Icon(OrbisSymbols.FilterList, contentDescription = null, modifier = Modifier.size(18.dp))
                        } else {
                            AgentIcon(agentBrand(filter.key), Modifier.size(18.dp))
                        }
                    },
                    trailingIcon = {
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            if (!isExtSelected && filter == selected) Icon(OrbisSymbols.Check, contentDescription = L10n.tr("当前筛选"), tint = MaterialTheme.colorScheme.primary)
                            if (filter.hasProviderFilter) Icon(OrbisSymbols.ChevronRight, contentDescription = L10n.tr("{0}：按 provider 筛选", filter.label))
                        }
                    },
                )
            }
            visibleExtKinds.forEach { extKind ->
                val extLabel = AgentCatalog.drawerFilterTitle(extKind) ?: agentTitle(extKind)
                NeumorphMenuItem(
                    text = { Text(extLabel) },
                    onClick = { onSelectKey(extKind); expanded = false },
                    leadingIcon = { AgentKindIcon(extKind, Modifier.size(18.dp)) },
                    trailingIcon = if (selectedKey == extKind) {
                        { Icon(OrbisSymbols.Check, contentDescription = L10n.tr("当前筛选"), tint = MaterialTheme.colorScheme.primary) }
                    } else null,
                )
            }
            }
        }
    }
}

// Only the opening and closing branches need lazy rows. Keep the exit alive until the shared
// transition completes; scrolling an already-open directory must not replay its entrance.
@Composable
private fun drawerBranchFractions(expandedKey: String?): Map<String, State<Float>> {
    val transition = updateTransition(expandedKey, label = "drawerDirectory")
    return listOfNotNull(transition.currentState, expandedKey).distinct().associateWith { branch ->
        key(branch) {
            transition.animateFloat(
                transitionSpec = { tween(InteractionMotion.duration(InteractionMotion.Collapse)) },
                label = "branchHeight",
            ) { if (it == branch) 1f else 0f }
        }
    }
}

/** Both viewport keys and lazy content include children only while their branch is mounted. */
private data class DrawerDirectoryItems(
    val hostId: String,
    val directory: CachedDirectoryGroup,
    val branchKey: String,
    val expanded: Boolean,
    val fraction: State<Float>?,
    val sessions: List<CachedSessionRow>,
    val hasMore: Boolean,
)

/** Host context, raised directory headers, and inset session leaves each have their own level. */
@Composable
internal fun SessionDrawer(
    state: RemoteState,
    hosts: List<HostSnapshot>,
    onSelectHost: (String) -> Unit,
    onUnpairHost: (String) -> Unit,
    onAddHost: () -> Unit,
    onOpenSession: (String, String) -> Unit,
    onOpenHistory: (String, String) -> Unit,
    onNewSession: (String, String?) -> Unit,
    onSetArchived: (String, String, Boolean) -> Unit,
    onRequestProviders: () -> Unit = {},
    onCatalogVisibility: (String?, Boolean) -> Unit = { _, _ -> },
    onNextCatalogPage: (String?) -> Unit = {},
    onCatalogQuery: (String?, CatalogQuery) -> Unit = { _, _ -> },
    isOpen: Boolean = true,
    drawerState: androidx.compose.material3.DrawerState? = null,
    preparedCatalog: List<CachedHostGroup>? = null,
    permanent: Boolean = false,
    onResumeCodex: (String, String, String) -> Unit = { host, session, _ -> onOpenSession(host, session) },
) {
    val activeHostId = state.hostId
    val pageActive = LocalPageActive.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(activeHostId, isOpen, pageActive, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            onCatalogVisibility(activeHostId, isOpen && pageActive)
            try { kotlinx.coroutines.awaitCancellation() } finally { onCatalogVisibility(activeHostId, false) }
        }
    }
    // 只列当前电脑的目录：多台电脑不合并成一棵树，切换在页脚的电脑行（ADR-0030 修订）。
    val activeHostState = hosts.firstOrNull { it.hostId == activeHostId }?.state
    var savedAgentFilterKey by rememberSaveable { mutableStateOf(DrawerAgentFilter.All.key) }
    val unifiedCodex = state.unifiedCodexHistory
    val enabledAgentKinds = state.drawerEnabledAgentKinds()
    val agentFilterKey = effectiveDrawerAgentFilterKey(savedAgentFilterKey, state, enabledAgentKinds)
    val isExtFilter = AgentCatalog.isExtKind(agentFilterKey)
    val agentFilter = drawerAgentFilter(agentFilterKey)
    val agentLabel = when {
        isExtFilter -> AgentCatalog.drawerFilterTitle(agentFilterKey) ?: agentTitle(agentFilterKey)
        unifiedCodex && agentFilter == DrawerAgentFilter.Codex -> "Codex"
        else -> agentFilter.label
    }
    val openCodeUnavailable = state.openCodeAvailability
        ?.takeIf { state.e2eReady && agentFilter == DrawerAgentFilter.OpenCode }?.message()
    val currentProvider = state.currentProviders[agentFilter.key]
    val hostProvider = activeHostState?.currentProviders?.get(agentFilter.key)
    var requestedProviderKey by rememberSaveable(activeHostId, agentFilterKey) { mutableStateOf(CURRENT_CODEX_PROVIDER) }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    var blockedSession by remember { mutableStateOf<Pair<String, String>?>(null) }
    var launchChoice by remember(activeHostId) { mutableStateOf<Pair<String, String>?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    val searchTerm = query.trim()
    val request = DrawerCatalogRequest(activeHostState, AppLocalization.language, DrawerCatalogFilter(
        agentFilterKey, showArchived, requestedProviderKey, currentProvider, hostProvider, searchTerm, enabledAgentKinds), preparedCatalog)
    val projection = rememberDrawerCatalog(request)
    val providerOptions = projection?.options ?: codexProviderOptions(emptyList(), currentProvider, agentFilter.key)
    val providerKey = projection?.providerKey ?: requestedProviderKey
    val providerLabel = providerOptions.firstOrNull { it.key == providerKey }?.label.orEmpty()
    // Reset only when browsing a different catalog, not when restoring this page from history.
    val listState = rememberSaveable(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider, showArchived, saver = LazyListState.Saver) {
        LazyListState()
    }
    val viewportIdentity = remember(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider, showArchived, enabledAgentKinds) {
        listOf(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider, showArchived, enabledAgentKinds?.sorted()?.joinToString(","))
    }
    val emptyContent = remember { DrawerCatalogContent(emptyList()) }
    val content = rememberDrawerViewport(projection?.content ?: emptyContent, listState, viewportIdentity)
    val sections = content.sections
    val directoryCount = content.directoryCount
    val visibleSessions = content.sessions
    val sessionCount = visibleSessions.size
    var selectedSessionIds by remember(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider, showArchived, isOpen) {
        mutableStateOf(emptySet<String>())
    }
    val visibleIds = content.ids
    val selectedIds = remember(selectedSessionIds, visibleIds) { selectedSessionIds.intersect(visibleIds) }
    val selectedSessions = remember(visibleSessions, selectedIds) { visibleSessions.filter { it.sessionId in selectedIds } }
    val selecting = selectedIds.isNotEmpty()
    LaunchedEffect(visibleIds) { selectedSessionIds = selectedSessionIds.intersect(visibleIds) }
    BackHandler(enabled = LocalPageActive.current && isOpen && selecting) { selectedSessionIds = emptySet() }
    // Keep only one branch open. Searching reveals the first result without losing its parent.
    var expandedKey by rememberSaveable(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider) {
        mutableStateOf(
            sections.firstOrNull()?.let { section ->
                section.directories.firstOrNull()?.let { section.hostId + '\u0000' + workspaceDirectoryGroupKey(it.cwd) }
            },
        )
    }
    var needsDefaultExpansion by rememberSaveable(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider) {
        mutableStateOf(true)
    }
    val firstDirectoryKey = sections.firstOrNull()?.let { section ->
        section.directories.firstOrNull()?.let { section.hostId + '\u0000' + workspaceDirectoryGroupKey(it.cwd) }
    }
    LaunchedEffect(firstDirectoryKey, needsDefaultExpansion) {
        if (needsDefaultExpansion && firstDirectoryKey != null) {
            if (expandedKey == null) expandedKey = firstDirectoryKey
            needsDefaultExpansion = false
        }
    }
    val normalizedExpandedKey = remember(expandedKey) {
        expandedKey?.let { key ->
            key.substringBefore('\u0000') + '\u0000' + workspaceDirectoryGroupKey(key.substringAfter('\u0000', ""))
        }
    }
    val expandedDirectoryCwd = remember(sections, normalizedExpandedKey) {
        normalizedExpandedKey?.let { key ->
            val hostPart = key.substringBefore('\u0000')
            val groupPart = key.substringAfter('\u0000', "")
            sections.firstOrNull { it.hostId == hostPart }
                ?.directories
                ?.firstOrNull { workspaceDirectoryGroupKey(it.cwd) == groupPart }
                ?.cwd
        }
    }
    var showAllSessions by rememberSaveable(activeHostId, searchTerm, agentFilterKey, providerKey, currentProvider, normalizedExpandedKey) { mutableStateOf(false) }
    var showAllDirectories by rememberSaveable(viewportIdentity) { mutableStateOf(false) }
    val networkQuery = CatalogQuery(searchTerm.take(256), agentFilterKey.takeUnless { it == "all" }, showArchived,
        requestedProviderKey.takeIf { agentFilter.hasProviderFilter } ?: "all",
        directory = expandedDirectoryCwd?.takeIf { showAllSessions }?.let(::catalogDirectoryId))
    val queryResult = state.catalogQuery?.takeIf { it.query == networkQuery }
    LaunchedEffect(activeHostId, isOpen, pageActive, networkQuery, currentProvider) {
        if (isOpen && pageActive) {
            kotlinx.coroutines.delay(250)
            onCatalogQuery(activeHostId, networkQuery)
        }
    }
    LaunchedEffect(activeHostId, isOpen, pageActive, listState, queryResult, searchTerm, showAllSessions) {
        if (isOpen && pageActive) androidx.compose.runtime.snapshotFlow {
            val layout = listState.layoutInfo
            layout.totalItemsCount to (layout.visibleItemsInfo.lastOrNull()?.index ?: -1)
        }.collect { (total, last) ->
            val wanted = state.catalogQuery == null || queryResult != null &&
                (searchTerm.isNotEmpty() || showAllSessions || !queryResult.previewsComplete)
            if (wanted && total > 0 && last >= total - 3) onNextCatalogPage(activeHostId)
        }
    }
    val branchFractions = drawerBranchFractions(normalizedExpandedKey)
    val allDirectoryItems = remember(sections, normalizedExpandedKey, branchFractions, showAllSessions, searchTerm, queryResult) {
        sections.flatMap { section -> section.directories.map { directory ->
            val branchKey = section.hostId + '\u0000' + workspaceDirectoryGroupKey(directory.cwd)
            val expanded = branchKey == normalizedExpandedKey
            val fraction = branchFractions[branchKey]
            DrawerDirectoryItems(section.hostId, directory, branchKey, expanded, fraction,
                when {
                    fraction == null -> emptyList()
                    expanded && (showAllSessions || searchTerm.isNotEmpty()) -> directory.sessions
                    else -> directory.sessions.take(3)
                },
                maxOf(directory.sessions.size, directoryTotalForPath(queryResult?.directoryTotals, directory.cwd)) > 3 && searchTerm.isEmpty())
        } }
    }
    val directoryItems = if (showAllDirectories || searchTerm.isNotEmpty()) allDirectoryItems else allDirectoryItems.take(3)
    val viewportKeys = remember(directoryItems, allDirectoryItems.size, searchTerm) {
        buildList {
            directoryItems.forEach { branch ->
                add("directory:${branch.branchKey}")
                branch.sessions.forEach { add("session:${branch.hostId}:${it.sessionId}") }
                if (branch.fraction != null) add("more:${branch.branchKey}")
                add("gap:${branch.branchKey}")
            }
            if (allDirectoryItems.size > 3 && searchTerm.isEmpty()) add("directory-preview-more")
        }
    }
    val canCreate = state.canCreateSessionOn(activeHostId)
    val focusManager = LocalFocusManager.current
    val haptic = LocalHapticFeedback.current
    val drawerWidth = (LocalConfiguration.current.screenWidthDp.dp * 0.85f).coerceAtMost(320.dp)

    blockedSession?.let { (hostId, sessionId) ->
        val snapshot = hosts.firstOrNull { it.hostId == hostId }
        val reason = if (hostId == activeHostId) snapshot?.state?.codexProviderMismatch(sessionId) else null
        if (reason != null) NeumorphDialog(
            onDismissRequest = { blockedSession = null },
            title = { MotionText(L10n.tr("需要切换 provider")) },
            text = { MotionText(reason) },
            confirmButton = { NeumorphTextButton(L10n.tr("知道了"), { blockedSession = null }) },
            dismissButton = if (snapshot?.state?.sessions?.get(sessionId)?.hasHistoryCache == true) {
                { NeumorphTextButton(L10n.tr("查看只读历史"), { blockedSession = null; onOpenHistory(hostId, sessionId) }) }
            } else null,
        )
    }
    launchChoice?.let { (hostId, sessionId) ->
        val modes = state.codexResumeModes(sessionId)
        NeumorphDialog(
            onDismissRequest = { launchChoice = null },
            title = { MotionText(L10n.tr("启动方式")) },
            text = {},
            confirmButton = {
                modes.forEach { mode -> NeumorphTextButton(codexModeTitle(mode), {
                    launchChoice = null; onResumeCodex(hostId, sessionId, mode)
                }) }
            },
            dismissButton = { NeumorphTextButton(L10n.tr("返回"), { launchChoice = null }) },
        )
    }

    val panel = Modifier.width(if (permanent) 320.dp else drawerWidth)
    val shell = if (permanent) panel else panel.porcelainSeam(trailing = true) {
        // A closed sheet still exists offscreen: do not let its shadow leak onto the list.
        val offset = drawerState?.currentOffset ?: 0f
        if (offset.isFinite()) (size.width + offset) / (CloudFeedback.edgeWidth * 4).dp.toPx() else 0f
    }
    DrawerPanel(modifier = shell, permanent = permanent) {
        Column(
            Modifier.fillMaxSize()
                .imePadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
        ) {
            val palette = LocalOrbisPalette.current
            val searchInteraction = remember { MutableInteractionSource() }
            val searchFocused by searchInteraction.collectIsFocusedAsState()
            val searchShape = CircleShape
            Row(
                Modifier.fillMaxWidth().padding(bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CompositionLocalProvider(LocalOrbisSurface provides null) {
                    NeumorphSurface(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 42.dp)
                            .orbisFieldFocus(searchFocused, searchShape),
                        shape = searchShape,
                        style = NeumorphStyle.Pressed,
                        shadowScale = 0.56f,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 42.dp)
                                .padding(start = 13.dp, end = if (query.isNotEmpty()) 6.dp else 13.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                OrbisSymbols.Search,
                                contentDescription = null,
                                tint = palette.muted,
                                modifier = Modifier.size(17.dp),
                            )
                            Box(
                                modifier = Modifier.weight(1f),
                                contentAlignment = Alignment.CenterStart,
                            ) {
                                if (query.isEmpty()) {
                                    MotionText(
                                        L10n.tr("搜索目录或会话"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = palette.muted.copy(alpha = 0.82f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                BasicTextField(
                                    value = query,
                                    onValueChange = { query = it },
                                    singleLine = true,
                                    interactionSource = searchInteraction,
                                    textStyle = MaterialTheme.typography.bodyMedium.copy(color = palette.ink),
                                    cursorBrush = SolidColor(palette.accent),
                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                                    keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            if (query.isNotEmpty()) {
                                NeumorphIconButton(
                                    onClick = { query = "" },
                                    icon = OrbisSymbols.Close,
                                    contentDescription = L10n.tr("清除搜索"),
                                    size = 28.dp,
                                    compact = true,
                                )
                            }
                        }
                    }
                }
                NeumorphIconButton(
                    onClick = { showArchived = !showArchived },
                    icon = if (showArchived) Icons.Rounded.Archive else OrbisSymbols.Archive,
                    contentDescription = if (showArchived) L10n.tr("查看未归档会话") else L10n.tr("查看已归档会话"),
                    modifier = Modifier.testTag("drawer-archive-toggle").semantics { selected = showArchived },
                    tint = if (showArchived) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                    style = if (showArchived) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                )
                DrawerAgentFilterMenu(
                    selected = agentFilter,
                    selectedKey = agentFilterKey,
                    onSelectKey = { savedAgentFilterKey = it },
                    providerOptions = providerOptions,
                    providerFilterKey = providerKey,
                    onSelectProvider = { requestedProviderKey = it },
                    onRequestProviders = onRequestProviders,
                    visibleFilters = visibleDrawerAgentFilters(state, agentFilter, enabledAgentKinds),
                    visibleExtKinds = visibleExtDrawerFilterKinds(state, agentFilterKey, enabledAgentKinds),
                    unifiedCodex = unifiedCodex,
                )
            }
            if (agentFilter.hasProviderFilter) {
                MotionText(
                    L10n.tr("{0}，{1}", agentLabel, providerLabel),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            Row(
                Modifier.fillMaxWidth().padding(vertical = 8.dp).heightIn(min = RemoteUi.TouchTarget),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                SelectionToolbar(selecting = selecting, normal = {

                    MotionText(
                        if (searchTerm.isNotEmpty()) L10n.tr("搜索结果") else if (showArchived) L10n.tr("已归档") else L10n.tr("工作目录"),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f).semantics { heading() },
                    )
                    MotionText(
                        L10n.tr("{0} 个目录", directoryCount),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }, selected = {

                    NeumorphIconButton(
                        onClick = { selectedSessionIds = emptySet() },
                        icon = OrbisSymbols.Close,
                        contentDescription = L10n.tr("退出多选"),
                    )
                    MotionText(L10n.tr("已选择 {0} 项", selectedIds.size), style = MaterialTheme.typography.labelLarge,
                        modifier = Modifier.weight(1f))
                    selectedSessions.singleOrNull()?.takeIf { !it.isOnline && it.catalogEntry?.hasHistoryCache == true }?.let { row ->
                        NeumorphIconButton(
                            onClick = { activeHostId?.let { onOpenHistory(it, row.sessionId) }; selectedSessionIds = emptySet() },
                            icon = OrbisSymbols.History,
                            contentDescription = L10n.tr("查看只读历史"),
                        )
                    }
                    NeumorphIconButton(
                        onClick = {
                            val hostId = activeHostId
                            if (hostId != null && selectedSessions.all { drawerArchiveUnavailableReason(it, state) == null }) {
                                selectedSessions.forEach { onSetArchived(hostId, it.sessionId, !showArchived) }
                                selectedSessionIds = emptySet()
                            }
                        },
                        icon = if (showArchived) Icons.Rounded.Unarchive else OrbisSymbols.Archive,
                        contentDescription = if (showArchived) L10n.tr("恢复选中会话") else L10n.tr("归档选中会话"),
                        enabled = selectedSessions.all { drawerArchiveUnavailableReason(it, state) == null },
                        tint = MaterialTheme.colorScheme.primary,
                    )
                })
            }
            maintainListViewport(listState, viewportKeys, listOf(viewportIdentity, normalizedExpandedKey, showAllSessions), preserveStationaryItems = true)
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxWidth().weight(1f).testTag("drawer-session-list"),
                contentPadding = PaddingValues(top = 4.dp, bottom = 16.dp),
            ) {
                if (sections.isEmpty()) {
                    if (searchTerm.isEmpty() && state.homeRuntimesLoading) {
                        item(contentType = "loading") {
                            DirectoryLoadingSkeleton()
                        }
                    } else {
                    item(contentType = "empty") {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                if (searchTerm.isEmpty()) OrbisSymbols.FolderFill else OrbisSymbols.Search,
                                contentDescription = null,
                                modifier = Modifier.size(32.dp),
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                openCodeUnavailable ?: if (searchTerm.isEmpty()) {
                                    if (showArchived) L10n.tr("没有已归档的会话")
                                    else if (!isExtFilter && agentFilter.hasProviderFilter && providerKey == CURRENT_CODEX_PROVIDER && currentProvider == null) L10n.tr("尚未获取当前 provider")
                                    else if (!isExtFilter && agentFilter == DrawerAgentFilter.All) L10n.tr("还没有可显示的会话")
                                    else L10n.tr("没有{0}会话", agentLabel)
                                } else L10n.tr("没有找到匹配的目录或会话"),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                    }
                }
                directoryItems.forEach { branch ->
                    val (hostId, directory, branchKey, expanded) = branch
                    val isActiveHost = hostId == activeHostId
                    item(key = "directory:$branchKey", contentType = "directory") {
                        Box { DrawerDirectorySlice { DrawerDirectoryHeader(
                            directory = directory,
                            expanded = expanded,
                            createEnabled = isActiveHost && canCreate && directory.cwd.isNotBlank(),
                            onCreate = { onNewSession(hostId, directory.cwd) },
                        ) {
                            needsDefaultExpansion = false
                            expandedKey = if (expanded) null else branchKey
                            focusManager.clearFocus()
                        } } }
                    }
                    branch.fraction?.let { fraction ->
                        itemsIndexed(branch.sessions, key = { _, row -> "session:$hostId:${row.sessionId}" }, contentType = { _, _ -> "session" }) { index, row ->
                            Box { DrawerDirectorySlice { OrbisCollapseLayout(expanded, fraction) {
                                DrawerBranch(first = index == 0, last = false) {
                                    DrawerSessionRow(
                                        row = row,
                                        runtimeStatus = row.runtimeId?.let(state.runtimes::get)?.presentationStatus,
                                        runtimeStatusTitle = row.runtimeId?.let(state.runtimes::get)?.presentationTitle,
                                        operationError = state.sessionOperationErrors[row.sessionId] ?: row.runtimeId?.let(state.sessionOperationErrors::get),
                                        otherProvider = sessionOtherProvider(row, state.currentProviders[row.agentKind]),
                                        onOpenSession = {
                                            if (isActiveHost && state.codexProviderMismatch(row.sessionId) != null) {
                                                blockedSession = hostId to row.sessionId
                                            } else if (isCodexCatalogId(row.sessionId) && !row.isOnline) {
                                                val modes = state.codexResumeModes(row.sessionId).takeIf { state.e2eReady }.orEmpty()
                                                when {
                                                    modes.size > 1 -> launchChoice = hostId to row.sessionId
                                                    modes.size == 1 -> onResumeCodex(hostId, row.sessionId, modes.single())
                                                    row.catalogEntry?.hasHistoryCache == true -> onOpenHistory(hostId, row.sessionId)
                                                }
                                            } else {
                                                onOpenSession(hostId, row.sessionId)
                                            }
                                        },
                                        onOpenHistory = { onOpenHistory(hostId, row.sessionId) },
                                        selecting = selecting,
                                        selected = row.sessionId in selectedIds,
                                        archiveUnavailableReason = drawerArchiveUnavailableReason(row, state),
                                        onToggleSelection = {
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            selectedSessionIds = if (row.sessionId in selectedIds) selectedIds - row.sessionId else selectedIds + row.sessionId
                                        },
                                        onBeginSelection = {
                                            if (row.sessionId !in selectedIds) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            focusManager.clearFocus()
                                            selectedSessionIds = selectedIds + row.sessionId
                                        },
                                    )
                                }
                            } } }
                        }
                        item(key = "more:$branchKey", contentType = "more") {
                            DrawerDirectorySlice { OrbisCollapseLayout(expanded, fraction) {
                                DrawerBranch(first = branch.sessions.isEmpty(), last = true) {
                                    Column(Modifier.fillMaxWidth()) {
                                        if (branch.hasMore) {

                                            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                                .orbisKeyboardFocus().clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { showAllSessions = !showAllSessions },
                                                verticalAlignment = Alignment.CenterVertically) {
                                                Text(if (showAllSessions) L10n.tr("收起较早会话") else L10n.tr("查看全部 {0} 条", maxOf(directory.sessions.size, directoryTotalForPath(queryResult?.directoryTotals, directory.cwd))),
                                                    modifier = Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                                                    color = MaterialTheme.colorScheme.primary)
                                                Icon(if (showAllSessions) Icons.Rounded.ExpandLess else OrbisSymbols.ChevronRight,
                                                    contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                                            }
                                        }
                                        if (directory.cwd.isNotBlank()) {
                                            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                                .semantics { contentDescription = L10n.tr("在此目录新建会话") }
                                                .orbisKeyboardFocus().clickable(enabled = isActiveHost && canCreate, interactionSource = remember { MutableInteractionSource() }, indication = null) {
                                                    onNewSession(hostId, directory.cwd)
                                                }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                Icon(OrbisSymbols.Add, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                                                Text(L10n.tr("新建会话"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                                            }
                                        }
                                    }
                                }
                            } }
                        }
                    }
                    item(key = "gap:$branchKey", contentType = "gap") { Spacer(Modifier.height(8.dp)) }
                }
                if (allDirectoryItems.size > 3 && searchTerm.isEmpty()) {
                    item(key = "directory-preview-more", contentType = "directory-more") {
                        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp)
                            .orbisKeyboardFocus().clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { showAllDirectories = !showAllDirectories },
                            verticalAlignment = Alignment.CenterVertically) {
                            Text(if (showAllDirectories) L10n.tr("收起工作目录") else L10n.tr("查看全部 {0} 个工作目录", directoryCount),
                                modifier = Modifier.weight(1f), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                            Icon(if (showAllDirectories) Icons.Rounded.ExpandLess else OrbisSymbols.ChevronRight,
                                contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }
            // 「电脑」贴着抽屉底部：它是当前所在的主机，不是列表的筛选条件。
            // 多 Host 后它同时是切换入口：点开选另一台电脑，或取消当前这台。
            if (hosts.isNotEmpty()) {
                DrawerHostSwitcher(
                    hosts = hosts,
                    activeHostId = activeHostId,
                    onSelectHost = onSelectHost,
                    onUnpairHost = onUnpairHost,
                    onAddHost = onAddHost,
                )
            }
        }
    }
}

/** Keep the drawer ground, controls, and recesses in the same scoped material. */
@Composable
private fun DrawerPanel(modifier: Modifier = Modifier, permanent: Boolean = false, content: @Composable () -> Unit) {
    OrbisMaterialTheme {
        if (permanent) Box(modifier.fillMaxHeight().statusBarsPadding().background(MaterialTheme.colorScheme.surface).testTag("drawer-panel")) { content() }
        else ModalDrawerSheet(
            modifier = modifier.background(MaterialTheme.colorScheme.background, MaterialTheme.shapes.extraLarge).testTag("drawer-panel"),
            drawerShape = MaterialTheme.shapes.extraLarge,
            drawerTonalElevation = 0.dp,
            drawerContainerColor = MaterialTheme.colorScheme.background,
            content = { content() },
        )
    }
}

/** Current host footer: raised icon, two-line identity/status, with existing host actions. */
@Composable
private fun DrawerHostSwitcher(
    hosts: List<HostSnapshot>,
    activeHostId: String?,
    onSelectHost: (String) -> Unit,
    onUnpairHost: (String) -> Unit,
    onAddHost: () -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    var computers by remember { mutableStateOf(false) }
    var pendingUnpair by remember { mutableStateOf<HostSnapshot?>(null) }
    LaunchedEffect(activeHostId, hosts.map { it.hostId }) { expanded = false; computers = false }
    val active = hosts.firstOrNull { it.hostId == activeHostId }
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val cardShape = RoundedCornerShape(16.dp)
    val cardRimBrush = remember(palette, dark) {
        Brush.linearGradient(
            listOf(
                palette.material.lightShadow.copy(alpha = if (dark) 0.34f else 0.78f),
                palette.hairline.copy(alpha = 0.52f),
            ),
        )
    }
    Box(
        Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 4.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(palette.material.lift)
                .border(0.7.dp, cardRimBrush, cardShape)
                .orbisKeyboardFocus()
                .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) {
                    computers = false
                    expanded = true
                },
        ) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(horizontal = 12.dp, vertical = 9.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(32.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.material.base)
                        .border(0.6.dp, palette.hairline.copy(alpha = 0.55f), RoundedCornerShape(10.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(OrbisSymbols.Computer, null, Modifier.size(17.dp), tint = palette.accent)
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        active?.name ?: L10n.tr("未连接"),
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        Box(
                            Modifier.size(6.dp).background(
                                if (active?.state?.e2eReady == true) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant,
                                CircleShape,
                            ),
                        )
                        Text(
                            if (active?.state?.e2eReady == true) L10n.tr("已连接") else L10n.tr("离线"),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (hosts.size > 1) {
                    Text(
                        L10n.tr("{0} 台", hosts.size),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.muted,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(palette.material.base)
                            .border(0.6.dp, palette.hairline.copy(alpha = 0.55f), CircleShape)
                            .padding(horizontal = 8.dp, vertical = 2.5.dp),
                    )
                }
                Icon(
                    OrbisSymbols.ChevronRight,
                    contentDescription = if (hosts.size > 1) L10n.tr("切换电脑") else null,
                    modifier = Modifier.size(17.dp),
                    tint = palette.muted,
                )
            }
        }
        NeumorphMenu(expanded = expanded, onDismissRequest = { expanded = false },
            page = if (computers) listOf("computers") else emptyList(), onBack = { computers = false }) { renderedPage ->
            if (renderedPage.isNotEmpty()) {
            NeumorphMenuItem(text = { Text(L10n.tr("返回电脑菜单")) }, onClick = { computers = false },
                leadingIcon = { Icon(OrbisSymbols.ArrowBack, contentDescription = null) })
            hosts.forEach { host ->
                NeumorphMenuItem(
                    text = { Text(host.name) },
                    onClick = { expanded = false; onSelectHost(host.hostId) },
                    leadingIcon = {
                        if (host.hostId == activeHostId) {
                            Icon(OrbisSymbols.Check, contentDescription = L10n.tr("当前电脑"), tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                        } else {
                            Icon(OrbisSymbols.Computer, contentDescription = null, modifier = Modifier.size(18.dp))
                        }
                    },
                    trailingIcon = {
                        Text(
                            if (host.state.e2eReady) L10n.tr("在线") else L10n.tr("离线"),
                            style = MaterialTheme.typography.labelSmall,
                            color = if (host.state.e2eReady) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    },
                )
            }
            } else {
            NeumorphMenuItem(text = { Text(L10n.tr("切换电脑")) }, onClick = { computers = true },
                leadingIcon = { Icon(OrbisSymbols.Computer, contentDescription = null) })
            NeumorphMenuItem(
                text = { Text(L10n.tr("添加电脑")) },
                onClick = { expanded = false; onAddHost() },
                leadingIcon = { Icon(OrbisSymbols.Add, contentDescription = null, modifier = Modifier.size(18.dp)) },
            )
            active?.let { host ->
                NeumorphMenuItem(
                    text = { Text(L10n.tr("取消配对「{0}」", host.name), color = MaterialTheme.colorScheme.error) },
                    onClick = { expanded = false; pendingUnpair = host },
                    leadingIcon = { Icon(OrbisSymbols.Close, contentDescription = null, modifier = Modifier.size(18.dp), tint = MaterialTheme.colorScheme.error) },
                )
            }
            }
        }
    }
    pendingUnpair?.let { host ->
        NeumorphDialog(onDismissRequest = { pendingUnpair = null },
            title = { Text(L10n.tr("取消配对 {0}？", host.name)) },
            text = { Text(L10n.tr("将移除本机配对与草稿")) },
            confirmButton = { NeumorphTextButton(L10n.tr("取消配对"), { pendingUnpair = null; onUnpairHost(host.hostId) }, danger = true) },
            dismissButton = { NeumorphTextButton(L10n.tr("保留"), { pendingUnpair = null }) })
    }

}

@Composable
private fun DrawerDirectoryHeader(directory: CachedDirectoryGroup, expanded: Boolean, createEnabled: Boolean,
    onCreate: () -> Unit, onClick: () -> Unit) {
    val palette = LocalOrbisPalette.current
    val rotation by animateFloatAsState(if (expanded) 90f else 0f,
        androidx.compose.animation.core.tween(InteractionMotion.duration(InteractionMotion.Collapse)), label = "directory-disclosure")
    NeumorphSurface(Modifier.fillMaxWidth().testTag("drawer-directory-${directory.cwd}")
        .semantics { stateDescription = if (expanded) L10n.tr("已展开") else L10n.tr("已收起") },
        shape = RoundedCornerShape(12.dp), shadowScale = 0.4f, onClick = onClick, flat = true) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp)) {
            Icon(if (expanded) OrbisSymbols.FolderFill else OrbisSymbols.Folder, null, modifier = Modifier.size(19.dp),
                tint = if (expanded) palette.accent else palette.muted)
            Text(
                directoryDisplayName(directory.cwd).ifBlank { L10n.tr("未记录目录") },
                Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = 14.5.sp,
                    fontWeight = if (expanded) FontWeight.SemiBold else FontWeight.Medium,
                ),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                "${directory.sessions.size}",
                style = MaterialTheme.typography.labelSmall,
                color = palette.muted,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(palette.material.lift)
                    .border(0.6.dp, palette.hairline.copy(alpha = 0.55f), CircleShape)
                    .padding(horizontal = 7.dp, vertical = 1.5.dp),
            )
            Icon(OrbisSymbols.ChevronRight, if (expanded) L10n.tr("收起目录") else L10n.tr("展开目录"),
                modifier = Modifier.size(16.dp).rotate(rotation), tint = palette.muted)
        }
    }
}

/** Navigation rows stay on the drawer face; only a press or current selection indents them. */
@Composable
private fun DrawerDirectorySlice(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalOrbisSurface provides OrbisSurfaceContext(0, 2, 12.dp)) { content() }
}

@Composable
private fun DrawerBranch(first: Boolean, last: Boolean, content: @Composable () -> Unit) {
    val hairline = MaterialTheme.colorScheme.outlineVariant
    Box(Modifier.fillMaxWidth().padding(start = 16.dp).drawBehind {
        drawLine(hairline, Offset.Zero, Offset(0f, size.height), strokeWidth = 1.dp.toPx())
    }.padding(start = 16.dp, bottom = if (last) 8.dp else 0.dp)) { content() }
}

@Composable
private fun DrawerSessionRow(row: CachedSessionRow, runtimeStatus: String?, runtimeStatusTitle: String? = null,
    otherProvider: String?, onOpenSession: () -> Unit, onOpenHistory: () -> Unit, selecting: Boolean,
    selected: Boolean, archiveUnavailableReason: String?, operationError: String? = null, onToggleSelection: () -> Unit, onBeginSelection: () -> Unit) {
    NeumorphSurface(Modifier.fillMaxWidth().testTag("drawer-session-${row.sessionId}")
        .semantics(mergeDescendants = true) { this.selected = selected; if (otherProvider != null) contentDescription = L10n.tr("{0}，{1}", row.title, otherProvider) },
        selectionSelected = selected, selectionMode = selecting, shape = androidx.compose.foundation.shape.RoundedCornerShape(12.dp),
        shadowScale = 0.4f, flat = true, onClick = {
            if (selecting) onToggleSelection() else if (!row.isArchived) onOpenSession()
            else if (row.catalogEntry?.hasHistoryCache == true) onOpenHistory() else onBeginSelection()
        }, onLongClick = onBeginSelection) {
        Column(Modifier.fillMaxWidth()) {
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AgentKindIcon(row.agentKind, Modifier.size(16.dp))
                Text(row.title, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.labelMedium)
                if (selecting && archiveUnavailableReason != null) Text(archiveUnavailableReason,
                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1,
                    modifier = Modifier.width(56.dp), overflow = TextOverflow.Ellipsis)
                else if (runtimeStatus != null && runtimeStatus !in setOf("idle", "unknown")) RuntimeStatusIndicator(runtimeStatus, runtimeStatusTitle)
                else if (row.modifiedAt > 0) Text(sessionTimeText(row.modifiedAt), style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                OrbisSelectionIndicator(selected, selecting)
            }
            if (operationError != null) {
                StatusWithInfo(
                    L10n.tr("操作未完成"),
                    operationError,
                    modifier = Modifier.padding(start = 24.dp, end = 4.dp, bottom = 4.dp).testTag("drawer-session-error-${row.sessionId}"),
                    error = true,
                )
            }
        }
    }
}

internal fun RemoteState.canArchiveSessionKind(agentKind: String?, sessionId: String): Boolean {
    if (agentKind == null) return false
    if (agentKind == "hermes") return false
    if (AgentCatalog.isExtKind(agentKind) || sessionId.startsWith("ext.")) return false
    if (agentKind == AGY_KIND || sessionId.startsWith("$AGY_KIND:")) return agyNegotiated
    if (agentKind == AGY_DESKTOP_KIND || sessionId.startsWith("agy-desktop:")) {
        return agyDesktopNegotiated && agyDesktopArchiveNegotiated
    }
    if (isCodexCatalogId(sessionId) && !unifiedCodexHistory) return false
    if (!supportsKimiCode(agentKind, sessionId)) return false
    if (agentKind == "openclaw" && !openClawNegotiated) return false
    return true
}

internal fun drawerArchiveUnavailableReason(row: CachedSessionRow, state: RemoteState): String? = when {
    !state.e2eReady -> L10n.tr("连接电脑后可操作")
    row.agentKind == "openclaw" && !state.openClawNegotiated -> L10n.tr("连接电脑后可操作")
    (row.agentKind == AGY_DESKTOP_KIND || row.sessionId.startsWith("agy-desktop:")) && !state.agyDesktopNegotiated -> L10n.tr("连接电脑后可操作")
    row.catalogEntry?.agentKind == null -> L10n.tr("尚未获取会话类型")
    row.sessionId in state.archivingSessionIds -> L10n.tr("处理中…")
    !state.canArchiveSessionKind(row.agentKind, row.sessionId) -> L10n.tr("不支持归档")
    row.isArchived || !row.isOnline -> null
    row.agentKind == "pi" -> L10n.tr("请先退出 Pi 会话")
    row.agentKind == "claude" -> L10n.tr("请先退出 Claude Code 会话")
    state.runtimes[row.runtimeId]?.status == "idle" -> null
    else -> L10n.tr("等待任务完成后归档")
}

internal fun directoryDisplayName(cwd: String): String =
    cwd.trimEnd('/', '\\')
        .substringAfterLast('/')
        .substringAfterLast('\\')
        .takeIf(String::isNotBlank)
        ?: cwd
