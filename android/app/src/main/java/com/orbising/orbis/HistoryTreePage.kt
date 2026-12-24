package com.orbising.orbis

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.ExperimentalMaterial3Api
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.MaterialTheme
import com.orbising.orbis.NeumorphTextField as OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.ui.platform.testTag
import androidx.compose.runtime.Composable
import androidx.compose.runtime.produceState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.orbising.orbis.NeumorphMenu as DropdownMenu
import com.orbising.orbis.NeumorphMenuItem as DropdownMenuItem

/** 历史树页面 */
private const val HISTORY_TREE_COMMAND = "tree"
private val HistoryIndentStep = 16.dp
private val HistoryRowSpacing = 8.dp
private const val PREVIEW_MESSAGE_LIMIT = 8

/** 分支缩进的连接线：新拟物底板上的柔影色，比描边轻，只负责表达连通关系。 */
private val HistoryBranchRule = Color(0x33A6B2C6)

/**
 * 会话历史（`/tree`）整页。
 *
 * 页面只做三件事：看清树、预览节点、执行跳转。
 *
 * - 树占主要屏幕空间，搜索是独立输入框，进页面即收起键盘；
 * - 默认只展开当前分支，其他分支折成一行摘要（点一下展开）；
 * - 点节点先预览附近的对话，**不改变电脑端会话**；底部按节点类型给出唯一的正式动作。
 *
 * 节点 ID 只在这里使用，不会再被写进聊天输入框。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun HistoryTreePage(
    state: RemoteState,
    runtimeId: String,
    sessionId: String?,
    pendingNodeId: String?,
    actionError: String?,
    onBack: () -> Unit,
    onContinueFrom: (HistoryNode) -> Unit,
    onEditAndRestart: (HistoryNode) -> Unit,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    onRetryTree: (() -> Unit)? = null,
) {
    val keyboard = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    // 从聊天页进来时输入法可能还开着——树要占满屏幕，先把键盘收掉。
    LaunchedEffect(Unit) {
        focusManager.clearFocus()
        keyboard?.hide()
    }

    val treeOptions = remember(state.capabilities, runtimeId) {
        state.capabilities[runtimeId]?.commands
            .orEmpty()
            .firstOrNull { it.name == HISTORY_TREE_COMMAND }
            ?.argument
            ?.takeIf { it.kind == "tree" }
            ?.options
            .orEmpty()
    }
    val runtime = state.runtimes[runtimeId]
    val graph = state.sessionGraphForRuntime(runtimeId) ?: sessionId?.let(state::sessionGraphForSession)
    val busy = runtime?.status == "running"
    // 后端只发最近一段树（DSH 的整棵树上到命令词表里）。首条记录的 parentId 指向表外时，
    // 说明更早的历史还没读到——在聊天页往上翻，读到之后它自己会补进这张树。
    val olderUnread = remember(treeOptions) { treeOptions.firstOrNull()?.tree?.parentId != null }

    var query by rememberSaveable { mutableStateOf("") }
    var filterKey by rememberSaveable { mutableStateOf(HistoryTreeFilter.DEFAULT.name) }
    var filterMenuOpen by remember { mutableStateOf(false) }
    var expandedBranches by remember { mutableStateOf(emptySet<String>()) }
    var expandedDetails by remember { mutableStateOf(emptySet<String>()) }
    var selectedNodeId by remember { mutableStateOf<String?>(null) }
    val filter = HistoryTreeFilter.entries.firstOrNull { it.name == filterKey } ?: HistoryTreeFilter.DEFAULT

    val rows = remember(treeOptions, filter, query, expandedBranches, expandedDetails, selectedNodeId) {
        historyTreeRows(
            options = treeOptions,
            filter = filter,
            query = query,
            expandedBranches = expandedBranches,
            expandedDetails = expandedDetails,
            selectedNodeId = selectedNodeId,
        )
    }
    val selectedNode = remember(rows, selectedNodeId) { findHistoryNode(rows, selectedNodeId) }
    val listState = remember(sessionId) { LazyListState() }
    var positioned by remember(sessionId) { mutableStateOf(false) }
    LaunchedEffect(rows, positioned, query) {
        if (positioned || query.isNotBlank() || rows.isEmpty()) return@LaunchedEffect
        listState.scrollToItem(historyTreeCurrentRowIndex(rows))
        positioned = true
    }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = {
                    NeumorphIconButton(
                        onClick = onBack,
                        icon = OrbisSymbols.ArrowBack,
                        contentDescription = L10n.tr("返回聊天"),
                        size = RemoteUi.IconButtonSize,
                    )
                },
                title = {
                    Column {
                        Text(L10n.tr("历史与分支"), fontWeight = FontWeight.SemiBold)
                        Text(
                            graph?.firstUserMessageTitle()
                                ?: sessionId?.let(state.sessions::get)?.name?.takeIf(String::isNotBlank)
                                ?: L10n.tr("当前会话"),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            HistorySearchField(
                query = query,
                onQueryChange = { value ->
                    // 搜索是另一种浏览方式：换查询就退出预览，别让面板停在看不见的节点上。
                    query = value
                    selectedNodeId = null
                },
                focusManager = focusManager,
                modifier = Modifier.padding(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box {
                    NeumorphTextButton(text = L10n.tr("显示：{0}", filter.title), onClick = { filterMenuOpen = true })
                    DropdownMenu(expanded = filterMenuOpen, onDismissRequest = { filterMenuOpen = false }) {
                        HistoryTreeFilter.entries.forEach { candidate ->
                            DropdownMenuItem(text = { Text(candidate.title) }, onClick = {
                                // `filter` 是从 `filterKey` 每次组合时推导出来的，只有 key 是状态。
                                filterKey = candidate.name
                                filterMenuOpen = false
                            })
                        }
                    }
                }
                Text(
                    if (query.isBlank()) {
                        L10n.tr("{0} 轮，{1} 个分支", rows.count { it is HistoryTurnRow }, rows.count { it is HistoryBranchRow })
                    } else {
                        L10n.tr("{0} 个匹配节点", rows.size)
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f),
                )
                NeumorphTextButton(
                    text = L10n.tr("当前位置"),
                    enabled = query.isBlank() && rows.isNotEmpty(),
                    onClick = {
                        expandedBranches = emptySet()
                        expandedDetails = emptySet()
                        selectedNodeId = null
                        filterKey = HistoryTreeFilter.DEFAULT.name
                    },
                )
            }
            if (olderUnread && query.isBlank()) {
                StatusWithInfo(L10n.tr("部分历史未加载"),
                    L10n.tr("更早的记录还没有读到：在聊天页往上翻，读到的部分会自动补进这张树"),
                    Modifier.padding(horizontal = RemoteUi.PagePadding))
            }
            if (rows.isEmpty()) {
                if (actionError == null) {
                    val treeLoading = treeOptions.isEmpty() && state.capabilities[runtimeId]?.commands?.find { it.name == HISTORY_TREE_COMMAND }?.argument?.optionCatalog?.count?.let { it > 0 } == true
                    if (treeLoading) {
                        ListLoadingSkeleton(rows = 3)
                    } else {
                        Text(
                            if (treeOptions.isEmpty()) L10n.tr("这个会话还没有可显示的分支记录") else L10n.tr("没有匹配的节点"),
                            modifier = Modifier.padding(RemoteUi.PagePadding),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(horizontal = RemoteUi.PagePadding, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(HistoryRowSpacing),
                ) {
                    items(rows, key = HistoryTreeRow::key) { row ->
                        when (row) {
                            is HistoryTurnRow -> HistoryTurnCard(
                                row = row,
                                onSelect = { node -> selectedNodeId = node.nodeId },
                                onToggleDetails = { key ->
                                    expandedDetails = if (key in expandedDetails) expandedDetails - key else expandedDetails + key
                                },
                                onCollapseBranch = { id -> expandedBranches = expandedBranches - id },
                            )

                            is HistoryBranchRow -> HistoryBranchCard(
                                row = row,
                                onExpand = { expandedBranches = expandedBranches + row.branchId },
                            )
                        }
                    }
                }
            }
            actionError?.let { message ->
                InlineFeedbackError(
                    message,
                    modifier = Modifier.padding(horizontal = RemoteUi.PagePadding, vertical = 4.dp).testTag("history-tree-error"),
                    actionLabel = if (rows.isEmpty() && onRetryTree != null) L10n.tr("重试") else null,
                    onAction = onRetryTree,
                )
            }
            val feedbackGeometry = LocalFeedbackGeometry.current
            DisposableEffect(feedbackGeometry, selectedNode == null) {
                if (selectedNode == null) feedbackGeometry.historyPreviewTop = null
                onDispose { feedbackGeometry.historyPreviewTop = null }
            }
            selectedNode?.let { node ->
                val showPreviewTools = when {
                    filter == HistoryTreeFilter.NO_TOOLS -> false
                    filter == HistoryTreeFilter.ALL || node.kind == HistoryNodeKind.Tool -> true
                    else -> AppChatPreferences.showToolOutput
                }
                Box(Modifier.fillMaxWidth().onGloballyPositioned { feedbackGeometry.historyPreviewTop = it.boundsInWindow().top }) {
                    HistoryPreviewPanel(
                        node = node,
                        preview = remember(graph, node.nodeId) { historyNodePreview(graph, node.nodeId) },
                        showToolOutput = showPreviewTools,
                        busy = busy,
                        pending = pendingNodeId != null,
                        isPendingNode = node.nodeId == pendingNodeId,
                        downloads = state.downloads,
                        downloadArtifact = downloadArtifact,
                        downloadFile = downloadFile,
                        runtimeId = runtimeId,
                        onExitPreview = { selectedNodeId = null },
                        onContinueFrom = { onContinueFrom(node) },
                        onEditAndRestart = { onEditAndRestart(node) },
                    )
                }
            }
        }
    }
}

@Composable
private fun HistorySearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    focusManager: FocusManager,
    modifier: Modifier = Modifier,
    placeholder: String = L10n.tr("搜索消息、分支或书签"),
) {
    OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        modifier = modifier.fillMaxWidth(),
        placeholder = { Text(placeholder, style = MaterialTheme.typography.bodyMedium) },
        leadingIcon = { Icon(OrbisSymbols.Search, contentDescription = null, modifier = Modifier.size(20.dp)) },
        trailingIcon = if (query.isEmpty()) {
            null
        } else {
            {
                NeumorphIconButton(
                    onClick = { onQueryChange("") },
                    icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("清除搜索"),
                    size = 28.dp,
                )
            }
        },
        singleLine = true,
        textStyle = MaterialTheme.typography.bodyMedium,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
        colors = neumorphFieldColors(),
        shape = RemoteUi.ControlShape,
    )
}

/** 一轮对话：用户消息、助手回复、以及收起来的工具与设置细节。 */
@Composable
private fun HistoryTurnCard(
    row: HistoryTurnRow,
    onSelect: (HistoryNode) -> Unit,
    onToggleDetails: (String) -> Unit,
    onCollapseBranch: (String) -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth().historyIndent(row.depth),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (row.showTurnIndex) {
                Text(
                    L10n.tr("第 {0} 轮", row.turnIndex),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (row.hasCurrent) {
                Text(L10n.tr("当前位置"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
            }
            Spacer(Modifier.weight(1f))
            row.collapseBranchId?.let { branchId ->
                NeumorphIconButton(
                    onClick = { onCollapseBranch(branchId) },
                    icon = Icons.Rounded.ExpandLess,
                    contentDescription = L10n.tr("收起这个分支"),
                    size = 30.dp,
                )
            }
        }
        row.user?.let { node -> HistoryNodeCard(node, selected = node.nodeId == row.selectedNodeId, onClick = { onSelect(node) }) }
        row.replies.forEach { node ->
            HistoryNodeCard(node, selected = node.nodeId == row.selectedNodeId, onClick = { onSelect(node) })
        }
        if (row.details.isNotEmpty()) {
            NeumorphSurface(
                onClick = { onToggleDetails(row.detailsKey) },
                shape = RemoteUi.ControlShape,
                shadowScale = 0.3f,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        if (row.detailsExpanded) Icons.Rounded.ExpandLess else OrbisSymbols.KeyboardArrowDown,
                        contentDescription = if (row.detailsExpanded) L10n.tr("收起细节") else L10n.tr("展开细节"),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        L10n.tr("{0} 项工具与设置", row.details.size),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            OrbisCollapse(expanded = row.detailsExpanded) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    row.details.forEach { node ->
                        NeumorphSurface(
                            onClick = { onSelect(node) },
                            shape = RemoteUi.ControlShape,
                            style = if (node.nodeId == row.selectedNodeId) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.25f,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)) {
                                Text(
                                    node.kind.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Text(
                                    node.title,
                                    style = MaterialTheme.typography.bodySmall,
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

/** 可点选的节点。选中态用凹陷表示「这一条正在预览」，与当前位置同一套材质语言。 */
@Composable
private fun HistoryNodeCard(node: HistoryNode, selected: Boolean, onClick: () -> Unit) {
    NeumorphSurface(
        onClick = onClick,
        shape = RemoteUi.ControlShape,
        style = if (selected || node.isCurrent) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.35f,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(horizontal = 12.dp, vertical = 8.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    node.kind.label,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (node.isOnActivePath) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (node.isCurrent) {
                    Text(L10n.tr("当前位置"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                }
                node.bookmark?.let {
                    Text(
                        L10n.tr("书签：{0}", it),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (selected) {
                    Text(L10n.tr("正在预览"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                }
            }
            Text(
                node.title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (node.isCurrent) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 折叠的其他分支：一行摘要 + "N 轮对话"，点开才展开。 */
@Composable
private fun HistoryBranchCard(row: HistoryBranchRow, onExpand: () -> Unit) {
    NeumorphSurface(
        onClick = onExpand,
        shape = RemoteUi.ControlShape,
        shadowScale = 0.4f,
        modifier = Modifier.fillMaxWidth().historyIndent(row.depth),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                OrbisSymbols.ChevronRight,
                contentDescription = L10n.tr("展开分支"),
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(18.dp),
            )
            Column(Modifier.weight(1f)) {
                Text(
                    row.summary,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    row.subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/**
 * 预览面板。它取代了「点一下就把节点 ID 塞进输入框」的老路子：
 * 点节点只改变手机上的显示，底部再给出唯一的正式动作。
 */
@Composable
private fun HistoryPreviewPanel(
    node: HistoryNode,
    preview: HistoryPreview,
    showToolOutput: Boolean,
    busy: Boolean,
    pending: Boolean,
    isPendingNode: Boolean,
    downloads: Map<String, ArtifactDownload>,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    runtimeId: String,
    onExitPreview: () -> Unit,
    onContinueFrom: () -> Unit,
    onEditAndRestart: () -> Unit,
) {
    NeumorphSurface(
        shape = RemoteUi.CardShape,
        shadowScale = 0.8f,
        modifier = Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
        contentInset = 16.dp,
    ) {
        Column(Modifier.fillMaxWidth().heightIn(max = 420.dp).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    L10n.tr("正在预览"),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.primary,
                )
                Text(
                    L10n.tr("不会改变电脑端会话"),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f),
                )
                NeumorphTextButton(text = L10n.tr("退出预览"), onClick = onExitPreview)
            }
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(node.kind.label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    node.bookmark?.let {
                        Text(L10n.tr("书签：{0}", it), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, maxLines = 1)
                    }
                }
                Text(node.title, style = MaterialTheme.typography.bodyMedium, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
            Column(
                Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                when {
                    preview.unavailable -> Text(
                        L10n.tr("本机还没有这个节点的对话缓存"),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    preview.messages.isEmpty() -> Text(
                        L10n.tr("这是一条还没有对话内容的记录。"),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )

                    else -> {
                        val presentation = remember(preview.messages, showToolOutput) {
                            buildConversationPresentation(preview.messages, showToolOutput = showToolOutput)
                        }
                        val items = remember(preview.messages, showToolOutput) {
                            buildChatListItems(presentation.messages, showToolOutput = showToolOutput)
                        }
                        if (items.isEmpty()) {
                            Text(
                                L10n.tr("该节点没有可预览的消息内容。"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        } else {
                            Text(
                                L10n.tr("附近的对话"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            items.forEach { item ->
                                androidx.compose.runtime.key(item.key) {
                                    when (item) {
                                        is ChatListItem.UserMessage -> UserMessageCard(
                                            runtimeId = runtimeId,
                                            message = item.message,
                                            downloads = downloads,
                                            downloadArtifact = downloadArtifact,
                                            downloadFile = downloadFile,
                                        )

                                        is ChatListItem.AssistantTurn -> AssistantTurnCard(
                                            cardId = item.key,
                                            runtimeId = runtimeId,
                                            messages = item.messages,
                                            copyMessages = item.copyMessages,
                                            turnTiming = null,
                                            nowMs = 0L,
                                            toolActivities = emptyMap(),
                                            toolResults = presentation.toolResults,
                                            downloads = downloads,
                                            downloadArtifact = downloadArtifact,
                                            downloadFile = downloadFile,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            HistoryPreviewActions(
                node = node,
                busy = busy,
                pending = pending,
                isPendingNode = isPendingNode,
                onContinueFrom = onContinueFrom,
                onEditAndRestart = onEditAndRestart,
            )
        }
    }
}

@Composable
private fun HistoryPreviewActions(
    node: HistoryNode,
    busy: Boolean,
    pending: Boolean,
    isPendingNode: Boolean,
    onContinueFrom: () -> Unit,
    onEditAndRestart: () -> Unit,
) {
    val hint = when {
        node.isCurrent -> L10n.tr("当前位置就是这条记录")
        busy -> L10n.tr("运行中：切换分支要等这一轮结束")
        else -> null
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        when (node.action) {
            HistoryNodeAction.EditAndRestart -> NeumorphTextButton(
                text = L10n.tr("编辑这条消息并重新开始"),
                icon = OrbisSymbols.Edit,
                filled = true,
                enabled = !busy && !pending,
                onClick = onEditAndRestart,
                modifier = Modifier.fillMaxWidth(),
            )

            HistoryNodeAction.ContinueFromHere -> NeumorphTextButton(
                text = L10n.tr("从这条回复后继续"),
                icon = OrbisSymbols.ArrowDownward,
                filled = true,
                enabled = !busy && !pending,
                onClick = onContinueFrom,
                modifier = Modifier.fillMaxWidth(),
            )

            null -> Text(
                hint ?: L10n.tr("这条记录只能预览"),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (node.action != null) {
            when {
                isPendingNode -> Text(L10n.tr("正在跳转…"), style = MaterialTheme.typography.labelSmall)
                busy -> StatusWithInfo(L10n.tr("运行中"), L10n.tr("运行中：切换分支要等这一轮结束"))
                node.isCurrent -> Text(L10n.tr("当前位置"), style = MaterialTheme.typography.labelSmall)
                else -> InlineInfoButton(L10n.tr(if (node.action == HistoryNodeAction.EditAndRestart)
                    "分支会移到这条消息之前，原文回到输入框" else "分支会停在这条回复之后，接着往下聊"), L10n.tr("历史与分支"))
            }
        }
    }
}

internal data class HistoryPreview(
    val messages: List<ChatMessage>,
    val unavailable: Boolean,
)

/** 预览 = 从根到这条记录的尾部若干条消息。它只读本机缓存，不发任何请求。 */
internal fun historyNodePreview(graph: SessionGraph?, nodeId: String): HistoryPreview {
    if (graph == null || !graph.entries.containsKey(nodeId)) return HistoryPreview(emptyList(), unavailable = true)
    val messages = projectSessionGraph(graph.copy(cursor = SessionBranchCursor(nodeId)))
        .messages
        .takeLast(PREVIEW_MESSAGE_LIMIT)
    return HistoryPreview(messages, unavailable = false)
}

private fun findHistoryNode(rows: List<HistoryTreeRow>, nodeId: String?): HistoryNode? {
    if (nodeId == null) return null
    for (row in rows) {
        if (row !is HistoryTurnRow) continue
        row.user?.takeIf { it.nodeId == nodeId }?.let { return it }
        row.replies.firstOrNull { it.nodeId == nodeId }?.let { return it }
        row.details.firstOrNull { it.nodeId == nodeId }?.let { return it }
    }
    return null
}

/** 只有分支点才加深缩进：连续对话保持同一缩进，层级才不会被链长吃掉。 */
private fun Modifier.historyIndent(depth: Int): Modifier = if (depth <= 0) {
    this
} else {
    padding(start = HistoryIndentStep * depth).drawBehind {
        drawLine(
            color = HistoryBranchRule,
            start = Offset(4.dp.toPx(), 0f),
            end = Offset(4.dp.toPx(), size.height),
            strokeWidth = 2.dp.toPx(),
        )
    }
}

/** Linear history uses the same local visual card keys as the transcript, not a synthetic /tree. */
internal data class TranscriptHit(val key: String, val text: String, val user: Boolean)

internal fun transcriptHits(items: List<ChatListItem>, query: String): List<TranscriptHit> {
    val needle = query.trim()
    return items.asReversed().mapNotNull { item ->
        val messages = when (item) {
            is ChatListItem.UserMessage -> listOf(item.message)
            is ChatListItem.AssistantTurn -> item.copyMessages
        }
        val body = messages.flatMap { message ->
            message.content.mapNotNull { it.replyCopyText() ?: it.artifact?.fileName ?: it.toolName }
        }.joinToString("\n")
        if (body.isBlank()) return@mapNotNull null
        val match = body.indexOf(needle, ignoreCase = true)
        if (match < 0) return@mapNotNull null
        val start = (match - 32).coerceAtLeast(0)
        val excerpt = compactActivitySummary(body.substring(start, minOf(body.length, start + 320)), 160)
        TranscriptHit(item.key, if (start == 0) excerpt else "…$excerpt", item is ChatListItem.UserMessage)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TranscriptHistoryPage(
    projection: ChatPresentationProjection?,
    onBack: () -> Unit,
    onLocate: (String) -> Unit,
    paging: @Composable () -> Unit,
) {
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(Unit) { focusManager.clearFocus(); keyboard?.hide() }
    var query by rememberSaveable { mutableStateOf("") }
    val results by produceState<List<TranscriptHit>?>(null, projection, query, AppLocalization.language) {
        val text = query
        value = withContext(Dispatchers.Default) { transcriptHits(projection?.items.orEmpty(), text) }
    }
    val listState = remember(query) { LazyListState() }
    Scaffold(topBar = {
        TopAppBar(
            navigationIcon = {
                NeumorphIconButton(onClick = onBack, icon = OrbisSymbols.ArrowBack,
                    contentDescription = L10n.tr("返回聊天"), size = RemoteUi.IconButtonSize)
            },
            title = { Text(L10n.tr("会话历史"), fontWeight = FontWeight.SemiBold) },
        )
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding().padding(horizontal = RemoteUi.PagePadding)) {
            HistorySearchField(query, { query = it }, focusManager, Modifier.padding(vertical = 8.dp)
                .testTag("transcript-search"), placeholder = L10n.tr("搜索消息"))
            LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("transcript-results"),
                contentPadding = PaddingValues(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(HistoryRowSpacing)) {
                if (results.isNullOrEmpty()) item {
                    Text(if (results == null) L10n.tr("读取中…") else L10n.tr("没有匹配的消息"))
                }
                items(results.orEmpty(), key = TranscriptHit::key) { hit ->
                    NeumorphSurface(onClick = { onLocate(hit.key) }, shape = RemoteUi.ControlShape,
                        modifier = Modifier.fillMaxWidth().testTag("transcript-hit-${hit.key}")) {
                        Text(hit.text, modifier = Modifier.fillMaxWidth().padding(14.dp), maxLines = 3,
                            overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium,
                            color = if (hit.user) LocalOrbisPalette.current.accent else LocalOrbisPalette.current.ink)
                    }
                }
                item { paging() }
            }
        }
    }
}
