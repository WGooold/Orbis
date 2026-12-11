package com.orbising.orbis

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.MaterialTheme
import com.orbising.orbis.OrbisBottomSheet as ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.dp

/** Paths belong to the computer, so Android's local File.separator must never be used. */
internal fun remoteBrowsePath(parent: String?, name: String): String = when {
    parent.isNullOrBlank() -> name // The root listing contains complete drive/root paths.
    parent.endsWith('/') || parent.endsWith('\\') -> parent + name
    parent.startsWith('/') || ('/' in parent && '\\' !in parent) -> "$parent/$name"
    else -> "$parent\\$name"
}

/** FILE-BROWSER-01: path entry and navigation are shared by session-folder and file-download pickers. */
@Composable
internal fun RemoteDirectoryBrowser(
    browse: SessionBrowseState?,
    connected: Boolean,
    onBrowse: (String?) -> Unit,
    onBrowseInto: (String) -> Unit,
    onBrowseUp: () -> Unit,
    modifier: Modifier = Modifier,
    showFiles: Boolean = false,
    selectedFiles: Set<String> = emptySet(),
    selectedDirectories: Set<String> = emptySet(),
    onSelectFile: (String) -> Unit = {},
    onSelectDirectory: ((String) -> Unit)? = null,
) {
    val loading = browse?.isLoading == true
    val enabled = connected && !loading
    val entries = browse?.entries.orEmpty().filter { showFiles || it.isDir }
    var pathInput by rememberSaveable(browse?.path) { mutableStateOf(browse?.path.orEmpty()) }
    val focusManager = LocalFocusManager.current
    val jumpToPath = {
        val path = pathInput.trim()
        if (path.isNotEmpty() && enabled) {
            focusManager.clearFocus()
            onBrowse(path)
        }
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        // FILE-BROWSER-01: one row for where the browser is and where to go next. The field shows the current
        // folder (empty at the root); its button refreshes it, or opens the typed path once the text differs.
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            NeumorphTextField(
                value = pathInput,
                onValueChange = { pathInput = it },
                modifier = Modifier.weight(1f).testTag("remote-directory-path"),
                placeholder = { Text(if (browse?.path.isNullOrBlank()) L10n.tr("电脑根目录") else L10n.tr("电脑路径")) },
                textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                keyboardActions = KeyboardActions(onGo = { jumpToPath() }),
            )
            // Spinner and actions share one fixed slot so the field never reflows while loading.
            Box(Modifier.size(RemoteUi.IconButtonSize + 8.dp), contentAlignment = Alignment.Center) {
                when {
                    loading -> CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                    pathInput.trim() != browse?.path.orEmpty() -> NeumorphIconButton(
                        onClick = jumpToPath, icon = OrbisSymbols.Search, contentDescription = L10n.tr("跳转"),
                        enabled = enabled && pathInput.isNotBlank(), modifier = Modifier.testTag("remote-directory-jump"),
                    )
                    else -> NeumorphIconButton(
                        onClick = { onBrowse(browse?.path) }, icon = OrbisSymbols.Refresh,
                        contentDescription = L10n.tr("刷新目录"), enabled = connected,
                    )
                }
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        // In-sheet navigation stays inside the browser: a committing control would run the sheet's
        // exit without its owner closing it, leaving an invisible window that eats every touch.
        if (!browse?.path.isNullOrBlank()) {
            NeumorphTextButton(L10n.tr("上一级"), onClick = onBrowseUp, enabled = enabled, dismissOnClick = false,
                icon = OrbisSymbols.ArrowUpward, modifier = Modifier.fillMaxWidth())
        }
        if (browse?.error != null) {
            Text(browse.error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            NeumorphTextButton(L10n.tr("重新读取"), onClick = { onBrowse(browse.path) }, enabled = enabled, dismissOnClick = false)
        } else if (connected && !loading && browse != null && entries.isEmpty()) {
            Text(if (showFiles) L10n.tr("此目录没有可浏览的文件或子目录") else L10n.tr("此目录没有子目录"),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        // The 8dp content padding only keeps the soft shadows; the list bleeds by the same amount,
        // so its rows line up with the「上一级」button and the action below.
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = 320.dp).bleedHorizontally(8.dp),
            contentPadding = PaddingValues(8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(entries, key = SessionBrowseEntry::name) { entry ->
                val selected = if (entry.isDir) entry.name in selectedDirectories else entry.name in selectedFiles
                NeumorphSurface(
                    onClick = { if (entry.isDir) onBrowseInto(entry.name) else onSelectFile(entry.name) },
                    enabled = enabled && browse?.error == null,
                    modifier = Modifier.fillMaxWidth().semantics { this.selected = selected },
                    shape = RemoteUi.ControlShape,
                    style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                    shadowScale = 0.45f,
                    contentInset = 12.dp,
                ) {
                    Row(Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(if (entry.isDir) OrbisSymbols.Folder else OrbisSymbols.Description,
                            contentDescription = if (entry.isDir) L10n.tr("目录") else L10n.tr("文件"),
                            tint = if (entry.hasSessions || selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(20.dp))
                        if (entry.isDir) Text(entry.name, style = MaterialTheme.typography.bodyMedium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        else FileNameText(entry.name, Modifier.weight(1f))
                        if (entry.isDir && entry.hasSessions) {
                            Text(L10n.tr("有历史"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                        }
                        if (entry.isDir && onSelectDirectory != null) {
                            // CHAT-PATH-02: reference a folder without changing the row's tap-to-enter behavior.
                            NeumorphIconButton(
                                onClick = { onSelectDirectory?.invoke(entry.name) },
                                icon = if (selected) OrbisSymbols.CheckCircle else OrbisSymbols.Add,
                                contentDescription = L10n.tr("引用目录 {0}", entry.name),
                                modifier = Modifier.testTag("remote-directory-reference-${entry.name}")
                                    .semantics { this.selected = selected },
                                compact = true,
                            )
                        }
                        if (entry.isDir || showFiles) {
                            Icon(
                                if (entry.isDir) OrbisSymbols.ChevronRight else OrbisSymbols.CheckCircle,
                                contentDescription = null,
                                modifier = Modifier.size(20.dp).alpha(if (entry.isDir || selected) 1f else 0f),
                                tint = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DownloadFileSheet(
    state: RemoteState,
    onDismiss: () -> Unit,
    onBrowse: (String?) -> Unit,
    onBrowseInto: (String) -> Unit,
    onBrowseUp: () -> Unit,
    onDownload: (String) -> Unit,
    onOpen: () -> Unit = { onBrowse(null) },
    onSelectPath: ((String) -> Unit)? = null,
    initialSelectedPaths: List<String> = emptyList(),
    onSelectPaths: ((List<String>) -> Unit)? = null,
    directoriesOnly: Boolean = false,
) {
    val palette = LocalOrbisPalette.current
    val browse = state.sessionBrowse?.takeIf { it.forDownload }
    val connected = state.connection == RelayConnection.ONLINE && state.e2eReady
    val isMultiDirPicker = directoriesOnly && onSelectPaths != null
    val isPickerMode = onSelectPath != null || onSelectPaths != null
    var selectedFiles by remember(browse?.path) { mutableStateOf(emptySet<String>()) }
    var selectedDirectory by remember(browse?.path) { mutableStateOf<String?>(null) }
    var pickedDirs by rememberSaveable {
        mutableStateOf(initialSelectedPaths.map { it.trim() }.filter { it.isNotEmpty() }.distinct())
    }
    var hasToggledDirs by rememberSaveable { mutableStateOf(false) }

    val selected = browse?.entries.orEmpty().filter { !it.isDir && it.name in selectedFiles }
    val selectedFolder = browse?.entries?.firstOrNull { it.isDir && it.name == selectedDirectory }
    val selectedName = if (directoriesOnly) selectedFolder?.name else (selectedFolder?.name ?: selected.singleOrNull()?.name)
    val selectedPath = selectedName?.let { remoteBrowsePath(browse?.path, it) }
    val currentDirPath = browse?.path?.trim()?.takeIf { it.isNotEmpty() }
    val effectiveDirPath = selectedPath ?: currentDirPath

    val selectedDirNamesInCurrent = if (isMultiDirPicker) {
        browse?.entries.orEmpty()
            .filter { it.isDir && remoteBrowsePath(browse?.path, it.name) in pickedDirs }
            .mapTo(LinkedHashSet()) { it.name }
    } else {
        setOfNotNull(selectedFolder?.name)
    }

    val togglePickedPath = { rawPath: String ->
        val trimmed = rawPath.trim()
        if (trimmed.isNotEmpty()) {
            hasToggledDirs = true
            pickedDirs = if (trimmed in pickedDirs) {
                pickedDirs - trimmed
            } else if (pickedDirs.size < 16) {
                pickedDirs + trimmed
            } else {
                pickedDirs
            }
        }
    }

    // FILE-BROWSER-02: the opening (or reconnection), not a changed saved path, triggers a read.
    LaunchedEffect(connected, state.hostId) {
        if (connected) onOpen()
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surface, tonalElevation = 0.dp,
        shape = MaterialTheme.shapes.extraLarge,
        dragHandle = {
            NeumorphSurface(Modifier.padding(vertical = 16.dp).size(36.dp, 5.dp),
                shape = CircleShape, style = NeumorphStyle.Pressed, shadowScale = 0.25f) {}
        },
    ) {
        val confirmDownload = sheetCloseAction {
            if (isMultiDirPicker && onSelectPaths != null) {
                val finalDirs = if (!hasToggledDirs && currentDirPath != null && currentDirPath !in pickedDirs) {
                    if (pickedDirs.size < 16) pickedDirs + currentDirPath else pickedDirs
                } else {
                    pickedDirs
                }
                onSelectPaths(finalDirs)
                onDismiss()
            } else if (directoriesOnly && onSelectPath != null) {
                effectiveDirPath?.let(onSelectPath)
                if (effectiveDirPath != null) onDismiss()
            } else if (onSelectPath != null) {
                selectedPath?.let(onSelectPath)
                if (selectedPath != null) onDismiss()
            } else if (selected.isNotEmpty()) {
                selected.forEach { onDownload(remoteBrowsePath(browse?.path, it.name)) }
                onDismiss()
            }
        }
        val toggleFile = { name: String ->
            selectedDirectory = null
            selectedFiles = when {
                name in selectedFiles -> selectedFiles - name
                onSelectPath != null -> setOf(name)
                else -> selectedFiles + name
            }
        }
        val toggleDirectory = { name: String ->
            if (isMultiDirPicker) {
                togglePickedPath(remoteBrowsePath(browse?.path, name))
            } else {
                selectedFiles = emptySet()
                selectedDirectory = if (selectedDirectory == name) null else name
            }
        }
        val canCommitSelection = when {
            isMultiDirPicker -> hasToggledDirs || pickedDirs.isNotEmpty() || currentDirPath != null
            directoriesOnly -> effectiveDirPath != null
            onSelectPath != null -> selectedPath != null
            else -> selected.isNotEmpty()
        }
        BoxWithConstraints(Modifier.fillMaxWidth().weight(1f, fill = false)) {
            // A compact window cannot fit browser chrome plus a fixed footer. Keep them in one
            // scroll range and retain the browser's bounded lazy list within it.
            val scrollAll = maxHeight < 400.dp * LocalDensity.current.fontScale
            Column(Modifier.fillMaxWidth().then(if (scrollAll) Modifier.verticalScroll(rememberScrollState()) else Modifier)
                .padding(horizontal = RemoteUi.PagePadding).padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    when {
                        isMultiDirPicker -> L10n.tr("选择负责目录")
                        directoriesOnly -> L10n.tr("浏览电脑目录")
                        onSelectPath != null -> L10n.tr("选择电脑上的文件或目录")
                        else -> L10n.tr("选择电脑上的文件")
                    },
                    style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                )
                if (isMultiDirPicker) {
                    if (currentDirPath != null) {
                        val curChosen = currentDirPath in pickedDirs
                        val curBase = botPathBasename(currentDirPath)
                        NeumorphSurface(
                            onClick = { togglePickedPath(currentDirPath) },
                            enabled = connected && browse?.isLoading == false && browse.error == null,
                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).testTag("browser-toggle-current-dir"),
                            shape = RoundedCornerShape(14.dp),
                            style = if (curChosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.34f,
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    if (curChosen) OrbisSymbols.CheckCircle else OrbisSymbols.Add,
                                    contentDescription = null,
                                    tint = if (curChosen) palette.accent else palette.muted,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    if (curChosen) L10n.tr("已选当前目录") else L10n.tr("选定当前目录"),
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (curChosen) palette.accent else palette.ink,
                                )
                                Text(
                                    curBase,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = palette.muted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                    if (pickedDirs.isNotEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            pickedDirs.forEachIndexed { idx, dir ->
                                val base = botPathBasename(dir)
                                NeumorphSurface(
                                    onClick = { togglePickedPath(dir) },
                                    modifier = Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("browser-picked-dir-$idx"),
                                    shape = RoundedCornerShape(14.dp),
                                    shadowScale = 0.32f,
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Icon(OrbisSymbols.FolderFill, contentDescription = null, tint = palette.accent, modifier = Modifier.size(15.dp))
                                        Text(base, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = palette.accent, maxLines = 1)
                                        Icon(OrbisSymbols.Close, contentDescription = L10n.tr("移除目录 {0}", base), tint = palette.muted, modifier = Modifier.size(15.dp))
                                    }
                                }
                            }
                        }
                    }
                }
                RemoteDirectoryBrowser(
                    browse, connected, onBrowse, onBrowseInto, onBrowseUp,
                    modifier = Modifier.fillMaxWidth().then(if (scrollAll) Modifier.heightIn(max = 320.dp) else Modifier.weight(1f, fill = false)),
                    showFiles = !directoriesOnly, selectedFiles = selectedFiles, selectedDirectories = selectedDirNamesInCurrent,
                    onSelectFile = toggleFile, onSelectDirectory = toggleDirectory.takeIf { isPickerMode },
                )
                if (!isMultiDirPicker) {
                    FileNameText((selectedName ?: if (directoriesOnly) currentDirPath else null).orEmpty(), Modifier.fillMaxWidth().height(24.dp),
                        style = MaterialTheme.typography.labelSmall)
                }
                NeumorphActionButton(
                    text = when {
                        isMultiDirPicker -> {
                            if (!hasToggledDirs && currentDirPath != null && currentDirPath !in pickedDirs) {
                                L10n.tr("添加当前目录")
                            } else if (pickedDirs.isEmpty()) {
                                L10n.tr("确认清空目录")
                            } else {
                                L10n.tr("确认负责目录（{0}）", pickedDirs.size)
                            }
                        }
                        directoriesOnly -> if (selectedPath != null) L10n.tr("添加所选目录") else L10n.tr("添加当前目录")
                        onSelectPath != null -> L10n.tr("引用到输入框")
                        selected.size <= 1 -> L10n.tr("下载到手机")
                        else -> L10n.tr("下载所选 {0} 个文件", selected.size)
                    },
                    icon = if (isPickerMode) OrbisSymbols.Check else OrbisSymbols.Download,
                    modifier = Modifier.fillMaxWidth().testTag("download-browser-confirm"),
                    enabled = connected && browse?.isLoading == false && browse.error == null && canCommitSelection,
                    onClick = confirmDownload,
                )
            }
        }
    }
}

/** Lets a list draw [amount] past both side edges, so content padding kept for shadows does not indent its rows. */
private fun Modifier.bleedHorizontally(amount: androidx.compose.ui.unit.Dp): Modifier = layout { measurable, constraints ->
    val extra = amount.roundToPx()
    val wide = constraints.copy(
        minWidth = constraints.minWidth + extra * 2,
        maxWidth = if (constraints.hasBoundedWidth) constraints.maxWidth + extra * 2 else constraints.maxWidth,
    )
    val placeable = measurable.measure(wide)
    layout((placeable.width - extra * 2).coerceAtLeast(0), placeable.height) { placeable.place(-extra, 0) }
}
