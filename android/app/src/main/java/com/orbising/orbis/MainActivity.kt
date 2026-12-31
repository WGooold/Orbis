package com.orbising.orbis

import androidx.compose.material3.TextButton

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.core.view.ViewCompat
import androidx.activity.viewModels
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.togetherWith
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.Image
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key as keyEventKey
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type as keyEventType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.LinkOff
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.Psychology
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Send
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import com.orbising.orbis.NeumorphDialog as AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.CircularProgressIndicator
import com.orbising.orbis.NeumorphMenu as DropdownMenu
import com.orbising.orbis.NeumorphMenuItem as DropdownMenuItem
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DrawerState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshState
import androidx.compose.material3.pulltorefresh.pullToRefresh
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import com.orbising.orbis.OrbisBottomSheet as ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.ModalNavigationDrawer
import com.orbising.orbis.NeumorphTextField as OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.Text
import com.orbising.orbis.RemoteTopAppBar as TopAppBar
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.CompositionLocalProvider
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.runtime.key
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.Modifier
import androidx.compose.ui.zIndex
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.widthIn
import kotlin.math.max
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.JsonArray

class MainActivity : ComponentActivity() {
    private val externalImports: ExternalImportViewModel by viewModels()
    private var openBotRequestToken by mutableIntStateOf(0)
    private var openBotWorkbench by mutableStateOf(false)
    private var openDesktopRequestToken by mutableIntStateOf(0)
    private var openDesktopHostId by mutableStateOf<String?>(null)
    private var openDesktopRemoteView by mutableStateOf(false)
    private var debugAutoPairQrRaw by mutableStateOf<String?>(null)

    private fun consumeBotNotificationIntent(intent: Intent?) {
        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            val debugB64 = intent?.getStringExtra("ORBIS_DEBUG_AUTOPAIR_QR_B64")
                ?.trim()
                ?.takeIf { it.isNotEmpty() }
            if (debugB64 != null) {
                intent.removeExtra("ORBIS_DEBUG_AUTOPAIR_QR_B64")
                runCatching {
                    String(android.util.Base64.decode(debugB64, android.util.Base64.DEFAULT), Charsets.UTF_8).trim()
                }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { raw ->
                    debugAutoPairQrRaw = raw
                }
            }
        }
        if (intent?.getBooleanExtra(InteractionNotifier.EXTRA_OPEN_BOT, false) == true) {
            openBotWorkbench = intent.getBooleanExtra(InteractionNotifier.EXTRA_OPEN_WORKBENCH, false)
            intent.removeExtra(InteractionNotifier.EXTRA_OPEN_WORKBENCH)
            intent.removeExtra(InteractionNotifier.EXTRA_OPEN_BOT)
            openBotRequestToken++
        }
        val targetHostId = intent?.getStringExtra(InteractionNotifier.EXTRA_OPEN_HOST_ID)
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        if (targetHostId != null) {
            openDesktopHostId = targetHostId
            openDesktopRemoteView = intent.getBooleanExtra(InteractionNotifier.EXTRA_OPEN_REMOTE_DESKTOP, false)
            intent.removeExtra(InteractionNotifier.EXTRA_OPEN_HOST_ID)
            intent.removeExtra(InteractionNotifier.EXTRA_OPEN_REMOTE_DESKTOP)
            openDesktopRequestToken++
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        consumeBotNotificationIntent(intent)
        externalImports.receive(intent)
    }

    override fun onResume() {
        super.onResume()
        AppLocalization.refreshSystemLanguage()
        AppUpdateController.onHostResume(this)
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        AppLocalization.refreshSystemLanguage()
        // Manifest `configChanges` suppresses Activity recreation across programmatic orientation flips
        // (`SENSOR_LANDSCAPE <-> UNSPECIFIED`). Force an immediate + next-frame layout & insets pass so
        // HyperOS / OEM Android 14+ ViewRootImpl never leaves ComposeView clamped to pre-rotation bounds.
        window?.decorView?.let { decor ->
            decor.requestLayout()
            ViewCompat.requestApplyInsets(decor)
            decor.post {
                decor.requestLayout()
                ViewCompat.requestApplyInsets(decor)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AppLocalization.configure(this)
        AppAppearance.configure(this)
        AppCloudStyle.configure(this)
        AppChatPreferences.configure(this)
        OrbisAppModeState.ensureLoaded(this)
        AppUpdateController.configure(this)
        AppUpdateController.checkAutoIfNeeded(this)
        if (savedInstanceState == null) {
            consumeBotNotificationIntent(intent)
            externalImports.receive(intent)
            Thread { purgeRetiredVoiceCleanupCredentials(applicationContext) }.start()
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        setContent {
            OrbisTheme(manageWindow = false) {
                val model: RemoteViewModel = viewModel()
                val state by model.state.collectAsStateWithLifecycle()
                val homeUi by model.homeUi.collectAsStateWithLifecycle()
                val imports by externalImports.ui.collectAsStateWithLifecycle()
                val hosts = homeUi.hosts
                val pairingError by model.pairingError.collectAsStateWithLifecycle()
                val pairingInProgress by model.pairingInProgress.collectAsStateWithLifecycle()
                val pendingDebugQr = debugAutoPairQrRaw
                androidx.compose.runtime.LaunchedEffect(pendingDebugQr) {
                    val raw = pendingDebugQr ?: return@LaunchedEffect
                    debugAutoPairQrRaw = null
                    val parsed = parsePairingQrV2(raw)
                    if (parsed != null) {
                        model.pair(parsed.relayUrl, parsed.code, qrRaw = raw)
                    }
                }
                val feedbackGeometry = remember { FeedbackGeometry() }
                var pendingToolExport by remember { mutableStateOf<ToolDetailView?>(null) }
                val toolExport = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) { uri ->
                    val detail = pendingToolExport
                    pendingToolExport = null
                    if (uri != null && detail != null) model.exportToolDetail(uri, detail)
                }
                CompositionLocalProvider(
                    androidx.compose.ui.platform.LocalLayoutDirection provides androidx.compose.ui.unit.LayoutDirection.Ltr,
                    LocalFeedbackGeometry provides feedbackGeometry,
                    LocalToolDetailAction provides { runtime, summary, part -> model.openToolDetail(runtime, summary, part) },
                    LocalToolContentAvailable provides (state.connection == RelayConnection.ONLINE),
                    LocalExpandFoldedProcessAction provides { runtime, span -> model.expandFoldedProcessSpan(runtime, span) },
                    LocalFoldedProcessExpansionState provides FoldedProcessExpansionUiState(
                        expanding = state.conversations.mapValues { it.value.expandingProcessAnchors },
                        errors = state.conversations.mapValues { it.value.processExpandErrors },
                    ),
                ) {
                    Box(Modifier.fillMaxSize().orbisCeramicGrainOverlay(LocalOrbisDarkTheme.current)) {
                        RemoteApp(state, hosts, pairingError, pairingInProgress, model, homeUi,
                            importCount = imports.batches.size, onOpenImports = externalImports::show,
                            openBotRequestToken = openBotRequestToken, openBotWorkbench = openBotWorkbench,
                            openDesktopRequestToken = openDesktopRequestToken,
                            openDesktopHostId = openDesktopHostId,
                            openDesktopRemoteView = openDesktopRemoteView)
                        if (imports.open) ExternalImportSheet(imports, externalImports, model)
                        state.changeViewer?.let { viewer ->
                            state.turnChanges[viewer.runtimeId]?.manifests?.get(viewer.summary.versionKey)?.let { manifest ->
                                key(viewer.runtimeId, viewer.summary.versionKey) { FileChangeViewerSheet(viewer, manifest,
                                    onClose = { model.closeChangeViewer() }, onSelectFile = { model.selectChangeFile(it) },
                                    onReadDetail = { model.readChangeDetail() }, onReadManifest = { model.readChangeManifest(viewer.runtimeId, viewer.summary) },
                                    onPosition = { file, index, offset -> model.rememberChangePosition(file, index, offset) }) }
                            }
                        }
                        LaunchedEffect(AppChatPreferences.showToolOutput, state.toolDetail?.viewerId) {
                            if (!AppChatPreferences.showToolOutput && state.toolDetail != null) model.closeToolDetail()
                        }
                        LaunchedEffect(AppChatPreferences.showPromptSuggestions, state.hostId, state.e2eReady) {
                            state.hostId?.let(model::connectionFor)
                                ?.syncPromptSuggestionsPreference(AppChatPreferences.showPromptSuggestions)
                        }
                        if (AppChatPreferences.showToolOutput) {
                            state.toolDetail?.let { detail -> ToolDetailDialog(detail, model) {
                                pendingToolExport = detail
                                model.closeToolDetail()
                                toolExport.launch("tool-${detail.part}.txt")
                            } }
                        }
                        AppUpdateOverlays(suppressPrompt = pairingInProgress)
                    }
                }
            }
        }
    }
}

internal data class FoldedProcessExpansionUiState(
    val expanding: Map<String, Set<String>> = emptyMap(),
    val errors: Map<String, Map<String, String>> = emptyMap(),
)

internal val LocalToolDetailAction = staticCompositionLocalOf<(String, ToolSummary, String) -> Unit> { { _, _, _ -> } }
internal val LocalToolContentAvailable = staticCompositionLocalOf { false }
internal val LocalExpandFoldedProcessAction = staticCompositionLocalOf<(String, SessionFoldedProcessSpan) -> Unit> { { _, _ -> } }
internal val LocalFoldedProcessExpansionState = staticCompositionLocalOf { FoldedProcessExpansionUiState() }

@Composable
internal fun ToolDetailDialog(detail: ToolDetailView, model: RemoteViewModel, onExport: () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle, detail.viewerId) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) model.closeAllToolDetails() }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(detail.viewerId, detail.follow, detail.requestId, detail.offset, detail.error) {
        if (detail.follow && detail.requestId == null && detail.error == null && (!detail.contentFinal || detail.nextCursor != null)) {
            delay(if (detail.nextCursor == null) 750 else 50)
            model.readToolDetail()
        }
    }
    ToolDetailSheet(
        detail = detail,
        onClose = { model.closeToolDetail() },
        onReadNext = { model.readToolDetail() },
        onRetry = { if (detail.nextCursor != null) model.readToolDetail() else model.changeToolPart(detail.part) },
        onClear = { model.readToolDetail(clear = true) },
        onFollow = { if (it) model.readToolDetail(follow = true) else model.stopToolFollow() },
        onExport = onExport,
        onSelectPart = { model.changeToolPart(it) },
    )
}

@Composable
internal fun RemoteApp(
    state: RemoteState,
    hosts: List<HostSnapshot>,
    pairingError: String?,
    pairingInProgress: Boolean,
    model: RemoteViewModel,
    homeUi: HomeUiSnapshot? = null,
    importCount: Int = 0,
    onOpenImports: () -> Unit = {},
    openBotRequestToken: Int = 0,
    openBotWorkbench: Boolean = false,
    openDesktopRequestToken: Int = 0,
    openDesktopHostId: String? = null,
    openDesktopRemoteView: Boolean = false,
) {
    val appContext = androidx.compose.ui.platform.LocalContext.current
    remember(appContext) { OrbisAppModeState.ensureLoaded(appContext) }
    val effectiveBotMode = state.prefersBotHome(OrbisAppModeState.current)
    val botTabAvailable = effectiveBotMode
    val actionHaptic = rememberActionHaptic()
    val modelLifecycle = LocalLifecycleOwner.current
    val lifecycleHostActivity = remember(appContext) { appContext.findHostActivity() }
    DisposableEffect(model, modelLifecycle, lifecycleHostActivity) {
        model.setFeedbackVisible(modelLifecycle.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_START) model.setFeedbackVisible(true)
            if (event == Lifecycle.Event.ON_STOP && lifecycleHostActivity?.isChangingConfigurations != true) {
                model.setFeedbackVisible(false, backgroundGraceMs = BACKGROUND_CONNECTION_GRACE_MS)
            }
        }
        modelLifecycle.lifecycle.addObserver(observer)
        onDispose {
            modelLifecycle.lifecycle.removeObserver(observer)
            if (lifecycleHostActivity?.isChangingConfigurations != true) {
                model.setFeedbackVisible(false)
            }
        }
    }
    LaunchedEffect(model, modelLifecycle) {
        modelLifecycle.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            model.reconcileModels()
            while (isActive) {
                delay(15_000)
                model.reconcileModels()
            }
        }
    }
    // The two eagerly combined flows initially publish empty values. The ViewModel
    // already loaded its pairing inventory synchronously, before first composition.
    val appearsPaired = model.hasActiveRelayPairing() || hosts.isNotEmpty() || state.deviceId != null ||
        state.connection != RelayConnection.OFFLINE
    // 添加电脑：已经配对过也能再扫一台；取消只是回主界面，不动已有连接。
    var addingHost by rememberSaveable { mutableStateOf(false) }
    var allDownloadsOpen by rememberSaveable { mutableStateOf(false) }
    var resourcesOpen by rememberSaveable { mutableStateOf(false) }
    var remoteDesktopOpen by rememberSaveable { mutableStateOf(false) }
    var remoteDesktopSuspendedToChat by rememberSaveable { mutableStateOf(false) }
    var remoteDesktopImmersive by rememberSaveable { mutableStateOf(true) }
    var remoteDesktopMiniWindowOpen by rememberSaveable { mutableStateOf(false) }
    var remoteDesktopMiniWindowSuspended by rememberSaveable { mutableStateOf(false) }
    var sessionsOverlayOpen by rememberSaveable { mutableStateOf(false) }
    var providersOverlayOpen by rememberSaveable { mutableStateOf(false) }
    var settingsOverlayOpen by rememberSaveable { mutableStateOf(false) }
    var homeTab by rememberSaveable { mutableStateOf(if (effectiveBotMode) HomeTab.Bot else HomeTab.Chat) }
    LaunchedEffect(remoteDesktopOpen) {
        if (!remoteDesktopOpen) {
            if (remoteDesktopSuspendedToChat) remoteDesktopSuspendedToChat = false
            if (remoteDesktopMiniWindowOpen) remoteDesktopMiniWindowOpen = false
            if (remoteDesktopMiniWindowSuspended) remoteDesktopMiniWindowSuspended = false
            if (!remoteDesktopImmersive) remoteDesktopImmersive = true
        }
    }
    val activeRemoteDesktopMiniWindow = remoteDesktopOpen && !remoteDesktopSuspendedToChat && remoteDesktopImmersive && remoteDesktopMiniWindowOpen
    val permanentDirectory = !activeRemoteDesktopMiniWindow &&
        androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp >= 600
    // The inline draft owns visibility separately from an optional directory shortcut preset.
    var newSessionOpen by rememberSaveable { mutableStateOf(false) }
    var newSessionCwd by rememberSaveable { mutableStateOf<String?>(null) }
    var launchIntro by remember(state.hostId) { mutableStateOf<LaunchState?>(null) }
    var newSessionHostId by rememberSaveable { mutableStateOf<String?>(null) }
    var draftOrigin by remember { mutableStateOf<androidx.compose.ui.geometry.Rect?>(null) }
    var firstDraftSend by remember { mutableStateOf<FirstDraftSend?>(null) }
    val sessionDrafts = rememberSaveable(saver = SessionDraftStore.Saver) { SessionDraftStore() }
    fun closeSessionDraft() {
        val draft = sessionDrafts.draft(state.hostId)
        newSessionOpen = false
        model.dismissBrowse()
        if (draft.text.value.isNotBlank() || draft.cwd.value.isNotBlank())
            model.showShortFeedback(L10n.tr("草稿已保留"), "draft:${java.util.UUID.randomUUID()}", FeedbackAction.UNDO)
    }
    val compactDrawerState = rememberDrawerState(DrawerValue.Closed)
    var runtimeSelecting by remember { mutableStateOf(false) }
    val rootScope = rememberCoroutineScope()
    LaunchedEffect(state.hostId) {
        if (newSessionOpen && state.hostId != newSessionHostId) {
            newSessionOpen = false
            newSessionCwd = null
            model.dismissBrowse()
        }
    }
    fun openNewSessionDraft(recoverLaunchId: String? = null) {
        model.selectRuntime(null)
        val draft = sessionDrafts.draft(state.hostId)
        recoverLaunchId?.let { model.recoveredLaunchDraft(state.hostId, it) }?.takeIf { draft.text.value.isBlank() }?.let {
            draft.agent.value = it.agentKind; draft.cwd.value = it.cwd; draft.text.value = it.text
        }
        newSessionHostId = state.hostId; newSessionCwd = null; newSessionOpen = true
    }
    fun cancelLaunchIntro() {
        if (launchIntro == null) return
        launchIntro = null
        // Stop navigation ownership, not the already-dispatched launch request.
        model.selectRuntime(null)
    }
    // Keep the directory page's drawer, filters, expansion and scroll position across navigation.
    var extensionsSheetOpen by rememberSaveable { mutableStateOf(false) }
    var botSettingsOpen by rememberSaveable { mutableStateOf(false) }
    var viewingBotWorkerOverlay by rememberSaveable { mutableStateOf(false) }
    val botBadgeTone = remember(state.botSnapshot) { botTabBadgeTone(state.botSnapshot) }
    val activeBotRuntime = remember(state.runtimes, state.botSnapshot) {
        resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)
    }
    fun switchRootTab(nextTab: HomeTab) {
        cancelLaunchIntro()
        viewingBotWorkerOverlay = false
        if (nextTab == HomeTab.Bot) {
            allDownloadsOpen = false
            resourcesOpen = false
            if (!remoteDesktopMiniWindowOpen) remoteDesktopOpen = false
            sessionsOverlayOpen = false
            providersOverlayOpen = false
            settingsOverlayOpen = false
            addingHost = false
            draftOrigin = null
            val botSelection = resolveBotTabRuntimeSelection(
                isBotTab = true,
                explicitTabSwitch = true,
                activeBotRuntimeId = activeBotRuntime?.runtimeId,
                selectedRuntimeId = state.selectedRuntimeId,
                selectedOfflineSessionId = state.selectedOfflineSessionId,
                viewingBotWorkerOverlay = false,
                hasBlockingOverlay = false,
            )
            if (botSelection.clearOfflineSession) model.selectOfflineSession(null)
            if (botSelection.applyRuntimeSelection) model.selectRuntime(botSelection.selectRuntimeId)
        } else if (isSelectedBotMainRuntime(state.selectedRuntimeId, activeBotRuntime?.runtimeId, state.runtimes, state.botSnapshot)) {
            model.selectRuntime(null)
        }
        homeTab = nextTab
    }
    var lastEffectiveBotMode by rememberSaveable { mutableStateOf(effectiveBotMode) }
    LaunchedEffect(effectiveBotMode, botTabAvailable) {
        val exitedBotMode = lastEffectiveBotMode && !effectiveBotMode
        lastEffectiveBotMode = effectiveBotMode
        if (effectiveBotMode && homeTab != HomeTab.Bot) {
            switchRootTab(HomeTab.Bot)
        } else if (!effectiveBotMode) {
            if (sessionsOverlayOpen) sessionsOverlayOpen = false
            if ((exitedBotMode || !botTabAvailable) && homeTab == HomeTab.Bot) {
                botSettingsOpen = false
                providersOverlayOpen = false
                settingsOverlayOpen = false
                switchRootTab(HomeTab.Chat)
            }
        }
    }
    var handledOpenBotToken by remember { mutableIntStateOf(0) }
    remember(state.hostId, state.customAgents) {
        AgentCatalog.updateCustomAgents(state.customAgents)
        true
    }
    var requestedWorkbench by rememberSaveable { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(openBotRequestToken, botTabAvailable) {
        // Wait for capabilities on cold start, and consume each navigation intent only once.
        if (botTabAvailable && openBotRequestToken > handledOpenBotToken) {
            handledOpenBotToken = openBotRequestToken
            requestedWorkbench = openBotWorkbench
            botSettingsOpen = false
            switchRootTab(HomeTab.Bot)
        }
    }
    val remoteDesktopBlocksWorkspace = remoteDesktopOpen && !remoteDesktopSuspendedToChat && !activeRemoteDesktopMiniWindow
    val hasPendingSessionActivation = state.sessionActivateRequests.isNotEmpty() || state.activatedSessionToOpen != null
    LaunchedEffect(homeTab, effectiveBotMode, activeBotRuntime?.runtimeId, state.selectedRuntimeId, state.selectedOfflineSessionId, viewingBotWorkerOverlay, hasPendingSessionActivation, addingHost, allDownloadsOpen, resourcesOpen, remoteDesktopBlocksWorkspace, sessionsOverlayOpen, providersOverlayOpen, settingsOverlayOpen) {
        if (viewingBotWorkerOverlay && !shouldRetainBotWorkerOverlay(
                viewingBotWorkerOverlay = viewingBotWorkerOverlay,
                isBotTab = homeTab == HomeTab.Bot,
                activeBotRuntimeId = activeBotRuntime?.runtimeId,
                selectedRuntimeId = state.selectedRuntimeId,
                selectedOfflineSessionId = state.selectedOfflineSessionId,
                hasPendingSessionActivation = hasPendingSessionActivation,
            )
        ) {
            viewingBotWorkerOverlay = false
        }
        val botSelection = resolveBotTabRuntimeSelection(
            isBotTab = effectiveBotMode && homeTab == HomeTab.Bot,
            explicitTabSwitch = false,
            activeBotRuntimeId = activeBotRuntime?.runtimeId,
            selectedRuntimeId = state.selectedRuntimeId,
            selectedOfflineSessionId = state.selectedOfflineSessionId,
            viewingBotWorkerOverlay = viewingBotWorkerOverlay,
            hasBlockingOverlay = addingHost || allDownloadsOpen || resourcesOpen || remoteDesktopBlocksWorkspace || sessionsOverlayOpen || providersOverlayOpen || settingsOverlayOpen,
            isSelectedBotMain = isSelectedBotMainRuntime(state.selectedRuntimeId, activeBotRuntime?.runtimeId, state.runtimes, state.botSnapshot),
            isSelectedAnyBotMain = isSelectedAnyBotMainRuntime(state.selectedRuntimeId, activeBotRuntime?.runtimeId, state.runtimes, state.botSnapshot),
        )
        if (botSelection.clearOfflineSession) model.selectOfflineSession(null)
        if (botSelection.applyRuntimeSelection) model.selectRuntime(botSelection.selectRuntimeId)
    }
    fun openDirectRuntime(rt: RuntimeSummary) {
        cancelLaunchIntro()
        allDownloadsOpen = false
        resourcesOpen = false
        if (!remoteDesktopMiniWindowOpen) remoteDesktopOpen = false
        viewingBotWorkerOverlay = true
        model.selectRuntime(rt.runtimeId)
    }
    fun openBotExternalSession(sessionId: String) {
        val hostId = state.hostId ?: return
        if (sessionId.isBlank()) return
        cancelLaunchIntro()
        allDownloadsOpen = false
        resourcesOpen = false
        if (!remoteDesktopMiniWindowOpen) remoteDesktopOpen = false
        viewingBotWorkerOverlay = true
        model.openSession(hostId, sessionId)
    }
    fun openBotWorkerItem(item: BotDispatchItemUi) {
        when (val target = state.workbenchTarget(item.runtimeId, item.sessionId)) {
            is WorkbenchTarget.Live -> openDirectRuntime(target.runtime)
            is WorkbenchTarget.Saved -> openBotExternalSession(target.sessionId)
            null -> return
        }
    }
    fun returnFromChatOverlay() {
        draftOrigin = null
        viewingBotWorkerOverlay = false
        if (sessionsOverlayOpen) {
            model.selectRuntime(null)
        } else if (homeTab == HomeTab.Bot && activeBotRuntime != null && state.selectedRuntimeId != activeBotRuntime.runtimeId) {
            model.selectRuntime(activeBotRuntime.runtimeId)
        } else {
            model.selectRuntime(null)
        }
    }
    val rootConfig = androidx.compose.ui.platform.LocalConfiguration.current
    val rootContext = androidx.compose.ui.platform.LocalContext.current
    val rootHostActivity = remember(rootContext) { rootContext.findHostActivity() }
    fun openRemoteDesktop(fromChat: Boolean) {
        cancelLaunchIntro()
        allDownloadsOpen = false
        if (compactDrawerState.isOpen) {
            rootScope.launch { compactDrawerState.close() }
        }
        if (remoteDesktopOpen && remoteDesktopSuspendedToChat) {
            remoteDesktopSuspendedToChat = false
            return
        }
        val existingDesktopUi = model.remoteDesktopFor(state.hostId)?.uiState?.value
        val stageWillBeActive = existingDesktopUi?.let { it.isStageModeActive || it.prefersStageOrientation } ?: true
        val inTinyMultiWindow = rootHostActivity?.isInMultiWindowMode == true &&
            rootConfig.screenWidthDp < 460 && rootConfig.screenHeightDp < 520
        remoteDesktopImmersive = true
        remoteDesktopMiniWindowSuspended = false
        remoteDesktopSuspendedToChat = false
        remoteDesktopMiniWindowOpen = fromChat && !inTinyMultiWindow && !stageWillBeActive
        remoteDesktopOpen = true
    }
    val runtimeListStateHolder = rememberSaveableStateHolder()
    // 会话列表既是默认页，也是聊天页右滑返回时露出的底层页面，因此抽成一处复用。
    val homeState = (homeUi?.state ?: state).copy(
        supportsRemoteDesktop = state.supportsRemoteDesktop,
        supportsDesktopNotifications = state.supportsDesktopNotifications,
        desktopCapabilitiesConfirmed = state.desktopCapabilitiesConfirmed,
        lastConfirmedRemoteDesktop = state.lastConfirmedRemoteDesktop,
        supportsHostBot = state.supportsHostBot,
        supportsHostBotConnectors = state.supportsHostBotConnectors,
        supportsHostBotSchedules = state.supportsHostBotSchedules,
        botSnapshot = state.botSnapshot,
        botBusy = state.botBusy,
        botError = state.botError,
    )
    var handledOpenDesktopHostToken by remember { mutableIntStateOf(0) }
    var handledOpenDesktopViewToken by remember { mutableIntStateOf(0) }
    LaunchedEffect(openDesktopRequestToken, openDesktopHostId, openDesktopRemoteView, state.hostId, state.canOpenRemoteDesktop) {
        if (openDesktopRequestToken > handledOpenDesktopHostToken) {
            handledOpenDesktopHostToken = openDesktopRequestToken
            val targetHost = openDesktopHostId
            if (!targetHost.isNullOrBlank() && state.hostId != targetHost) {
                model.selectHost(targetHost)
            }
            if (!openDesktopRemoteView) {
                handledOpenDesktopViewToken = openDesktopRequestToken
            }
        }
        if (
            openDesktopRemoteView &&
            openDesktopRequestToken > handledOpenDesktopViewToken &&
            (openDesktopHostId.isNullOrBlank() || state.hostId == openDesktopHostId) &&
            state.canOpenRemoteDesktop
        ) {
            handledOpenDesktopViewToken = openDesktopRequestToken
            settingsOverlayOpen = false
            openRemoteDesktop(fromChat = false)
        }
    }
    val renderRuntimeList: @Composable ((() -> Unit)?) -> Unit = { onBack ->
        runtimeListStateHolder.SaveableStateProvider(if (onBack != null) "bot-standard-sessions" else "runtime-list") {
            BackHandler(enabled = LocalPageActive.current && newSessionOpen) {
                closeSessionDraft()
            }
            RuntimeListScreen(
                onBack = onBack,
                providedDrawerState = compactDrawerState,
                onSelectingChanged = { runtimeSelecting = it },
                permanentDirectory = permanentDirectory,
                draftOpen = newSessionOpen && state.hostId == newSessionHostId,
                onToggleDraft = {
                    if (newSessionOpen) closeSessionDraft()
                    else openNewSessionDraft()
                },
                draftContent = { open -> SessionDraftCard(state, open, newSessionCwd,
                    model::browseSessions, model::browseInto, model::browseUp, onCancel = ::closeSessionDraft, drafts = sessionDrafts,
                    onLoadConfiguration = model::loadSessionConfiguration, onSaveConfiguration = model::saveSessionConfiguration,
                    onReviewPreviousLaunch = model::reviewPreviousLaunch) { kind, cwd, text, origin, fieldOrigin ->
                    val submission = model.sendFirstSessionMessage(kind, cwd, text, newSessionHostId)
                    if (submission != null) {
                        draftOrigin = origin
                        val command = submission.commandId
                        firstDraftSend = command?.let(model::submittedSend)?.let { FirstDraftSend(state.hostId, it, fieldOrigin) }
                        if (command == null && text.isNotBlank()) model.currentLaunchPresentation()?.let { model.saveDraft(it.placeholder, text) }
                        newSessionOpen = false; model.dismissBrowse(); actionHaptic(); true
                    } else false
                } },
                launchIntro = launchIntro,
                onLaunchPresented = { requestId -> if (launchIntro?.requestId == requestId) launchIntro = null },
                onDirectoryOpened = { cancelLaunchIntro() },
                state = homeState,
                hosts = hosts,
                preparedCatalog = homeUi?.catalog,
                preparedSync = homeUi?.sync,
                preparedDownloadCount = homeUi?.activeDownloads,
                importCount = importCount, onOpenImports = onOpenImports,
                onOpenRuntime = { hostId, runtimeId ->
                    cancelLaunchIntro()
                    allDownloadsOpen = false
                    model.openRuntime(hostId, runtimeId)
                },
                onCloseRuntimes = model::closeRuntimesOn,
                onOpenDownloads = { cancelLaunchIntro(); allDownloadsOpen = true },
                onOpenRemoteDesktop = if (activeRemoteDesktopMiniWindow) null else ({ openRemoteDesktop(fromChat = false) }),
                onSelectHost = { hostId -> cancelLaunchIntro(); model.selectHost(hostId) },
                onCatalogVisibility = model::setCatalogVisible,
                onNextCatalogPage = model::loadNextCatalogPage,
                onCatalogQuery = model::setCatalogQuery,
                onRetryHome = model::refreshHome,
                onOpenBot = { cancelLaunchIntro(); allDownloadsOpen = false; switchRootTab(HomeTab.Bot); model.openHostBot() },
                onOpenBotSettings = { model.refreshHostBot(); botSettingsOpen = true },
            )
        }
    }
    val runtimeList: @Composable () -> Unit = { renderRuntimeList(null) }
    // S32 / SC51: peer tabs share the root; only chats, downloads and management are pushed pages.
    val rootStateHolder = rememberSaveableStateHolder()
    val rootHomeContent: @Composable () -> Unit = {
        var tabBarHeightPx by remember { mutableIntStateOf(0) }
        val density = LocalDensity.current
        Column(Modifier.fillMaxSize()) {
            val showBottomTabBar = !permanentDirectory && !effectiveBotMode
            // The sibling tab bar owns the bottom inset plus its own height; consume its full measured
            // height so child imePadding() sits flush above the soft keyboard with no blank gap.
            val bottomConsumeModifier = when {
                !showBottomTabBar -> Modifier
                tabBarHeightPx > 0 -> Modifier.consumeWindowInsets(
                    PaddingValues(bottom = with(density) { tabBarHeightPx.toDp() }),
                )
                else -> Modifier.consumeWindowInsets(
                    WindowInsets.navigationBars.only(WindowInsetsSides.Bottom),
                )
            }
            Box(Modifier.weight(1f).fillMaxWidth().then(bottomConsumeModifier)) {
                androidx.compose.animation.AnimatedContent(targetState = homeTab, transitionSpec = {
                    val direction = if (targetState.ordinal > initialState.ordinal) 1 else -1
                    (fadeIn(tween(InteractionMotion.duration(InteractionMotion.FadeIn), delayMillis = InteractionMotion.duration(InteractionMotion.FadeOut))) +
                        androidx.compose.animation.slideInHorizontally(tween(InteractionMotion.duration(InteractionMotion.FadeIn), delayMillis = InteractionMotion.duration(InteractionMotion.FadeOut))) {
                            direction * with(density) { CloudFeedback.pageShift.dp.roundToPx() }
                        })
                        .togetherWith(fadeOut(tween(InteractionMotion.duration(InteractionMotion.FadeOut))))
                        .using(null)
                }, label = "root-destination") { displayedTab ->
                rootStateHolder.SaveableStateProvider(displayedTab.key) {
                    when (displayedTab) {
                        HomeTab.Chat -> runtimeList()
                        HomeTab.Bot -> OrbisBotWorkspaceScreen(
                            state = state,
                            model = model,
                            activeBotRuntime = activeBotRuntime,
                            requestedWorkbench = requestedWorkbench,
                            onPageRequestConsumed = { requestedWorkbench = null },
                            firstDraftSend = firstDraftSend,
                            onFirstDraftSend = { firstDraftSend = null },
                            onAbandonLaunch = { openNewSessionDraft(it) },
                            onOpenBotSettings = { model.refreshHostBot(); botSettingsOpen = true },
                            onOpenDownloads = { cancelLaunchIntro(); allDownloadsOpen = true },
                            onOpenRemoteDesktop = if (activeRemoteDesktopMiniWindow) null else ({ openRemoteDesktop(fromChat = true) }),
                            onOpenRemoteDesktopFromWorkbench = if (activeRemoteDesktopMiniWindow) null else ({ openRemoteDesktop(fromChat = false) }),
                            onOpenWorkerItem = ::openBotWorkerItem,
                            onOpenDirectRuntime = ::openDirectRuntime,
                            onOpenExternalSession = ::openBotExternalSession,
                            onOpenDrawer = if (effectiveBotMode) { { rootScope.launch { compactDrawerState.open() } } } else null,
                            showDrawerButton = effectiveBotMode && !permanentDirectory,
                        )
                        HomeTab.Providers -> ProviderDialScreen(
                            state = state, hosts = hosts,
                            onSelectHost = model::selectHost,
                            onLoad = model::loadAgentProviders,
                            onEnable = model::switchAgentProvider,
                            onQuerySubscription = model::querySubscription,
                            showBack = false,
                            onAgentEnabled = model::setAgentEnabled,
                            onAgentRefresh = model::refreshAgentEnablement,
                            onDismissAgentReview = model::dismissAgentDialReview,
                            onOpenExtensions = if (mobileAgentExtensionsEnabled) ({ extensionsSheetOpen = true }) else null,
                        )
                        HomeTab.Settings -> StatusScreen(state, model, model.pairingStatus(),
                            onBack = { switchRootTab(if (effectiveBotMode) HomeTab.Bot else HomeTab.Chat) }, root = true, onOpenAgent = { switchRootTab(HomeTab.Providers) },
                            onOpenResources = { resourcesOpen = true },
                            onOpenRemoteDesktop = if (activeRemoteDesktopMiniWindow) ({ remoteDesktopMiniWindowSuspended = false; remoteDesktopMiniWindowOpen = false }) else ({ openRemoteDesktop(fromChat = false) }))
                    }
                }
                }
            }
            if (showBottomTabBar) HomeTabBar(homeTab, onSelect = ::switchRootTab,
                modifier = Modifier.onSizeChanged { tabBarHeightPx = it.height },
                settingsHasBadge = AppUpdateController.availableUpdate != null,
                showBotTab = botTabAvailable, botMode = effectiveBotMode, botBadgeTone = botBadgeTone)
        }
    }
    val rootHome: @Composable () -> Unit = {
        if (permanentDirectory) rootHomeContent()
        else ModalNavigationDrawer(
            drawerState = compactDrawerState,
            gesturesEnabled = !runtimeSelecting && (if (effectiveBotMode) compactDrawerState.isOpen else homeTab == HomeTab.Chat),
            drawerContent = {
                RemoteAppCompactDrawerContent(
                    effectiveBotMode = effectiveBotMode,
                    state = state,
                    homeState = homeState,
                    homeUi = homeUi,
                    hosts = hosts,
                    model = model,
                    drawerState = compactDrawerState,
                    onCloseDrawer = { rootScope.launch { compactDrawerState.close() } },
                    onCancelLaunchIntro = ::cancelLaunchIntro,
                    onAddHost = { addingHost = true },
                    onOpenDirectRuntime = ::openDirectRuntime,
                    onOpenSessions = { sessionsOverlayOpen = true },
                    onOpenProviders = { providersOverlayOpen = true },
                    onOpenSettings = { settingsOverlayOpen = true },
                    onOpenRemoteDesktop = if (activeRemoteDesktopMiniWindow) null else ({ openRemoteDesktop(fromChat = false) }),
                    onCloseDownloads = { allDownloadsOpen = false },
                    onNewSession = { host, cwd ->
                        model.selectRuntime(null); model.selectOfflineSession(null)
                        homeTab = HomeTab.Chat; model.selectHost(host); newSessionHostId = host
                        newSessionCwd = cwd; newSessionOpen = true
                    },
                )
            },
        ) {
            if (effectiveBotMode) {
                BotDrawerDepthHost(compactDrawerState, rootHomeContent)
            } else {
                rootHomeContent()
            }
        }
    }
    val context = androidx.compose.ui.platform.LocalContext.current
    // session.activated（spec §8）：只证明进程已拉起；会话真正上线后 runtime.online 会接管 UI。
    LaunchedEffect(state.sessionActivation) {
        state.sessionActivation?.let { activation ->
            val kind = agentTitle(activation.agentKind)
            // 桌面版的“无头”是相对终端说的：它本来就有窗口（桌面版 GUI 就是那个窗口）。
            // 对它说“电脑上无窗口”会把人叫去开一个终端，而那正是它不该做的事。
            val suffix = if (activation.spawnMode == "headless" && !ownsComputerWindow(activation.agentKind) && activation.agentKind != KIMI_CODE_KIND && activation.agentKind != KIMI_CODE_DESKTOP_KIND) L10n.tr("，此会话无头（电脑上无窗口）") else ""
            model.showShortFeedback(L10n.tr("会话已启动"), "activation:${activation.sessionId}")
            model.clearActivationNotice()
        }
    }
    val isEmbeddedBotChat = homeTab == HomeTab.Bot &&
        activeBotRuntime != null &&
        !viewingBotWorkerOverlay &&
        (state.selectedRuntimeId == null || isSelectedAnyBotMainRuntime(state.selectedRuntimeId, activeBotRuntime.runtimeId, state.runtimes, state.botSnapshot)) &&
        state.selectedOfflineSessionId == null &&
        !addingHost && !allDownloadsOpen && !resourcesOpen && !remoteDesktopBlocksWorkspace && !sessionsOverlayOpen && !providersOverlayOpen && !settingsOverlayOpen
    // Don't mount a stale Classic page over Bot root before device.ready arrives.
    val deferRestoredChat = !state.homeDirectoryReceived && effectiveBotMode && !viewingBotWorkerOverlay
    val overlayLayers = resolveHomeOverlayLayers(
        launchIntroActive = launchIntro != null,
        addingHost = addingHost,
        hasOfflineHistory = !deferRestoredChat && state.selectedRuntimeId == null && state.selectedOfflineSessionId != null,
        presentChatOverlay = !deferRestoredChat && shouldPresentChatOverlay(
            selectedRuntimeId = state.selectedRuntimeId,
            isEmbeddedBotChat = isEmbeddedBotChat,
            activeBotRuntimeId = activeBotRuntime?.runtimeId,
            runtimes = state.runtimes,
            botSnapshot = state.botSnapshot,
        ),
        allDownloadsOpen = allDownloadsOpen,
        resourcesOpen = resourcesOpen,
        sessionsOverlayOpen = sessionsOverlayOpen,
        providersOverlayOpen = providersOverlayOpen,
        settingsOverlayOpen = settingsOverlayOpen,
        remoteDesktopOpen = remoteDesktopOpen && !remoteDesktopSuspendedToChat,
    )
    val basePage = overlayLayers.base
    val topPage = overlayLayers.top
    val overlayPage = overlayLayers.overlay
    val page = overlayLayers.active
    val activeDesktopController = model.remoteDesktopFor(state.hostId)
    val activeDesktopUi by (activeDesktopController?.uiState?.collectAsState() ?: remember { mutableStateOf(RemoteDesktopUiState()) })
    LaunchedEffect(
        remoteDesktopOpen,
        remoteDesktopSuspendedToChat,
        activeDesktopUi.sessionId,
        activeDesktopUi.connecting,
        activeDesktopUi.streaming,
    ) {
        if (
            remoteDesktopOpen &&
            remoteDesktopSuspendedToChat &&
            activeDesktopUi.sessionId == null &&
            !activeDesktopUi.connecting &&
            !activeDesktopUi.streaming &&
            activeDesktopController?.isBackgroundSuspended() != true
        ) {
            remoteDesktopSuspendedToChat = false
            remoteDesktopOpen = false
        }
    }
    val appDarkTheme = LocalOrbisDarkTheme.current
    val stageMistPalette = remember(appDarkTheme) { orbisPalette(dark = appDarkTheme, appearance = OrbisMaterial.Mist) }
    val onRemoteDesktopPage = page == HomeOverlay.RemoteDesktop
    OrbisSystemBars(
        surface = when {
            onRemoteDesktopPage && activeDesktopUi.isStageModeActive -> stageMistPalette.material.base
            onRemoteDesktopPage && remoteDesktopImmersive -> androidx.compose.ui.graphics.Color(0xFF0D1016)
            else -> MaterialTheme.colorScheme.surface
        },
        darkTheme = when {
            onRemoteDesktopPage && activeDesktopUi.isStageModeActive -> appDarkTheme
            onRemoteDesktopPage && remoteDesktopImmersive -> true
            else -> appDarkTheme
        },
    )
    when {
        !appearsPaired -> PairingScreen(
            error = pairingError ?: state.pairingFailure,
            pairingInProgress = pairingInProgress,
            pair = { relayUrl, code, qrRaw ->
                model.pair(relayUrl, code, qrRaw) { addingHost = false }
            },
            clearError = { model.clearPairingError(); model.clearError() },
            importCount = importCount, onOpenImports = onOpenImports,
            onCancel = if (hosts.isNotEmpty()) {
                { addingHost = false; model.clearPairingError() }
            } else null,
        )
        else -> RemoteAppShellFrame(
            permanentDirectory = permanentDirectory && page != HomeOverlay.RemoteDesktop,
            sidebar = {
                RemoteAppPermanentDirectory(
                    effectiveBotMode = effectiveBotMode,
                    state = state,
                    homeState = homeState,
                    homeUi = homeUi,
                    hosts = hosts,
                    model = model,
                    homeTab = homeTab,
                    botTabAvailable = botTabAvailable,
                    botBadgeTone = botBadgeTone,
                    onCancelLaunchIntro = ::cancelLaunchIntro,
                    onAddHost = { addingHost = true },
                    onOpenDirectRuntime = ::openDirectRuntime,
                    onOpenSessions = { providersOverlayOpen = false; settingsOverlayOpen = false; sessionsOverlayOpen = true },
                    onOpenProviders = { sessionsOverlayOpen = false; settingsOverlayOpen = false; providersOverlayOpen = true },
                    onOpenSettings = { sessionsOverlayOpen = false; providersOverlayOpen = false; settingsOverlayOpen = true },
                    onOpenRemoteDesktop = if (activeRemoteDesktopMiniWindow) null else ({ openRemoteDesktop(fromChat = false) }),
                    onCloseDownloads = { allDownloadsOpen = false },
                    onNewSession = { host, cwd ->
                        model.selectRuntime(null); model.selectOfflineSession(null)
                        homeTab = HomeTab.Chat; model.selectHost(host); newSessionHostId = host
                        newSessionCwd = cwd; newSessionOpen = true
                    },
                    onSelectPermanentTab = { tab ->
                        model.selectOfflineSession(null)
                        allDownloadsOpen = false; resourcesOpen = false; remoteDesktopOpen = false; addingHost = false; draftOrigin = null
                        if (tab != HomeTab.Bot) model.selectRuntime(null)
                        switchRootTab(tab)
                    },
                )
            },
            main = {
                val visibleBanner = state.feedback.banner?.takeIf { page != HomeOverlay.Pairing && page != HomeOverlay.RemoteDesktop }
                val bannerTransition = remember { MutableTransitionState(visibleBanner != null) }
                bannerTransition.targetState = visibleBanner != null
                val bannerOccupiesTop = bannerTransition.currentState || bannerTransition.targetState
                val feedbackGeometry = LocalFeedbackGeometry.current
                val toastAnchor = when (page) {
                    HomeOverlay.Chat -> when (feedbackGeometry.chatNestedPage) {
                        "history" -> feedbackGeometry.historyPreviewTop
                        "downloads" -> null
                        else -> listOfNotNull(feedbackGeometry.composerTop, feedbackGeometry.chatOverlayTop).minOrNull()
                    }
                    null -> if (permanentDirectory) null else feedbackGeometry.tabsTop
                    else -> null
                }
                // A covered surface may hide the toast, but must not reset its lifetime.
                val toast = state.feedback.toast
                LaunchedEffect(toast?.id) {
                    if (toast != null && toast.action == null) {
                        delay(InteractionMotion.ToastHold)
                        model.dismissToast(toast.id)
                    }
                }
                val visibleToast = toast?.takeIf {
                    !(page == null && !permanentDirectory && compactDrawerState.isOpen)
                }
                val maxMainWidth = when {
                    page == HomeOverlay.RemoteDesktop -> androidx.compose.ui.unit.Dp.Unspecified
                    page == HomeOverlay.Chat && androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp >= 840 -> 1140.dp
                    else -> 720.dp
                }
                Column(Modifier.widthIn(max = maxMainWidth).fillMaxSize()) {
                    FeedbackBannerSlot(
                        notice = visibleBanner,
                        visibleState = bannerTransition,
                        onDismiss = model::clearError,
                    ) { action ->
                        when (action) {
                            FeedbackAction.REPAIR -> addingHost = true
                            FeedbackAction.RECHECK -> model.retryFeedbackConnection()
                            FeedbackAction.SETTINGS -> if (visibleBanner?.condition == FeedbackCondition.VERSION)
                                AppUpdateController.triggerOneClickOrFallback(context)
                                else if (effectiveBotMode) { allDownloadsOpen = false; resourcesOpen = false; remoteDesktopOpen = false; sessionsOverlayOpen = false; providersOverlayOpen = false; settingsOverlayOpen = true }
                                else { model.selectRuntime(null); model.selectOfflineSession(null); allDownloadsOpen = false; resourcesOpen = false; remoteDesktopOpen = false; homeTab = HomeTab.Settings }
                            FeedbackAction.UNDO -> Unit
                        }
                    }
                    Box(
                        Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .then(if (bannerOccupiesTop) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier),
                    ) {
                        val miniWindowHostedInRemoteDesktop = overlayPage == HomeOverlay.RemoteDesktop && remoteDesktopImmersive && remoteDesktopMiniWindowOpen
                        val latestWorkspaceTree by rememberUpdatedState<@Composable () -> Unit> {
                            OrbisPageHost(
                                onBack = {
                                    when (topPage) {
                                        HomeOverlay.Pairing -> { addingHost = false; model.clearPairingError() }
                                        HomeOverlay.OfflineHistory -> {
                                            model.selectOfflineSession(null)
                                            if (homeTab == HomeTab.Bot && activeBotRuntime != null && basePage == null) {
                                                model.selectRuntime(activeBotRuntime.runtimeId)
                                            }
                                        }
                                        HomeOverlay.Chat -> returnFromChatOverlay()
                                        HomeOverlay.Downloads -> allDownloadsOpen = false
                                        HomeOverlay.Resources -> resourcesOpen = false
                                        else -> Unit
                                    }
                                },
                                underlay = {
                                    OrbisPageHost(
                                        onBack = {
                                            when (basePage) {
                                                HomeOverlay.Sessions -> if (newSessionOpen) closeSessionDraft() else sessionsOverlayOpen = false
                                                HomeOverlay.Providers -> providersOverlayOpen = false
                                                HomeOverlay.Settings -> settingsOverlayOpen = false
                                                else -> Unit
                                            }
                                        },
                                        underlay = rootHome,
                                        open = basePage != null,
                                        contentKey = basePage,
                                    ) {
                                        when (basePage) {
                                            HomeOverlay.Sessions -> renderRuntimeList { if (newSessionOpen) closeSessionDraft() else sessionsOverlayOpen = false }
                                            HomeOverlay.Providers -> ProviderDialScreen(
                                                state = state, hosts = hosts,
                                                onSelectHost = model::selectHost,
                                                onLoad = model::loadAgentProviders,
                                                onEnable = model::switchAgentProvider,
                                                onQuerySubscription = model::querySubscription,
                                                showBack = true,
                                                onAgentEnabled = model::setAgentEnabled,
                                                onAgentRefresh = model::refreshAgentEnablement,
                                                onDismissAgentReview = model::dismissAgentDialReview,
                                                onOpenExtensions = if (mobileAgentExtensionsEnabled) ({ extensionsSheetOpen = true }) else null,
                                            )
                                            HomeOverlay.Settings -> StatusScreen(
                                                state, model, model.pairingStatus(),
                                                onBack = { settingsOverlayOpen = false },
                                                root = false,
                                                onOpenAgent = { settingsOverlayOpen = false; providersOverlayOpen = true },
                                                onOpenResources = { resourcesOpen = true },
                                                onOpenRemoteDesktop = if (miniWindowHostedInRemoteDesktop) ({ remoteDesktopMiniWindowSuspended = false; remoteDesktopMiniWindowOpen = false }) else ({ openRemoteDesktop(fromChat = false) }),
                                            )
                                            else -> Unit
                                        }
                                    }
                                },
                                open = topPage != null,
                                contentKey = topPage,
                                animateEnter = true,
                                canNavigateBack = topPage != HomeOverlay.Pairing || !pairingInProgress,
                                expandFrom = draftOrigin.takeIf { topPage == HomeOverlay.Chat },
                            ) {
                                when (topPage) {
                                    HomeOverlay.Pairing -> PairingScreen(
                                        error = pairingError ?: state.pairingFailure, pairingInProgress = pairingInProgress,
                                        pair = { relayUrl, code, qrRaw -> model.pair(relayUrl, code, qrRaw) { addingHost = false } },
                                        clearError = { model.clearPairingError(); model.clearError() },
                                        onCancel = { addingHost = false; model.clearPairingError() },
                                    )
                                    HomeOverlay.OfflineHistory -> AgentTheme(state.sessions[state.selectedOfflineSessionId]?.agentKind) {
                                        OfflineHistoryScreen(state, state.selectedOfflineSessionId, model, onBack = { model.selectOfflineSession(null) })
                                    }
                                    HomeOverlay.Chat -> AgentTheme(state.runtimes[state.selectedRuntimeId]?.agentKind ?: state.launchPage?.agentKind ?:
                                        state.knownRuntimeSessions[state.selectedRuntimeId]?.let(state.sessions::get)?.agentKind) {
                                        ChatScreen(state, model, firstDraftSend = firstDraftSend, onFirstDraftSend = { firstDraftSend = null },
                                            onAbandonLaunch = { openNewSessionDraft(it) },
                                            onOpenRemoteDesktop = if (miniWindowHostedInRemoteDesktop) null else ({ openRemoteDesktop(fromChat = true) }),
                                            onBackOverride = ::returnFromChatOverlay)
                                    }
                                    HomeOverlay.Downloads -> HostDownloadsScreen(state, model, onBack = { allDownloadsOpen = false })
                                    HomeOverlay.Resources -> ResourceManagerScreen(
                                        snapshot = state.hostResourceSnapshot,
                                        loading = state.hostResourcesLoading,
                                        actionBusy = state.hostResourceActionBusy,
                                        errorMessage = state.hostResourceError,
                                        connected = state.e2eReady && state.connection == RelayConnection.ONLINE,
                                        supported = state.supportsHostResources,
                                        onBack = { resourcesOpen = false },
                                        onRefresh = model::refreshHostResources,
                                        onRunAction = model::runHostResourceAction,
                                        onDismissError = model::clearHostResourceError,
                                        onOpenSession = { rid ->
                                            resourcesOpen = false
                                            val isBotMain = isSelectedAnyBotMainRuntime(rid, activeBotRuntime?.runtimeId, state.runtimes, state.botSnapshot)
                                            if (effectiveBotMode) {
                                                viewingBotWorkerOverlay = !isBotMain
                                                homeTab = HomeTab.Bot
                                            } else {
                                                viewingBotWorkerOverlay = false
                                                homeTab = if (isBotMain) HomeTab.Bot else HomeTab.Chat
                                            }
                                            model.selectRuntime(rid)
                                        },
                                    )
                                    else -> Unit
                                }
                            }
                        }
                        val movableWorkspaceTree = remember {
                            androidx.compose.runtime.movableContentOf {
                                latestWorkspaceTree()
                            }
                        }
                        // Keep RemoteDesktop / Stage mounted in a fixed composition slot while `remoteDesktopOpen`
                        // is true so switching between Stage and Chat (`remoteDesktopSuspendedToChat`) swaps pages
                        // cleanly without tearing down the live desktop session, decoder, or video surface (ADR-0139 SC-08).
                        val desktopVisible = overlayPage == HomeOverlay.RemoteDesktop
                        BackHandler(enabled = desktopVisible && !miniWindowHostedInRemoteDesktop) {
                            remoteDesktopMiniWindowSuspended = false
                            remoteDesktopMiniWindowOpen = false
                            remoteDesktopSuspendedToChat = false
                            remoteDesktopOpen = false
                        }
                        Box(Modifier.fillMaxSize()) {
                            Box(
                                Modifier
                                    .fillMaxSize()
                                    .zIndex(if (desktopVisible) 0f else 1f),
                            ) {
                                if (!miniWindowHostedInRemoteDesktop) {
                                    movableWorkspaceTree()
                                }
                            }
                            if (remoteDesktopOpen) {
                                Box(
                                    Modifier
                                        .fillMaxSize()
                                        .zIndex(if (desktopVisible) 2f else 0f)
                                        .graphicsLayer { alpha = if (desktopVisible) 1f else 0f },
                                ) {
                                    RemoteDesktopScreen(
                                        state = state,
                                        controller = activeDesktopController,
                                        onBack = {
                                            remoteDesktopMiniWindowSuspended = false
                                            remoteDesktopMiniWindowOpen = false
                                            remoteDesktopSuspendedToChat = false
                                            remoteDesktopOpen = false
                                        },
                                        onFeedback = { msg -> model.showShortFeedback(msg, "remote-desktop:${java.util.UUID.randomUUID()}") },
                                        immersiveOpen = remoteDesktopImmersive,
                                        onImmersiveOpenChange = { wantImmersive ->
                                            if (!wantImmersive) {
                                                if (remoteDesktopMiniWindowOpen) {
                                                    remoteDesktopMiniWindowSuspended = true
                                                    remoteDesktopMiniWindowOpen = false
                                                }
                                                remoteDesktopImmersive = false
                                            } else {
                                                remoteDesktopImmersive = true
                                                if (remoteDesktopMiniWindowSuspended) {
                                                    remoteDesktopMiniWindowSuspended = false
                                                    remoteDesktopMiniWindowOpen = true
                                                }
                                            }
                                        },
                                        miniWindowOpen = miniWindowHostedInRemoteDesktop,
                                        onMiniWindowOpenChange = { wantOpen ->
                                            remoteDesktopMiniWindowSuspended = false
                                            if (wantOpen && remoteDesktopImmersive) {
                                                if (settingsOverlayOpen) settingsOverlayOpen = false
                                                if (state.selectedRuntimeId == null && !effectiveBotMode && homeTab == HomeTab.Settings) {
                                                    homeTab = HomeTab.Chat
                                                }
                                                remoteDesktopMiniWindowOpen = true
                                            } else {
                                                remoteDesktopMiniWindowOpen = false
                                            }
                                        },
                                        miniWindowContent = {
                                            CompositionLocalProvider(
                                                LocalPageActive provides true,
                                                LocalPageBackGate provides null,
                                            ) {
                                                movableWorkspaceTree()
                                            }
                                        },
                                        stageActiveVisible = desktopVisible,
                                        onSwitchToChat = {
                                            remoteDesktopMiniWindowSuspended = false
                                            remoteDesktopMiniWindowOpen = false
                                            if (settingsOverlayOpen) settingsOverlayOpen = false
                                            if (sessionsOverlayOpen) sessionsOverlayOpen = false
                                            if (providersOverlayOpen) providersOverlayOpen = false
                                            allDownloadsOpen = false
                                            resourcesOpen = false
                                            if (state.selectedRuntimeId == null && !effectiveBotMode && homeTab == HomeTab.Settings) {
                                                homeTab = HomeTab.Chat
                                            }
                                            remoteDesktopSuspendedToChat = true
                                        },
                                        sharedWorkspaceSheetContent = { activeStageDocPath, isStageCtx, fullScreen, onToggleFullScreen, onClose ->
                                            StageSharedWorkspacePanel(
                                                state = state,
                                                model = model,
                                                activeStageDocumentPath = activeStageDocPath,
                                                isStageContext = isStageCtx,
                                                fullScreen = fullScreen,
                                                onToggleFullScreen = onToggleFullScreen,
                                                onClose = onClose,
                                            )
                                        },
                                    )
                                }
                            }
                            if (
                                remoteDesktopOpen &&
                                remoteDesktopSuspendedToChat &&
                                (activeDesktopUi.sessionId != null || activeDesktopUi.connecting || activeDesktopUi.streaming)
                            ) {
                                val pillDark = LocalOrbisDarkTheme.current
                                val pillPalette = remember(pillDark) { orbisPalette(dark = pillDark, appearance = OrbisMaterial.Mist) }
                                CompositionLocalProvider(
                                    LocalOrbisPalette provides pillPalette,
                                    LocalNeumorphColors provides pillPalette.material,
                                    LocalOrbisSurface provides null,
                                ) {
                                    OrbisFrostedFloaterSurface(
                                        modifier = Modifier
                                            .align(Alignment.TopEnd)
                                            .statusBarsPadding()
                                            .padding(top = 56.dp, end = 12.dp)
                                            .zIndex(3f),
                                        shape = CircleShape,
                                        shadowScale = 0.65f,
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .clickable(role = androidx.compose.ui.semantics.Role.Button) {
                                                    remoteDesktopSuspendedToChat = false
                                                }
                                                .padding(start = 10.dp, end = 14.dp, top = 7.dp, bottom = 7.dp)
                                                .testTag("stage-return-to-desktop-pill"),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                                        ) {
                                            NeumorphStatusDot(
                                                tint = pillPalette.success,
                                                pulsing = activeDesktopUi.connecting && !activeDesktopUi.streaming,
                                                idle = !activeDesktopUi.streaming && !activeDesktopUi.connecting,
                                            )
                                            StageAppIcon(
                                                appKey = activeDesktopUi.activeStageAppId,
                                                appName = activeDesktopUi.activeStageAppName ?: L10n.tr("切回桌面"),
                                                iconPngBase64 = activeDesktopUi.activeStageIconBase64,
                                                size = 18.dp,
                                            )
                                            Text(
                                                text = L10n.tr("切回桌面"),
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                color = pillPalette.ink,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        FeedbackOverlay(
                            notice = visibleToast,
                            bottom = true,
                            anchor = toastAnchor,
                            quiet = page == HomeOverlay.Chat && !state.conversations[state.selectedRuntimeId]?.interactions.isNullOrEmpty(),
                            onDismiss = model::dismissToast,
                        ) { action ->
                            when (action) {
                                FeedbackAction.UNDO -> { homeTab = HomeTab.Chat; openNewSessionDraft() }
                                FeedbackAction.REPAIR -> addingHost = true
                                FeedbackAction.RECHECK -> model.retryFeedbackConnection()
                                FeedbackAction.SETTINGS -> if (effectiveBotMode) { sessionsOverlayOpen = false; providersOverlayOpen = false; settingsOverlayOpen = true } else { homeTab = HomeTab.Settings }
                            }
                        }
                    }
                }
            },
        )
    }
    if (mobileAgentExtensionsEnabled && extensionsSheetOpen) AgentExtensionsSheet(state, model) { extensionsSheetOpen = false }
    if (botSettingsOpen) OrbisBotSettingsSheet(state, model) { botSettingsOpen = false }
}

@Composable
private fun RemoteAppShellFrame(
    permanentDirectory: Boolean,
    sidebar: @Composable () -> Unit,
    main: @Composable () -> Unit,
) {
    // 所有首页下一级整页共用导航容器；根配对和 sheet 保持独立的呈现方式（M14）。
    // 首页始终留在同一个组合位置，返回后立即可点。
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
        Row(Modifier.fillMaxSize()) {
            if (permanentDirectory) sidebar()
            Box(Modifier.weight(1f).fillMaxHeight(), contentAlignment = Alignment.TopCenter) {
                main()
            }
        }
    }
}

/** Pages that slide in over the home list. */
internal enum class HomeOverlay { Chat, Sessions, Downloads, Pairing, OfflineHistory, Resources, RemoteDesktop, Providers, Settings }

internal data class HomeOverlayLayers(
    val base: HomeOverlay? = null,
    val top: HomeOverlay? = null,
    val overlay: HomeOverlay? = null,
) {
    val active: HomeOverlay? get() = overlay ?: top ?: base
}

internal fun resolveHomeOverlayLayers(
    launchIntroActive: Boolean,
    addingHost: Boolean,
    hasOfflineHistory: Boolean,
    presentChatOverlay: Boolean,
    allDownloadsOpen: Boolean,
    resourcesOpen: Boolean,
    sessionsOverlayOpen: Boolean,
    providersOverlayOpen: Boolean,
    settingsOverlayOpen: Boolean,
    remoteDesktopOpen: Boolean = false,
): HomeOverlayLayers {
    val base = when {
        sessionsOverlayOpen -> HomeOverlay.Sessions
        providersOverlayOpen -> HomeOverlay.Providers
        settingsOverlayOpen -> HomeOverlay.Settings
        else -> null
    }
    val top = when {
        launchIntroActive -> null
        addingHost -> HomeOverlay.Pairing
        hasOfflineHistory -> HomeOverlay.OfflineHistory
        presentChatOverlay -> HomeOverlay.Chat
        allDownloadsOpen -> HomeOverlay.Downloads
        resourcesOpen -> HomeOverlay.Resources
        else -> null
    }
    val overlay = if (!launchIntroActive && !addingHost && remoteDesktopOpen) {
        HomeOverlay.RemoteDesktop
    } else {
        null
    }
    return HomeOverlayLayers(base = base, top = top, overlay = overlay)
}

internal data class FirstDraftSend(val hostId: String?, val send: PendingSend, val source: androidx.compose.ui.geometry.Rect)

@Composable
private fun RemoteAppCompactDrawerContent(
    effectiveBotMode: Boolean,
    state: RemoteState,
    homeState: RemoteState,
    homeUi: HomeUiSnapshot?,
    hosts: List<HostSnapshot>,
    model: RemoteViewModel,
    drawerState: DrawerState,
    onCloseDrawer: () -> Unit,
    onCancelLaunchIntro: () -> Unit,
    onAddHost: () -> Unit,
    onOpenDirectRuntime: (RuntimeSummary) -> Unit,
    onOpenSessions: () -> Unit,
    onOpenProviders: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onCloseDownloads: () -> Unit,
    onNewSession: (String, String?) -> Unit,
) {
    if (effectiveBotMode) {
        OrbisBotDrawer(
            state = state,
            model = model,
            hosts = hosts,
            onSelectHost = { id ->
                onCloseDrawer()
                onCancelLaunchIntro(); model.selectHost(id)
            },
            onUnpairHost = model::unpair,
            onAddHost = {
                onCloseDrawer()
                onCancelLaunchIntro(); onAddHost()
            },
            onSelectBot = { botId ->
                onCloseDrawer()
                if (botId != state.botSnapshot?.botId) model.selectHostBot(botId)
            },
            onCreateBot = { n, a, dirs, engine ->
                onCloseDrawer()
                model.createHostBot(name = n, avatarId = a, projectDirs = dirs, engineKind = engine)
            },
            onOpenRuntime = { rt ->
                onCloseDrawer()
                onOpenDirectRuntime(rt)
            },
            onOpenSessions = {
                onCloseDrawer()
                onOpenSessions()
            },
            onOpenProviders = {
                onCloseDrawer()
                onOpenProviders()
            },
            onOpenSettings = {
                onCloseDrawer()
                onOpenSettings()
            },
            onOpenRemoteDesktop = if (onOpenRemoteDesktop != null) {
                {
                    onCloseDrawer()
                    onOpenRemoteDesktop()
                }
            } else null,
            onReconnect = model::retryFeedbackConnection,
        )
    } else {
        SessionDrawer(
            state = homeState, hosts = hosts, isOpen = drawerState.isOpen, drawerState = drawerState,
            preparedCatalog = homeUi?.catalog,
            onSelectHost = { id -> onCancelLaunchIntro(); model.selectHost(id) },
            onUnpairHost = model::unpair,
            onAddHost = { onCloseDrawer(); onCancelLaunchIntro(); onAddHost() },
            onOpenSession = { host, session ->
                onCloseDrawer()
                onCancelLaunchIntro(); onCloseDownloads(); model.openSession(host, session)
            },
            onResumeCodex = { host, session, mode ->
                onCloseDrawer()
                onCancelLaunchIntro(); onCloseDownloads(); model.openSession(host, session, mode)
            },
            onOpenHistory = { host, session ->
                onCancelLaunchIntro(); onCloseDownloads(); model.openOfflineSession(host, session)
            },
            onNewSession = { host, cwd ->
                onCloseDrawer()
                onCancelLaunchIntro()
                onNewSession(host, cwd)
            },
            onSetArchived = model::setSessionArchivedOn,
            onRequestProviders = model::refreshProviderFacts,
            onCatalogVisibility = model::setCatalogVisible,
            onNextCatalogPage = model::loadNextCatalogPage,
            onCatalogQuery = model::setCatalogQuery,
        )
    }
}

@Composable
private fun RemoteAppPermanentDirectory(
    effectiveBotMode: Boolean,
    state: RemoteState,
    homeState: RemoteState,
    homeUi: HomeUiSnapshot?,
    hosts: List<HostSnapshot>,
    model: RemoteViewModel,
    homeTab: HomeTab,
    botTabAvailable: Boolean,
    botBadgeTone: String?,
    onCancelLaunchIntro: () -> Unit,
    onAddHost: () -> Unit,
    onOpenDirectRuntime: (RuntimeSummary) -> Unit,
    onOpenSessions: () -> Unit,
    onOpenProviders: () -> Unit,
    onOpenSettings: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onCloseDownloads: () -> Unit,
    onNewSession: (String, String?) -> Unit,
    onSelectPermanentTab: (HomeTab) -> Unit,
) {
    if (effectiveBotMode) {
        Box(Modifier.width(320.dp).fillMaxHeight().testTag("permanent-directory")) {
            OrbisBotDrawer(
                state = state,
                model = model,
                hosts = hosts,
                onSelectHost = { id -> onCancelLaunchIntro(); model.selectHost(id) },
                onUnpairHost = model::unpair,
                onAddHost = onAddHost,
                onSelectBot = { botId -> if (botId != state.botSnapshot?.botId) model.selectHostBot(botId) },
                onCreateBot = { n, a, dirs, engine -> model.createHostBot(name = n, avatarId = a, projectDirs = dirs, engineKind = engine) },
                onOpenRuntime = onOpenDirectRuntime,
                onOpenSessions = onOpenSessions,
                onOpenProviders = onOpenProviders,
                onOpenSettings = onOpenSettings,
                onOpenRemoteDesktop = onOpenRemoteDesktop,
                onReconnect = model::retryFeedbackConnection,
                permanent = true,
            )
        }
    } else {
        Column(Modifier.width(320.dp).fillMaxHeight().testTag("permanent-directory")) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                SessionDrawer(
                    homeState, hosts,
                    onSelectHost = { id -> onCancelLaunchIntro(); model.selectHost(id) },
                    onUnpairHost = model::unpair, onAddHost = onAddHost,
                    onOpenSession = { host, session -> onCancelLaunchIntro(); onCloseDownloads(); model.openSession(host, session) },
                    onResumeCodex = { host, session, mode -> onCancelLaunchIntro(); onCloseDownloads(); model.openSession(host, session, mode) },
                    onOpenHistory = { host, session -> onCancelLaunchIntro(); onCloseDownloads(); model.openOfflineSession(host, session) },
                    onNewSession = { host, cwd -> onCancelLaunchIntro(); onNewSession(host, cwd) },
                    onSetArchived = model::setSessionArchivedOn, preparedCatalog = homeUi?.catalog,
                    onRequestProviders = model::refreshProviderFacts, permanent = true,
                    onCatalogVisibility = model::setCatalogVisible,
                    onNextCatalogPage = model::loadNextCatalogPage,
                    onCatalogQuery = model::setCatalogQuery,
                )
            }
            HomeTabBar(
                homeTab,
                onSelect = onSelectPermanentTab,
                reportFeedbackAnchor = false,
                settingsHasBadge = AppUpdateController.availableUpdate != null,
                showBotTab = botTabAvailable,
                botMode = effectiveBotMode,
                botBadgeTone = botBadgeTone,
            )
        }
    }
}

/** The computer's downloads page; the home, chat and history entries all open this same page. */
@Composable
private fun HostDownloadsScreen(state: RemoteState, model: RemoteViewModel, onBack: () -> Unit) {
    val active = LocalPageActive.current
    val owner = state.hostId?.let(model::connectionFor)
    DisposableEffect(owner, active) {
        owner?.setTransferFeedbackScope(downloads = active, uploadIds = emptySet())
        onDispose { owner?.setTransferFeedbackScope(downloads = false, uploadIds = emptySet()) }
    }
    DisposableEffect(owner) {
        onDispose { owner?.dismissBrowse(forDownload = true) }
    }
    DownloadedFileReaderHost(state) { open ->
        AllDownloadsScreen(
            state = state,
            onBack = onBack,
            onOpenBrowse = { owner?.openDownloadBrowser() },
            onBrowse = { owner?.browseDownloadDirectory(it) },
            onBrowseInto = { owner?.browseInto(it, forDownload = true) },
            onBrowseUp = { owner?.browseUp(forDownload = true) },
            onDismissBrowse = { owner?.dismissBrowse(forDownload = true) },
            onDownload = { owner?.downloadFile(it) },
            onRetry = { owner?.retryDownload(it) },
            onCancel = { owner?.cancelDownload(it) },
            onDelete = { owner?.deleteDownloads(it) },
            onOpen = open,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PairingScreen(
    error: String?,
    pairingInProgress: Boolean,
    pair: (String, String, String?) -> Unit,
    clearError: () -> Unit,
    onCancel: (() -> Unit)? = null,
    importCount: Int = 0,
    onOpenImports: () -> Unit = {},
) {
    val palette = LocalOrbisPalette.current
    var scannerOpen by remember { mutableStateOf(false) }
    var manualOpen by remember { mutableStateOf(false) }
    var manualCode by remember { mutableStateOf("") }
    var validationError by remember { mutableStateOf<String?>(null) }
    val chevronRotation by animateFloatAsState(if (manualOpen) 180f else 0f,
        tween(InteractionMotion.duration(InteractionMotion.Selection)), label = "pairing-manual-chevron")
    // 扫码与手动粘贴走同一条校验与连接路径。
    fun validateAndPair(raw: String): String? {
        val v2 = parsePairingQrV2(raw)
        if (v2 == null) {
            return if (parsePairingQrPayload(raw) == null) L10n.tr("二维码无效或不是 Orbis 配对二维码")
            else L10n.tr("这是旧版二维码（无端到端加密材料）：请在电脑上重新执行 orbis pair")
        }
        clearError()
        pair(v2.relayUrl, v2.code, raw)
        return null
    }
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("Orbis", fontWeight = FontWeight.SemiBold) },
                actions = { ExternalImportButton(importCount, onOpenImports) },
                navigationIcon = {
                    if (onCancel != null && !pairingInProgress) {
                        NeumorphIconButton(
                            onClick = onCancel,
                            icon = OrbisSymbols.Close,
                            contentDescription = L10n.tr("取消添加电脑"),
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier.fillMaxSize().padding(padding)
                .verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            NeumorphSurface(Modifier.size(76.dp), shape = RoundedCornerShape(20.dp), style = NeumorphStyle.Pressed) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Image(
                        painter = painterResource(R.drawable.orbis_pairing_mark),
                        contentDescription = "Orbis",
                        colorFilter = ColorFilter.tint(palette.ink),
                        modifier = Modifier.size(52.dp),
                    )
                }
            }
            Spacer(Modifier.height(18.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(L10n.tr("连接你的电脑"), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold)
                InlineInfoButton(L10n.tr("电脑端请前往 orbising.com 下载并激活 Orbis Host（完全免费），获取配对二维码后用 APP 扫描。"), L10n.tr("连接你的电脑"), "pairing-info")
            }
            Spacer(Modifier.height(28.dp))
            NeumorphActionButton(
                onClick = {
                    validationError = null
                    scannerOpen = true
                },
                text = L10n.tr("扫码配对"),
                icon = OrbisSymbols.QrCodeScanner,
                modifier = Modifier.fillMaxWidth(),
                enabled = !pairingInProgress,
            )
            Row(
                Modifier.fillMaxWidth().padding(vertical = 22.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.weight(1f).height(2.dp).clip(CircleShape).background(MaterialTheme.colorScheme.outlineVariant))
                Text(L10n.tr("手动输入"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Box(Modifier.weight(1f).height(2.dp).clip(CircleShape).background(MaterialTheme.colorScheme.outlineVariant))
            }
            NeumorphSurface(
                modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                shape = RemoteUi.ControlShape,
                style = if (manualOpen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = 0.5f,
                onClick = { manualOpen = !manualOpen },
                enabled = !pairingInProgress,
            ) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Rounded.ContentPaste, contentDescription = null, tint = MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.size(20.dp))
                    Text(L10n.tr("粘贴配对二维码内容"), modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                    Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp).rotate(chevronRotation))
                }
            }
            OrbisCollapse(expanded = manualOpen) {
                Column(Modifier.padding(top = 16.dp, start = 4.dp, end = 4.dp, bottom = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    OutlinedTextField(
                        value = manualCode,
                        onValueChange = { manualCode = it },
                        modifier = Modifier.fillMaxWidth().semantics { contentDescription = L10n.tr("配对二维码 JSON 内容") },
                        placeholder = { Text(L10n.tr("粘贴电脑端二维码的 JSON 内容")) },
                        enabled = !pairingInProgress,
                        minLines = 5,
                        maxLines = 9,
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.None,
                            autoCorrectEnabled = false,
                            keyboardType = KeyboardType.Ascii,
                        ),
                        textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    )
                    NeumorphActionButton(
                        onClick = {
                            val failure = validateAndPair(manualCode)
                            validationError = failure
                            if (failure == null) {
                                manualCode = ""
                                manualOpen = false
                            }
                        },
                        text = L10n.tr("连接"),
                        icon = Icons.Rounded.Link,
                        modifier = Modifier.fillMaxWidth(),
                        enabled = manualCode.trim().isNotEmpty() && !pairingInProgress,
                    )
                }
            }
            val notice = listOfNotNull(error, validationError).distinct().joinToString("\n")
            if (notice.isNotEmpty()) Box(Modifier.padding(top = 16.dp)) { PairingNotice(notice) }
            if (pairingInProgress) Row(
                Modifier.fillMaxWidth().padding(top = 16.dp),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(8.dp))
                Text(L10n.tr("正在连接…"), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
    if (scannerOpen) {
        QrScannerSheet(
            onPayload = { raw ->
                val failure = validateAndPair(raw)
                if (failure == null) {
                    validationError = null
                    scannerOpen = false
                }
                failure
            },
            onDismiss = { scannerOpen = false },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
private class HomePullRefreshState : PullToRefreshState {
    private val distance = Animatable(0f)

    override val distanceFraction: Float
        get() = distance.value

    override val isAnimating: Boolean
        get() = distance.isRunning

    override suspend fun animateToThreshold() {
        distance.animateTo(
            targetValue = 1f,
            animationSpec = spring(dampingRatio = 0.9f, stiffness = 520f),
        )
    }

    override suspend fun animateToHidden() {
        distance.animateTo(
            targetValue = 0f,
            animationSpec = spring(dampingRatio = 0.9f, stiffness = 420f),
        )
    }

    override suspend fun snapTo(targetValue: Float) {
        distance.snapTo(targetValue)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RuntimeListScreen(
    state: RemoteState,
    hosts: List<HostSnapshot>,
    onOpenRuntime: (String, String) -> Unit,
    onCloseRuntimes: (String, Set<String>, RuntimeClosePlan?, Boolean) -> Set<String>,
    onOpenDownloads: () -> Unit,
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onUnpairHost: (String) -> Unit = {},
    onOpenSession: (String, String) -> Unit = { _, _ -> },
    onOpenHistory: (String, String) -> Unit = { _, _ -> },
    onNewSession: (String, String?) -> Unit = { _, _ -> },
    onSetArchived: (String, String, Boolean) -> Unit = { _, _, _ -> },
    onSelectHost: (String) -> Unit,
    onAddHost: () -> Unit = {},
    onOpenStatus: () -> Unit = {},
    onRequestProviders: () -> Unit = {},
    onCatalogVisibility: (String?, Boolean) -> Unit = { _, _ -> },
    onNextCatalogPage: (String?) -> Unit = {},
    onCatalogQuery: (String?, CatalogQuery) -> Unit = { _, _ -> },
    onRetryHome: () -> Unit = {},
    launchIntro: LaunchState? = null,
    onLaunchPresented: (String) -> Unit = {},
    onDirectoryOpened: () -> Unit = {},
    preparedCatalog: List<CachedHostGroup>? = null,
    preparedSync: HomeSyncStatus? = null,
    preparedDownloadCount: Int? = null,
    importCount: Int = 0,
    onOpenImports: () -> Unit = {},
    permanentDirectory: Boolean = false,
    draftOpen: Boolean = false,
    onToggleDraft: () -> Unit = {},
    draftContent: @Composable (Boolean) -> Unit = {},
    providedDrawerState: DrawerState? = null,
    onSelectingChanged: (Boolean) -> Unit = {},
    onBack: (() -> Unit)? = null,
    onOpenBot: () -> Unit = {},
    onOpenBotSettings: () -> Unit = {},
) = OrbisMaterialTheme {
    val drawerState = providedDrawerState ?: rememberDrawerState(DrawerValue.Closed)
    val homeListState = rememberLazyListState()
    var retainDraft by remember { mutableStateOf(false) }
    var draftSlotOpen by remember { mutableStateOf(draftOpen) }
    LaunchedEffect(draftOpen) {
        if (draftOpen) { retainDraft = true; draftSlotOpen = true; homeListState.animateScrollToItem(0) }
        else {
            delay(InteractionMotion.duration(InteractionMotion.Selection).toLong()); draftSlotOpen = false
            delay(InteractionMotion.duration(InteractionMotion.Collapse).toLong()); retainDraft = false
        }
    }
    val draftRotation by animateFloatAsState(if (draftOpen) 45f else 0f,
        tween(InteractionMotion.duration(InteractionMotion.Selection)), label = "new-session-toggle")
    LaunchedEffect(launchIntro?.requestId) {
        if (launchIntro != null) {
            androidx.compose.runtime.withFrameNanos { }
            homeListState.scrollToItem((homeListState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0))
        }
    }
    val pullRefreshState = remember { HomePullRefreshState() }
    var pullRefreshing by remember { mutableStateOf(false) }
    LaunchedEffect(drawerState.targetValue) {
        if (drawerState.targetValue == DrawerValue.Open) onDirectoryOpened()
    }
    val scope = rememberCoroutineScope()
    val activeHostId = state.hostId
    val haptic = LocalHapticFeedback.current
    var selectedRuntimeIds by remember(activeHostId) { mutableStateOf(emptySet<String>()) }
    // 主页只列当前电脑的会话：多台电脑不混在一张列表里，切换入口就在下面的电脑行（ADR-0030 修订）。
    val activeHost = hosts.firstOrNull { it.hostId == activeHostId }
    val latestRuntimes = remember(state.homeSnapshot, state.closingRuntimeIds, state.botSnapshot, activeHostId, activeHost?.name) {
        // Source-page identity survives navigation; chat payloads are not a card dependency.
        activeHost?.let { host -> state.homeCards.map { HostRuntimeRow(host.hostId, host.name, it) } }.orEmpty()
    }
    var departing by remember(activeHostId) { mutableStateOf(emptyMap<String, DepartingHomeRow>()) }
    var pendingClose by remember(activeHostId, state.ledger.connection, state.agentModelEpoch, state.e2eReady) { mutableStateOf<RuntimeClosePlan?>(null) }
    var closeBlockNotice by remember(activeHostId, state.ledger.connection, state.agentModelEpoch, state.e2eReady, state.runtimeCloseNegotiated, state.runtimeViewCloseNegotiated) {
        mutableStateOf<String?>(null)
    }
    fun submitClose(hostId: String, ids: Set<String>, plan: RuntimeClosePlan?, confirmed: Boolean): Set<String> {
        val submitted = onCloseRuntimes(hostId, ids, plan, confirmed)
        departing = departing + latestRuntimes.mapIndexedNotNull { index, row ->
            if (row.runtime.runtimeId in submitted) row.runtime.runtimeId to DepartingHomeRow(row, index) else null
        }
        return submitted
    }
    // Pointer input survives a reconnect of the same card. Update its handler with
    // a lambda, not a local function reference whose equality ignores captured state.
    val currentRequestClose by rememberUpdatedState(fun(hostId: String, ids: Set<String>): Set<String> {
        val plan = state.closePlan(ids)
        if (plan?.requiresConfirmation == true) {
            pendingClose = plan
            return emptySet()
        }
        return submitClose(hostId, ids, plan, false)
    })
    val currentRequestSwipeClose by rememberUpdatedState(fun(hostId: String, card: HomeRuntimeCard): Boolean {
        if (state.hostId != hostId || !state.homeCardIsCurrent(card)) return false
        val runtimeId = card.runtime.runtimeId
        val blocked = state.legacyClaudeBackgroundCloseBlock(runtimeId)
        if (blocked != null) {
            closeBlockNotice = blocked
            return false
        }
        return state.canCloseRuntime(runtimeId) && currentRequestClose(hostId, setOf(runtimeId)).isNotEmpty()
    })
    closeBlockNotice?.let { reason ->
        AlertDialog(onDismissRequest = { closeBlockNotice = null },
            title = { Text(L10n.tr("暂不可关闭")) },
            text = { Text("$reason\n\n${L10n.tr("结束后台任务后重试，或更新电脑端 Orbis。")}") },
            confirmButton = { NeumorphTextButton(L10n.tr("知道了"), { closeBlockNotice = null }) })
    }
    pendingClose?.let { plan ->
        RuntimeCloseDialog(plan, onDismiss = { pendingClose = null }) {
            pendingClose = null
            selectedRuntimeIds -= submitClose(plan.hostId, plan.runtimeIds, plan, true)
        }
    }
    val presentedRuntimes = remember(latestRuntimes, departing) {
        latestRuntimes.toMutableList().also { rows ->
            departing.values.sortedBy { it.index }.forEach { exit ->
                if (rows.none { it.runtime.runtimeId == exit.row.runtime.runtimeId }) rows.add(exit.index.coerceAtMost(rows.size), exit.row)
            }
        }
    }
    val latestHomeRows by rememberUpdatedState(latestRuntimes)
    val visibleRuntimes = rememberViewportItems(presentedRuntimes, homeListState, activeHostId)
    val visibleIds = remember(visibleRuntimes) { visibleRuntimes.map { it.runtime.runtimeId }.toSet() }
    val closableIds = remember(visibleRuntimes, state.runtimes, state.capabilities, state.runtimeCloseNegotiated, state.runtimeViewCloseNegotiated) {
        visibleRuntimes.filter { state.canCloseRuntime(it.runtime.runtimeId) }.map { it.runtime.runtimeId }.toSet()
    }
    val selectedIds = selectedRuntimeIds.intersect(visibleIds).intersect(closableIds)
    val selecting = selectedIds.isNotEmpty()
    var selectionOrigin by remember(activeHostId) { mutableStateOf(0) }
    LaunchedEffect(selecting) { onSelectingChanged(selecting) }
    LaunchedEffect(visibleIds, closableIds) { selectedRuntimeIds = selectedRuntimeIds.intersect(visibleIds).intersect(closableIds) }
    fun toggleSelection(id: String) {
        if (id !in closableIds) return
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        selectedRuntimeIds = if (id in selectedIds) selectedIds - id else selectedIds + id
    }
    BackHandler(enabled = LocalPageActive.current && selecting && drawerState.isClosed) { selectedRuntimeIds = emptySet() }
    val screenContent: @Composable () -> Unit = {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            topBar = {
                val hasRemoteDesktopAction = state.canOpenRemoteDesktop && onOpenRemoteDesktop != null
                val homeActionCount = (if (importCount > 0) 1 else 0) + (if (hasRemoteDesktopAction) 1 else 0) + 2
                val actionCompact = homeActionCount >= 4
                val actionDiscSize = if (homeActionCount >= 3) 38.dp else 40.dp
                val actionTouchWidth = when {
                    homeActionCount >= 4 -> 40.dp
                    homeActionCount == 3 -> 44.dp
                    else -> RemoteUi.TouchTarget
                }
                TopAppBar(
                    expandedHeight = if (onBack == null) 64.dp else 56.dp,
                    horizontalPadding = if (onBack == null) 6.dp else 8.dp,
                    navigationIcon = {
                        if (onBack != null) {
                            NeumorphIconButton(
                                onClick = { if (selecting) selectedRuntimeIds = emptySet() else onBack() },
                                icon = if (selecting) OrbisSymbols.Close else OrbisSymbols.ArrowBack,
                                contentDescription = if (selecting) L10n.tr("退出多选") else L10n.tr("返回"),
                                size = 40.dp,
                            )
                        } else {
                            NeumorphIconButton(
                                onClick = { if (selecting) selectedRuntimeIds = emptySet() else if (!permanentDirectory) scope.launch { drawerState.open() } },
                                icon = if (selecting) OrbisSymbols.Close else OrbisSymbols.Menu,
                                menuMorph = selecting,
                                contentDescription = if (selecting) L10n.tr("退出多选") else L10n.tr("打开会话目录"),
                                size = 40.dp,
                            )
                        }
                    },
                    title = {
                        if (selecting) {
                            MotionText(L10n.tr("已选择 {0} 项", selectedIds.size), style = MaterialTheme.typography.titleLarge)
                        } else if (onBack != null) {
                            Text(L10n.tr("普通会话"), style = MaterialTheme.typography.titleLarge)
                        } else Column {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                OrbisWordmark()
                                Spacer(
                                    Modifier
                                        .weight(1f, fill = false)
                                        .padding(start = 6.dp)
                                        .size(85.dp, 24.dp)
                                        .cloudFinial { pullRefreshState.distanceFraction },
                                )
                            }
                            OrbisBrandTagline(
                                text = "Nothing But the Remote",
                                color = LocalOrbisPalette.current.muted.copy(alpha = 0.8f),
                                modifier = Modifier.padding(top = 1.dp),
                            )
                        }
                    },
                    actions = {
                        SelectionToolbar(selecting = selecting, contentAlignment = Alignment.CenterEnd, normal = {
                            ExternalImportButton(
                                count = importCount,
                                action = onOpenImports,
                                size = actionDiscSize,
                                compact = actionCompact,
                                minTouchWidth = actionTouchWidth,
                            )
                            if (hasRemoteDesktopAction && onOpenRemoteDesktop != null) {
                                NeumorphIconButton(
                                    onClick = onOpenRemoteDesktop,
                                    icon = OrbisSymbols.RemoteDesktop,
                                    contentDescription = L10n.tr("远程桌面"),
                                    size = actionDiscSize,
                                    compact = actionCompact,
                                    minTouchWidth = actionTouchWidth,
                                    modifier = Modifier.testTag("home-remote-desktop"),
                                )
                            }
                            // New session rises from the source list instead of creating an empty remote session.
                            DownloadStatusButton(
                                activeCount = preparedDownloadCount ?: state.downloads.count { it.value.status in setOf("queued", "downloading") },
                                enabled = true,
                                onClick = onOpenDownloads,
                                size = actionDiscSize,
                                compact = actionCompact,
                                minTouchWidth = actionTouchWidth,
                                modifier = Modifier.testTag("home-downloads"),
                            )
                            NeumorphIconButton(
                                onClick = onToggleDraft,
                                icon = OrbisSymbols.Add,
                                contentDescription = if (draftOpen) L10n.tr("收起新会话") else L10n.tr("新建会话"),
                                size = actionDiscSize,
                                compact = actionCompact,
                                minTouchWidth = actionTouchWidth,
                                modifier = Modifier.testTag("home-new-session").graphicsLayer { rotationZ = draftRotation },
                                enabled = state.canCreateSessionOn(activeHostId) || draftOpen,
                            )
                        }, selected = {
                            NeumorphTextButton(
                                text = L10n.tr("关闭"),
                                onClick = {
                                    activeHostId?.let { hostId ->
                                        val currentIds = visibleRuntimes.filter { state.homeCardIsCurrent(it.card) && state.canCloseRuntime(it.runtime.runtimeId) }
                                            .map { it.runtime.runtimeId }.toSet()
                                        selectedRuntimeIds = selectedIds - currentRequestClose(hostId, selectedIds.intersect(currentIds))
                                    }
                                },
                                enabled = state.e2eReady,
                                danger = true,
                                modifier = Modifier.semantics { contentDescription = L10n.tr("关闭选中会话") },
                            )
                        })
                    },
                )
            },
        ) { padding ->
            val scrolling = homeListState.isScrollInProgress
            val wind = rememberCloudWind(period = CloudCards.cycle, paused = scrolling)
            val hasRunning = visibleRuntimes.any { it.card.engraving() == CardEngraving.Running }
            val cardWind = if (hasRunning) rememberCloudWind(period = CloudCards.cycle, fps = 0f, paused = scrolling) else wind
            val quiet = selecting || scrolling
            val inkGain = rememberWindGain(quiet, wind != null)
            Column(Modifier.fillMaxSize().padding(padding)
                .cloudRhythm(CloudPlacement.Sessions, wind, quiet) { pullRefreshState.distanceFraction }
                .padding(horizontal = RemoteUi.PagePadding)) {
                // 一行固定高度：这一页是哪台电脑、怎么连着，以及首版列表发布后是否仍在同步；
                // 多台电脑时电脑名就是切换入口。重试只在失败时加入这一行，不移动卡片。
                val backgroundSync = if (state.homeRuntimesLoading) HomeSyncStatus.Idle else preparedSync ?: state.homeSyncStatus
                Row(
                    Modifier.fillMaxWidth().height(56.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // The switcher takes the free width (its content stays at the start), so the chip sits flush right.
                    HomeHostSwitcher(hosts, activeHostId, onSelectHost, Modifier.weight(1f))
                    // 胶囊只表达状态，不再是入口；读屏把它读成一段状态（ADR-0046 §5）。
                    Box(Modifier.testTag("home-connection-status").semantics(mergeDescendants = true) { }) {
                        ConnectionStatus(state.connection, state.e2eReady, state.path, backgroundSync)
                    }
                    if (backgroundSync is HomeSyncStatus.Failed) {
                        NeumorphIconButton(
                            onClick = onRetryHome,
                            icon = OrbisSymbols.Refresh,
                            contentDescription = if (state.e2eReady) L10n.tr("重新加载会话") else L10n.tr("重新连接"),
                            tint = MaterialTheme.colorScheme.error,
                            compact = true,
                            modifier = Modifier.semantics { stateDescription = backgroundSync.message },
                        )
                    }
                }
                state.sessionListError?.let { InlineFeedbackError(it, Modifier.padding(bottom = 8.dp).testTag("home-session-list-error")) }
                // V21：会话增删与重排不能把视口挤走。在发布新列表的同一次组合里决定位置，
                // 让 LazyColumn 这一帧就按它测量，而不是先跟着首卡跳走再拉回来。
                val homeKeys = remember(visibleRuntimes) { visibleRuntimes.map { "${it.hostId}:${it.runtime.runtimeId}" } }
                maintainListViewport(homeListState, homeKeys, activeHostId)
                // M15：与 iOS 一样下拉刷新，逻辑同失败重试；进度仍由连接胶囊或列表空态表达，指示器松手即收起。
                Box(
                    Modifier.fillMaxWidth().weight(1f).testTag("home-pull-refresh")
                        .pullToRefresh(
                            // The modifier owns the gesture; the indicator's refreshing state is
                            // separate so it can keep spinning while our softer release spring runs.
                            isRefreshing = false,
                            state = pullRefreshState,
                            enabled = !selecting,
                            onRefresh = {
                                if (!pullRefreshing) {
                                    pullRefreshing = true
                                    onRetryHome()
                                    scope.launch {
                                        try {
                                            pullRefreshState.animateToHidden()
                                        } finally {
                                            pullRefreshing = false
                                        }
                                    }
                                }
                            },
                        ),
                ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize()
                        // M15：跟随 iOS 原生 refreshable 的回弹，将整张会话列表按同一刷新距离下移；
                        // 用图层位移保留 LazyList 测量尺寸、滚动锚点和卡片手势状态。
                        .graphicsLayer {
                            translationY = pullRefreshState.distanceFraction * PullToRefreshDefaults.PositionalThreshold.toPx()
                        }
                        .testTag("home-session-list"),
                    state = homeListState,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    contentPadding = PaddingValues(top = 12.dp, bottom = 24.dp),
                ) {
                    if (draftOpen || retainDraft) item(key = "session-draft") {
                        OrbisCollapse(expanded = draftSlotOpen, clipExpanded = false) { draftContent(draftOpen) }
                    }
                    // 首版完整快照发布前列表为空：加载与失败占据空态的位置，而不是压在卡片上方。
                    if (state.homeRuntimesLoading) {
                        item(key = "status") { HomeFirstLoadStatus(preparedSync ?: state.homeSyncStatus, state.e2eReady, onRetryHome) }
                    } else if (visibleRuntimes.isEmpty() && launchIntro == null) {
                        item(key = "empty") {
                            val palette = LocalOrbisPalette.current
                            Column(
                                Modifier.fillMaxWidth().heightIn(min = 210.dp).padding(vertical = 20.dp).testTag("home-session-empty"),
                                verticalArrangement = Arrangement.Center,
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                NeumorphSurface(
                                    modifier = Modifier.size(56.dp),
                                    shape = CircleShape,
                                    style = NeumorphStyle.Pressed,
                                    shadowScale = 0.42f,
                                ) {
                                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        Icon(
                                            OrbisSymbols.ChatBubble,
                                            contentDescription = null,
                                            modifier = Modifier.size(23.dp),
                                            tint = palette.accent.copy(alpha = 0.82f),
                                        )
                                    }
                                }
                                Spacer(Modifier.height(14.dp))
                                Text(
                                    L10n.tr("暂无在线会话"),
                                    style = MaterialTheme.typography.titleMedium,
                                    color = palette.ink,
                                )
                                if (state.canCreateSessionOn(activeHostId)) {
                                    Spacer(Modifier.height(5.dp))
                                    Text(
                                        L10n.tr("点右上角 + 新建会话"),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = palette.muted,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                                if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                                    Spacer(Modifier.height(16.dp))
                                    NeumorphSurface(
                                        modifier = Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("home-empty-remote-desktop"),
                                        shape = CircleShape,
                                        style = NeumorphStyle.Raised,
                                        shadowScale = 0.45f,
                                        onClick = onOpenRemoteDesktop,
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 22.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                OrbisSymbols.RemoteDesktop,
                                                contentDescription = null,
                                                tint = MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(18.dp),
                                            )
                                            Text(
                                                L10n.tr("远程桌面"),
                                                style = MaterialTheme.typography.labelLarge,
                                                color = MaterialTheme.colorScheme.primary,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                        itemsIndexed(
                            visibleRuntimes,
                            key = { _, row -> "${row.hostId}:${row.runtime.runtimeId}" },
                        ) { rowIndex, row ->
                            val runtime = row.runtime
                            val departure = departing[runtime.runtimeId]
                            val cardCurrent = !draftOpen && departure == null && state.homeCardIsCurrent(row.card)
                            val canClose = cardCurrent && state.canCloseRuntime(runtime.runtimeId)
                            val swipeExplainsBlock = cardCurrent && state.legacyClaudeBackgroundCloseBlock(runtime.runtimeId) != null
                            val canSwipeClose = canClose || swipeExplainsBlock
                            val currentCardIsCurrent by rememberUpdatedState(cardCurrent)
                            var touchPressed by remember { mutableStateOf(false) }
                            var touchOrigin by remember(runtime.sessionId) { mutableStateOf<Offset?>(null) }
                            var opening by remember { mutableStateOf(false) }
                            val currentOpenRuntime by rememberUpdatedState(onOpenRuntime)
                            LaunchedEffect(opening, selecting) {
                                if (opening) {
                                    if (!selecting && currentCardIsCurrent) {
                                        // A quick tap can press and release in one frame. Paint the
                                        // depressed card before navigation starts composing the chat.
                                        androidx.compose.runtime.withFrameNanos { }
                                        androidx.compose.runtime.withFrameNanos { }
                                        if (currentCardIsCurrent) currentOpenRuntime(row.hostId, runtime.runtimeId)
                                    }
                                    opening = false
                                }
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth().then(if (departure != null) Modifier.clearAndSetSemantics { } else Modifier).animateItem(
                                    // HOME-STABILITY-01: viewport corrections reset LazyList's animation
                                    // history. Existing cards must stay opaque when that history restarts.
                                    fadeInSpec = null,
                                    fadeOutSpec = tween(InteractionMotion.duration(InteractionMotion.State)),
                                    placementSpec = tween(InteractionMotion.duration(InteractionMotion.State))),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(0.dp),
                            ) {
                                SwipeCloseBox(
                                    modifier = Modifier.weight(1f), enabled = canSwipeClose, selecting = selecting,
                                    identity = runtime.sessionId to runtime.agentKind,
                                    progressTag = "home-close-progress-${runtime.runtimeId}",
                                    departure = departure?.token,
                                    onDeparted = {
                                        if (departing[runtime.runtimeId]?.token == departure?.token) {
                                            departing = departing - runtime.runtimeId
                                        }
                                    },
                                    onClose = { currentRequestSwipeClose(row.hostId, row.card) },
                                    needsReview = { state.closeImpact(runtime.runtimeId)?.needsConfirmation == true },
                                    viewOnly = runtime.viewOnlyClose, swipeExplainsBlock = swipeExplainsBlock,
                                ) { swipe, dragging ->
                                    val decorate = wind != null && cardCurrent && !dragging && !selecting
                                    val contact = if (decorate) touchOrigin else null
                                    NeumorphSurface(
                                        modifier = swipe.graphicsLayer { alpha = if (draftOpen) 0.4f else 1f }
                                            .testTag("home-runtime-${runtime.runtimeId}")
                                            .semantics { selected = runtime.runtimeId in selectedIds }
                                            .immediatePressFeedback(!selecting && cardCurrent, onContact = { touchOrigin = it }) { touchPressed = it },
                                        shape = RoundedCornerShape(24.dp),
                                        enabled = cardCurrent,
                                        shadowScale = if (contact != null && touchPressed) 0.38f else 0.65f,
                                        style = if (!selecting && (touchPressed || opening)) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                        pressedColor = androidx.compose.ui.graphics.lerp(MaterialTheme.colorScheme.surface, MaterialTheme.colorScheme.onSurface, 0.05f),
                                        selectionSelected = runtime.runtimeId in selectedIds,
                                        selectionMode = selecting && canClose,
                                        onClick = {
                                            if (selecting) { if (canClose) toggleSelection(runtime.runtimeId) }
                                            else if (!dragging && !opening) opening = true
                                        },
                                        onLongClick = if (!canClose) null else ({
                                            if (runtime.runtimeId !in selectedIds) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            if (!selecting) selectionOrigin = rowIndex
                                            selectedRuntimeIds = selectedIds + runtime.runtimeId
                                        }),
                                        contentInset = 16.dp,
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth()
                                                .cloudEngraving(row.card.engraving(), cardWind, selecting && canClose,
                                                    settling = decorate && row.card.error == null && runtime.presentationStatus == "idle",
                                                    session = runtime.sessionId ?: runtime.runtimeId, gain = inkGain)
                                                .cloudGlaze(contact, touchPressed) { if (!touchPressed) touchOrigin = null }.padding(16.dp),
                                            verticalAlignment = Alignment.Top,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            AgentKindEmblem(runtime.agentKind, 40.dp)
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                                MotionText(row.card.title, style = MaterialTheme.typography.titleMedium,
                                                    fontWeight = FontWeight.SemiBold, minLines = 2, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                                MiddleEllipsizedText(runtime.cwd,
                                                    MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                                    MaterialTheme.colorScheme.onSurfaceVariant)
                                                Row(Modifier.fillMaxWidth().heightIn(min = 20.dp), verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                                    Text(runtime.model?.let(::modelLabel)?.takeIf(String::isNotBlank)
                                                        ?: agentTitle(runtime.agentKind),
                                                        modifier = Modifier.weight(1f),
                                                        style = MaterialTheme.typography.labelSmall, color = agentKindAccent(runtime.agentKind),
                                                        maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                                                    if (row.card.hasPendingInteraction) {
                                                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                                                            Icon(OrbisSymbols.Error, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(14.dp))
                                                            Text(L10n.tr("待确认"), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelMedium,
                                                                fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
                                                        }
                                                    } else RuntimeStatus(runtime.presentationStatus, title = runtime.presentationTitle)
                                                }
                                                row.card.error?.let { cardError ->
                                                    StatusWithInfo(
                                                        L10n.tr("操作未完成"),
                                                        cardError,
                                                        modifier = Modifier.testTag("home-card-error-${runtime.runtimeId}"),
                                                        error = true,
                                                    )
                                                }
                                            }
                                            OrbisSelectionIndicator(runtime.runtimeId in selectedIds, selecting && canClose,
                                                kotlin.math.abs(rowIndex - selectionOrigin))
                                        }
                                    }
                                }
                            }
                        }
                        launchIntro?.let { intro ->
                            item(key = "new-session-" + intro.requestId) { NewSessionMotionCard(intro) { onLaunchPresented(intro.requestId) } }
                        }
                    }
                PullToRefreshDefaults.Indicator(
                    state = pullRefreshState,
                    isRefreshing = pullRefreshing,
                    modifier = Modifier.align(Alignment.TopCenter),
                    containerColor = MaterialTheme.colorScheme.surface,
                    color = MaterialTheme.colorScheme.primary,
                )
                }
            }
        }
    }
    if (providedDrawerState == null) {
        ModalNavigationDrawer(
            drawerState = drawerState,
            gesturesEnabled = !selecting && !permanentDirectory,
            drawerContent = {
                if (!permanentDirectory) SessionDrawer(
                    state = state, hosts = hosts, isOpen = drawerState.isOpen, drawerState = drawerState, preparedCatalog = preparedCatalog,
                    onSelectHost = onSelectHost, onUnpairHost = onUnpairHost, onAddHost = onAddHost,
                    onSetArchived = onSetArchived, onRequestProviders = onRequestProviders,
                    onCatalogVisibility = onCatalogVisibility, onNextCatalogPage = onNextCatalogPage, onCatalogQuery = onCatalogQuery,
                    onOpenSession = { host, session -> scope.launch { drawerState.close() }; onOpenSession(host, session) },
                    onOpenHistory = onOpenHistory,
                    onNewSession = { host, cwd -> scope.launch { drawerState.close() }; onNewSession(host, cwd) },
                )
            },
        ) { screenContent() }
    } else screenContent()
}

/** Before the first complete snapshot the list is empty, so its own area says why: loading or a retryable failure. */
@Composable
private fun HomeFirstLoadStatus(sync: HomeSyncStatus, e2eReady: Boolean, onRetry: () -> Unit) {
    Column(Modifier.fillMaxWidth().heightIn(min = 180.dp).testTag("home-session-status"),
        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        if (sync is HomeSyncStatus.Failed) {
            Icon(OrbisSymbols.Error, contentDescription = null, modifier = Modifier.size(44.dp),
                tint = MaterialTheme.colorScheme.error)
            Spacer(Modifier.height(14.dp))
            Text(sync.message, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                textAlign = TextAlign.Center)
            Spacer(Modifier.height(20.dp))
            NeumorphActionButton(
                onClick = onRetry,
                text = if (e2eReady) L10n.tr("重新加载") else L10n.tr("重新连接"),
                icon = OrbisSymbols.Refresh,
                modifier = Modifier.fillMaxWidth()
                    .semantics { contentDescription = if (e2eReady) L10n.tr("重新加载会话") else L10n.tr("重新连接") },
            )
        } else {
            HomeSessionSkeleton()
            Spacer(Modifier.height(12.dp))
            Text(L10n.tr("正在加载会话…"), style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** The card keys the home list last laid out, to place the viewport when they change. */

/** One home-screen card and the computer that serves it. */
private data class DepartingHomeRow(val row: HostRuntimeRow, val index: Int, val token: String = java.util.UUID.randomUUID().toString())

private data class HostRuntimeRow(
    val hostId: String,
    val hostName: String,
    val card: HomeRuntimeCard,
) { val runtime: RuntimeSummary get() = card.runtime }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HistoryPagingHeader(
    phase: SessionReadPhase?,
    error: String?,
    feedback: String?,
    onLoad: () -> Unit,
) {
    if (phase?.active == true) {
        Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
            Text(
                L10n.tr("正在加载更早的历史…"),
                modifier = Modifier.padding(top = 8.dp),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        return
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when {
            phase == SessionReadPhase.FAILED && error != null -> WarningCard(feedback ?: error)
            feedback != null -> WarningCard(feedback)
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                if (phase == SessionReadPhase.FAILED) L10n.tr("历史加载失败") else L10n.tr("还有更早的历史"),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            TextButton(onClick = onLoad) {
                Text(if (phase == SessionReadPhase.FAILED) L10n.tr("重试") else L10n.tr("加载"))
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OfflineHistoryScreen(
    state: RemoteState,
    sessionId: String?,
    model: RemoteViewModel,
    onBack: () -> Unit,
) {
    val graph = sessionId?.let(state::sessionGraphForSession)
    val projection = rememberChatPresentation(ChatPresentationRequest(
        ChatPresentationIdentity(state.hostId, "offline:$sessionId", sessionId, 0),
        emptyList(), emptyMap(), emptyMap(), emptyMap(), graph,
        showToolOutput = AppChatPreferences.showToolOutput))
    val presentation = projection?.presentation ?: ConversationPresentation(emptyList(), emptyMap())
    val messageTurnTimings = projection?.timings.orEmpty()
    val chatItems = projection?.items.orEmpty()
    val rowResources = rememberChatRowResources(ChatResourcesRequest(projection, state.downloads, emptySet(), emptySet(), false))
    val historyKey = sessionId?.let { "offline:$it" }
    val historyState = historyKey?.let(state.sessionHistory::get)
    val historyRead = historyKey?.let(state::historyReadForWindow)
    val firstRead = historyKey?.let { state.sessionReadForWindow(it, SessionReadKind.FIRST_PAGE) }
    val listState = remember(historyKey) { LazyListState() }
    var historyPagingFeedback by remember(historyKey) { mutableStateOf<String?>(null) }
    var historyAnchorIndex by remember(historyKey) { mutableStateOf<Int?>(null) }
    var historyAnchorOffset by remember(historyKey) { mutableStateOf(0) }
    var historyAnchorCount by remember(historyKey) { mutableStateOf(0) }
    var historyAnchorOperationId by remember(historyKey) { mutableStateOf<String?>(null) }
    fun loadHistoryPage() {
        val key = historyKey ?: return
        val index = listState.firstVisibleItemIndex
        val offset = listState.firstVisibleItemScrollOffset
        val count = listState.layoutInfo.totalItemsCount
        val accepted = model.loadOlderHistory(key)
        if (accepted.operationId == null) {
            historyPagingFeedback = accepted.rejection ?: L10n.tr("历史加载请求未启动，请重试")
            return
        }
        historyPagingFeedback = null
        historyAnchorIndex = index
        historyAnchorOffset = offset
        historyAnchorCount = count
        historyAnchorOperationId = accepted.operationId
    }
    val pagingBlocked by rememberUpdatedState(
        historyKey == null || historyState?.hasOlder != true || historyRead?.phase?.active == true ||
            historyRead?.phase == HistoryReadPhase.FAILED || historyAnchorIndex != null
    )
    val currentLoadHistoryPage by rememberUpdatedState { loadHistoryPage() }
    // ADR-0041：只有「滚进顶部」的边沿才加载下一页；加载完成不自动续页。
    LaunchedEffect(historyKey) {
        historyPagingRequests({ listState.firstVisibleItemIndex }) { pagingBlocked }
            .collect { currentLoadHistoryPage() }
    }
    LaunchedEffect(projection, state.historyReads, historyAnchorOperationId) {
        val anchorIndex = historyAnchorIndex ?: return@LaunchedEffect
        val operation = historyAnchorOperationId?.let(state.historyReads::get)
        if (operation?.phase?.active == true) return@LaunchedEffect
        if (operation?.phase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED) &&
            projection?.input?.graph !== graph) return@LaunchedEffect
        try {
            val itemCount = listState.layoutInfo.totalItemsCount
            if (operation?.phase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED) &&
                itemCount > historyAnchorCount) {
                listState.scrollToItem(anchorIndex + itemCount - historyAnchorCount, historyAnchorOffset)
            }
        } finally {
            historyAnchorIndex = null
            historyAnchorOperationId = null
        }
    }
    val readonlyBotIdentity = remember(sessionId, state.botSnapshot) {
        resolveBotChatIdentity(runtimeId = sessionId, runtime = null, snap = state.botSnapshot)
    }
    CompositionLocalProvider(LocalBotChatIdentity provides readonlyBotIdentity) {
    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = {
                    NeumorphIconButton(
                        onClick = onBack,
                        icon = OrbisSymbols.ArrowBack,
                        contentDescription = L10n.tr("返回会话目录"),
                        size = 40.dp,
                    )
                },
                title = {
                    Column {
                        Text(
                            state.sessionDisplayName(sessionId),
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        AgentLabel(LocalAgentBrand.current, suffix = L10n.tr("只读历史"))
                    }
                },
            )
        },
    ) { padding ->
        val offlineRuntimeId = "offline-$sessionId"
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
            // 轮次间距与在线会话一致。
            verticalArrangement = Arrangement.spacedBy(24.dp),
        ) {
            historyKey?.let { state.conversations[it]?.systemNotice }?.let { notice -> item { NoticeCard(notice) } }
            if (historyState?.hasOlder == true || historyRead?.phase?.active == true) item(key = "history-paging") {
                HistoryPagingHeader(historyRead?.phase, historyRead?.error, historyPagingFeedback, ::loadHistoryPage)
            }
            if (firstRead?.phase?.active == true) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
            if (firstRead?.phase == SessionReadPhase.FAILED) item {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    WarningCard(firstRead.error ?: L10n.tr("本地首屏读取失败"))
                    TextButton(onClick = { model.selectOfflineSession(sessionId) }) { Text(L10n.tr("重试读取")) }
                }
            } else if (firstRead?.phase?.active != true) {
                (projection?.error ?: if (graph == null) L10n.tr("本地没有可用的历史缓存") else null)?.let {
                    item { WarningCard(L10n.tr("历史记录加载失败：{0}", it)) }
                }
            }
            if (historyRead?.phase == HistoryReadPhase.FAILED && historyState?.hasOlder != true) item {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    WarningCard(historyPagingFeedback ?: historyRead.error ?: L10n.tr("历史记录加载失败"))
                    TextButton(onClick = { loadHistoryPage() }) { Text(L10n.tr("重试历史加载")) }
                }
            }
            if (historyPagingFeedback != null && historyState?.hasOlder != true && historyRead?.phase != HistoryReadPhase.FAILED) {
                item { WarningCard(historyPagingFeedback!!) }
            }
            items(chatItems, key = ChatListItem::key) { item ->
                when (item) {
                    is ChatListItem.UserMessage -> UserMessageCard(
                        runtimeId = offlineRuntimeId,
                        message = item.message,
                        downloads = rowResources?.rows?.get(item.key)?.downloads.orEmpty(),
                        downloadArtifact = { artifact -> model.downloadArtifact(artifact) },
                        // 只读历史里的文件同样能下载：点击路径就是「请 Host 把这个文件发过来」（§9.4）。
                        downloadFile = { path -> model.downloadFile(path) },
                    )

                    is ChatListItem.AssistantTurn -> AssistantTurnCard(
                        cardId = item.key,
                        runtimeId = offlineRuntimeId,
                        messages = item.messages,
                        turnTiming = projection?.cardTimingsByKey?.get(item.key)
                            ?: groupTurnTiming(item.completedMessageIds.mapNotNull { messageTurnTimings[it] }),
                        nowMs = System.currentTimeMillis(),
                        toolActivities = emptyMap(),
                        toolResults = presentation.toolResults,
                        downloads = rowResources?.rows?.get(item.key)?.downloads.orEmpty(),
                        downloadArtifact = { artifact -> model.downloadArtifact(artifact) },
                        downloadFile = { path -> model.downloadFile(path) },
                    )
                }
            }
        }
    }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatScreen(
    state: RemoteState,
    model: RemoteViewModel,
    scrollState: LazyListState? = null,
    executeSlash: (String, String) -> String? = model::executeSlashCommand,
    firstDraftSend: FirstDraftSend? = null,
    onFirstDraftSend: () -> Unit = {},
    onAbandonLaunch: (String) -> Unit = {},
    isBotMainChat: Boolean = false,
    overrideRuntimeId: String? = null,
    botChipScrollState: androidx.compose.foundation.ScrollState? = null,
    onOpenBotSettings: () -> Unit = {},
    onOpenBotDrawer: (() -> Unit)? = null,
    showBotDrawerButton: Boolean = false,
    onOpenWorkbench: () -> Unit = {},
    onOpenRemoteDesktop: (() -> Unit)? = null,
    onBackOverride: (() -> Unit)? = null,
) {
    val runtimeId = overrideRuntimeId ?: state.selectedRuntimeId ?: return
    val actionHaptic = rememberActionHaptic()
    val runtime = state.runtimes[runtimeId] ?: (if (isBotMainChat) resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)?.takeIf { it.runtimeId == runtimeId } else null)
    // ADR-0049 §6.8：启动中的会话用占位身份进入聊天页，可以写草稿和发送，消息等会话上线后再提交。
    val launch = state.launchPage.takeUnless { isBotMainChat }
    val launchOpen = launch != null && launch.failure == null && !launch.endingWait
    val kimiCode = isKimiCode(runtime?.agentKind ?: launch?.target?.get("agentKind"), runtimeId)
    val sessionId = runtime?.sessionId
    // The embedded page may outlive selection (drawer, worker overlay, switching bots).
    val ownsComposer = !isBotMainChat || state.ownsBotComposer(runtimeId, sessionId)
    fun ownsCurrentComposer(): Boolean = !isBotMainChat || model.ownsBotComposer(state.hostId, runtimeId, sessionId)
    // 启动页还没有 Runtime：本地行与发送飞入按启动请求的会话归属（恢复时是原会话，新建时是占位身份）。
    val pageSessionId = sessionId ?: launch?.let { it.resumed ?: it.placeholder }
    val conversation = state.conversations[runtimeId] ?: RuntimeConversation()
    // V13：恢复已有会话的启动页先显示本地缓存的历史（与 iOS 沿用缓存会话页一致），会话上线后由真实会话接替。
    val launchCache = launch?.resumed?.let(state::sessionGraphForSession)
    val rewindCommands = state.capabilities[runtimeId]?.commands.orEmpty()
    val rewindGraph = state.sessionGraphForRuntime(runtimeId) ?: sessionId?.let(state::sessionGraphForSession)
    val rewindOptions = remember(rewindCommands, rewindGraph?.display) { userMessageRewindOptions(rewindCommands, rewindGraph) }
    val activeTurn = conversation.activeTurnId?.let(conversation.turnTimings::get)
    var timerNow by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(activeTurn?.turnId, activeTurn?.startedAt) {
        while (activeTurn != null) {
            timerNow = System.currentTimeMillis()
            delay(1_000)
        }
    }
    var sharedWorkspaceOpen by remember { mutableStateOf(false) }
    var sharedWorkspaceFullScreen by remember { mutableStateOf(false) }
    var sharedWorkspaceUnreadBadge by remember { mutableStateOf(false) }
    val presentationIdentity = ChatPresentationIdentity(state.hostId, runtimeId, pageSessionId, state.sessionBranchGenerations[runtimeId] ?: 0)
    val previewConnection = model.filePreviewConnection(state.hostId).takeIf { runtime != null }
    val previewActions = remember(previewConnection, presentationIdentity) {
        previewConnection?.let { owner ->
            FilePreviewActions(
                preview = owner.browserPreview,
                session = "$runtimeId\u0000$pageSessionId\u0000${state.sessionBranchGenerations[runtimeId] ?: 0}",
                open = { key ->
                    if (model.filePreviewConnection(owner.hostId) === owner) owner.openFilePreview(runtimeId, sessionId, key)
                },
                thumbnails = owner.imageThumbnails,
                openFullScreen = { key, thumb ->
                    if (model.filePreviewConnection(owner.hostId) === owner) owner.openFilePreview(runtimeId, sessionId, key, fullScreen = true, thumbnail = thumb)
                },
                openThumbnail = { key, data ->
                    if (model.filePreviewConnection(owner.hostId) === owner) owner.openThumbnailPreview(runtimeId, sessionId, key, data)
                },
            )
        }
    }
    val fallbackGraph = if (conversation.messages.isEmpty()) {
        (if (launch != null) launchCache else null) ?: rewindGraph
    } else null
    val presentationRequest = ChatPresentationRequest(
        presentationIdentity,
        conversation.messages, conversation.turnTimings, conversation.tools, state.pendingSends,
        fallbackGraph,
        showToolOutput = AppChatPreferences.showToolOutput)
    val projection = rememberChatPresentation(presentationRequest)
    val currentProjection = projection?.forInput(presentationRequest)
    val projectionError = currentProjection?.error
    val presentation = projection?.presentation ?: ConversationPresentation(emptyList(), emptyMap())
    val chatItems = projection?.items.orEmpty()
    val rowResources = rememberChatRowResources(ChatResourcesRequest(projection, state.downloads,
        conversation.streamingMessageIds, conversation.finishedMessageIds,
        state.e2eReady && conversation.sourceReady && !conversation.isChatSyncing))
    val messageTurnTimings = projection?.timings.orEmpty()
    val turnIdsByMessageId = projection?.turnIds.orEmpty()
    val allTurnIdsByMessageId = projection?.allTurnIdsByMessage.orEmpty()
    val turnChangeProjection = rememberTurnChangePresentation(TurnChangePresentationRequest(
        TurnChangePresentationIdentity(runtimeId, pageSessionId, state.sessionBranchGenerations[runtimeId] ?: 0),
        projection?.items.orEmpty(), turnIdsByMessageId,
        state.turnChanges[runtimeId]?.summaries.orEmpty(),
        allTurnIdsByMessageId = allTurnIdsByMessageId))
    val truncatedContent = projection?.truncated
    val chatItemIndexById = projection?.indexByMessage.orEmpty()
    val orphanTools = projection?.orphanTools.orEmpty()
    // 下载不属于任何会话：会话页的下载按钮显示的是这台电脑全部在途任务。
    val activeDownloadCount = rowResources?.activeDownloads ?: 0
    // Enter at the cached tail; laying out the oldest card and then jumping doubles first-frame work.
    val listOwnerKey = if (isBotMainChat) runtimeId else sessionId
    val listState = scrollState ?: remember(runtimeId, listOwnerKey) {
        LazyListState(firstVisibleItemIndex = chatItems.size + orphanTools.size,
            firstVisibleItemScrollOffset = if (chatItems.isEmpty()) 0 else Int.MAX_VALUE)
    }
    // Projection identity is the change signal. Collection keys would compare long
    // message bodies on Main again, after the worker already computed their view.
    LaunchedEffect(runtimeId, sessionId, listState, projection, state.connection) {
        snapshotFlow { listState.layoutInfo.visibleItemsInfo.map { it.key }.toSet() }.collect { visible ->
            val entries = visible.mapNotNull { projection?.byKey?.get(it) }.flatMap { item -> when (item) {
                is ChatListItem.UserMessage -> listOf(item.message.messageId)
                is ChatListItem.AssistantTurn -> (item.messages.map { it.messageId } + item.completedMessageIds).distinct()
            } }
            val turnIds = entries.flatMapTo(linkedSetOf()) { id ->
                allTurnIdsByMessageId[id] ?: listOfNotNull(turnIdsByMessageId[id])
            }.toList()
            model.requestChangeSummaries(runtimeId, entries, turnIds)
        }
    }
    val sourceRead = state.sessionReadForWindow(runtimeId, SessionReadKind.SOURCE)
    val firstRead = state.sessionReadForWindow(runtimeId, SessionReadKind.FIRST_PAGE)
    val firstReadError = firstRead?.takeIf { it.phase == SessionReadPhase.FAILED &&
        conversation.messages.isEmpty() && sourceRead?.phase?.active != true }?.error
    val refreshTasksPending = sourceRead?.phase?.active == true
    val displayReadPending = refreshTasksPending || firstRead?.phase?.active == true
    val botFirstPageFailed = isBotMainChat && (firstReadError != null || projectionError != null ||
        (!displayReadPending && (conversation.chatSyncError != null || runtimeId in state.sessionSyncFailures)))
    val awaitingInitialChatSync = chatItems.isEmpty() && projection?.hasSourceMessages != true && !conversation.hasLiveSnapshot && !botFirstPageFailed && firstReadError == null &&
        (displayReadPending || runtimeId in state.sessionSyncRequests || !state.e2eReady || (state.e2eReady && runtime != null))
    var showChatSyncPlaceholder by remember(runtimeId) { mutableStateOf(false) }
    LaunchedEffect(runtimeId, awaitingInitialChatSync) {
        if (!awaitingInitialChatSync) {
            showChatSyncPlaceholder = false
        } else {
            delay(160)
            showChatSyncPlaceholder = true
        }
    }
    val historyState = state.sessionHistory[runtimeId]
    val historyRead = state.historyReadForWindow(runtimeId)
    val rangeError = state.sessionRangeFailures[sessionRangeFailureKey(runtimeId, "catchup")]
    // One reserved status slot: display sync and error updates never insert transcript rows.
    val chatHeaderCount = 1
    val viewportMotion = remember(runtimeId, sessionId) { ChatViewportMotion() }
    // A catch-up can connect a large cached prefix in one projection. LazyColumn's nearby-key
    // lookup may then lose the old row. Capture its key before the new list is laid out.
    val previousRows = remember(runtimeId, sessionId) { arrayOfNulls<Map<String, ChatListItem>>(1) }
    val projectionAnchor = remember(listState, projection, chatHeaderCount, orphanTools.size, displayReadPending, sourceRead?.operationId) {
        listState.layoutInfo.visibleItemsInfo.firstOrNull { projection?.byKey?.containsKey(it.key) == true || previousRows[0]?.containsKey(it.key) == true }
            ?.let { ChatReadingAnchor(it.key as String, it.index, -it.offset, viewportMotion.generation) }
    }
    SideEffect {
        if (projection != null) previousRows[0] = projection.byKey
    }
    // Capture before a replacement is laid out, including when the new projection is empty.
    var refreshAnchorOperationId by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    val refreshStartAnchor = remember(runtimeId, sessionId, sourceRead?.operationId) { projectionAnchor }
    var historyAnchorMessageId by remember(presentationIdentity) { mutableStateOf<String?>(null) }
    var historyAnchorIndex by remember(presentationIdentity) { mutableStateOf<Int?>(null) }
    var historyAnchorPending by remember(presentationIdentity) { mutableStateOf(false) }
    var historyAnchorOperationId by remember(presentationIdentity) { mutableStateOf<String?>(null) }
    var historyAnchorOffset by remember(presentationIdentity) { mutableStateOf(0) }
    var historyAnchorGeneration by remember(presentationIdentity) { mutableStateOf(0L) }
    var historyPagingFeedback by remember(presentationIdentity) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val sendFlight = remember(state.hostId, runtimeId, sessionId) { MessageSendFlightState(scope) }
    LaunchedEffect(firstDraftSend?.send?.messageId, runtimeId, sessionId) {
        val first = firstDraftSend ?: return@LaunchedEffect
        delay(InteractionMotion.duration(InteractionMotion.Page).toLong())
        val current = state.pendingSends[first.send.messageId] ?: first.send.copy(sessionId = state.launchSessions[first.send.sessionId] ?: first.send.sessionId)
        if (first.hostId == state.hostId && current.sessionId == pageSessionId) {
            onFirstDraftSend(); sendFlight.launch(current, true, first.source)
        }
    }
    var initialPositioned by remember(runtimeId, sessionId) { mutableStateOf(false) }
    val lineHeightPx = with(LocalDensity.current) { MaterialTheme.typography.bodyLarge.lineHeight.toPx() }
    var following by remember(runtimeId, sessionId) { mutableStateOf(true) }
    val replyArrivals = remember(state.hostId, runtimeId, sessionId) { ReplyCardArrivals() }
    replyArrivals.observe(projection?.arrivalRows.orEmpty(), initialPositioned && state.e2eReady && conversation.sourceReady && !conversation.isChatSyncing && !displayReadPending,
        following, android.os.SystemClock.uptimeMillis())
    var hasBrowsed by remember(presentationIdentity) { mutableStateOf(false) }
    var lastScrollTowardEarlier by remember(presentationIdentity) { mutableStateOf(false) }
    var userScrolling by remember(runtimeId, sessionId) { mutableStateOf(false) }
    val dragging by listState.interactionSource.collectIsDraggedAsState()
    val currentHistoryPending by rememberUpdatedState(historyAnchorPending)
    LaunchedEffect(dragging, presentationIdentity) {
        if (dragging) {
            following = false
            hasBrowsed = true
            userScrolling = true
            viewportMotion.moved()
        }
    }
    val distanceToBottom by remember(listState) {
        derivedStateOf {
            val layout = listState.layoutInfo
            val last = layout.visibleItemsInfo.lastOrNull()
            chatBottomDistance(last?.index ?: -1, layout.totalItemsCount,
                (last?.offset ?: 0) + (last?.size ?: 0), layout.viewportEndOffset, layout.afterContentPadding)
        }
    }
    val scrollIntent = remember(presentationIdentity) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y != 0f) {
                    lastScrollTowardEarlier = available.y > 0f
                    following = false
                    hasBrowsed = true
                    userScrolling = true
                    viewportMotion.moved()
                }
                return Offset.Zero
            }
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                // Includes inertia. LazyColumn maintains the current key/offset inside its
                // measure pass; asynchronous history/refresh jobs must not restore an older one.
                if (consumed.y != 0f) viewportMotion.moved()
                return Offset.Zero
            }
        }
    }
    LaunchedEffect(runtimeId, sessionId, listState) {
        snapshotFlow { Triple(distanceToBottom, listState.isScrollInProgress || dragging, listState.layoutInfo.totalItemsCount) }
            .collect { (distance, scrolling, count) ->
                if (userScrolling) {
                    if (!scrolling) {
                        userScrolling = false
                        following = !currentHistoryPending && distance < lineHeightPx
                        if (following) hasBrowsed = false
                    }
                } else if (!scrolling && count > chatHeaderCount) {
                    if (following && distance > 0.5f) {
                        androidx.compose.runtime.withFrameNanos { }
                        val latestCount = listState.layoutInfo.totalItemsCount
                        if (following && !userScrolling && !listState.isScrollInProgress && !dragging && latestCount > chatHeaderCount) {
                            listState.scrollToItem(latestCount - 1, Int.MAX_VALUE)
                        }
                    }
                    // A layout change (including an empty recovery projection) is not a
                    // request to follow. Only an actual user scroll ending near the tail is.
                }
            }
    }
    var composerValue by remember(runtimeId, sessionId, state.deviceId) {
        val draft = model.loadDraft(runtimeId)
        mutableStateOf(TextFieldValue(draft, selection = TextRange(draft.length)))
    }
    val input = composerValue.text
    fun setComposerInput(text: String, selectionUtf16: Int = text.length) {
        composerValue = TextFieldValue(text, selection = TextRange(selectionUtf16.coerceIn(0, text.length)))
    }
    if (isBotMainChat) LaunchedEffect(presentationIdentity, state.botBusy, ownsComposer) {
        if (!state.botBusy && ownsComposer) {
            state.hostId?.let(model::connectionFor)?.adoptOpeningDraft(runtimeId, sessionId)?.let { setComposerInput(it) }
        }
    }
    fun insertWorkspaceReference(hostPath: String) {
        val mention = computerPathReferenceText(hostPath)
        val current = composerValue.text
        val leading = if (current.isNotEmpty() && !current.last().isWhitespace()) " " else ""
        val next = "$current$leading$mention "
        setComposerInput(next, next.length)
        model.saveDraft(runtimeId, next)
    }
    val currentSessionCwd = if (isBotMainChat) state.botSnapshot?.projectDirs?.firstOrNull().orEmpty() else runtime?.cwd.orEmpty()
    fun openInWorkspace(rawPath: String, openPreviewIfFile: Boolean) {
        if (!state.supportsSharedWorkspace) return
        if (model.locateSharedWorkspace(
                path = rawPath,
                cwd = currentSessionCwd.ifBlank { null },
                openPreviewIfFile = openPreviewIfFile,
            )
        ) {
            sharedWorkspaceUnreadBadge = false
            if (openPreviewIfFile) {
                sharedWorkspaceFullScreen = true
            } else if (!sharedWorkspaceOpen) {
                sharedWorkspaceFullScreen = false
            }
            sharedWorkspaceOpen = true
        }
    }
    val chatScreenWidthDp = androidx.compose.ui.platform.LocalConfiguration.current.screenWidthDp
    val isTabletWorkspaceSplit = chatScreenWidthDp >= 840 && sharedWorkspaceOpen && state.supportsSharedWorkspace
    val workspaceRuntimeWorking = runtime?.status in setOf("running", "compacting", "starting", "background")
    var prevWorkspaceRuntimeWorking by remember(runtimeId) { mutableStateOf(workspaceRuntimeWorking) }
    LaunchedEffect(workspaceRuntimeWorking) {
        if (prevWorkspaceRuntimeWorking && !workspaceRuntimeWorking && !sharedWorkspaceOpen && state.supportsSharedWorkspace) {
            sharedWorkspaceUnreadBadge = true
        }
        prevWorkspaceRuntimeWorking = workspaceRuntimeWorking
    }
    var computerPathPickerOpen by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var pendingPathTriggerIndex by remember(runtimeId, sessionId) { mutableStateOf<Int?>(null) }
    var mcpMentionPickerOpen by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var pendingMcpTriggerIndex by remember(runtimeId, sessionId) { mutableStateOf<Int?>(null) }
    var restoreComposerFocus by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var voiceBarMode by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var composerFocused by remember(runtimeId, sessionId) { mutableStateOf(false) }
    val composerFocusRequester = remember(runtimeId, sessionId) { FocusRequester() }
    LaunchedEffect(computerPathPickerOpen, mcpMentionPickerOpen, voiceBarMode) {
        if (!computerPathPickerOpen && !mcpMentionPickerOpen && !voiceBarMode && restoreComposerFocus) {
            restoreComposerFocus = false
            runCatching { composerFocusRequester.requestFocus() }
        }
    }
    val openClawComposer = (runtime?.agentKind ?: state.launchPage?.agentKind) == "openclaw"
    val geminiWebComposer = (runtime?.agentKind ?: state.launchPage?.agentKind) == GEMINI_WEB_KIND || runtimeId.startsWith("gemini-web:")
    val pairedHosts by model.hosts.collectAsStateWithLifecycle()
    val pairedHostNames = remember(pairedHosts) {
        pairedHosts.mapNotNull { host ->
            host.pairing.hostName?.trim()?.takeIf(String::isNotEmpty)
                ?: host.state.hostName?.trim()?.takeIf(String::isNotEmpty)
        }
    }
    var selectedSlashCommandName by remember(runtimeId) { mutableStateOf<String?>(null) }
    var modelConfigurationOpen by remember(runtimeId) { mutableStateOf(false) }
    var modelConfigurationSetting by remember(runtimeId) { mutableStateOf<String?>(null) }
    val sessionModel = state.sessionModelPresentation(runtimeId)
    var downloadManagerOpen by remember(runtimeId) { mutableStateOf(false) }
    // 历史与分支整页：顶栏入口和输入 /tree 进的是同一页。动作（跳分支）走 /tree 命令，
    // 节点 ID 只在页面内部流转，不会再被拼进输入框。
    var historyOpen by remember(runtimeId, sessionId) { mutableStateOf(false) }
    val canReturnToLaunchDraft by rememberUpdatedState(LocalPageActive.current && !historyOpen && !downloadManagerOpen)
    // Capability-driven history mode (ADR-0115 Phase 5): a Bot main chat defaults to linear
    // transcript search when the backend profile omits /tree, and unlocks HistoryTreePage automatically
    // if /tree is advertised in runtime capabilities.
    val useLinearHistory = usesLinearTranscriptHistory(
        isBotMainChat = isBotMainChat,
        commands = state.capabilities[runtimeId]?.commands,
        agentKind = runtime?.agentKind ?: GEMINI_WEB_KIND.takeIf { runtimeId.startsWith("gemini-web:") },
    )
    val optionCommand = when {
        historyOpen -> "tree".takeUnless { useLinearHistory }
        modelConfigurationOpen -> modelConfigurationSetting
        else -> selectedSlashCommandName
    }
    val optionCatalogId = state.capabilities[runtimeId]?.commands?.find { it.name == optionCommand }?.argument?.optionCatalog?.id
    DisposableEffect(model, state.hostId, runtimeId, optionCommand, optionCatalogId) {
        val originHost = state.hostId
        model.setMenuOptionInterest(originHost, runtimeId, optionCommand)
        onDispose { model.setMenuOptionInterest(originHost, runtimeId, null) }
    }
    // M16：聊天页下载飞入层。
    val chatFlight = rememberDownloadFlight(runtimeId, sessionId)
    var historyAction by remember(runtimeId, sessionId) { mutableStateOf<HistoryTreeAction?>(null) }
    var historyActionCommandId by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var historyActionError by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    fun runHistoryAction(action: HistoryTreeAction) {
        if (historyActionCommandId != null) return
        historyActionError = null
        val commandId = model.executeSlashCommand("tree", action.nodeId)
        if (commandId == null) {
            historyActionError = L10n.tr("跳转未送达：当前会话没有提供 /tree 命令")
            return
        }
        actionHaptic()
        historyAction = action
        historyActionCommandId = commandId
    }
    var pendingMessageCommandId by remember(runtimeId) { mutableStateOf<String?>(null) }
    var pendingMessageText by remember(runtimeId) { mutableStateOf("") }
    var showDeliveryChoices by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var pendingClose by remember(state.hostId, runtimeId, sessionId, state.ledger.connection, state.agentModelEpoch, state.e2eReady) { mutableStateOf<RuntimeClosePlan?>(null) }
    val slashCommands = state.capabilities[runtimeId]?.commands.orEmpty().visibleSlashCommands()
    pendingClose?.let { plan ->
        RuntimeCloseDialog(plan, onDismiss = { pendingClose = null }) {
            pendingClose = null
            if (model.closeSessionFromChat(plan.hostId, runtimeId, plan, confirmed = true)) actionHaptic()
        }
    }
    val context = LocalContext.current
    val focusManager = LocalFocusManager.current
    val voiceInput = remember(context, runtimeId, sessionId) { VoiceInputController(context) }
    DisposableEffect(voiceInput) { onDispose { voiceInput.destroy() } }
    val voiceLifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(voiceLifecycle, voiceInput) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE && voiceInput.phase == VoiceCapturePhase.Listening) {
                voiceInput.stop()
            }
        }
        voiceLifecycle.addObserver(observer)
        onDispose { voiceLifecycle.removeObserver(observer) }
    }
    var voiceCleanupStatus by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var voiceCleanupRawDraft by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var voiceCleanupRawCursor by remember(runtimeId, sessionId) { mutableIntStateOf(0) }
    var voiceCleanupCleanedDraft by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var voicePermissionError by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var voiceHoldFromFullBar by remember(runtimeId, sessionId) { mutableStateOf(true) }
    var voiceDirectSendPending by remember(runtimeId, sessionId) { mutableStateOf(false) }
    val voiceHaptic = LocalHapticFeedback.current
    fun cancelVoiceCleanup() {
        voiceCleanupStatus = null
        voiceCleanupRawDraft = null
        voiceCleanupCleanedDraft = null
    }
    val beginVoiceRecognition: (RemoteDesktopVoiceCaptureMode) -> Unit = { mode ->
        voicePermissionError = null
        voiceInput.dismissError()
        showDeliveryChoices = false
        voiceDirectSendPending = false
        if (mode == RemoteDesktopVoiceCaptureMode.Hold) {
            focusManager.clearFocus()
        }
        cancelVoiceCleanup()
        val expectedHost = state.hostId
        val originCursor = composerValue.selection.end.coerceIn(0, input.length)
        val wsContext = state.voiceWorkspaceContexts[runtimeId] ?: state.aggregateVoiceWorkspaceContext
        val extraHints = buildList {
            runtime?.cwd?.takeIf(String::isNotBlank)?.let(::add)
            state.workingBranches[runtimeId]?.branch?.takeIf(String::isNotBlank)?.let(::add)
            slashCommands.forEach { add(it.name) }
        }
        voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        voiceInput.start(
            mode = mode,
            originalText = input,
            cursorUtf16 = originCursor,
            workspaceContext = wsContext,
            extraHints = extraHints,
            onLiveDraft = { liveDraft, liveCursor ->
                if (model.state.value.hostId == expectedHost && model.state.value.selectedRuntimeId == runtimeId && ownsCurrentComposer()) {
                    setComposerInput(liveDraft, liveCursor)
                }
            },
            onComplete = { outcome, finalDraft, finalCursor, rawDraft ->
                val directSend = voiceDirectSendPending
                voiceDirectSendPending = false
                if (model.state.value.hostId == expectedHost && model.state.value.selectedRuntimeId == runtimeId && ownsCurrentComposer()) {
                    setComposerInput(finalDraft, finalCursor)
                    model.saveDraft(runtimeId, finalDraft)
                    if (!matchesSelectedSlashCommand(finalDraft, selectedSlashCommandName)) selectedSlashCommandName = null
                    if (outcome.changed) {
                        voiceCleanupRawDraft = rawDraft
                        voiceCleanupRawCursor = (originCursor + outcome.rawTranscript.length).coerceIn(0, rawDraft.length)
                        voiceCleanupCleanedDraft = finalDraft
                        voiceCleanupStatus = "已对齐代码符号与口癖"
                    } else {
                        cancelVoiceCleanup()
                    }
                    if (outcome.text.isNotBlank() && !directSend) {
                        voiceBarMode = false
                    }
                }
            },
        )
    }
    val voicePermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            voicePermissionError = null
            focusManager.clearFocus()
            voiceBarMode = true
        } else {
            voicePermissionError = "请在系统设置中允许麦克风权限"
        }
    }
    val requestVoicePermission: (RemoteDesktopVoiceCaptureMode) -> Unit = { mode ->
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            beginVoiceRecognition(mode)
        } else {
            voicePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }
    // 这个 composer 上挂着的上传任务（taskId）。只有传完的才能随消息发出。
    // 关联记在 ViewModel（按会话）：退出会话窗口再回来，chip 原样恢复——上传不因退出窗口取消。
    val sessionKey = "$runtimeId/$sessionId"
    val uploadOwner = state.hostId?.let(model::connectionFor)
    var attachedTaskIds by remember(state.hostId, runtimeId, sessionId) { mutableStateOf(model.attachedTaskIds(sessionKey)) }
    val transferPageActive = LocalPageActive.current && !historyOpen && !downloadManagerOpen
    DisposableEffect(state.hostId, runtimeId, transferPageActive, attachedTaskIds) {
        if (transferPageActive) model.setTransferFeedbackScope(downloads = false, uploadIds = attachedTaskIds)
        onDispose { if (transferPageActive) model.setTransferFeedbackScope(downloads = false) }
    }
    fun updateAttachedTaskIds(newIds: Set<String>) {
        attachedTaskIds = newIds
        // Inspection runs on IO. Its callback can arrive after the user changes computers.
        if (uploadOwner != null) uploadOwner.setAttachedTaskIds(sessionKey, newIds)
        else model.setAttachedTaskIds(sessionKey, newIds)
    }
    val runtimeUploads = state.uploads.values.filter { it.runtimeId == runtimeId && (it.hostId == null || it.hostId == state.hostId) }
    val attachedUploads = runtimeUploads.filter { it.taskId in attachedTaskIds }
    val attachablePaths = attachedUploads.filter { it.status == "completed" }.mapNotNull(UploadTask::remotePath)
    // 基础协议支持附件路径，不使用 `messageAttachments` 能力位（ADR-0012）。
    val canAttachFiles = ownsComposer && !kimiCode && !openClawComposer && runtime != null && state.hostId != null
    val hasComposerAttachments = canAttachFiles && attachedTaskIds.isNotEmpty()
    val composerMode = composerAction(
        isWorking = runtime?.status == "running",
        input = if (openClawComposer || kimiCode) "" else input,
        hasAttachments = hasComposerAttachments,
    )
    var stopConfirmArmed by remember(runtimeId, sessionId) { mutableStateOf(false) }
    LaunchedEffect(stopConfirmArmed, composerMode, runtime?.status) {
        if (composerMode != ComposerAction.Abort || runtime?.status != "running") {
            stopConfirmArmed = false
        } else if (stopConfirmArmed) {
            delay(3_500)
            stopConfirmArmed = false
        }
    }
    var attachmentMenuExpanded by remember(runtimeId, sessionId) { mutableStateOf(false) }
    LaunchedEffect(canAttachFiles) {
        if (!canAttachFiles) attachmentMenuExpanded = false
    }
    val queueSelectedAttachments: (List<android.net.Uri>) -> Unit = queueAttachments@{ uris ->
        if (!canAttachFiles || uris.isEmpty() || !ownsCurrentComposer()) return@queueAttachments
        val remaining = (MAX_ATTACHMENTS_PER_MESSAGE - attachedTaskIds.size).coerceAtLeast(0)
        uris.take(remaining).forEach { uri ->
            // 登记完立刻把任务挂到 composer 的附件 chip 上——上传进度必须可见，
            // 否则用户不知道文件正在传、也不知道为什么发送键是灰的。
            model.queueUpload(uri, runtimeId) { taskId -> updateAttachedTaskIds(attachedTaskIds + taskId) }
        }
        if (uris.size > remaining) {
            model.setComposerError(runtimeId, L10n.tr("一次最多发送 {0} 个文件", MAX_ATTACHMENTS_PER_MESSAGE))
        }
    }
    // An activity result belongs to the page that launched it, not whichever bot is visible now.
    val (filePicker, photoPicker) = key(state.hostId, runtimeId, sessionId) {
        rememberLauncherForActivityResult(LocalDocumentsPicker(), queueSelectedAttachments) to
            rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(MAX_ATTACHMENTS_PER_MESSAGE), queueSelectedAttachments)
    }
    // Refresh replaces the visible conversation with a fresh projection. Remember the row the
    // user is looking at so the viewport can stay put instead of jumping to the newest message.
    var refreshAnchorMessageId by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
    var refreshAnchorIndex by remember(runtimeId, sessionId) { mutableStateOf<Int?>(null) }
    var refreshAnchorOffset by remember(runtimeId, sessionId) { mutableStateOf(0) }
    var refreshAnchorArmed by remember(runtimeId, sessionId) { mutableStateOf(false) }
    var refreshAnchorGeneration by remember(runtimeId, sessionId) { mutableStateOf(0L) }
    fun refreshConversation() {
        model.refreshRuntime(runtimeId)
        if (!isBotMainChat) model.refreshWorkingBranch(runtimeId)
    }
    /** ADR-0049：消息写入通道即显示本地行，输入框立即清空；结果落在那一行上，不再锁住发送键。 */
    fun animateSend(commandId: String?) {
        commandId?.let(model::submittedSend)?.takeIf { it.sessionId == pageSessionId }?.let { sendFlight.launch(it, following) }
    }
    fun submitMessage(commandId: String?) {
        if (commandId == null) return
        cancelVoiceCleanup()
        animateSend(commandId)
        actionHaptic()
        model.clearComposerError(runtimeId)
        setComposerInput("")
        selectedSlashCommandName = null
        model.clearDraft(runtimeId)
    }
    var botFormationId by rememberSaveable(runtimeId, sessionId) { mutableStateOf(BotFormationPreset.Auto.id) }
    val botFormation = BotFormationPreset.entries.firstOrNull { it.id == botFormationId } ?: BotFormationPreset.Auto
    fun submitComposerMessage(delivery: String? = null) {
        showDeliveryChoices = false
        if (!ownsCurrentComposer()) return
        val outgoingText = if (isBotMainChat) applyBotFormationPrefix(botFormation, input) else input
        val commandId = model.sendMessage(
            outgoingText,
            delivery = delivery,
            attachments = attachablePaths,
            uploadTaskIds = attachedTaskIds.toList(),
        )
        // 附件已经交给消息，chip 就不该继续挂在输入框上；仍在上传的继续上传，
        // 写入通道后再从上传列表移走（ADR-0049 §6.2）。
        if (commandId != null) {
            if (isBotMainChat) botFormationId = BotFormationPreset.Auto.id
            if (attachedUploads.all { it.status == "completed" }) model.detachUploads(attachedTaskIds)
            updateAttachedTaskIds(emptySet())
        }
        submitMessage(commandId)
    }
    fun trackSubmission(commandId: String?) {
        if (commandId == null) return
        cancelVoiceCleanup()
        actionHaptic()
        val submittedText = input
        model.clearComposerError(runtimeId)
        pendingMessageCommandId = commandId
        pendingMessageText = submittedText
        // Keep command arguments recoverable until a definite success. A channel write
        // cannot prove that a prompt/skill or configuration action completed.
    }
    LaunchedEffect(runtime?.status) {
        if (runtime?.status != "running") showDeliveryChoices = false
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(model, state.hostId, runtimeId) {
        val originHost = state.hostId
        model.setAgentModelInterest(originHost, runtimeId, "chat", CHAT_AGENT_MODEL_DOMAINS)
        onDispose { model.setAgentModelInterest(originHost, runtimeId, "chat", emptyList()) }
    }
    // FT-G12-RESUME-01: identical runtime/session IDs on another Host still own a new interest.
    LaunchedEffect(state.hostId, runtimeId, sessionId, runtime?.cwd, state.e2eReady, lifecycleOwner) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            val historyHost = state.hostId
            model.setHistoryWindowVisible(historyHost, runtimeId, true)
            try {
                model.reconcileChat(runtimeId)
                while (isActive) {
                    delay(15_000)
                    model.reconcileChat(runtimeId)
                }
            } finally { model.setHistoryWindowVisible(historyHost, runtimeId, false) }
        }
    }
    val historyFailure = historyPagingFeedback != null || historyRead?.phase == HistoryReadPhase.FAILED
    val historyOwner = presentationIdentity to state.deviceId
    val currentHistoryOwner by rememberUpdatedState(historyOwner)
    val historyPull = remember(historyOwner) { ChatHistoryPullVisual() }
    DisposableEffect(historyPull, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) historyPull.update(0f)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    // Business admission also runs immediately before the load, not just at gesture start.
    fun canLoadHistory(retrying: Boolean = false, fromHistory: Boolean = false): Boolean = initialPositioned &&
        (!historyOpen || (useLinearHistory && fromHistory)) &&
        projection != null && sessionId != null && historyState?.hasOlder == true && historyState.oldestEntryId != null && !displayReadPending &&
        !historyAnchorPending && historyRead?.phase?.active != true &&
        (if (retrying) historyFailure else !historyFailure)

    fun loadHistoryPage(retrying: Boolean = false, hapticOnAcceptance: Boolean = false, fromHistory: Boolean = false): Boolean {
        if (!canLoadHistory(retrying, fromHistory)) return false
        val anchor = listState.layoutInfo.visibleItemsInfo.firstOrNull { projection?.byKey?.containsKey(it.key) == true }
        historyAnchorMessageId = anchor?.key as? String
        historyAnchorIndex = anchor?.index ?: listState.firstVisibleItemIndex
        historyAnchorOffset = anchor?.let { -it.offset } ?: listState.firstVisibleItemScrollOffset
        historyAnchorGeneration = viewportMotion.generation
        // Lock before crossing to the worker. Do not let a short, non-scrollable window
        // reacquire tail following while that worker is prepending rows.
        historyAnchorPending = true
        val wasFollowing = following
        val viewportGeneration = viewportMotion.generation
        following = false
        scope.launch {
            val accepted = model.loadChatHistory(presentationIdentity, state.deviceId, retrying)
            if (accepted.operationId != null) {
                historyPagingFeedback = null
                historyAnchorOperationId = accepted.operationId
                if (hapticOnAcceptance && !accepted.merged && historyOwner == currentHistoryOwner &&
                    lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) actionHaptic()
            } else {
                if (accepted.rejection != null) historyPagingFeedback = accepted.rejection
                historyAnchorPending = false
                if (viewportMotion.generation == viewportGeneration) following = wasFollowing
            }
        }
        return true
    }
    val currentCanPage by rememberUpdatedState {
        lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && canLoadHistory()
    }
    LaunchedEffect(historyPull, canLoadHistory()) {
        if (!currentCanPage()) historyPull.update(0f)
    }
    val currentLoadPage by rememberUpdatedState { loadHistoryPage() }
    val currentLoadPageAccessibly by rememberUpdatedState { loadHistoryPage(hapticOnAcceptance = true) }
    val nearHistoryTopPx = with(LocalDensity.current) { 44.dp.roundToPx() }
    LaunchedEffect(presentationIdentity, projection, state.historyReads, historyAnchorOperationId) {
        val operation = historyAnchorOperationId?.let(state.historyReads::get) ?: return@LaunchedEffect
        if (!historyAnchorPending || operation.phase.active) return@LaunchedEffect
        if (operation.phase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED) &&
            projection?.input?.messages !== conversation.messages) return@LaunchedEffect
        try {
            if (operation.phase in setOf(HistoryReadPhase.SUCCEEDED, HistoryReadPhase.END_REACHED) &&
                historyAnchorGeneration == viewportMotion.generation && !userScrolling && !following &&
                !listState.isScrollInProgress) {
                val newIndex = historyAnchorMessageId?.let { chatItemIndexById[it] }
                    ?.let { it + chatHeaderCount } ?: historyAnchorIndex
                if (newIndex != null && newIndex >= 0) listState.scrollToItem(newIndex, historyAnchorOffset)
            }
        } finally {
            historyAnchorMessageId = null
            historyAnchorIndex = null
            historyAnchorPending = false
            historyAnchorOperationId = null
        }
    }


    // 历史页的跳转：成功后回到聊天页并停在新位置；编辑重发还要把原文放回输入框。
    // 历史与聊天保持组合，命令回执按当前 runtime 消费，成功后关闭历史层。
    LaunchedEffect(historyActionCommandId, state.commandResults) {
        val commandId = historyActionCommandId ?: return@LaunchedEffect
        val result = state.commandResults[commandId] ?: return@LaunchedEffect
        val action = historyAction
        model.consumeCommandResult(commandId)
        historyActionCommandId = null
        historyAction = null
        if (!result.ok) {
            historyActionError = L10n.tr("跳转失败：{0}", result.status)
            return@LaunchedEffect
        }
        // DSH 的「跳到某一轮」是原生 fork：后端回传新分支的会话 ID，编辑重发的原文属于那个
        // 新会话，所以直接打开它；原会话保持不动。Pi/codex 是原地回退，回传 leafId/editorText。
        val branchSessionId = historyBranchSessionId(result.result)
        if (action is HistoryTreeAction.EditAndRestart) {
            val text = historyEditorText(result.result) ?: action.fallbackText
            if (text != null) {
                if (branchSessionId != null) {
                    model.saveDraft(branchSessionId, text)
                } else {
                    setComposerInput(text)
                    selectedSlashCommandName = null
                    model.saveDraft(runtimeId, text)
                }
            }
        }
        if (branchSessionId != null) {
            historyOpen = false
            refreshAnchorArmed = false
            initialPositioned = false
            model.activateSession(branchSessionId)
            return@LaunchedEffect
        }
        // 历史已经被改写（codex 是原地截断，Pi 是同会话内换 leaf）：让列表重新贴到新的当前位置，
        sendFlight.clear()
        // 而不是停在旧锚点上；并立刻拉一次快照——后端广播的快照用自造 syncId，手机不采，
        // 不主动问这一下就还显示着已经不存在的那几轮。
        refreshAnchorArmed = false
        initialPositioned = false
        historyOpen = false
        // A tree/rewind action is an explicit branch replacement. It must supersede any older
        // catch-up task before the ordinary display refresh scheduler runs; a periodic refresh
        // would otherwise be rejected as "already pending" and the old snapshot could clear it.
        model.refreshAfterBranchAction(runtimeId)
        model.refreshWorkingBranch(runtimeId)
    }

    fun locateCard(key: String) {
        val index = chatItemIndexById[key] ?: return
        userScrolling = false
        following = false
        viewportMotion.moved()
        scope.launch { listState.animateScrollToItem(chatHeaderCount + index) }
    }

    val historyPage: @Composable () -> Unit = {
        if (useLinearHistory) {
            key(presentationIdentity) {
                TranscriptHistoryPage(
                    projection = projection,
                    onBack = { historyOpen = false },
                    onLocate = { key ->
                        if (key in chatItemIndexById) {
                            historyOpen = false
                            hasBrowsed = true
                            lastScrollTowardEarlier = false
                            locateCard(key)
                        }
                    },
                    paging = {
                        if (historyRead?.phase?.active == true || canLoadHistory(historyFailure, fromHistory = true)) {
                            HistoryPagingHeader(historyRead?.phase, historyRead?.error, historyPagingFeedback) {
                                loadHistoryPage(historyFailure, hapticOnAcceptance = true, fromHistory = true)
                            }
                        }
                    },
                )
            }
        } else HistoryTreePage(
            state = state,
            runtimeId = runtimeId,
            sessionId = sessionId,
            pendingNodeId = historyAction?.nodeId,
            actionError = historyActionError ?: state.menuOptionErrors[runtimeId + ":tree"],
            onBack = {
                historyOpen = false
                historyActionError = null
            },
            onContinueFrom = { node -> runHistoryAction(HistoryTreeAction.ContinueFrom(node.nodeId)) },
            onEditAndRestart = { node ->
                runHistoryAction(
                    HistoryTreeAction.EditAndRestart(
                        nodeId = node.nodeId,
                        fallbackText = (state.sessionGraphForRuntime(runtimeId) ?: sessionId?.let(state::sessionGraphForSession))?.historyNodeText(node.nodeId),
                    ),
                )
            },
            downloadArtifact = { artifact -> model.downloadArtifact(artifact) },
            downloadFile = { path -> model.downloadFile(path) },
            onRetryTree = { model.setMenuOptionInterest(state.hostId, runtimeId, "tree") },
        )
    }

    LaunchedEffect(runtimeId, sessionId, displayReadPending, projection, chatHeaderCount, orphanTools.size,
        sourceRead?.operationId, sourceRead?.phase) {
        if (refreshTasksPending && initialPositioned && !refreshAnchorArmed && !following) {
            refreshStartAnchor?.takeIf { it.generation == viewportMotion.generation }?.let { (key, index, offset, generation) ->
                refreshAnchorMessageId = key
                refreshAnchorIndex = index
                refreshAnchorOffset = offset
                refreshAnchorOperationId = sourceRead?.operationId
                refreshAnchorArmed = true
                refreshAnchorGeneration = generation
            }
        }
        val anchorRead = refreshAnchorOperationId?.let(state.sessionReads::get)
        val refreshFinished = refreshAnchorArmed && anchorRead?.phase?.active != true
        if (chatItems.isEmpty()) {
            if (initialPositioned && !following && !refreshAnchorArmed) {
                projectionAnchor?.let { (key, index, offset, generation) ->
                    refreshAnchorMessageId = key
                    refreshAnchorIndex = index
                    refreshAnchorOffset = offset
                    refreshAnchorArmed = true
                    refreshAnchorGeneration = generation
                }
            }
            return@LaunchedEffect
        }
        // Slow/error notices are list rows too. They cannot establish the initial chat anchor;
        // wait until an actual message row has been laid out before enabling history paging.
        snapshotFlow { listState.layoutInfo }.first { layout ->
            layout.totalItemsCount == chatHeaderCount + chatItems.size + orphanTools.size &&
                layout.visibleItemsInfo.any { it.key in chatItemIndexById }
        }
        androidx.compose.runtime.withFrameNanos { }
        val itemCount = listState.layoutInfo.totalItemsCount
        if (itemCount <= chatHeaderCount) return@LaunchedEffect
        if (!initialPositioned && scrollState == null && following && !userScrolling && !listState.isScrollInProgress) {
            listState.scrollToItem(itemCount - 1, Int.MAX_VALUE)
        }
        if (refreshAnchorArmed && (refreshAnchorGeneration != viewportMotion.generation || following)) {
            refreshAnchorArmed = false
            refreshAnchorOperationId = null
        }
        if (refreshAnchorArmed) {
            // A refresh must not move the viewport. Restore the row that was visible before the
            // replacement projection, falling back to its old index when that row disappeared.
            val anchorIndex = refreshAnchorMessageId
                ?.let { id -> chatItemIndexById[id] }
                ?.let { it + chatHeaderCount }
                ?: refreshAnchorIndex
            try {
                if (anchorIndex != null && anchorIndex >= 0 && !userScrolling && !listState.isScrollInProgress) {
                    listState.scrollToItem(anchorIndex.coerceAtMost(itemCount - 1), refreshAnchorOffset)
                }
            } finally {
                // The viewport belongs to this source read, not to unrelated history/background
                // ranges or a replacement source read. Every terminal outcome releases it.
                if (refreshFinished) {
                    refreshAnchorArmed = false
                    refreshAnchorOperationId = null
                }
            }
            initialPositioned = true
            return@LaunchedEffect
        }
        if (!following && !historyAnchorPending) {
            projectionAnchor?.takeIf { it.generation == viewportMotion.generation }?.let { (key, _, offset) ->
                chatItemIndexById[key]?.let { index ->
                    val first = listState.layoutInfo.visibleItemsInfo.firstOrNull { projection?.byKey?.containsKey(it.key) == true }
                    if (!userScrolling && !listState.isScrollInProgress &&
                        (first?.key != key || first?.offset != -offset)) {
                        listState.scrollToItem(chatHeaderCount + index, offset)
                    }
                }
            }
        }
        initialPositioned = true
    }

    LaunchedEffect(pendingMessageCommandId, state.commandResults) {
        val commandId = pendingMessageCommandId ?: return@LaunchedEffect
        val result = state.commandResults[commandId] ?: return@LaunchedEffect
        if (result.ok && input == pendingMessageText) {
            setComposerInput("")
            selectedSlashCommandName = null
            model.clearDraft(runtimeId)
        }
        if (pendingMessageText.trim().startsWith("/")) {
            if (result.ok) {
                model.clearComposerError(runtimeId)
                model.showShortFeedback(slashCommandFeedback(pendingMessageText, result), "slash:$commandId")
            } else {
                model.setComposerError(runtimeId, slashCommandError(pendingMessageText, result))
            }
        }
        model.consumeCommandResult(commandId)
        pendingMessageCommandId = null
        pendingMessageText = ""
    }

    val chatFeedbackGeometry = LocalFeedbackGeometry.current
    LaunchedEffect(chatFeedbackGeometry, historyOpen, downloadManagerOpen) {
        chatFeedbackGeometry.chatNestedPage = when {
            historyOpen -> "history"
            downloadManagerOpen -> "downloads"
            else -> null
        }
    }
    DisposableEffect(chatFeedbackGeometry) {
        onDispose {
            chatFeedbackGeometry.composerTop = null
            chatFeedbackGeometry.chatOverlayTop = null
            chatFeedbackGeometry.chatNestedPage = null
        }
    }

    val botChatIdentity = remember(runtimeId, runtime, state.botSnapshot, isBotMainChat) {
        resolveBotChatIdentity(runtimeId = runtimeId, runtime = runtime, snap = state.botSnapshot, forceBot = isBotMainChat)
    }
    CompositionLocalProvider(LocalBotChatIdentity provides botChatIdentity) {
    if (modelConfigurationOpen) SessionModelConfigurationSheet(state, runtimeId,
        onClose = { modelConfigurationOpen = false; modelConfigurationSetting = null },
        setting = modelConfigurationSetting, onSettingChange = { modelConfigurationSetting = it },
        onSelect = { name, value -> if (ownsCurrentComposer()) executeSlash(name, value) else null }, onVerify = ::refreshConversation,
        onRetryOptions = { settingName -> model.setMenuOptionInterest(state.hostId, runtimeId, settingName) },
        onRequestClose = if (!isBotMainChat && state.canCloseRuntime(runtimeId)) {
            {
                modelConfigurationOpen = false
                modelConfigurationSetting = null
                val plan = state.closePlan(setOf(runtimeId))
                if (plan?.requiresConfirmation == true) pendingClose = plan
                else state.hostId?.let { host ->
                    if (model.closeSessionFromChat(host, runtimeId, plan, confirmed = false)) actionHaptic()
                }
            }
        } else null,
        onRequestArchive = if (
            !isBotMainChat &&
            !sessionId.isNullOrBlank() &&
            state.canArchiveSessionKind(runtime?.agentKind, sessionId) &&
            runtime?.agentKind !in setOf("pi", "claude")
        ) {
            {
                modelConfigurationOpen = false
                modelConfigurationSetting = null
                if (model.setSessionArchived(sessionId, true)) {
                    actionHaptic()
                    onBackOverride?.invoke() ?: model.selectRuntime(null)
                }
            }
        } else null)

    // 历史与分支和下载页一样盖在原聊天实例上，右滑时露出原聊天，保留列表、草稿与展开状态。
    OrbisPageHost(
        onBack = { historyOpen = false; historyActionError = null },
        open = historyOpen,
        underlay = {
    // 对话上方的下载页与主页面下载页是同一个页面（浏览文件 + 下载列表），语义都是「和 Host 交互」。
    // 它从右侧滑入，右滑露出并回到这个对话；对话保持原实例，阅读位置、草稿与展开状态不变（ADR-0054）。
    OrbisPageHost(
        onBack = { downloadManagerOpen = false },
        open = downloadManagerOpen,
        underlay = { DownloadFlightHost(chatFlight) { MessageSendFlightHost(sendFlight,
            active = !historyOpen && !downloadManagerOpen && LocalPageActive.current) {
    val ink = chatInk(runtime?.status == "running", conversation.interactions.isNotEmpty(),
        conversation.streamingMessageIds.isNotEmpty(), projection?.hasVisibleToolWork == true,
        voiceInput.phase == VoiceCapturePhase.Listening)
    CompositionLocalProvider(LocalChatInk provides ink) {
    AttachmentReaderHost(presentationIdentity, attachedUploads) { openAttachment ->
    ChatFilePreviewHost(previewActions) {
    Row(Modifier.fillMaxSize()) {
    Scaffold(
        modifier = Modifier.weight(1f).widthIn(max = 720.dp),
        topBar = {
            Column {
            if (isBotMainChat) {
                OrbisBotTopBar(
                    state = state,
                    runtime = runtime,
                    model = model,
                    modelLabel = sessionModel.model,
                    thinkingLevel = sessionModel.thinking,
                    isChatSyncing = displayReadPending,
                    sessionMenuItems = { dismiss ->
                        val palette = LocalOrbisPalette.current
                        if (chatItems.isNotEmpty()) DropdownMenuItem(
                            text = { Text(L10n.tr("会话历史"), color = palette.ink, fontWeight = FontWeight.Medium) },
                            leadingIcon = {
                                Icon(OrbisSymbols.History, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                            },
                            onClick = { dismiss(); historyOpen = true },
                        )
                        if (state.hostId != null) DropdownMenuItem(
                            text = {
                                Text(
                                    if (activeDownloadCount > 0) L10n.tr("{0} 个文件正在下载", activeDownloadCount)
                                    else L10n.tr("打开下载"),
                                    color = palette.ink,
                                    fontWeight = FontWeight.Medium,
                                )
                            },
                            leadingIcon = {
                                Icon(OrbisSymbols.Download, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                            },
                            onClick = { dismiss(); downloadManagerOpen = true },
                        )
                        if (state.e2eReady) DropdownMenuItem(
                            enabled = !displayReadPending,
                            text = { Text(L10n.tr("刷新会话"), color = palette.ink, fontWeight = FontWeight.Medium) },
                            leadingIcon = {
                                Icon(OrbisSymbols.Refresh, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
                            },
                            onClick = {
                                dismiss()
                                model.refreshHostBot()
                                if (ownsCurrentComposer()) model.refreshRuntime(runtimeId, explicitRetry = true)
                            },
                        )
                    },
                    chipScrollState = botChipScrollState,
                    onOpenModelConfig = if (ownsComposer && state.runtimes[runtimeId] != null) { { modelConfigurationOpen = true } } else null,
                    onOpenBotSettings = onOpenBotSettings,
                    onOpenWorkbench = onOpenWorkbench,
                    onOpenRemoteDesktop = onOpenRemoteDesktop,
                    onToggleSharedWorkspace = if (state.supportsSharedWorkspace) {
                        {
                            sharedWorkspaceUnreadBadge = false
                            if (!sharedWorkspaceOpen) sharedWorkspaceFullScreen = false
                            sharedWorkspaceOpen = !sharedWorkspaceOpen
                        }
                    } else null,
                    sharedWorkspaceOpen = sharedWorkspaceOpen,
                    sharedWorkspaceUnread = sharedWorkspaceUnreadBadge,
                    onSelectBot = { model.selectHostBot(it) },
                    onCreateBot = { n, a, dirs, engine -> model.createHostBot(name = n, avatarId = a, projectDirs = dirs, engineKind = engine) },
                    onOpenDrawer = onOpenBotDrawer,
                    showDrawerButton = showBotDrawerButton,
                )
                OrbisBotConnectionStrip(state = state, onReconnect = model::retryFeedbackConnection)
            } else {
            TopAppBar(
                title = {
                    val showsSessionConfiguration = runtime?.agentKind == "opencode" ||
                        runtime?.agentKind == GEMINI_WEB_KIND ||
                        ((runtime?.agentKind == "dsh" || runtime?.agentKind == "dshDesktop") &&
                            runtime.permissionManagement?.settings?.any { it.id == "agent-preset" } == true)
                    BoxWithConstraints(Modifier.testTag("session-model-entry").clickable(enabled = runtime != null,
                        onClickLabel = if (showsSessionConfiguration) L10n.tr("会话配置") else L10n.tr("模型与深度")) { modelConfigurationOpen = true }) {
                        val compactConfiguration = maxWidth < 200.dp * LocalDensity.current.fontScale
                        Column {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(MetaLineGap),
                        ) {
                            if (botChatIdentity != null) {
                                OrbisBotCharacterAvatar(avatarId = botChatIdentity.avatarId, size = MetaLineLeadingSlot)
                                if (!compactConfiguration) Text(botChatIdentity.name, style = MaterialTheme.typography.labelLarge, color = LocalOrbisPalette.current.accent)
                            } else {
                                AgentIcon(LocalAgentBrand.current, Modifier.size(MetaLineLeadingSlot))
                                if (!compactConfiguration) Text(currentAgentDisplayTitle(), style = MaterialTheme.typography.labelLarge, color = currentAgentAccent())
                            }
                            Text(
                                launch?.title ?: state.sessionDisplayName(sessionId, runtime),
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            sessionModel.indicator?.let { label ->
                                MotionText(label, modifier = Modifier.widthIn(max = 100.dp).testTag("session-model-indicator"),
                                    color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelSmall,
                                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        ChatRuntimeStatus(
                            status = runtime?.presentationStatus ?: launch?.status ?: "error",
                            title = runtime?.presentationTitle,
                            isChatSyncing = displayReadPending,
                            modelLabel = sessionModel.model,
                            thinkingLevel = sessionModel.thinking,
                            showStatusLabel = !compactConfiguration,
                        )
                        }
                    }
                },
                navigationIcon = {
                    NeumorphIconButton(
                        onClick = { onBackOverride?.invoke() ?: model.selectRuntime(null) },
                        icon = OrbisSymbols.ArrowBack,
                        contentDescription = L10n.tr("返回"),
                        size = 40.dp,
                    )
                },
                actions = {
                    if (state.canOpenRemoteDesktop && onOpenRemoteDesktop != null) {
                        val chatFocusManager = androidx.compose.ui.platform.LocalFocusManager.current
                        NeumorphIconButton(
                            onClick = {
                                chatFocusManager.clearFocus()
                                onOpenRemoteDesktop()
                            },
                            icon = OrbisSymbols.RemoteDesktop,
                            contentDescription = L10n.tr("远程桌面"),
                            size = 40.dp,
                            modifier = Modifier.testTag("chat-remote-desktop"),
                        )
                    }
                    if (state.supportsSharedWorkspace) {
                        Box {
                            NeumorphIconButton(
                                onClick = {
                                    sharedWorkspaceUnreadBadge = false
                                    if (!sharedWorkspaceOpen) sharedWorkspaceFullScreen = false
                                    sharedWorkspaceOpen = !sharedWorkspaceOpen
                                },
                                icon = if (sharedWorkspaceOpen) OrbisSymbols.FolderFill else OrbisSymbols.Folder,
                                contentDescription = L10n.tr("工作区"),
                                tint = if (sharedWorkspaceOpen) MaterialTheme.colorScheme.primary else null,
                                size = 40.dp,
                            )
                            if (sharedWorkspaceUnreadBadge && !sharedWorkspaceOpen) {
                                Box(
                                    Modifier
                                        .align(Alignment.TopEnd)
                                        .padding(top = 8.dp, end = 8.dp)
                                        .size(8.dp)
                                        .background(MaterialTheme.colorScheme.primary, androidx.compose.foundation.shape.CircleShape),
                                )
                            }
                        }
                    }
                    // 「历史与分支」入口：与输入 /tree 打开的是同一个整页。用 History（时钟）
                    // 而不是 AccountTree——后者留给输入区的「Git 工作分支」行，两个都画成
                    // 分叉树会让人以为这个按钮是切换分支用的。
                    NeumorphIconButton(
                        onClick = {
                            historyActionError = null
                            historyOpen = true
                        },
                        icon = OrbisSymbols.History,
                        contentDescription = L10n.tr("历史与分支"),
                        size = 40.dp,
                    )
                    DownloadStatusButton(
                        activeCount = activeDownloadCount,
                        // 下载由 Host 服务（§9.4），与「当前会话的 runtime 在不在」无关。
                        enabled = state.hostId != null,
                        onClick = { downloadManagerOpen = true },
                        modifier = Modifier.testTag("chat-downloads").downloadFlightTarget(chatFlight),
                    )
                },
            )
            }
            }
        },
        bottomBar = {
            Surface(
                modifier = Modifier.imePadding(),
                color = MaterialTheme.colorScheme.surface,
            ) {
                val feedbackGeometry = LocalFeedbackGeometry.current
                Column(Modifier.onGloballyPositioned { feedbackGeometry.composerTop = it.boundsInWindow().top }) {
                    runtime?.backgroundTasks?.takeIf { it.visible }?.let { tasks ->
                        androidx.compose.runtime.key(runtimeId, sessionId) { BackgroundTasksPanel(tasks) }
                    }
                    ComposerContextRail(composerStatus(runtime))
                    PendingMessagesPanel(
                        messages = state.queuePanelItems(runtimeId),
                        unconfirmed = OperationKinds.unconfirmedQueueIds(state.ledger, runtimeId),
                        canSend = state.e2eReady && runtime != null,
                        allowCancel = !kimiCode,
                        onCancel = model::cancelQueuedMessage,
                    )
                    OrbisCollapse(expanded = !kimiCode && !openClawComposer && !geminiWebComposer && deliveryChoicesVisible(showDeliveryChoices, runtime?.status)) {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NeumorphTextButton(
                                text = queuedMessageDeliveryText("followUp"),
                                onClick = {
                                    submitComposerMessage("followUp")
                                },
                                enabled = pendingMessageCommandId == null,
                                filled = true,
                                modifier = Modifier.weight(1f),
                            )
                            NeumorphTextButton(
                                text = queuedMessageDeliveryText("steer"),
                                onClick = {
                                    submitComposerMessage("steer")
                                },
                                enabled = pendingMessageCommandId == null,
                                filled = true,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                    if (!openClawComposer) SlashCommandPicker(
                        input = input,
                        commands = slashCommands,
                        selectedCommandName = selectedSlashCommandName,
                        // 命令词表的 source 在 Pi 与 Codex 下都叫 "builtin"，但徽标文案不同：
                        // Codex 的命令来自 app-server，标成 "Pi" 会让用户以为点错了后端。
                        isCodex = runtime?.isCodex == true,
                        isDsh = runtime?.agentKind == "dsh" || runtime?.agentKind == "dshDesktop",
                        onOpenTree = {
                            // /tree 不再把候选铺在输入框下面：整页打开，命令词也一并清掉，
                            // 免得节点 ID 落到聊天输入框里。
                            setComposerInput("")
                            selectedSlashCommandName = null
                            model.clearDraft(runtimeId)
                            historyActionError = null
                            historyOpen = true
                        },
                        onCommandSelected = { command, invocation ->
                            showDeliveryChoices = false
                            selectedSlashCommandName = command.name
                            setComposerInput(invocation)
                            model.saveDraft(runtimeId, invocation)
                        },
                    )
                    conversation.operationError?.takeIf(String::isNotBlank)?.let {
                        InlineFeedbackError(it, Modifier.padding(horizontal = 20.dp).testTag("composer-error"))
                    }
                    optionCommand?.let { commandName ->
                        state.menuOptionErrors[runtimeId + ":" + commandName]?.let { error ->
                            InlineFeedbackError(
                                error,
                                modifier = Modifier.padding(horizontal = 20.dp).testTag("composer-menu-error"),
                                actionLabel = L10n.tr("重试"),
                                onAction = { model.setMenuOptionInterest(state.hostId, runtimeId, commandName) },
                            )
                        }
                    }
                    ComposerContextNotice(composerStatus(runtime))
                    if (stopConfirmArmed && composerMode == ComposerAction.Abort) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp, vertical = 4.dp)
                                .testTag("stop-confirm-banner"),
                            horizontalArrangement = Arrangement.End,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = L10n.tr("再点一次确认停止"),
                                modifier = Modifier
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(MaterialTheme.colorScheme.error.copy(alpha = 0.12f))
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                    // 目录、分支和权限组成同一组会话信息；附件属于待发送消息，紧贴输入框。
                    // 输入斜杠命令时让位给命令列表，命令紧贴输入框（与 iOS 一致）。
                    if (!input.trimStart().startsWith("/")) {
                        if (isBotMainChat) {
                            if (runtime?.permissionManagement != null) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 20.dp)
                                        .padding(top = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.End,
                                ) {
                                    val target = state.botPermissionTarget(runtimeId, sessionId)
                                    androidx.compose.runtime.key(target) {
                                        RuntimePermissionsStatus(
                                            permissionManagement = runtime.permissionManagement,
                                            connected = target != null && state.e2eReady && !state.botBusy,
                                            idle = runtime.status == "idle" && conversation.interactions.isEmpty() && conversation.queuedMessages.isEmpty(),
                                            commandResults = state.commandResults,
                                            onApply = { setting, value ->
                                                target?.let { model.updateBotPermissions(it, setting, value) }
                                            },
                                        )
                                    }
                                }
                            }
                        } else {
                            ComposerSessionInfo(
                                path = runtime?.cwd,
                                branch = runtime?.let { current ->
                                    state.workingBranches[runtimeId]?.takeIf {
                                        it.cwd == current.cwd && it.sessionId == current.sessionId
                                    }
                                },
                            ) {
                                androidx.compose.runtime.key(runtimeId, sessionId) {
                                    RuntimePermissionsStatus(
                                        permissionManagement = runtime?.permissionManagement,
                                        connected = state.e2eReady && runtime?.domainAvailability?.get("permissions") == "ready",
                                        idle = runtime?.status == "idle" && conversation.interactions.isEmpty() && conversation.queuedMessages.isEmpty(),
                                        commandResults = state.commandResults,
                                        onApply = model::updatePermissions,
                                    )
                                }
                            }
                        }
                    }
                    if (canAttachFiles && attachedUploads.isNotEmpty()) {
                        AttachmentChips(
                            owner = presentationIdentity,
                            onPreview = openAttachment,
                            uploads = attachedUploads,
                            onRemove = { taskId ->
                                updateAttachedTaskIds(attachedTaskIds - taskId)
                                // 叉叉 = 取消：还没传完的连电脑端一起取消，传完的只从本条消息摘掉。
                                model.removeUploads(setOf(taskId))
                            },
                        )
                    }
                    val showVoiceStatusCapsule = voiceInput.phase != VoiceCapturePhase.Idle ||
                        voicePermissionError != null ||
                        voiceInput.errorKey != null ||
                        (voiceCleanupStatus != null && voiceCleanupCleanedDraft == input && voiceCleanupRawDraft != null)
                    if (showVoiceStatusCapsule) {
                        val voicePalette = LocalOrbisPalette.current
                        val hasError = voicePermissionError != null || voiceInput.errorKey != null
                        val isListening = voiceInput.phase == VoiceCapturePhase.Listening
                        val isFinishing = voiceInput.phase == VoiceCapturePhase.Finishing
                        val isHoldMode = isListening && voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                        val cancelArmed = isHoldMode && voiceInput.holdCancelArmed
                        val timerText = remember(voiceInput.elapsedSeconds) {
                            val mins = voiceInput.elapsedSeconds / 60
                            val secs = voiceInput.elapsedSeconds % 60
                            "%d:%02d".format(mins, secs)
                        }

                        if (isListening || isFinishing) {
                            val sendArmed = isHoldMode && voiceInput.holdSendArmed
                            val waveColor = when {
                                cancelArmed -> MaterialTheme.colorScheme.error
                                sendArmed -> MaterialTheme.colorScheme.primary
                                else -> MaterialTheme.colorScheme.primary
                            }
                            val effectiveVoiceLevel = if (cancelArmed) voiceInput.audioLevel * 0.22f else voiceInput.audioLevel

                            OrbisFrostedFloaterSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 14.dp, vertical = 4.dp)
                                    .testTag("voice-input-status"),
                                shape = RoundedCornerShape(22.dp),
                                shadowScale = 0.65f,
                                contentPadding = 12.dp,
                            ) {
                                Column(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    if (isListening) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                Box(
                                                    Modifier
                                                        .size(7.dp)
                                                        .clip(CircleShape)
                                                        .background(waveColor),
                                                )
                                                Text(
                                                    text = L10n.tr("实时草稿"),
                                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                    color = waveColor,
                                                    maxLines = 1,
                                                )
                                            }
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                if (!voiceInput.usingCloudVoice) {
                                                    Text(
                                                        text = voiceInput.language.badge,
                                                        modifier = Modifier
                                                            .clip(RoundedCornerShape(8.dp))
                                                            .background(voicePalette.material.base)
                                                            .border(0.8.dp, voicePalette.hairline, RoundedCornerShape(8.dp))
                                                            .padding(horizontal = 7.dp, vertical = 2.dp),
                                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                        color = MaterialTheme.colorScheme.primary,
                                                        maxLines = 1,
                                                    )
                                                }
                                                Text(
                                                    text = timerText,
                                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                    color = voicePalette.muted,
                                                    maxLines = 1,
                                                )
                                            }
                                        }

                                        // ADR-0125 VITALITY-03: Tactile Porcelain Recessed Acoustic Chamber
                                        // combining live character-streaming draft + 24-bar propagating voiceprint
                                        // + voice-pressure inner-wall Living Ink aura!
                                        NeumorphSurface(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .orbisAgentAuraWell(
                                                    active = voiceInput.phase == VoiceCapturePhase.Listening,
                                                    voice = true,
                                                    tint = waveColor,
                                                    shape = RoundedCornerShape(16.dp),
                                                    voiceLevel = effectiveVoiceLevel,
                                                )
                                                .testTag("chat-voice-live-draft"),
                                            shape = RoundedCornerShape(16.dp),
                                            style = NeumorphStyle.Pressed,
                                            shadowScale = 0.5f,
                                            contentPadding = 12.dp,
                                        ) {
                                            Column(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                OrbisLiveVoiceDraftPreview(
                                                    spokenText = voiceInput.transcript,
                                                    prefixText = voiceInput.liveDraftPrefix,
                                                    suffixText = voiceInput.liveDraftSuffix,
                                                    unstableTailLength = voiceInput.liveUnstableTail.length,
                                                    placeholderText = L10n.tr(
                                                        if (voiceInput.usingCloudVoice) "正在录音，松手后转写…"
                                                        else "正在聆听，边说边出字…",
                                                    ),
                                                    active = true,
                                                    textColor = voicePalette.ink,
                                                    mutedColor = voicePalette.muted,
                                                    accentColor = waveColor,
                                                )
                                                if (isHoldMode) {
                                                    Box(
                                                        modifier = Modifier.fillMaxWidth(),
                                                        contentAlignment = Alignment.Center,
                                                    ) {
                                                        OrbisLiveVoiceWave(
                                                            level = effectiveVoiceLevel,
                                                            color = waveColor,
                                                            active = true,
                                                            barCount = 24,
                                                            barWidth = 3.0.dp,
                                                            barSpacing = 2.6.dp,
                                                            height = 28.dp,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    if (isHoldMode) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Row(
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(14.dp))
                                                    .background(
                                                        if (cancelArmed) MaterialTheme.colorScheme.error
                                                        else voicePalette.material.base,
                                                    )
                                                    .border(
                                                        0.8.dp,
                                                        if (cancelArmed) MaterialTheme.colorScheme.error
                                                        else voicePalette.hairline,
                                                        RoundedCornerShape(14.dp),
                                                    )
                                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = null,
                                                    tint = if (cancelArmed) MaterialTheme.colorScheme.onError
                                                    else voicePalette.muted,
                                                    modifier = Modifier.size(14.dp),
                                                )
                                                Text(
                                                    text = L10n.tr(if (cancelArmed) "松开取消" else "左滑取消"),
                                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                    color = if (cancelArmed) MaterialTheme.colorScheme.onError
                                                    else voicePalette.muted,
                                                    maxLines = 1,
                                                )
                                            }

                                            Text(
                                                text = L10n.tr(
                                                    when {
                                                        cancelArmed -> "松开手指即取消"
                                                        sendArmed -> "松手直接发送"
                                                        else -> "松手转文字"
                                                    },
                                                ),
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                color = if (cancelArmed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                                                maxLines = 1,
                                            )

                                            val canDirectSendNow = ownsComposer && (runtime != null || launchOpen) &&
                                                (!openClawComposer || runtime?.status != "running") &&
                                                pendingMessageCommandId == null
                                            if (canDirectSendNow) {
                                                Row(
                                                    modifier = Modifier
                                                        .clip(RoundedCornerShape(14.dp))
                                                        .background(
                                                            if (sendArmed) MaterialTheme.colorScheme.primary
                                                            else voicePalette.material.base,
                                                        )
                                                        .border(
                                                            0.8.dp,
                                                            if (sendArmed) MaterialTheme.colorScheme.primary
                                                            else voicePalette.hairline,
                                                            RoundedCornerShape(14.dp),
                                                        )
                                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.Send,
                                                        contentDescription = null,
                                                        tint = if (sendArmed) MaterialTheme.colorScheme.onPrimary
                                                        else voicePalette.muted,
                                                        modifier = Modifier.size(13.dp),
                                                    )
                                                    Text(
                                                        text = L10n.tr(
                                                            when {
                                                                sendArmed -> "松手发送"
                                                                voiceHoldFromFullBar -> "右滑发送"
                                                                else -> "上滑发送"
                                                            },
                                                        ),
                                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                        color = if (sendArmed) MaterialTheme.colorScheme.onPrimary
                                                        else voicePalette.muted,
                                                        maxLines = 1,
                                                    )
                                                }
                                            }
                                        }
                                    } else if (isListening) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(32.dp)
                                                    .clip(CircleShape)
                                                    .background(MaterialTheme.colorScheme.error.copy(alpha = 0.12f))
                                                    .clickable(role = Role.Button) {
                                                        voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                        voiceInput.cancel()
                                                    }
                                                    .testTag("chat-voice-cancel"),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = L10n.tr("取消"),
                                                    tint = MaterialTheme.colorScheme.error,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                            if (!voiceInput.usingCloudVoice) {
                                                Text(
                                                    text = voiceInput.language.badge,
                                                    modifier = Modifier
                                                        .clip(RoundedCornerShape(10.dp))
                                                        .background(voicePalette.material.base)
                                                        .clickable(role = Role.Button) {
                                                            voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                            voiceInput.cycleLanguage()
                                                        }
                                                        .padding(horizontal = 8.dp, vertical = 4.dp)
                                                        .semantics { contentDescription = L10n.tr(voiceInput.language.accessibilityKey) }
                                                        .testTag("chat-voice-lang"),
                                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                    color = MaterialTheme.colorScheme.primary,
                                                )
                                            }
                                            Row(
                                                modifier = Modifier.weight(1f),
                                                horizontalArrangement = Arrangement.Center,
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                OrbisLiveVoiceWave(
                                                    level = voiceInput.audioLevel,
                                                    color = MaterialTheme.colorScheme.primary,
                                                    active = true,
                                                    barCount = 16,
                                                    height = 26.dp,
                                                )
                                            }
                                            Box(
                                                modifier = Modifier
                                                    .size(32.dp)
                                                    .clip(CircleShape)
                                                    .background(MaterialTheme.colorScheme.primary)
                                                    .clickable(role = Role.Button) {
                                                        voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                        voiceInput.stop()
                                                    }
                                                    .testTag("chat-voice-done"),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Check,
                                                    contentDescription = L10n.tr("完成"),
                                                    tint = MaterialTheme.colorScheme.onPrimary,
                                                    modifier = Modifier.size(17.dp),
                                                )
                                            }
                                        }
                                    } else {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(16.dp),
                                                strokeWidth = 2.dp,
                                                color = MaterialTheme.colorScheme.primary,
                                            )
                                            Text(
                                                text = L10n.tr("正在整理语音"),
                                                modifier = Modifier.weight(1f),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurface,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            }
                        } else {
                            val idleStatusLabel = when {
                                voicePermissionError != null -> L10n.tr(voicePermissionError!!)
                                voiceInput.errorKey != null -> L10n.tr(voiceInput.errorKey!!)
                                voiceCleanupStatus != null -> L10n.tr(voiceCleanupStatus!!)
                                else -> ""
                            }
                            OrbisFrostedFloaterSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 14.dp, vertical = 2.dp)
                                    .testTag("voice-input-status"),
                                shape = RoundedCornerShape(16.dp),
                                shadowScale = 0.42f,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 32.dp)
                                        .padding(horizontal = 12.dp, vertical = 5.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Box(
                                        Modifier
                                            .size(6.dp)
                                            .clip(CircleShape)
                                            .background(if (hasError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary),
                                    )
                                    Text(
                                        text = idleStatusLabel,
                                        modifier = Modifier
                                            .weight(1f)
                                            .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (hasError) MaterialTheme.colorScheme.error else voicePalette.muted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (voiceInput.canRetryCloudVoice) {
                                        Text(
                                            text = L10n.tr("重转"),
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(8.dp))
                                                .background(MaterialTheme.colorScheme.primary)
                                                .clickable(role = Role.Button) {
                                                    voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                    voiceInput.retryCloudTranscription()
                                                }
                                                .padding(horizontal = 8.dp, vertical = 2.dp)
                                                .testTag("chat-voice-retry"),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onPrimary,
                                        )
                                    }
                                    if (voiceCleanupCleanedDraft == input && voiceCleanupRawDraft != null) {
                                        Text(
                                            text = L10n.tr("还原识别原文"),
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(8.dp))
                                                .background(voicePalette.material.base)
                                                .border(0.8.dp, voicePalette.hairline, RoundedCornerShape(8.dp))
                                                .clickable(role = Role.Button) {
                                                    val original = voiceCleanupRawDraft ?: return@clickable
                                                    setComposerInput(original, voiceCleanupRawCursor)
                                                    model.saveDraft(runtimeId, original)
                                                    cancelVoiceCleanup()
                                                }
                                                .padding(horizontal = 7.dp, vertical = 2.dp)
                                                .testTag("voice-cleanup-restore"),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.primary,
                                        )
                                    }
                                    if (hasError) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = L10n.tr("关闭"),
                                            tint = voicePalette.muted,
                                            modifier = Modifier
                                                .size(16.dp)
                                                .clip(CircleShape)
                                                .clickable(role = Role.Button) {
                                                    voicePermissionError = null
                                                    voiceInput.dismissError()
                                                },
                                        )
                                    }
                                }
                            }
                        }
                    }
                    val onComposerValueChange: (TextFieldValue) -> Unit = { value ->
                        val triggerIndex = insertedComputerPathTriggerIndex(
                            previous = input,
                            current = value.text,
                            caretUtf16 = value.selection.end,
                            markedText = value.composition != null,
                        )
                        showDeliveryChoices = false
                        cancelVoiceCleanup()
                        if (conversation.operationError != null) model.clearComposerError(runtimeId)
                        composerValue = value
                        model.saveDraft(runtimeId, value.text)
                        if (!matchesSelectedSlashCommand(value.text, selectedSlashCommandName)) {
                            selectedSlashCommandName = null
                        }
                        if (selectedSlashCommandName == null && value.text.startsWith("/")) {
                            val trimmed = value.text.trim()
                            slashCommands.firstOrNull { cmd ->
                                cmd.name != "tree" && (value.text.startsWith("/${cmd.name} ") || (trimmed == "/${cmd.name}" && cmd.argument == null))
                            }?.let { matched ->
                                selectedSlashCommandName = matched.name
                            }
                        }
                        val mcpCandidates = if (geminiWebComposer) {
                            geminiWebMcpCandidates(
                                currentHostName = state.hostName,
                                pairedHostNames = pairedHostNames,
                                slashCommands = slashCommands,
                                permissionManagement = runtime?.permissionManagement,
                            )
                        } else emptyList()
                        if (triggerIndex != null && !value.text.trimStart().startsWith("/") && state.e2eReady) {
                            if (geminiWebComposer) {
                                if (!mcpMentionPickerOpen && mcpCandidates.isNotEmpty()) {
                                    pendingMcpTriggerIndex = triggerIndex
                                    restoreComposerFocus = true
                                    mcpMentionPickerOpen = true
                                    focusManager.clearFocus()
                                }
                            } else if (!computerPathPickerOpen) {
                                pendingPathTriggerIndex = triggerIndex
                                restoreComposerFocus = true
                                computerPathPickerOpen = true
                                focusManager.clearFocus()
                            }
                        }
                    }
                    val sendEnabled = ownsComposer && when (composerMode) {
                        ComposerAction.Abort -> runtime != null
                        ComposerAction.Send -> (runtime != null || launchOpen) && (!openClawComposer || runtime?.status != "running") && canSubmitInput(
                            input,
                            slashCommands,
                            selectedSlashCommandName,
                            hasAttachments = hasComposerAttachments,
                        ) && pendingMessageCommandId == null &&
                            // ADR-0049 §6.2：附件还在上传也可以发送，消息先等上传完成；失败或取消的附件需要先处理。
                            attachedUploads.none { it.status == "failed" || it.status == "cancelled" }
                    }
                    var composerActivation by remember { mutableIntStateOf(0) }
                    val executePrimaryComposerSendOrAbort: () -> Unit = exec@{
                        if (!ownsCurrentComposer()) return@exec
                        composerActivation++
                        when (composerMode) {
                            ComposerAction.Abort -> {
                                showDeliveryChoices = false
                                if (!stopConfirmArmed) {
                                    stopConfirmArmed = true
                                    voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                } else {
                                    stopConfirmArmed = false
                                    if (model.stopRuntime() != null) actionHaptic()
                                }
                            }

                            ComposerAction.Send -> {
                                val selectedCommand = slashCommands.find { it.name == selectedSlashCommandName }
                                val slash = parseSlashInvocation(composerValue.text)
                                if (selectedCommand != null && slash?.first == selectedCommand.name) {
                                    showDeliveryChoices = false
                                    // ADR-0049 §6.1：产生对话的 Slash 与消息一样，气泡立即出现、输入框清空。
                                    if (selectedCommand.name == "quit" && slash.second.isBlank()) {
                                        val plan = state.closePlan(setOf(runtimeId))
                                        if (plan?.requiresConfirmation == true) pendingClose = plan
                                        else state.hostId?.let { host ->
                                            if (model.closeSessionFromChat(host, runtimeId, plan, confirmed = false)) actionHaptic()
                                        }
                                    } else if (model.producesMessage(selectedCommand, runtime)) {
                                        submitMessage(executeSlash(selectedCommand.name, slash.second))
                                    } else if (OperationKinds.isConfigSetting(selectedCommand.name) && slash.second.isNotBlank()) {
                                        if (executeSlash(selectedCommand.name, slash.second) != null) {
                                            actionHaptic()
                                            model.clearComposerError(runtimeId)
                                            setComposerInput("")
                                            selectedSlashCommandName = null
                                            model.clearDraft(runtimeId)
                                        }
                                    } else trackSubmission(
                                        executeSlash(selectedCommand.name, slash.second),
                                    )
                                } else if (geminiWebComposer && runtime?.status == "running") {
                                    submitComposerMessage("steer")
                                } else if (runtime?.status == "running" && runtime.agentKind == "claude" && runtime.steerSupported != true) {
                                    submitComposerMessage("followUp")
                                } else if (runtime?.status == "running") {
                                    showDeliveryChoices = true
                                } else {
                                    submitComposerMessage()
                                }
                            }
                        }
                    }
                    val onPrimaryComposerAction: () -> Unit = submit@{
                        if (!ownsCurrentComposer()) return@submit
                        if (composerMode == ComposerAction.Send && voiceInput.phase == VoiceCapturePhase.Listening) {
                            voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            voiceInput.stop(onAfterCommit = { executePrimaryComposerSendOrAbort() })
                            return@submit
                        }
                        executePrimaryComposerSendOrAbort()
                    }
                    val attachmentButton: @Composable (Modifier) -> Unit = { boxModifier ->
                        Box(boxModifier) {
                            NeumorphIconButton(
                                onClick = { attachmentMenuExpanded = true },
                                icon = OrbisSymbols.AttachFile,
                                contentDescription = L10n.tr("添加附件"),
                                enabled = attachedTaskIds.size < MAX_ATTACHMENTS_PER_MESSAGE,
                                size = if (isBotMainChat) 40.dp else RemoteUi.TouchTarget,
                            )
                            DropdownMenu(
                                expanded = attachmentMenuExpanded,
                                onDismissRequest = { attachmentMenuExpanded = false },
                                preferAbove = true,
                            ) {
                                if (geminiWebComposer) {
                                    val menuMcpCandidates = geminiWebMcpCandidates(
                                        currentHostName = state.hostName,
                                        pairedHostNames = pairedHostNames,
                                        slashCommands = slashCommands,
                                        permissionManagement = runtime?.permissionManagement,
                                    )
                                    if (menuMcpCandidates.isNotEmpty()) {
                                        DropdownMenuItem(
                                            text = { Text(L10n.tr("提及 @MCP")) },
                                            onClick = {
                                                attachmentMenuExpanded = false
                                                pendingMcpTriggerIndex = null
                                                restoreComposerFocus = true
                                                mcpMentionPickerOpen = true
                                                focusManager.clearFocus()
                                            },
                                        )
                                    }
                                }
                                DropdownMenuItem(
                                    text = { Text(L10n.tr("照片")) },
                                    onClick = {
                                        attachmentMenuExpanded = false
                                        photoPicker.launch(
                                            PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                                        )
                                    },
                                )
                                DropdownMenuItem(
                                    text = { Text(L10n.tr("文件")) },
                                    onClick = {
                                        attachmentMenuExpanded = false
                                        filePicker.launch(arrayOf("*/*"))
                                    },
                                )
                            }
                        }
                    }
                    val voiceButtonEnabled = (runtime != null || launchOpen) && voiceInput.phase != VoiceCapturePhase.Finishing
                    // Keep text fields enabled during Hold so trailingIcon pointer gestures are NEVER cancelled mid-press!
                    val composerFieldEnabled = (runtime != null || launchOpen) && voiceInput.phase != VoiceCapturePhase.Finishing
                    val composerFieldReadOnly = voiceInput.phase == VoiceCapturePhase.Listening
                    var dismissedSuggestionTurnId by remember(runtimeId, sessionId) { mutableStateOf<String?>(null) }
                    val activePromptSuggestion = visiblePromptSuggestion(
                        runtimeStatus = runtime?.status,
                        suggestion = runtime?.promptSuggestion,
                        showPromptSuggestions = AppChatPreferences.showPromptSuggestions && ownsComposer && composerFieldEnabled && !composerFieldReadOnly,
                        currentDraft = composerValue.text,
                        hasAttachments = hasComposerAttachments,
                        hasPendingSend = pendingMessageCommandId != null,
                        isVoiceActive = voiceBarMode || voiceInput.phase != VoiceCapturePhase.Idle,
                        dismissedTurnId = dismissedSuggestionTurnId,
                    )
                    val acceptPromptSuggestion: (PromptSuggestion) -> Unit = { suggestion ->
                        if (ownsCurrentComposer()) {
                            voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            dismissedSuggestionTurnId = suggestion.turnId
                            setComposerInput(suggestion.text, suggestion.text.length)
                            runCatching { composerFocusRequester.requestFocus() }
                        }
                    }
                    val promptSuggestionFieldModifier: Modifier = if (activePromptSuggestion != null) {
                        Modifier
                            .onPreviewKeyEvent { keyEvent ->
                                if (
                                    keyEvent.keyEventType == KeyEventType.KeyDown &&
                                    keyEvent.keyEventKey == Key.Tab &&
                                    !keyEvent.isShiftPressed &&
                                    !keyEvent.isCtrlPressed &&
                                    !keyEvent.isAltPressed &&
                                    composerValue.text.isEmpty() &&
                                    composerValue.composition == null
                                ) {
                                    acceptPromptSuggestion(activePromptSuggestion)
                                    true
                                } else {
                                    false
                                }
                            }
                            .pointerInput(activePromptSuggestion.turnId) {
                                var totalDx = 0f
                                var triggered = false
                                val thresholdPx = 48.dp.toPx()
                                val edgeGuardPx = 24.dp.toPx()
                                var validStart = false
                                detectHorizontalDragGestures(
                                    onDragStart = { startOffset ->
                                        totalDx = 0f
                                        triggered = false
                                        validStart = startOffset.x >= edgeGuardPx
                                    },
                                    onHorizontalDrag = { _, dragAmount ->
                                        if (!validStart || triggered) return@detectHorizontalDragGestures
                                        totalDx += dragAmount
                                        if (totalDx >= thresholdPx && composerValue.text.isEmpty()) {
                                            triggered = true
                                            acceptPromptSuggestion(activePromptSuggestion)
                                        }
                                    },
                                )
                            }
                    } else {
                        Modifier
                    }
                    val canDirectSendFromHold = ownsComposer && (runtime != null || launchOpen) &&
                        (!openClawComposer || runtime?.status != "running") &&
                        pendingMessageCommandId == null &&
                        attachedUploads.none { it.status == "failed" || it.status == "cancelled" }

                    val finishChatHoldVoice: () -> Unit = {
                        when (voiceInput.holdAction) {
                            ChatVoiceHoldAction.Cancel -> {
                                voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceInput.cancel()
                            }
                            ChatVoiceHoldAction.SendDirect -> {
                                voiceHaptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                voiceDirectSendPending = true
                                voiceInput.stop(onAfterCommit = { executePrimaryComposerSendOrAbort() })
                            }
                            ChatVoiceHoldAction.DropToDraft -> {
                                voiceDirectSendPending = false
                                voiceInput.stop()
                            }
                        }
                    }

                    val switchToWeChatVoiceBar: () -> Unit = {
                        if (voiceButtonEnabled) {
                            voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            focusManager.clearFocus()
                            voiceBarMode = true
                            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                                voicePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        }
                    }

                    val switchToKeyboardComposer: () -> Unit = {
                        if (voiceInput.phase == VoiceCapturePhase.Listening) {
                            voiceInput.stop()
                        }
                        voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        restoreComposerFocus = true
                        voiceBarMode = false
                    }

                    val micToggleOrHoldCallbacks = OrbisVoiceTapOrHoldCallbacks(
                        onTap = {
                            if (voiceInput.phase == VoiceCapturePhase.Listening) {
                                voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceInput.stop()
                            } else {
                                switchToWeChatVoiceBar()
                            }
                        },
                        onHoldStart = {
                            if (voiceButtonEnabled && voiceInput.phase == VoiceCapturePhase.Idle) {
                                voiceHoldFromFullBar = false
                                requestVoicePermission(RemoteDesktopVoiceCaptureMode.Hold)
                            }
                        },
                        onHoldDrag = { dxDp, dyDp ->
                            if (voiceInput.updateHoldDrag(
                                    dxDp = dxDp,
                                    dyDp = dyDp,
                                    fromFullWidthBar = false,
                                    allowDirectSend = canDirectSendFromHold,
                                )
                            ) {
                                voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                        },
                        onHoldRelease = { _, _ ->
                            if (voiceInput.phase == VoiceCapturePhase.Listening &&
                                voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                            ) {
                                finishChatHoldVoice()
                            }
                        },
                        onHoldCancel = {
                            if (voiceInput.phase == VoiceCapturePhase.Listening &&
                                voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                            ) {
                                voiceInput.cancel()
                            }
                        },
                    )

                    val holdPedalGestureCallbacks = OrbisVoiceGestureCallbacks(
                        onPressStart = {
                            if (voiceButtonEnabled && voiceInput.phase == VoiceCapturePhase.Idle) {
                                voiceHoldFromFullBar = true
                                requestVoicePermission(RemoteDesktopVoiceCaptureMode.Hold)
                            }
                        },
                        onPressDrag = { dxDp, dyDp ->
                            if (voiceInput.updateHoldDrag(
                                    dxDp = dxDp,
                                    dyDp = dyDp,
                                    fromFullWidthBar = true,
                                    allowDirectSend = canDirectSendFromHold,
                                )
                            ) {
                                voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                        },
                        onPressRelease = { _, _, _, _ ->
                            if (voiceInput.phase == VoiceCapturePhase.Listening &&
                                voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                            ) {
                                finishChatHoldVoice()
                            }
                        },
                        onPressCancel = {
                            if (voiceInput.phase == VoiceCapturePhase.Listening &&
                                voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                            ) {
                                voiceInput.cancel()
                            }
                        },
                    )

                    val voiceButton: @Composable () -> Unit = {
                        val active = voiceInput.phase == VoiceCapturePhase.Listening
                        val desc = L10n.tr(
                            when (voiceInput.phase) {
                                VoiceCapturePhase.Listening -> "结束语音输入"
                                VoiceCapturePhase.Finishing -> "正在整理语音"
                                VoiceCapturePhase.Idle -> "切换到按住说话"
                            },
                        )
                        NeumorphSurface(
                            modifier = Modifier
                                .size(40.dp)
                                .orbisVoiceTapOrHoldGesture(enabled = voiceButtonEnabled, callbacks = micToggleOrHoldCallbacks)
                                .semantics {
                                    role = Role.Button
                                    contentDescription = desc
                                    if (active) selected = true
                                    if (voiceButtonEnabled) {
                                        onClick(label = desc) {
                                            when (voiceInput.phase) {
                                                VoiceCapturePhase.Listening -> voiceInput.stop()
                                                VoiceCapturePhase.Idle -> switchToWeChatVoiceBar()
                                                VoiceCapturePhase.Finishing -> Unit
                                            }
                                            true
                                        }
                                    }
                                }
                                .testTag("chat-voice-input"),
                            shape = CircleShape,
                            style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            flat = !active,
                            selectionSelected = if (active) true else null,
                            enabled = voiceButtonEnabled,
                            shadowScale = 0.5f,
                        ) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = if (active) Icons.Rounded.StopCircle else Icons.Rounded.Mic,
                                    contentDescription = null,
                                    tint = when {
                                        !voiceButtonEnabled -> LocalOrbisPalette.current.faint
                                        active -> MaterialTheme.colorScheme.error
                                        else -> MaterialTheme.colorScheme.primary
                                    },
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        }
                    }

                    val keyboardToggleButton: @Composable (androidx.compose.ui.unit.Dp) -> Unit = { btnSize ->
                        NeumorphIconButton(
                            onClick = switchToKeyboardComposer,
                            icon = OrbisSymbols.Keyboard,
                            contentDescription = L10n.tr("切换到键盘输入"),
                            enabled = composerFieldEnabled,
                            size = btnSize,
                            modifier = Modifier.testTag("chat-keyboard-mode"),
                        )
                    }

                    val holdToTalkBar: @Composable (Modifier, androidx.compose.ui.unit.Dp) -> Unit = { barModifier, barHeight ->
                        val isHolding = voiceInput.phase == VoiceCapturePhase.Listening &&
                            voiceInput.captureMode == RemoteDesktopVoiceCaptureMode.Hold
                        val isFinishingHold = voiceInput.phase == VoiceCapturePhase.Finishing
                        val barLabel = L10n.tr(
                            when {
                                isFinishingHold -> "正在整理语音"
                                isHolding && voiceInput.holdCancelArmed -> "松开 取消"
                                isHolding && voiceInput.holdSendArmed -> "松手 发送"
                                isHolding -> "松开 结束"
                                input.isNotBlank() -> "按住 继续说话"
                                else -> "按住 说话"
                            },
                        )
                        NeumorphSurface(
                            modifier = barModifier
                                .height(barHeight)
                                .orbisVoiceGesture(enabled = voiceButtonEnabled, callbacks = holdPedalGestureCallbacks)
                                .semantics {
                                    role = Role.Button
                                    contentDescription = barLabel
                                    if (isHolding) selected = true
                                }
                                .testTag("chat-voice-hold-bar"),
                            shape = RoundedCornerShape(barHeight / 2),
                            style = if (isHolding) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            selectionSelected = if (isHolding) true else null,
                            enabled = voiceButtonEnabled,
                            shadowScale = 0.65f,
                        ) {
                            Row(
                                modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.Center,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                val pedalTint = when {
                                    !voiceButtonEnabled -> LocalOrbisPalette.current.faint
                                    isHolding && voiceInput.holdCancelArmed -> MaterialTheme.colorScheme.error
                                    isHolding -> MaterialTheme.colorScheme.primary
                                    else -> MaterialTheme.colorScheme.onSurface
                                }
                                if (isHolding) {
                                    OrbisVoiceWaveformBars(
                                        level = if (voiceInput.holdCancelArmed) voiceInput.audioLevel * 0.2f else voiceInput.audioLevel,
                                        color = pedalTint,
                                        barWidth = 2.4.dp,
                                        barSpacing = 2.0.dp,
                                        height = 14.dp,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.Mic,
                                        contentDescription = null,
                                        tint = pedalTint,
                                        modifier = Modifier.size(19.dp),
                                    )
                                }
                                Spacer(Modifier.width(7.dp))
                                Text(
                                    text = barLabel,
                                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = pedalTint,
                                    maxLines = 1,
                                )
                                if (isHolding) {
                                    Spacer(Modifier.width(7.dp))
                                    OrbisVoiceWaveformBars(
                                        level = if (voiceInput.holdCancelArmed) voiceInput.audioLevel * 0.2f else voiceInput.audioLevel,
                                        color = pedalTint,
                                        barWidth = 2.4.dp,
                                        barSpacing = 2.0.dp,
                                        height = 14.dp,
                                    )
                                }
                            }
                        }
                    }

                    val sendButton: @Composable (Modifier, androidx.compose.ui.unit.Dp) -> Unit = { btnModifier, btnSize ->
                        NeumorphSurface(
                            modifier = btnModifier.size(btnSize),
                            shape = CircleShape,
                            shadowScale = 0.75f,
                            enabled = sendEnabled,
                            onClick = onPrimaryComposerAction,
                        ) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                when {
                                    pendingMessageCommandId != null ->
                                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)

                                    composerMode == ComposerAction.Abort ->
                                        Box(
                                            Modifier
                                                .fillMaxSize()
                                                .then(
                                                    if (stopConfirmArmed) Modifier.background(MaterialTheme.colorScheme.error.copy(alpha = 0.16f), CircleShape)
                                                    else Modifier,
                                                ),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            OrbisMotionIcon(
                                                Icons.Rounded.StopCircle,
                                                description = L10n.tr(if (stopConfirmArmed) "再点一次确认停止" else "打断当前任务"),
                                                tint = if (sendEnabled) MaterialTheme.colorScheme.error else LocalOrbisPalette.current.faint,
                                                size = 22.dp, activation = composerActivation,
                                            )
                                        }

                                    else ->
                                        OrbisMotionIcon(
                                            Icons.Rounded.Send,
                                            description = L10n.tr("发送"),
                                            tint = if (sendEnabled) MaterialTheme.colorScheme.primary else LocalOrbisPalette.current.faint,
                                            size = 22.dp, activation = composerActivation,
                                        )
                                }
                            }
                        }
                    }

                    if (isBotMainChat) {
                        val palette = LocalOrbisPalette.current
                        OrbisBotChatDecisionDock(
                            state = state,
                            onRespondItem = { item, decision, optionId ->
                                val reqId = item.pendingAction?.requestId ?: "act-${item.id}"
                                model.respondHostBotAction(item.id, reqId, decision, optionId)
                            },
                            onRespondDecision = { decisionId, action, optionIds, note ->
                                model.respondHostBotDecision(decisionId, action, optionIds, note)
                            },
                        )
                        val composerAuraActive = ink == ChatInk.Waiting
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .navigationBarsPadding()
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .border(1.dp, palette.hairline, RoundedCornerShape(24.dp))
                                    .orbisAgentAuraWell(
                                        active = composerAuraActive,
                                        tint = palette.accent,
                                        shape = RoundedCornerShape(24.dp),
                                        focused = composerFocused,
                                    )
                                    .onGloballyPositioned { sendFlight.composer = it.boundsInWindow() },
                                shape = RoundedCornerShape(24.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.45f,
                            ) {
                                Column(Modifier.fillMaxWidth()) {
                                    if (voiceBarMode) {
                                        if (input.isNotBlank() && voiceInput.phase == VoiceCapturePhase.Idle) {
                                            Text(
                                                text = input,
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clickable { switchToKeyboardComposer() }
                                                    .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 2.dp),
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = palette.ink,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        Box(
                                            Modifier
                                                .fillMaxWidth()
                                                .padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 6.dp),
                                        ) {
                                            holdToTalkBar(Modifier.fillMaxWidth(), 44.dp)
                                        }
                                    } else {
                                        androidx.compose.foundation.text.BasicTextField(
                                            value = composerValue,
                                            onValueChange = onComposerValueChange,
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .then(promptSuggestionFieldModifier)
                                                .focusRequester(composerFocusRequester)
                                                .onFocusChanged { composerFocused = it.isFocused }
                                                .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 6.dp),
                                            enabled = composerFieldEnabled,
                                            readOnly = composerFieldReadOnly,
                                            textStyle = MaterialTheme.typography.bodyLarge.copy(color = palette.ink),
                                            cursorBrush = androidx.compose.ui.graphics.SolidColor(palette.accent),
                                            minLines = 1,
                                            maxLines = 5,
                                            decorationBox = { inner ->
                                                Box(Modifier.fillMaxWidth()) {
                                                    if (composerValue.text.isEmpty()) {
                                                        val ghostText = activePromptSuggestion?.text
                                                        Text(
                                                            text = ghostText ?: L10n.tr("向 {0} 发送指令或提问…", state.botSnapshot?.name ?: "Bot"),
                                                            style = MaterialTheme.typography.bodyLarge,
                                                            color = if (ghostText != null) palette.muted.copy(alpha = 0.75f) else palette.muted,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                    inner()
                                                }
                                            },
                                        )
                                    }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 8.dp, end = 8.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        if (canAttachFiles) {
                                            attachmentButton(Modifier)
                                        }
                                        OrbisBotFormationSelector(
                                            selected = botFormation,
                                            onSelect = { botFormationId = it.id },
                                            enabled = (runtime != null || launchOpen) && voiceInput.phase == VoiceCapturePhase.Idle,
                                        )
                                        if (voiceBarMode && !voiceInput.usingCloudVoice && voiceInput.phase == VoiceCapturePhase.Idle) {
                                            Spacer(Modifier.width(6.dp))
                                            Text(
                                                text = voiceInput.language.badge,
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(10.dp))
                                                    .background(MaterialTheme.colorScheme.surfaceVariant)
                                                    .clickable(role = Role.Button) {
                                                        voiceHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                        voiceInput.cycleLanguage()
                                                    }
                                                    .padding(horizontal = 8.dp, vertical = 4.dp)
                                                    .semantics { contentDescription = L10n.tr(voiceInput.language.accessibilityKey) },
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                color = MaterialTheme.colorScheme.primary,
                                            )
                                        }
                                        Spacer(Modifier.weight(1f))
                                        if (activePromptSuggestion != null) {
                                            Box(
                                                modifier = Modifier
                                                    .size(34.dp)
                                                    .clip(CircleShape)
                                                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.72f))
                                                    .clickable(role = Role.Button) { acceptPromptSuggestion(activePromptSuggestion) }
                                                    .testTag("chat-accept-prompt-suggestion")
                                                    .semantics { contentDescription = L10n.tr("填入输入提示") },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Text(
                                                    text = "»",
                                                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                                                    color = palette.accent,
                                                )
                                            }
                                            Spacer(Modifier.width(4.dp))
                                        }
                                        if (voiceBarMode) {
                                            keyboardToggleButton(40.dp)
                                        } else {
                                            voiceButton()
                                        }
                                        Spacer(Modifier.width(4.dp))
                                        sendButton(Modifier, 40.dp)
                                    }
                                }
                            }
                        }
                    } else {
                        val composerAuraActive = ink == ChatInk.Waiting
                        if (voiceBarMode && input.isNotBlank() && voiceInput.phase == VoiceCapturePhase.Idle) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 14.dp, vertical = 2.dp)
                                    .clip(RoundedCornerShape(14.dp))
                                    .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.65f))
                                    .clickable { switchToKeyboardComposer() }
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = input,
                                    modifier = Modifier.weight(1f),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = L10n.tr("编辑"),
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }
                        Row(
                            Modifier.fillMaxWidth().navigationBarsPadding()
                                .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp),
                            verticalAlignment = Alignment.Bottom,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (canAttachFiles) {
                                attachmentButton(Modifier.padding(bottom = 4.dp))
                            }
                            if (voiceBarMode) {
                                keyboardToggleButton(48.dp)
                                holdToTalkBar(
                                    Modifier
                                        .weight(1f)
                                        .padding(bottom = 2.dp)
                                        .orbisAgentAuraWell(
                                            active = composerAuraActive,
                                            tint = MaterialTheme.colorScheme.primary,
                                            shape = RemoteUi.ControlShape,
                                        )
                                        .onGloballyPositioned { sendFlight.composer = it.boundsInWindow() },
                                    50.dp,
                                )
                            } else {
                                OutlinedTextField(
                                    value = composerValue,
                                    onValueChange = onComposerValueChange,
                                    modifier = Modifier.weight(1f)
                                        .then(promptSuggestionFieldModifier)
                                        .focusRequester(composerFocusRequester)
                                        .onFocusChanged { composerFocused = it.isFocused }
                                        .orbisAgentAuraWell(
                                            active = composerAuraActive,
                                            tint = MaterialTheme.colorScheme.primary,
                                            shape = RemoteUi.ControlShape,
                                            focused = composerFocused,
                                        )
                                        .onGloballyPositioned { sendFlight.composer = it.boundsInWindow() },
                                    placeholder = {
                                        val ghostText = activePromptSuggestion?.text
                                        Text(
                                            text = ghostText ?: L10n.tr(if (openClawComposer) "发给 {0}" else "发给 {0}，/ 命令", currentAgentDisplayTitle()),
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            color = if (ghostText != null) {
                                                MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.72f)
                                            } else {
                                                androidx.compose.ui.graphics.Color.Unspecified
                                            },
                                        )
                                    },
                                    trailingIcon = {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            if (activePromptSuggestion != null) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(32.dp)
                                                        .clip(CircleShape)
                                                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.72f))
                                                        .clickable(role = Role.Button) { acceptPromptSuggestion(activePromptSuggestion) }
                                                        .testTag("chat-accept-prompt-suggestion")
                                                        .semantics { contentDescription = L10n.tr("填入输入提示") },
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    Text(
                                                        text = "»",
                                                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                                                        color = MaterialTheme.colorScheme.primary,
                                                    )
                                                }
                                                Spacer(Modifier.width(2.dp))
                                            }
                                            voiceButton()
                                        }
                                    },
                                    enabled = composerFieldEnabled,
                                    readOnly = composerFieldReadOnly,
                                    minLines = 1,
                                    maxLines = 5,
                                )
                            }
                            sendButton(Modifier.padding(bottom = 4.dp), 48.dp)
                        }
                    }
            }
        }
        },
    ) { padding ->
        val chatStatusErrors = listOfNotNull(
            if (runtime == null && launch == null) L10n.tr("会话已离线") else null,
            historyActionError,
            firstReadError,
            projectionError,
            rangeError,
            state.sessionSyncFailures[runtimeId] ?: conversation.chatSyncError,
        ).distinct()
        val chatStatusNotice = conversation.systemNotice ?: conversation.interactionNotice
        var statusDetailsOpen by remember(runtimeId, sessionId) { mutableStateOf(false) }
        var fullContentDialogOpen by remember(runtimeId, sessionId) { mutableStateOf(false) }
        if (statusDetailsOpen || fullContentDialogOpen) {
            val showingErrors = statusDetailsOpen && chatStatusErrors.isNotEmpty()
            AlertDialog(
                onDismissRequest = { statusDetailsOpen = false; fullContentDialogOpen = false },
                title = { Text(if (showingErrors) L10n.tr("会话状态") else L10n.tr("完整内容")) },
                text = {
                    val full = if (showingErrors) null else truncatedContent?.let { state.fullEntries[it.first] }?.let(::fullEntryText)
                    Box(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())) {
                        SelectionContainer { Text(full ?: chatStatusErrors.joinToString("\n").ifEmpty { L10n.tr("正在读取…") }) }
                    }
                },
                confirmButton = { NeumorphTextButton(L10n.tr("关闭"), { statusDetailsOpen = false; fullContentDialogOpen = false }) },
                dismissButton = {
                    if (showingErrors && runtime != null) NeumorphTextButton(L10n.tr("重试"), {
                        statusDetailsOpen = false
                        model.refreshRuntime(runtimeId, explicitRetry = true)
                    })
                },
            )
        }
        Box(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .cloudRhythm(
                    CloudPlacement.Chat,
                    quiet = !following || userScrolling || conversation.interactions.isNotEmpty(),
                    scrolling = userScrolling,
                ),
        ) {
        Box(Modifier.fillMaxSize()) {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize()
                    .chatHistoryPull(historyOwner,
                        nearTop = { listState.firstVisibleItemIndex < chatHeaderCount ||
                            (listState.firstVisibleItemIndex == chatHeaderCount && listState.firstVisibleItemScrollOffset <= nearHistoryTopPx) },
                        canLoad = { currentCanPage() }, onLoad = { currentLoadPage() },
                        onProgress = historyPull::update,
                        onArmed = { if (historyOwner == currentHistoryOwner) actionHaptic() })
                    .nestedScroll(scrollIntent)
                    .semantics {
                        if (canLoadHistory()) customActions = listOf(CustomAccessibilityAction(L10n.tr("更早的消息")) {
                            currentLoadPageAccessibly()
                        })
                    }.testTag("chat-transcript")
                    .onGloballyPositioned { sendFlight.viewport = it.boundsInWindow() },
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
                // 轮次间距 24，组内间距由 AssistantTurnCard 提供。
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                item(key = "chat-status") {
                    val showingEmptySkeleton = chatItems.isEmpty() && awaitingInitialChatSync && showChatSyncPlaceholder
                    ChatStatusHeaderRow(
                        isBotMainChat = isBotMainChat,
                        displayReadPending = displayReadPending && !showingEmptySkeleton,
                        hasTruncatedContent = truncatedContent != null,
                        onOpenFullContent = {
                            truncatedContent?.let {
                                model.requestFullEntry(runtimeId, it.first)
                                fullContentDialogOpen = true
                            }
                        },
                    )
                }
                if (chatItems.isEmpty() && awaitingInitialChatSync && showChatSyncPlaceholder) {
                    item(key = "chat-sync-skeleton") {
                        ChatTranscriptSkeleton(
                            statusText = if (isBotMainChat) L10n.tr("正在同步对话…") else L10n.tr("正在加载会话…"),
                        )
                    }
                } else if (isBotMainChat && chatItems.isEmpty() && !awaitingInitialChatSync && !botFirstPageFailed) {
                    item(key = "bot-calm-empty") {
                        val botIdentity = LocalBotChatIdentity.current
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 24.dp, vertical = 56.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OrbisBotCharacterAvatar(
                                avatarId = botIdentity?.avatarId ?: state.botSnapshot?.avatarId,
                                status = runtime?.status ?: state.botSnapshot?.status ?: "idle",
                                size = 54.dp,
                            )
                            Text(
                                botIdentity?.name ?: state.botSnapshot?.name ?: "Orbis Bot",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                L10n.tr("随时待命，直接交代任务即可"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
                items(chatItems, key = ChatListItem::key, contentType = { it::class }) { item ->
                    when (item) {
                        is ChatListItem.UserMessage -> UserMessageCard(
                            runtimeId = runtimeId,
                            message = item.message,
                            pending = state.pendingSends[item.message.messageId]?.state,
                            pendingSubmissionConfirmed = state.pendingSends[item.message.messageId]?.submissionConfirmed == true,
                            uploads = state.pendingSends[item.message.messageId]?.uploadIds.orEmpty().mapNotNull(state.uploads::get),
                            canResend = state.e2eReady && runtime != null,
                            onPendingAction = pending@{ action ->
                                if (!ownsCurrentComposer()) return@pending
                                when (action) {
                                    PendingSendAction.Resend -> model.resendPendingSend(item.message.messageId)?.let { animateSend(it); actionHaptic() }
                                    PendingSendAction.Restore -> {
                                        // 附件没传成：正文和附件都回到输入框（ADR-0049 §6.1）。
                                        val uploads = model.uploadsOf(item.message.messageId)
                                        model.restorePendingSend(item.message.messageId)?.let { text ->
                                            setComposerInput(if (input.isBlank()) text else input + "\n" + text)
                                            if (uploads.isNotEmpty()) updateAttachedTaskIds(attachedTaskIds + uploads)
                                        }
                                    }
                                    PendingSendAction.Discard -> model.discardPendingSend(item.message.messageId)
                                    PendingSendAction.Check -> model.refreshRuntime(runtimeId, explicitRetry = true)
                                    PendingSendAction.Cancel -> model.cancelQueuedMessage(item.message.messageId)
                                }
                            },
                            downloads = rowResources?.rows?.get(item.key)?.downloads.orEmpty(),
                            downloadArtifact = { artifact -> if (model.downloadArtifact(artifact)) chatFlight.launch() },
                            downloadFile = { path -> if (model.downloadFile(path)) chatFlight.launch() },
                            onRewind = rewindOptions[item.message.messageId]?.let { option ->
                                { runHistoryAction(HistoryTreeAction.EditAndRestart(option.value, item.message.content.mapNotNull { it.text }.joinToString("\n"))) }
                            },
                            rewindEnabled = state.e2eReady && runtime?.status == "idle" && historyActionCommandId == null,
                            openInWorkspace = if (state.supportsSharedWorkspace) ::openInWorkspace else null,
                        )

                        is ChatListItem.AssistantTurn -> {
                            val cardTiming = projection?.cardTimingsByKey?.get(item.key)
                                ?: groupTurnTiming(item.completedMessageIds.mapNotNull { messageTurnTimings[it] })
                            AssistantTurnCard(
                                cardId = item.key,
                                runtimeId = runtimeId,
                                messages = item.messages,
                                copyMessages = item.copyMessages,
                                turnTiming = cardTiming,
                                nowMs = if (cardTiming != null && cardTiming.durationMs == null) timerNow else 0L,
                                streamingMessageIds = rowResources?.rows?.get(item.key)?.streaming.orEmpty(),
                                replyArrivals = replyArrivals,
                                toolActivities = projection?.activitiesByRow?.get(item.key).orEmpty(),
                                toolResults = projection?.resultsByRow?.get(item.key).orEmpty(),
                                downloads = rowResources?.rows?.get(item.key)?.downloads.orEmpty(),
                                downloadArtifact = { artifact -> if (model.downloadArtifact(artifact)) chatFlight.launch() },
                                downloadFile = { path -> if (model.downloadFile(path)) chatFlight.launch() },
                                openInWorkspace = if (state.supportsSharedWorkspace) ::openInWorkspace else null,
                                workspaceCwd = currentSessionCwd,
                                fileChanges = {
                                    if (!kimiCode) {
                                        val changes = state.turnChanges[runtimeId]
                                        turnChangeProjection?.summariesByRow?.get(item.key).orEmpty().forEach { summary ->
                                            if (changes == null) return@forEach
                                            key(summary.changeSetId) {
                                                TurnChangeSummaryView(summary, changes.manifests[summary.versionKey] ?: ChangeManifest(summary),
                                                    state.connection == RelayConnection.ONLINE,
                                                    onReadManifest = { model.readChangeManifest(runtimeId, summary) },
                                                    onOpenFile = { model.openChangeViewer(runtimeId, summary, it) })
                                            }
                                        }
                                    }
                                },
                            )
                        }
                    }
                }
                items(orphanTools, key = ToolActivity::toolCallId) { tool -> ToolCard(tool) }
            }
            // 通知与待处理交互都浮在正文上：出现、消失都不移动阅读位置，也不推动输入框（与 iOS 一致）。
            val notices = state.chatNoticeProjection(runtimeId, sessionId)
            val noticesSupported = runtime?.agentKind in setOf("codex", "codexDesktop")
            val hasNotices = notices != null && (notices.items.isNotEmpty() || (noticesSupported && !notices.complete))
            val failedLaunch = launch?.takeIf { it.failure != null || it.unconfirmed }
            // Keep the loading state through local admission and the visible prepend.
            val historyLoading = historyAnchorPending || historyRead?.phase?.active == true
            val showHistoryRetry = historyState?.hasOlder == true && historyFailure
            val hasStatusErrors = chatStatusErrors.isNotEmpty()
            val historyStatus = when {
                historyLoading -> ChatHistoryStatus.Loading
                historyPull.showing && canLoadHistory() -> ChatHistoryStatus.Pull
                showHistoryRetry -> ChatHistoryStatus.Retry
                else -> ChatHistoryStatus.Hidden
            }
            // The overlay can finish a history exit without holding the question or transcript layout.
            Column(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                if (failedLaunch != null) {
                    LaunchNotice(failedLaunch, onRetry = model::retryLaunch, onBack = { model.selectRuntime(null) },
                        rejected = model.isRejectedConfiguredLaunch(failedLaunch.requestId),
                        onAbandon = if (model.canAbandonConfiguredLaunch(failedLaunch.requestId)) {
                            {
                                scope.launch {
                                    if (model.abandonConfiguredLaunch(state.hostId, failedLaunch.requestId) { canReturnToLaunchDraft }) {
                                        onAbandonLaunch(failedLaunch.requestId)
                                    }
                                }
                            }
                        } else null)
                } else {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                        if (historyStatus == ChatHistoryStatus.Hidden && hasStatusErrors) {
                            NoticeBanner(
                                text = chatStatusErrors.first(),
                                severity = "error",
                                recheck = runtime != null,
                                onRecheck = { model.refreshRuntime(runtimeId, explicitRetry = true) },
                                onClose = null,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp).testTag("chat-status-error"),
                                onClick = { statusDetailsOpen = true },
                                showRecheckHint = false,
                            )
                        } else if (historyStatus == ChatHistoryStatus.Hidden && chatStatusNotice != null) {
                            NoticeBanner(text = chatStatusNotice, recheck = false, onRecheck = null, onClose = null,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp).testTag("chat-status-info"))
                        } else if (historyStatus == ChatHistoryStatus.Hidden && !hasNotices) {
                            val readingRowId by remember(listState, projection) {
                                derivedStateOf {
                                    val layout = listState.layoutInfo
                                    val row = layout.visibleItemsInfo.firstOrNull {
                                        it.offset + it.size > layout.viewportStartOffset && it.offset < layout.viewportEndOffset &&
                                            projection?.byKey?.containsKey(it.key) == true
                                    }
                                    row?.key as? String
                                }
                            }
                            val readingQuestion = remember(projection, readingRowId) {
                                readingRowId?.let { projection?.readingQuestions?.get(it) }
                            }
                            AnimatedChatQuestionReminder(
                                question = readingQuestion,
                                visible = initialPositioned && hasBrowsed && lastScrollTowardEarlier && !following && distanceToBottom > lineHeightPx * 3,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                onClick = { question -> locateCard(question.messageId) },
                            )
                        }
                        key(historyOwner) {
                            AnimatedChatHistoryStatus(historyStatus, historyPull,
                                retryEnabled = canLoadHistory(retrying = true),
                                onRetry = { loadHistoryPage(retrying = true, hapticOnAcceptance = true) })
                        }
                    }
                }
                if (hasNotices && notices != null) {
                    RuntimeNotifications(notices, state.notificationEpoch, supported = noticesSupported,
                        onRecheck = { model.syncNotifications(runtimeId) }) { model.dismissNotification(runtimeId, it) }
                }
            }
            val showJumpToLatest = initialPositioned && !following && distanceToBottom > lineHeightPx * 3
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .onGloballyPositioned { coords ->
                        chatFeedbackGeometry.chatOverlayTop = if (coords.size.height > 0) coords.boundsInWindow().top else null
                    },
                horizontalAlignment = Alignment.End,
            ) {
                AnimatedVisibility(
                    visible = showJumpToLatest,
                    enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.State))) +
                        androidx.compose.animation.slideInVertically(tween(InteractionMotion.duration(InteractionMotion.State))) { it / 12 },
                    exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))),
                    modifier = Modifier.padding(end = 16.dp, bottom = 12.dp),
                ) {
                    // 回到最新是可交互控件：凸起圆钮（平铺 FAB 会变成一块无影的染色圆）。
                    NeumorphIconButton(
                        onClick = {
                            scope.launch {
                                val lastIndex = listState.layoutInfo.totalItemsCount - 1
                                if (lastIndex >= 0) {
                                    userScrolling = false
                                    hasBrowsed = false
                                    following = true
                                    listState.animateScrollToItem(lastIndex, Int.MAX_VALUE)
                                }
                            }
                        },
                        icon = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = L10n.tr("回到最新消息"),
                        size = 44.dp,
                    )
                }
                androidx.compose.runtime.key(runtimeId, sessionId) {
                    Box(Modifier.fillMaxWidth()) {
                        InteractionWorkspace(
                            requests = conversation.interactions.values.toList(),
                            connected = state.e2eReady && runtime?.domainAvailability?.get("interactions") == "ready",
                            pendingCommands = state.pendingCommands.keys,
                            availabilityHint = if (state.e2eReady && runtime != null) L10n.tr("交互状态待核对") else null,
                            respondConfirm = { request, approved ->
                                if (model.respondConfirm(request, approved) == true) actionHaptic()
                            },
                            respondValue = { request, value ->
                                if (model.respondValue(request, value) == true) actionHaptic()
                            },
                            respondValues = { request, values ->
                                if (model.respondValues(request, values) == true) actionHaptic()
                            },
                            respondQuestionnaire = { request, answers ->
                                if (model.respondQuestionnaire(request, answers) == true && answers != null) actionHaptic()
                            },
                            onCancel = model::cancelInteraction,
                            responding = OperationKinds.respondingRequestIds(state.ledger, runtimeId),
                            status = state.interactionStatus(runtimeId),
                        )
                    }
                }
            }
        }
        }
    }
    if (isTabletWorkspaceSplit) {
        ChatSharedWorkspaceSplitPane(
            state = state,
            model = model,
            runtimeId = runtimeId,
            runtime = runtime,
            isBotMainChat = isBotMainChat,
            messageCount = conversation.messages.size,
            onLocatePath = ::openInWorkspace,
            onQuickAsk = { text -> if (ownsCurrentComposer()) model.sendMessage(text) },
            onInsertReference = ::insertWorkspaceReference,
            onClose = {
                model.clearSharedWorkspacePreview()
                sharedWorkspaceOpen = false
            },
        )
    }
    }
        } } } } } },
    ) { HostDownloadsScreen(state, model, onBack = { downloadManagerOpen = false }) }
        },
        content = historyPage,
    )
    if (sharedWorkspaceOpen && !isTabletWorkspaceSplit) {
        ModalBottomSheet(
            onDismissRequest = {
                model.clearSharedWorkspacePreview()
                sharedWorkspaceOpen = false
            },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            maxHeightFraction = 0.94f,
            collapsedHeightFraction = 0.56f,
            expanded = sharedWorkspaceFullScreen,
            onExpandedChange = { sharedWorkspaceFullScreen = it },
        ) {
            ChatSharedWorkspacePanel(
                state = state,
                model = model,
                runtimeId = runtimeId,
                runtime = runtime,
                isBotMainChat = isBotMainChat,
                messageCount = conversation.messages.size,
                fullScreen = sharedWorkspaceFullScreen,
                isDockedSplit = false,
                onToggleFullScreen = { sharedWorkspaceFullScreen = it },
                onLocatePath = ::openInWorkspace,
                onQuickAsk = { text -> if (ownsCurrentComposer()) model.sendMessage(text) },
                onInsertReference = ::insertWorkspaceReference,
                onClose = {
                    model.clearSharedWorkspacePreview()
                    sharedWorkspaceOpen = false
                },
            )
        }
    }
    if (computerPathPickerOpen) {
        val owner = state.hostId?.let(model::connectionFor)
        DownloadFileSheet(
            state = state,
            onDismiss = {
                computerPathPickerOpen = false
                pendingPathTriggerIndex = null
                owner?.dismissBrowse(forDownload = true)
            },
            onBrowse = { owner?.browseDownloadDirectory(it) },
            onBrowseInto = { owner?.browseInto(it, forDownload = true) },
            onBrowseUp = { owner?.browseUp(forDownload = true) },
            onDownload = {},
            onOpen = { owner?.openDownloadBrowser() },
            onSelectPath = { path ->
                val insertion = pendingPathTriggerIndex?.let { index ->
                    insertComputerPathMention(composerValue.text, index, path)
                }
                if (insertion != null) {
                    setComposerInput(insertion.text, insertion.caretUtf16)
                    model.saveDraft(runtimeId, insertion.text)
                    selectedSlashCommandName = null
                    showDeliveryChoices = false
                }
            },
        )
    }
    if (mcpMentionPickerOpen && geminiWebComposer) {
        val mcpCandidates = remember(state.hostName, pairedHostNames, slashCommands, runtime?.permissionManagement) {
            geminiWebMcpCandidates(
                currentHostName = state.hostName,
                pairedHostNames = pairedHostNames,
                slashCommands = slashCommands,
                permissionManagement = runtime?.permissionManagement,
            )
        }
        ModalBottomSheet(
            onDismissRequest = {
                mcpMentionPickerOpen = false
                pendingMcpTriggerIndex = null
            },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            maxHeightFraction = 0.68f,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 12.dp)
                    .navigationBarsPadding(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = L10n.tr("选择 @MCP"),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = L10n.tr("点选要挂载到本条 Gemini Web 消息的电脑 MCP 工具"),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                for (candidate in mcpCandidates) {
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(role = Role.Button) {
                                val triggerIdx = pendingMcpTriggerIndex
                                val insertion = if (triggerIdx != null) {
                                    insertGeminiWebMcpMention(composerValue.text, triggerIdx, candidate.handle)
                                        ?: appendGeminiWebMcpMention(composerValue.text, candidate.handle)
                                } else {
                                    appendGeminiWebMcpMention(composerValue.text, candidate.handle)
                                }
                                setComposerInput(insertion.text, insertion.caretUtf16)
                                model.saveDraft(runtimeId, insertion.text)
                                selectedSlashCommandName = null
                                showDeliveryChoices = false
                                pendingMcpTriggerIndex = null
                                mcpMentionPickerOpen = false
                            }
                            .testTag("gemini-web-mcp-option-${candidate.handle}"),
                        shape = RoundedCornerShape(16.dp),
                        contentPadding = 14.dp,
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = "@${candidate.handle}",
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                                candidate.subtitle?.takeIf(String::isNotBlank)?.let { sub ->
                                    Text(
                                        text = sub,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            Text(
                                text = L10n.tr("插入"),
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                }
            }
        }
    }
    }

}

@Composable
private fun ChatSharedWorkspaceSplitPane(
    state: RemoteState,
    model: RemoteViewModel,
    runtimeId: String,
    runtime: RuntimeSummary?,
    isBotMainChat: Boolean,
    messageCount: Int,
    onLocatePath: (String, Boolean) -> Unit,
    onQuickAsk: (String) -> Unit,
    onInsertReference: (String) -> Unit,
    onClose: () -> Unit,
) {
    Box(
        Modifier
            .width(1.dp)
            .fillMaxHeight()
            .background(MaterialTheme.colorScheme.outlineVariant),
    )
    Box(
        Modifier
            .fillMaxHeight()
            .background(MaterialTheme.colorScheme.surface)
            .statusBarsPadding()
            .navigationBarsPadding()
            .width(360.dp),
    ) {
        ChatSharedWorkspacePanel(
            state = state,
            model = model,
            runtimeId = runtimeId,
            runtime = runtime,
            isBotMainChat = isBotMainChat,
            messageCount = messageCount,
            fullScreen = true,
            isDockedSplit = true,
            onToggleFullScreen = {},
            onLocatePath = onLocatePath,
            onQuickAsk = onQuickAsk,
            onInsertReference = onInsertReference,
            onClose = onClose,
        )
    }
}

@Composable
private fun ChatSharedWorkspacePanel(
    state: RemoteState,
    model: RemoteViewModel,
    runtimeId: String,
    runtime: RuntimeSummary?,
    isBotMainChat: Boolean,
    messageCount: Int,
    fullScreen: Boolean,
    isDockedSplit: Boolean,
    onToggleFullScreen: (Boolean) -> Unit,
    onLocatePath: (String, Boolean) -> Unit,
    onQuickAsk: (String) -> Unit,
    onInsertReference: (String) -> Unit,
    onClose: () -> Unit,
) {
    SharedWorkspaceSheetContent(
        roots = state.sharedWorkspaceRoots,
        entries = state.sharedWorkspaceEntries,
        truncated = state.sharedWorkspaceTruncated,
        totalEntries = state.sharedWorkspaceTotalEntries,
        currentPath = state.sharedWorkspaceCurrentPath,
        parentPath = state.sharedWorkspaceParentPath,
        sessionCwd = if (isBotMainChat) state.botSnapshot?.projectDirs?.firstOrNull().orEmpty() else runtime?.cwd.orEmpty(),
        sessionCwds = if (isBotMainChat) state.botSnapshot?.projectDirs.orEmpty() else emptyList(),
        botRuntimeId = runtimeId.takeIf { isBotMainChat },
        botFolderTarget = if (isBotMainChat) state.botFolderTarget(runtimeId) else null,
        botFolderSave = if (isBotMainChat) state.botFolderSave else null,
        onAddBotFolder = model::addBotFolder,
        loading = state.sharedWorkspaceLoading,
        loadingMore = state.sharedWorkspaceLoadingMore,
        appliedSearchQuery = state.sharedWorkspaceSearchQuery,
        mutating = state.sharedWorkspaceMutating,
        highlightedPath = state.sharedWorkspaceHighlightedPath,
        thumbnails = state.sharedWorkspaceThumbnails,
        error = state.sharedWorkspaceError,
        previewFile = state.sharedWorkspacePreviewFile,
        previewLoading = state.sharedWorkspacePreviewLoading,
        hostId = state.hostId,
        downloads = state.downloads,
        agentDisplayTitle = if (isBotMainChat) (state.botSnapshot?.name ?: "Orbis Bot") else currentAgentDisplayTitle(),
        runtimeStatus = runtime?.status,
        messageCount = messageCount,
        fullScreen = fullScreen,
        isDockedSplit = isDockedSplit,
        sort = state.sharedWorkspaceSort,
        locateNotice = state.sharedWorkspaceLocateNotice,
        dependencies = state.sharedWorkspaceDependencies,
        dependenciesPath = state.sharedWorkspaceDependenciesPath,
        dependenciesLoading = state.sharedWorkspaceDependenciesLoading,
        dependenciesTotalBytes = state.sharedWorkspaceDependenciesTotalBytes,
        cachedResourcePaths = state.sharedWorkspaceCachedPaths,
        onToggleFullScreen = onToggleFullScreen,
        onRefreshRoots = model::refreshSharedWorkspaceRoots,
        onListDirectory = { path -> model.listSharedWorkspace(path) },
        onSearchDirectory = { path, query -> model.listSharedWorkspace(path, query) },
        onLoadMore = model::loadMoreSharedWorkspace,
        onToggleSort = model::toggleSharedWorkspaceSort,
        onClearLocateNotice = model::clearSharedWorkspaceLocateNotice,
        onScanDependencies = model::scanSharedWorkspaceDependencies,
        onFetchResource = { path, onResult -> model.fetchSharedWorkspaceResource(path, onResult = onResult) },
        onLocatePath = onLocatePath,
        onOpenFile = model::readSharedWorkspaceFile,
        onDownloadFile = { path -> model.downloadFile(path, fromSharedWorkspace = true) },
        onPrepareShareFile = { entry -> model.prepareWorkspaceShare(state.hostId, entry) },
        onCancelDownload = model::cancelDownload,
        onRequestThumbnail = model::requestSharedWorkspaceThumbnail,
        onWriteFile = model::writeSharedWorkspaceFile,
        onRenameEntry = model::renameSharedWorkspaceEntry,
        onClearHighlight = model::clearSharedWorkspaceHighlight,
        onClosePreview = model::clearSharedWorkspacePreview,
        onQuickAsk = onQuickAsk,
        onInsertReference = onInsertReference,
        onClose = onClose,
    )
}

@Composable
private fun StageSharedWorkspacePanel(
    state: RemoteState,
    model: RemoteViewModel,
    activeStageDocumentPath: String?,
    isStageContext: Boolean,
    fullScreen: Boolean,
    onToggleFullScreen: (Boolean) -> Unit,
    onClose: () -> Unit,
) {
    DisposableEffect(Unit) {
        onDispose { model.clearSharedWorkspacePreview() }
    }
    val sessionDirs = state.botSnapshot?.projectDirs.orEmpty()
    val defaultCwd = sessionDirs.firstOrNull().orEmpty()
    SharedWorkspaceSheetContent(
        roots = state.sharedWorkspaceRoots,
        entries = state.sharedWorkspaceEntries,
        truncated = state.sharedWorkspaceTruncated,
        totalEntries = state.sharedWorkspaceTotalEntries,
        currentPath = state.sharedWorkspaceCurrentPath,
        parentPath = state.sharedWorkspaceParentPath,
        sessionCwd = defaultCwd,
        sessionCwds = sessionDirs,
        activeStageDocumentPath = activeStageDocumentPath,
        isStageContext = isStageContext,
        loading = state.sharedWorkspaceLoading,
        loadingMore = state.sharedWorkspaceLoadingMore,
        appliedSearchQuery = state.sharedWorkspaceSearchQuery,
        mutating = state.sharedWorkspaceMutating,
        highlightedPath = state.sharedWorkspaceHighlightedPath,
        thumbnails = state.sharedWorkspaceThumbnails,
        error = state.sharedWorkspaceError,
        previewFile = state.sharedWorkspacePreviewFile,
        previewLoading = state.sharedWorkspacePreviewLoading,
        hostId = state.hostId,
        downloads = state.downloads,
        agentDisplayTitle = state.hostName ?: L10n.tr("电脑"),
        runtimeStatus = null,
        messageCount = 0,
        fullScreen = fullScreen,
        isDockedSplit = false,
        sort = state.sharedWorkspaceSort,
        locateNotice = state.sharedWorkspaceLocateNotice,
        dependencies = state.sharedWorkspaceDependencies,
        dependenciesPath = state.sharedWorkspaceDependenciesPath,
        dependenciesLoading = state.sharedWorkspaceDependenciesLoading,
        dependenciesTotalBytes = state.sharedWorkspaceDependenciesTotalBytes,
        cachedResourcePaths = state.sharedWorkspaceCachedPaths,
        onToggleFullScreen = onToggleFullScreen,
        onRefreshRoots = model::refreshSharedWorkspaceRoots,
        onListDirectory = { path -> model.listSharedWorkspace(path) },
        onSearchDirectory = { path, query -> model.listSharedWorkspace(path, query) },
        onLoadMore = model::loadMoreSharedWorkspace,
        onToggleSort = model::toggleSharedWorkspaceSort,
        onClearLocateNotice = model::clearSharedWorkspaceLocateNotice,
        onScanDependencies = model::scanSharedWorkspaceDependencies,
        onFetchResource = { path, onResult -> model.fetchSharedWorkspaceResource(path, onResult = onResult) },
        onLocatePath = { rawPath, openPreviewIfFile ->
            val ok = model.locateSharedWorkspace(
                path = rawPath,
                cwd = state.sharedWorkspaceCurrentPath.ifBlank { defaultCwd.ifBlank { null } },
                openPreviewIfFile = openPreviewIfFile,
            )
            if (ok && openPreviewIfFile) {
                onToggleFullScreen(true)
            }
        },
        onOpenFile = model::readSharedWorkspaceFile,
        onDownloadFile = { path -> model.downloadFile(path, fromSharedWorkspace = true) },
        onPrepareShareFile = { entry -> model.prepareWorkspaceShare(state.hostId, entry) },
        onCancelDownload = model::cancelDownload,
        onRequestThumbnail = model::requestSharedWorkspaceThumbnail,
        onWriteFile = model::writeSharedWorkspaceFile,
        onRenameEntry = model::renameSharedWorkspaceEntry,
        onClearHighlight = model::clearSharedWorkspaceHighlight,
        onClosePreview = model::clearSharedWorkspacePreview,
        onQuickAsk = null,
        onInsertReference = null,
        onClose = {
            model.clearSharedWorkspacePreview()
            onClose()
        },
    )
}

/** 会话元信息行共用的左侧槽宽：顶部信息块的图标与状态点都从这里起笔，文字才会落在同一条左基准线上。 */
private val MetaLineLeadingSlot = 20.dp

/** 顶部元信息行里图形与文字之间的间距。 */
private val MetaLineGap = 6.dp

@Composable
private fun SlashCommandPicker(
    input: String,
    commands: List<RuntimeSlashCommand>,
    selectedCommandName: String?,
    isCodex: Boolean = false,
    isDsh: Boolean = false,
    onOpenTree: () -> Unit,
    onCommandSelected: (RuntimeSlashCommand, String) -> Unit,
) {
    if (!input.startsWith("/")) return
    val invocation = input.removePrefix("/")
    val separator = invocation.indexOfFirst(Char::isWhitespace)
    val selected = parseSlashInvocation(input)
        ?.first
        ?.takeIf { it == selectedCommandName }
        ?.let { name -> commands.find { it.name == name } }
    val argument = selected?.argument

    if (selected != null && argument?.kind == "tree") {
        // 树候选现在有自己的整页：这里不再画 280dp 的小树，只负责把页面打开。
        LaunchedEffect(selected.name) { onOpenTree() }
        return
    }
    if (selected != null && argument?.kind == "select") {
        val query = if (separator < 0) "" else invocation.substring(separator + 1).trim().lowercase()
        val options = argument.options
            .filter { option ->
                option.value.lowercase().contains(query) ||
                    option.label.lowercase().contains(query) ||
                    option.description?.lowercase()?.contains(query) == true
            }
        SlashOptionList(options = options, localizeDescription = selected.source == "builtin") { option ->
            onCommandSelected(selected, "/${selected.name} ${option.value}")
        }
        return
    }
    if (selected != null || separator >= 0) return

    val query = invocation.lowercase()
    val matches = commands
        .filter { it.name.lowercase().startsWith(query) }
        .sortedWith(compareBy<RuntimeSlashCommand> { it.source != "builtin" }.thenBy { it.name })
    if (matches.isEmpty()) return
    LazyColumn(
        modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp),
        contentPadding = PaddingValues(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(matches, key = { "slash:${it.source}:${it.name}" }) { command ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                NeumorphSurface(onClick = {
                    onCommandSelected(command, "/${command.name}${if (command.argument == null) "" else " "}")
                }, shape = RemoteUi.ControlShape, shadowScale = 0.5f, modifier = Modifier.weight(1f), contentInset = 12.dp) {
                    Row(Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("/${command.name}", Modifier.weight(1f), fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (command.source != "builtin") Text(slashSourceText(command.source, isCodex), color = MaterialTheme.colorScheme.primary)
                    }
                }
                val explanation = listOfNotNull(command.description, command.argument?.hint).filter { it.isNotBlank() }
                    .joinToString("\n") { if (command.source == "builtin") L10n.hostText(it) else it }
                if (explanation.isNotEmpty()) InlineInfoButton(explanation, "/${command.name}")
            }
        }
    }
}

@Composable
private fun SlashOptionList(
    options: List<RuntimeSlashCommandOption>,
    localizeDescription: Boolean = false,
    onSelect: (RuntimeSlashCommandOption) -> Unit,
) {
    if (options.isEmpty()) {
        val displayTitle = LocalBotChatIdentity.current?.name ?: currentAgentDisplayTitle()
        Text(
            L10n.tr("当前 {0} 没有匹配的可选项", displayTitle),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        return
    }
    val listState = remember { LazyListState() }
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp),
        contentPadding = PaddingValues(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(options, key = RuntimeSlashCommandOption::value) { option ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                NeumorphSurface(onClick = { onSelect(option) }, shape = RemoteUi.ControlShape, shadowScale = 0.5f,
                    modifier = Modifier.weight(1f), contentInset = 12.dp) {
                    Text(option.label, Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(12.dp),
                        fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                option.description?.takeIf { it.isNotBlank() }?.let {
                    InlineInfoButton(if (localizeDescription) L10n.hostText(it) else it, option.label)
                }
            }
        }
    }
}

internal fun canSubmitInput(
    input: String,
    commands: List<RuntimeSlashCommand>,
    selectedSlashCommandName: String?,
    hasAttachments: Boolean = false,
): Boolean {
    val trimmed = input.trim()
    if (trimmed.isBlank()) return hasAttachments
    if (!trimmed.startsWith("/")) return true
    val (name, args) = parseSlashInvocation(trimmed) ?: return false
    if (name != selectedSlashCommandName) return false
    val command = commands.find { it.name == name } ?: return false
    if (command.argument == null && args.isNotBlank()) return false
    return command.argument?.required != true || args.isNotBlank()
}

internal fun matchesSelectedSlashCommand(input: String, selectedName: String?): Boolean {
    if (selectedName == null) return false
    return parseSlashInvocation(input)?.first == selectedName
}

internal fun parseSlashInvocation(input: String): Pair<String, String>? {
    val trimmed = input.trim()
    if (!trimmed.startsWith("/")) return null
    val invocation = trimmed.removePrefix("/")
    val separator = invocation.indexOfFirst(Char::isWhitespace)
    val name = if (separator < 0) invocation else invocation.substring(0, separator)
    if (name.isBlank()) return null
    val args = if (separator < 0) "" else invocation.substring(separator).trim()
    return name to args
}

private fun slashCommandFeedback(input: String, result: CommandResult): String {
    val name = parseSlashInvocation(input)?.first ?: "command"
    val detail = result.result?.toString()?.takeIf { it != "{}" && it != "null" }
    return if (detail == null) L10n.tr("/{0} 已完成", name) else L10n.tr("/{0} 已完成：{1}", name, detail)
}

private fun slashCommandError(input: String, result: CommandResult): String {
    val name = parseSlashInvocation(input)?.first ?: "command"
    val detail = result.error?.takeIf { it.isNotBlank() } ?: when (result.status) {
        "cancelled" -> L10n.tr("请求已取消")
        "failure" -> L10n.tr("电脑端执行失败")
        else -> result.status
    }
    return L10n.tr("/{0} 失败：{1}", name, detail)
}

/**
 * 命令来源徽标。`builtin` 在 Pi 与 Codex 下都出现，但含义不同：
 * Pi 的是本体会话命令，Codex 的是 app-server RPC——按后端给不同文案，
 * 免得 Codex 会话里点 `/model` 看到 "Pi" 徽标以为连错了电脑。
 */
internal fun slashSourceText(source: String, isCodex: Boolean = false): String = when (source) {
    "builtin" -> if (isCodex) "Codex" else "Pi"
    "extension" -> L10n.tr("扩展")
    "prompt" -> L10n.tr("模板")
    "skill" -> "Skill"
    else -> source
}

@Composable
internal fun DownloadStatusButton(
    activeCount: Int,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 40.dp,
    compact: Boolean = false,
    minTouchWidth: Dp = RemoteUi.TouchTarget,
) {
    Box(modifier) {
        // S6：顶栏图标按钮是凸起圆钮。
        NeumorphIconButton(
            onClick = onClick,
            icon = OrbisSymbols.Download,
            contentDescription = if (activeCount > 0) L10n.tr("{0} 个文件正在下载", activeCount) else L10n.tr("打开下载"),
            enabled = enabled,
            size = size,
            compact = compact,
            minTouchWidth = minTouchWidth,
        )
        Box(Modifier.size(width = minTouchWidth, height = RemoteUi.TouchTarget)) {
            if (activeCount > 0) {
                Badge(
                    modifier = Modifier.align(Alignment.TopEnd),
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                ) {
                    Text(if (activeCount > 9) "9+" else activeCount.toString())
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
internal fun AllDownloadsScreen(
    state: RemoteState,
    onBack: () -> Unit,
    onBrowse: (String?) -> Unit,
    onBrowseInto: (String) -> Unit,
    onBrowseUp: () -> Unit,
    onDismissBrowse: () -> Unit,
    onDownload: (String) -> Unit,
    onRetry: (String) -> Unit,
    onCancel: (String) -> Unit,
    onDelete: (Set<String>) -> Unit,
    onOpenBrowse: () -> Unit = { onBrowse(null) },
    onOpen: (String) -> Unit = {},
) {
    var filePickerOpen by rememberSaveable(state.hostId) { mutableStateOf(false) }
    var directDownloadPath by rememberSaveable(state.hostId) { mutableStateOf("") }
    val focusManager = LocalFocusManager.current
    val directPath = directDownloadPath.trim()
    var selectedTaskIds by remember(state.hostId) { mutableStateOf<Set<String>>(emptySet()) }
    val selectionHaptic = LocalHapticFeedback.current
    var pendingDeletion by remember(state.hostId) { mutableStateOf<Set<String>>(emptySet()) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val fileShare = rememberFileShareAction(state.hostId)
    val shareFeedback = remember(state.hostId) { SnackbarHostState() }
    var menuTaskId by remember(state.hostId) { mutableStateOf<String?>(null) }
    val downloads = state.downloads.values.sortedByDescending(ArtifactDownload::createdAt)
    val visibleTaskIds = downloads.mapTo(mutableSetOf(), ArtifactDownload::taskId)
    val effectiveSelectedTaskIds = selectedTaskIds.intersect(visibleTaskIds)
    val selectionMode = effectiveSelectedTaskIds.isNotEmpty()
    LaunchedEffect(visibleTaskIds) { selectedTaskIds = selectedTaskIds.intersect(visibleTaskIds) }
    SelectionBackPriority(selectionMode) { selectedTaskIds = emptySet() }
    Scaffold(
        snackbarHost = {
            if (fileShare.preparing) FileShareProgress(fileShare::cancel, Modifier.padding(16.dp))
            else SnackbarHost(shareFeedback)
        },
        topBar = {
            TopAppBar(
                // 进行中的任务各自显示进度；标题不再重复一行「0 个任务进行中」（与 iOS 一致）。
                title = {
                    Text(
                        if (selectionMode) L10n.tr("已选择 {0} 项", effectiveSelectedTaskIds.size) else L10n.tr("下载"),
                        fontWeight = FontWeight.SemiBold,
                    )
                },
                navigationIcon = {
                    NeumorphIconButton(
                        onClick = { if (selectionMode) selectedTaskIds = emptySet() else onBack() },
                        icon = if (selectionMode) OrbisSymbols.Close else OrbisSymbols.ArrowBack,
                        backMorph = selectionMode,
                        contentDescription = if (selectionMode) L10n.tr("退出多选") else L10n.tr("返回"),
                        size = 40.dp,
                    )
                },
                actions = {
                    SelectionToolbar(selecting = selectionMode, normal = { Spacer(Modifier.size(48.dp)) }, selected = {
                        NeumorphIconButton(
                            onClick = { pendingDeletion = effectiveSelectedTaskIds },
                            icon = OrbisSymbols.Delete,
                            tint = MaterialTheme.colorScheme.error,
                            contentDescription = L10n.tr("删除所选下载"),
                            size = 40.dp,
                        )
                    })
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            // FILE-BROWSER-01: let the downloads screen fetch a known computer path without browsing.
            Row(
                Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding).padding(top = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = directDownloadPath,
                    onValueChange = { directDownloadPath = it },
                    modifier = Modifier.weight(1f).testTag("download-path"),
                    placeholder = { Text(L10n.tr("电脑文件的完整路径")) },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
                    keyboardActions = KeyboardActions(onGo = {
                        if (directPath.isNotEmpty() && state.e2eReady) {
                            focusManager.clearFocus()
                            onDownload(directPath)
                            directDownloadPath = ""
                        }
                    }),
                )
                NeumorphIconButton(
                    onClick = {
                        if (directPath.isNotEmpty() && state.e2eReady) {
                            focusManager.clearFocus()
                            onDownload(directPath)
                            directDownloadPath = ""
                        }
                    },
                    icon = OrbisSymbols.Download,
                    contentDescription = L10n.tr("按路径下载"),
                    enabled = directPath.isNotEmpty() && state.e2eReady,
                )
            }
            NeumorphActionButton(
                text = L10n.tr("浏览电脑文件"),
                icon = OrbisSymbols.Folder,
                onClick = { onDismissBrowse(); filePickerOpen = true },
                modifier = Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding).padding(top = 8.dp, bottom = 16.dp),
            )
            HorizontalDivider()
            if (downloads.isEmpty()) {
                Column(
                    Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Icon(OrbisSymbols.Download, contentDescription = null, modifier = Modifier.size(40.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.height(10.dp))
                    Text(L10n.tr("暂无下载"), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(RemoteUi.PagePadding),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(downloads, key = ArtifactDownload::taskId) { task ->
                        fun select() {
                            if (task.taskId !in selectedTaskIds) selectionHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            selectedTaskIds = selectedTaskIds + task.taskId
                        }
                        Box {
                            DownloadTaskCard(
                                task = task,
                                onRetry = { taskId -> onRetry(taskId) },
                                onCancel = onCancel,
                                connected = state.e2eReady,
                                selected = task.taskId in effectiveSelectedTaskIds,
                                selectionMode = selectionMode,
                                onOpen = { onOpen(task.taskId) },
                                onClick = {
                                    selectionHaptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    selectedTaskIds = if (task.taskId in selectedTaskIds) {
                                        selectedTaskIds - task.taskId
                                    } else {
                                        selectedTaskIds + task.taskId
                                    }
                                },
                                onLongClick = {
                                    if (!selectionMode && task.canShareOriginal()) menuTaskId = task.taskId else select()
                                },
                            )
                            DropdownMenu(
                                expanded = !selectionMode && task.canShareOriginal() && menuTaskId == task.taskId,
                                onDismissRequest = { menuTaskId = null },
                            ) {
                                DropdownMenuItem(
                                    text = { Text(L10n.tr("分享")) },
                                    enabled = !fileShare.preparing,
                                    modifier = Modifier.testTag("download-list-share"),
                                    onClick = {
                                        menuTaskId = null
                                        fileShare.start(
                                            prepare = { prepareDownloadedShare(context, task)
                                                ?: throw FileShareFailure(L10n.tr("本机文件已不存在，请重新下载")) },
                                            onFailure = { message -> scope.launch { shareFeedback.showSnackbar(message) } },
                                        )
                                    },
                                )
                                DropdownMenuItem(
                                    text = { Text(L10n.tr("多选")) },
                                    modifier = Modifier.testTag("download-list-select"),
                                    onClick = { menuTaskId = null; select() },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
    if (pendingDeletion.isNotEmpty()) {
        val ids = pendingDeletion.intersect(visibleTaskIds)
        AlertDialog(
            onDismissRequest = { pendingDeletion = emptySet() },
            title = { Text(L10n.tr("删除下载记录与本机文件？")) },
            text = {},
            confirmButton = {
                TextButton(enabled = ids.isNotEmpty(), onClick = {
                    onDelete(ids)
                    selectedTaskIds = selectedTaskIds - ids
                    pendingDeletion = emptySet()
                }) { Text(L10n.tr("删除 {0} 项", ids.size), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { pendingDeletion = emptySet() }) { Text(L10n.tr("取消")) } },
        )
    }
    if (filePickerOpen) {
        DownloadFileSheet(
            state = state,
            onDismiss = { filePickerOpen = false; onDismissBrowse() },
            onBrowse = onBrowse,
            onBrowseInto = onBrowseInto,
            onBrowseUp = onBrowseUp,
            onDownload = onDownload,
            onOpen = onOpenBrowse,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DownloadTaskCard(
    task: ArtifactDownload,
    onRetry: (String) -> Unit,
    onCancel: (String) -> Unit = {},
    connected: Boolean = true,
    selected: Boolean = false,
    selectionMode: Boolean = false,
    onClick: () -> Unit = {},
    onLongClick: () -> Unit = {},
    onOpen: () -> Unit = {},
) {
    val total = task.artifact?.size
    val progress = total?.takeIf { it > 0 }?.let { (task.receivedBytes.toFloat() / it).coerceIn(0f, 1f) }
    val active = task.status == "queued" || task.status == "downloading"
    // 重试不看 runtime 在不在：文件在电脑磁盘上，Host 会直接读盘发分片（spec §8.1）。
    val canRetry = !active && task.status != "completed" &&
        (task.sourcePath != null || task.sourceArtifactId != null)
    val canOpen = task.status == "completed" && task.savedLocation != null
    val actionHint = when {
        canOpen -> L10n.tr("打开")
        !active && !canRetry -> null
        active -> L10n.tr("暂停")
        !connected -> L10n.tr("连接电脑后继续")
        task.status == "failed" -> L10n.tr("重试")
        else -> L10n.tr("继续")
    }
    val statusColor = when (task.status) {
        "completed" -> MaterialTheme.colorScheme.tertiary
        "failed" -> MaterialTheme.colorScheme.error
        "paused", "cancelled" -> MaterialTheme.colorScheme.secondary
        else -> MaterialTheme.colorScheme.primary
    }
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth().testTag("download-card-${task.taskId}")
            .semantics { this.selected = selected },
        onClick = {
            when {
                selectionMode -> onClick()
                canOpen -> onOpen()
                active -> onCancel(task.taskId)
                canRetry && connected -> onRetry(task.taskId)
            }
        },
        onLongClick = onLongClick,
        shape = RemoteUi.CardShape,
        selectionSelected = selected,
        selectionMode = selectionMode,
        contentInset = 16.dp,
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(
                    when (task.status) {
                        "completed" -> OrbisSymbols.CheckCircle
                        "failed" -> OrbisSymbols.Error
                        else -> OrbisSymbols.Download
                    },
                    contentDescription = null,
                    tint = statusColor,
                )
                Column(Modifier.weight(1f)) {
                    FileNameText(task.displayName, fontWeight = FontWeight.SemiBold)
                    // Keep the normal caption's measured height while hiding its action hint.
                    Box {
                        Text(
                            downloadStatusText(task),
                            modifier = Modifier.alpha(if (selectionMode) 0f else 1f)
                                .then(if (selectionMode) Modifier.clearAndSetSemantics {} else Modifier),
                            style = MaterialTheme.typography.bodySmall, color = statusColor,
                        )
                        if (selectionMode) Text(downloadStatusText(task),
                            style = MaterialTheme.typography.bodySmall, color = statusColor)
                    }
                }
                if (!selectionMode && actionHint != null) Text(actionHint, style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary)
                OrbisSelectionIndicator(selected, selectionMode)
            }
            if (active || task.status in setOf("paused", "cancelled", "failed")) {
                if (progress == null && active) LinearProgressIndicator(Modifier.fillMaxWidth())
                else LinearProgressIndicator(progress = { progress ?: 0f }, modifier = Modifier.fillMaxWidth(), color = statusColor)
            }
            val source = task.sourcePath
            if (source != null) {
                Text(source, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            task.savedLocation?.let { location ->
                Text(
                    L10n.tr("保存到：{0}", savedLocationText(task, location)),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            task.error?.let { error ->
                if (task.status == "failed" || task.status == "paused") {
                    Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

private fun savedLocationText(task: ArtifactDownload, location: String): String =
    if (location.startsWith("content://")) L10n.tr("手机系统“下载”目录，{0}", task.displayName) else location

private fun downloadStatusText(task: ArtifactDownload): String = when (task.status) {
    "queued" -> L10n.tr("正在请求文件")
    "downloading" -> task.artifact?.size?.let { size ->
        "${formatByteCount(task.receivedBytes)} / ${formatByteCount(size)}"
    } ?: L10n.tr("正在下载")
    "completed" -> L10n.tr("下载完成")
    "paused" -> L10n.tr("已暂停，{0}", formatByteCount(task.receivedBytes))
    // User-stopped transfers keep their partial file and only resume on an explicit tap.
    "cancelled" -> L10n.tr("已暂停，{0}", formatByteCount(task.receivedBytes))
    "failed" -> L10n.tr("下载失败，{0}", formatByteCount(task.receivedBytes))
    else -> task.status
}

/** 主页的电脑行：当前电脑；配对了多台时点开即可切换或添加（与 iOS 主页、抽屉页脚同一套选项）。 */
@Composable
private fun HomeHostSwitcher(
    hosts: List<HostSnapshot>,
    activeHostId: String?,
    onSelectHost: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val name = hosts.firstOrNull { it.hostId == activeHostId }?.name ?: L10n.tr("选择电脑")
    var expanded by remember { mutableStateOf(false) }
    val label: @Composable () -> Unit = {
        Row(
            Modifier.heightIn(min = 38.dp).padding(horizontal = if (hosts.size > 1) 13.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Icon(OrbisSymbols.Computer, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(17.dp))
            Text(name, style = MaterialTheme.typography.titleSmall.copy(fontSize = 13.5.sp), fontWeight = FontWeight.SemiBold, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            // 其他电脑上有待确认：列表只显示当前电脑后，这里提醒去切换（菜单里写明是哪台）。
            if (hosts.any { it.hostId != activeHostId && it.hasPendingInteraction }) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(MaterialTheme.colorScheme.error)
                    .semantics { contentDescription = L10n.tr("其他电脑有待确认") })
            }
            if (hosts.size > 1) Icon(Icons.Rounded.UnfoldMore, contentDescription = L10n.tr("切换电脑"), modifier = Modifier.size(15.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    Box(modifier, contentAlignment = Alignment.CenterStart) {
        if (hosts.size > 1) {
            NeumorphSurface(shape = CircleShape, shadowScale = 0.38f, onClick = { expanded = true }) { label() }
        } else label()
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            hosts.forEach { host ->
                DropdownMenuItem(
                    text = { Text(host.name + if (host.hasPendingInteraction) L10n.tr("，有待确认") else "", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    onClick = { expanded = false; if (host.hostId != activeHostId) onSelectHost(host.hostId) },
                    leadingIcon = {
                        if (host.hostId == activeHostId) Icon(OrbisSymbols.Check, contentDescription = L10n.tr("当前电脑"), tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                        else Icon(OrbisSymbols.Computer, contentDescription = null, modifier = Modifier.size(18.dp))
                    },
                    trailingIcon = {
                        Text(if (host.state.e2eReady) L10n.tr("在线") else L10n.tr("离线"), style = MaterialTheme.typography.labelSmall,
                            color = if (host.state.e2eReady) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant)
                    },
                )
            }
        }
    }
}

/** Connection text stays stable while background synchronization breathes in the raised status dot. */
@Composable
internal fun ConnectionStatus(
    connection: RelayConnection,
    e2eReady: Boolean,
    path: String? = null,
    sync: HomeSyncStatus = HomeSyncStatus.Idle,
) {
    val secured = connection == RelayConnection.ONLINE && e2eReady
    val syncing = secured && sync == HomeSyncStatus.Syncing
    val failed = secured && sync is HomeSyncStatus.Failed
    // 握手中也算「忙」：中继认了、加密通道没成时，这段时间是能恢复的，不该显示成稳态。
    val isBusy = connection == RelayConnection.CONNECTING ||
        connection == RelayConnection.RECONNECTING ||
        (connection == RelayConnection.ONLINE && !e2eReady)
    val securedColor = MaterialTheme.colorScheme.tertiary
    val color = when {
        failed -> MaterialTheme.colorScheme.error
        secured -> securedColor
        connection == RelayConnection.RECONNECTING -> LocalOrbisPalette.current.warning
        connection == RelayConnection.ONLINE -> LocalOrbisPalette.current.warning
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    // SC53: background reads keep the transport label and capsule geometry stable.
    val label = when {
        failed -> L10n.tr("同步失败")
        secured -> transportPathLabel(path) ?: L10n.tr("中继")
        connection == RelayConnection.ONLINE -> L10n.tr("正在建立安全通道")
        else -> relayConnectionText(connection)
    }
    NeumorphSurface(
        modifier = Modifier.padding(vertical = 8.dp),
        style = NeumorphStyle.Pressed,
        shape = CircleShape,
        shadowScale = 0.3f,
    ) {
    Row(
        modifier = Modifier.animateContentSize(tween(160)).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) {
                NeumorphStatusDot(color, pulsing = syncing || isBusy,
                    modifier = Modifier.testTag("home-connection-indicator").semantics {
                        contentDescription = L10n.tr("连接状态")
                        stateDescription = if (syncing) L10n.tr("正在同步") else label
                    })
        }
        MotionText(label, color = color, style = MaterialTheme.typography.labelMedium)
        if (secured) {
            // 同步失败不影响加密：锁保持已加密的颜色，不把失败画成通道不安全。
            Icon(OrbisSymbols.Lock, contentDescription = L10n.tr("端到端加密"), tint = securedColor, modifier = Modifier.size(13.dp))
        }
    }
}

}

/** 设置页（原连接状态页，ADR-0046 §5）：供应商在最上方，其后是当前连接与只读的配对信息。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun StatusScreen(
    state: RemoteState,
    model: RemoteViewModel,
    pairing: PairingStatus,
    onBack: () -> Unit,
    root: Boolean = false,
    onOpenAgent: () -> Unit = {},
    onOpenResources: (() -> Unit)? = null,
    onOpenRemoteDesktop: (() -> Unit)? = null,
) {
    DesignSettingsScreen(state, onBack, root, onOpenAgent, model, onOpenResources, onOpenRemoteDesktop)
}



@Composable
private fun AgentProvidersScreen(state: RemoteState, model: RemoteViewModel, onBack: () -> Unit) {
    AgentProvidersContent(state, onBack, model::loadAgentProviders, model::switchAgentProvider, model::removeAgentProviders, model::querySubscription)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AgentProvidersContent(
    state: RemoteState,
    onBack: () -> Unit,
    onLoad: (String) -> Unit,
    onEnable: (AgentProvider, String?) -> Unit,
    onRemove: (List<AgentProvider>, String?) -> Unit,
    onQuerySubscription: (AgentProvider, String?) -> Unit = { _, _ -> },
) {
    val catalog = state.agentProviders
    var pending by remember(state.hostId, catalog.kind) { mutableStateOf<AgentProvider?>(null) }
    var pendingRemoval by remember(state.hostId, catalog.kind) { mutableStateOf<List<AgentProvider>?>(null) }
    var selectedProviders by remember(state.hostId, catalog.kind) { mutableStateOf<Set<AgentProvider>>(emptySet()) }
    var selecting by remember(state.hostId, catalog.kind) { mutableStateOf(false) }
    val removable = catalog.providers.filter { it.removable }.toSet()
    val selected = selectedProviders.intersect(removable)
    val connected = state.e2eReady && state.connection == RelayConnection.ONLINE && catalog.hostId == state.hostId
    val available = connected && !catalog.loading && catalog.quotaRequestId == null && catalog.error == null
    val haptic = LocalHapticFeedback.current
    fun exitSelection() { selecting = false; selectedProviders = emptySet(); pendingRemoval = null }
    fun toggle(provider: AgentProvider) {
        if (available && provider.removable) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            selectedProviders = if (provider in selected) selected - provider else selected + provider
        }
    }
    LaunchedEffect(connected, removable) {
        selectedProviders = selected
        if (!connected || removable.isEmpty()) exitSelection()
        if (!connected) pending = null
    }
    SelectionBackPriority(selecting) { exitSelection() }
    Scaffold(topBar = {
        TopAppBar(title = { MotionText(if (selecting) L10n.tr("已选择 {0} 项", selected.size) else L10n.tr("供应商")) }, navigationIcon = {
            NeumorphIconButton(onClick = { if (selecting) exitSelection() else onBack() },
                icon = if (selecting) OrbisSymbols.Close else OrbisSymbols.ArrowBack,
                backMorph = selecting,
                contentDescription = if (selecting) L10n.tr("退出多选") else L10n.tr("返回"), size = 40.dp)
        }, actions = {
            SelectionToolbar(selecting = selecting, normal = {
                NeumorphIconButton(onClick = { exitSelection(); onLoad(catalog.kind) },
                    icon = OrbisSymbols.Refresh, contentDescription = L10n.tr("刷新"), enabled = connected && !catalog.loading)
            }, selected = {
                NeumorphIconButton(onClick = { pendingRemoval = catalog.providers.filter { it in selected } },
                    icon = OrbisSymbols.Delete, contentDescription = L10n.tr("移除所选供应商"), size = 40.dp, tint = MaterialTheme.colorScheme.error,
                    enabled = available && selected.isNotEmpty())
            })
        })
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text(state.hostName ?: L10n.tr("已配对的电脑"), style = MaterialTheme.typography.titleMedium)
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("pi" to "Pi", "codex" to "Codex", "claude" to "Claude Code", "dsh" to "DeepSeek").forEach { (kind, label) ->
                    FilterChip(selected = catalog.kind == kind, onClick = { exitSelection(); pending = null; onLoad(kind) },
                        label = { Text(label) }, enabled = !catalog.loading)
                }
            }
            if (catalog.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            catalog.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            catalog.notice?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
            if (!catalog.loading && catalog.error == null && catalog.providers.isEmpty()) Text(L10n.tr("还没有供应商"))
            if (removable.isNotEmpty()) Text(if (selecting) L10n.tr("轻点卡片选择，完成后点击右上角移除") else L10n.tr("长按已启用的供应商可多选移除"), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant)
            catalog.providers.forEach { provider ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    NeumorphSurface(Modifier.weight(1f).testTag("provider-card-${provider.id}")
                        .semantics { this.selected = provider in selected }, shape = RemoteUi.CardShape, contentPadding = 16.dp,
                        selectionSelected = provider in selected, selectionMode = selecting,
                        enabled = available && provider.removable,
                        onClick = { if (selecting) toggle(provider) },
                        onLongClick = {
                            if (available && provider.removable) {
                                if (provider !in selected) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                selecting = true; selectedProviders = selected + provider
                            }
                        }) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(provider.name, fontWeight = FontWeight.SemiBold)
                                Text(if (provider.enabled) (if (provider.additive) L10n.tr("已启用") else L10n.tr("当前使用")) else L10n.tr("未启用"), style = MaterialTheme.typography.bodySmall)
                            }
                            OrbisSelectionIndicator(provider in selected, selecting && provider.removable)
                        }
                    }
                    if (!provider.enabled) {
                        Box(Modifier.width(64.dp).heightIn(min = RemoteUi.TouchTarget), contentAlignment = Alignment.Center) {
                            NeumorphTextButton(text = L10n.tr("启用"), onClick = { pending = provider }, enabled = available && !selecting)
                        }
                    }
                }
                if (provider.enabled && provider.subscriptionSupported) {
                    TextButton(onClick = { onQuerySubscription(provider, catalog.hostId) }, enabled = available && !selecting,
                        modifier = Modifier.testTag("provider-quota-${provider.id}")) {
                        Text(if (catalog.quotaRequestId != null && catalog.quotaProviderId == provider.id) L10n.tr("查询中…") else L10n.tr("查询订阅配额"))
                    }
                    if (catalog.quotaProviderId == provider.id) {
                        catalog.quotaError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                        catalog.quota?.let { quota ->
                            val dateFormat = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT, L10n.locale)
                            quota.windows.forEach { window ->
                                val label = if (window.name == "five_hour") L10n.tr("5 小时配额") else L10n.tr("周配额")
                                Text(label + L10n.tr("：") + (window.remainingPercent?.let { L10n.tr("剩余 ") + String.format(L10n.locale, "%.1f", it) + "%" } ?: L10n.tr("暂不可用")))
                                window.remainingPercent?.let { remaining -> LinearProgressIndicator(progress = { (remaining / 100).toFloat() }, modifier = Modifier.fillMaxWidth()) }
                                window.resetsAt?.let { Text(subscriptionQuotaResetCountdownLabel(it).orEmpty(), style = MaterialTheme.typography.bodySmall) }
                            }
                            Text(L10n.tr("查询时间：") + dateFormat.format(java.util.Date(quota.checkedAt)), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        }
    }
    pending?.let { provider ->
        AlertDialog(onDismissRequest = { pending = null }, title = { Text(L10n.tr("启用供应商")) },
            text = { Text("${provider.name}\n${if (provider.additive) L10n.tr("添加到 Pi 配置，可与其他供应商同时启用。") else L10n.tr("将切换 Host 配置，并重新加载后台 Agent。已有会话需要重新打开。")}") },
            confirmButton = { TextButton(enabled = available && provider in catalog.providers, onClick = { onEnable(provider, catalog.hostId); pending = null }) { Text(L10n.tr("确认")) } },
            dismissButton = { TextButton(onClick = { pending = null }) { Text(L10n.tr("取消")) } })
    }
    pendingRemoval?.let { providers ->
        AlertDialog(onDismissRequest = { pendingRemoval = null }, title = { Text(L10n.tr("移除 {0} 个供应商？", providers.size)) },
            text = { Text(providers.joinToString("\n") { it.name } + L10n.tr("\n从 Pi 配置移除；Host 中的卡片和配置仍保留。") +
                if (providers.any { it.globalDefault }) L10n.tr("\n包含 Pi 的全局默认供应商，移除后请在 Pi 中重新选择模型。") else "") },
            confirmButton = { TextButton(enabled = available && catalog.canRemove(providers, state.hostId),
                onClick = { onRemove(providers, catalog.hostId); exitSelection() }) { Text(L10n.tr("移除 {0} 项", providers.size), color = MaterialTheme.colorScheme.error) } },
            dismissButton = { TextButton(onClick = { pendingRemoval = null }) { Text(L10n.tr("取消")) } })
    }
}

/**
 * 只在控制链底座不健康时给下一步。优先说配对不完整：那是最容易被误当成「网络问题」的一种，
 * 因为手机确实连上了中继，只是永远没有加密通道。
 */
internal fun statusAdvice(state: RemoteState, pairing: PairingStatus): String? = when {
    pairing.hostId == null || !pairing.pskRootPresent ->
        L10n.tr("配对不完整：请打开侧边栏，点底部的电脑取消配对，再扫电脑上的新二维码")
    state.e2eReady -> null
    state.connection == RelayConnection.ONLINE ->
        L10n.tr("正在等待电脑连接：请确认电脑上的 Orbis Host 已打开，APP 会自动重连")
    state.connection == RelayConnection.OFFLINE -> L10n.tr("暂时无法连接电脑，请检查网络并确认电脑上的 Orbis Host 已打开")
    else -> null
}

internal fun transportPathLabel(path: String?): String? = when (path) {
    "lan" -> L10n.tr("局域网")
    "p2p" -> "P2P"
    "relay" -> L10n.tr("中继")
    else -> null
}

/**
 * 当前连接方式（spec §14 B4）。Host 没宣布路径时，出站默认走中继（RelayClient.activePath 的约定），
 * 所以在线时不能显示成「未知」——那会让人以为连接方式根本没取到。
 */
internal fun connectionMethodText(state: RemoteState): String =
    transportPathLabel(state.path)
        ?: if (state.connection == RelayConnection.ONLINE) L10n.tr("中继") else L10n.tr("尚未确认")

/** 局域网与 P2P 直连路径使用成功色，中继使用普通状态色。 */
internal fun connectionMethodTone(state: RemoteState): StatusTone = when (state.path) {
    "lan", "p2p" -> StatusTone.Good
    else -> StatusTone.Neutral
}

internal fun connectionProtocolText(state: RemoteState): String = when {
    !state.e2eReady -> L10n.tr("暂不可用")
    state.path == "p2p" -> "KCP"
    else -> "WS"
}

internal fun connectionLatencyText(state: RemoteState): String =
    state.pathRttMs?.takeIf { state.e2eReady && it >= 0 }?.let { "$it ms" } ?: L10n.tr("暂不可用")

internal fun connectionStatusText(state: RemoteState): String = when {
    state.e2eReady -> L10n.tr("已连接")
    state.connection == RelayConnection.ONLINE -> L10n.tr("正在连接电脑")
    else -> relayConnectionText(state.connection)
}

private fun relayConnectionText(connection: RelayConnection): String = when (connection) {
    RelayConnection.OFFLINE -> L10n.tr("未连接")
    RelayConnection.CONNECTING -> L10n.tr("正在连接")
    RelayConnection.ONLINE -> L10n.tr("已连接")
    RelayConnection.RECONNECTING -> L10n.tr("正在重新连接")
}

internal enum class StatusTone { Good, Warn, Bad, Neutral }

internal fun relayConnectionTone(connection: RelayConnection): StatusTone = when (connection) {
    RelayConnection.ONLINE -> StatusTone.Good
    RelayConnection.CONNECTING -> StatusTone.Warn
    RelayConnection.RECONNECTING -> StatusTone.Bad
    RelayConnection.OFFLINE -> StatusTone.Neutral
}

internal fun e2eTone(state: RemoteState): StatusTone = when {
    state.e2eReady -> StatusTone.Good
    state.connection == RelayConnection.ONLINE -> StatusTone.Bad
    state.connection == RelayConnection.CONNECTING || state.connection == RelayConnection.RECONNECTING -> StatusTone.Warn
    else -> StatusTone.Neutral
}

internal fun pairingText(pairing: PairingStatus): String = when {
    pairing.hostId == null -> L10n.tr("未配对")
    !pairing.pskRootPresent -> L10n.tr("需要重新配对")
    else -> L10n.tr("已配对")
}

/**
 * Codex Desktop app-server 的接入分档（ADR-0022）。
 *
 * Host 没下发（未启用 Codex、电脑离线、旧版本）时只能是「未知」：把未知说成未接入
 * 会让人去重开桌面版，而真正的问题在别处。
 */
internal fun codexDesktopText(attach: CodexDesktopAttach?): String = when (attach?.state) {
    "attached" -> L10n.tr("已接入")
    "closed" -> L10n.tr("未接入")
    "notInstalled" -> L10n.tr("未安装")
    "unsupported" -> L10n.tr("不可用")
    "error" -> L10n.tr("接入失败")
    else -> L10n.tr("未知")
}

internal fun codexDesktopTone(attach: CodexDesktopAttach?): StatusTone = when (attach?.state) {
    "attached" -> StatusTone.Good
    "closed" -> StatusTone.Warn
    "error" -> StatusTone.Bad
    else -> StatusTone.Neutral
}

internal fun pairingTone(pairing: PairingStatus): StatusTone =
    if (pairing.hostId != null && pairing.pskRootPresent) StatusTone.Good else StatusTone.Bad

@Composable
private fun StatusSectionTitle(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(top = 4.dp, start = 4.dp),
    )
}

@Composable
private fun StatusCard(content: @Composable ColumnScope.() -> Unit) {
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth(),
        shape = RemoteUi.CardShape,
        contentInset = 16.dp,
    ) {
        Column(Modifier.fillMaxWidth().padding(16.dp), content = content)
    }
}

@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun StatusRow(label: String, value: String, tone: StatusTone) {
    val color = statusToneColor(tone)
    androidx.compose.foundation.layout.FlowRow(
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(end = 12.dp).align(Alignment.CenterVertically))
        NeumorphSurface(style = NeumorphStyle.Pressed, shape = CircleShape, shadowScale = 0.25f) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(color))
            Text(value, color = color, style = MaterialTheme.typography.labelMedium)
        }
        }
    }
}

/** A plain value on the same line as its label, aligned with the toned rows of the card (iOS `StatusRow`). */
@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun StatusValueRow(label: String, value: String) {
    androidx.compose.foundation.layout.FlowRow(Modifier.fillMaxWidth().padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(end = 12.dp).align(Alignment.CenterVertically))
        SelectionContainer {
            Text(value, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable
private fun statusToneColor(tone: StatusTone): Color = when (tone) {
    StatusTone.Good -> MaterialTheme.colorScheme.tertiary
    StatusTone.Warn -> LocalOrbisPalette.current.warning
    StatusTone.Bad -> MaterialTheme.colorScheme.error
    StatusTone.Neutral -> MaterialTheme.colorScheme.onSurfaceVariant
}

@Composable
private fun TurnStartLabel(startedAt: Long) {
    val startTime = remember(startedAt) {
        SimpleDateFormat("HH:mm:ss", L10n.locale).format(Date(startedAt))
    }
    Text(
        text = L10n.tr("开始 {0}", startTime),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
    )
}

@Composable
private fun TurnDurationLabel(timing: TurnTiming, nowMs: Long) {
    val active = timing.durationMs == null
    val durationMs = timing.durationMs ?: max(0L, nowMs - timing.startedAt)
    Text(
        text = L10n.tr("耗时 {0}{1}", formatTurnDuration(durationMs), if (active) L10n.tr("，进行中") else ""),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
    )
}

private fun formatTurnDuration(durationMs: Long): String {
    val totalSeconds = durationMs / 1_000
    return if (totalSeconds < 60) {
        "${totalSeconds}s"
    } else {
        "${totalSeconds / 60}m ${totalSeconds % 60}s"
    }
}

/**
 * Ambient context meter: a hairline pinned to the top edge of the composer area that fills as the
 * conversation approaches the model's context window. The composer is the container; the rail is
 * how full it is. Silent below the elevated threshold — the fill itself is the message.
 */
@Composable
private fun ComposerContextRail(status: ComposerStatus) {
    val progress = status.contextProgress ?: 0f
    val color = when (status.severity) {
        ContextUsageSeverity.Normal -> MaterialTheme.colorScheme.outlineVariant
        ContextUsageSeverity.Elevated -> MaterialTheme.colorScheme.primary
        ContextUsageSeverity.Critical -> MaterialTheme.colorScheme.error
    }
    val animated by animateFloatAsState(
        targetValue = progress.coerceIn(0f, 1f),
        animationSpec = tween(durationMillis = 450),
        label = "contextRail",
    )
    Box(
        Modifier
            .fillMaxWidth()
            .height(2.dp)
            .background(color.copy(alpha = 0.18f)),
    ) {
        Box(
            Modifier
                .fillMaxWidth(animated.coerceAtLeast(if (progress > 0f) 0.02f else 0f))
                .fillMaxHeight()
                .background(color),
        )
    }
}

/** Numeric detail is noise until the context actually starts running out; then it fades in. */
@Composable
private fun ComposerContextNotice(status: ComposerStatus) {
    val label = status.contextLabel ?: return
    if (status.severity == ContextUsageSeverity.Normal) return
    Text(
        L10n.tr("上下文 {0}", label),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.Medium,
        color = if (status.severity == ContextUsageSeverity.Critical) MaterialTheme.colorScheme.error
            else MaterialTheme.colorScheme.primary,
    )
}

/**
 * ADR-0115 Phase 5: Drives history-page mode from advertised `/tree` capability on Bot main chats
 * instead of hardcoding a linear-only UI fork.
 */
internal fun usesLinearTranscriptHistory(
    isBotMainChat: Boolean,
    commands: List<RuntimeSlashCommand>?,
    agentKind: String? = null,
): Boolean = (isBotMainChat || agentKind == GEMINI_WEB_KIND) && commands?.none { it.name == "tree" } != false

/**
 * 会话列表顶部状态行：展示读取进度与截断消息的「完整内容」入口。
 * 使用最小触控高度而非固定高度，确保 Bot 主对话与放大字号下按钮和文案不被纵向裁剪。
 */
@Composable
internal fun ChatStatusHeaderRow(
    isBotMainChat: Boolean,
    displayReadPending: Boolean,
    hasTruncatedContent: Boolean,
    onOpenFullContent: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (!isBotMainChat || hasTruncatedContent) {
        Row(
            modifier = modifier
                .fillMaxWidth()
                .heightIn(min = RemoteUi.TouchTarget)
                .testTag("chat-status-row"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                if (displayReadPending && !isBotMainChat)
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            }
            Spacer(Modifier.weight(1f))
            if (hasTruncatedContent) NeumorphTextButton(
                text = L10n.tr("完整内容"),
                onClick = onOpenFullContent,
                modifier = Modifier.testTag("chat-full-content-button"),
            )
        }
    }
}

@Composable
internal fun ChatRuntimeStatus(
    status: String,
    isChatSyncing: Boolean,
    modelLabel: String?,
    thinkingLevel: String?,
    title: String? = null,
    showStatusLabel: Boolean = true,
) {
    Row(
        Modifier.fillMaxWidth().semantics { if (!showStatusLabel) stateDescription = title ?: runtimeStatusText(status) },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(MetaLineGap),
    ) {
        // Reuse the leading icon slot: syncing must never change the text's width budget.
        MetaLineSlot {
            if (isChatSyncing) {
                CircularProgressIndicator(
                    modifier = Modifier.size(11.dp),
                    strokeWidth = 1.5.dp,
                    color = MaterialTheme.colorScheme.secondary,
                )
            } else {
                RuntimeStatusDot(status)
            }
        }
        if (showStatusLabel) MotionText(
            title ?: runtimeStatusText(status),
            color = runtimeStatusColor(status),
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        modelLabel?.takeIf(String::isNotBlank)?.let { label ->
            MotionText(
                "$label",
                // fill = false：短标签只占自身宽度，不撑满剩余空间把内容推到行尾。
                modifier = Modifier.weight(1f, fill = false).widthIn(max = 132.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        thinkingLevel?.takeIf(String::isNotBlank)?.let { level ->
            MotionText(
                "$level",
                modifier = Modifier.widthIn(max = 96.dp),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 顶部信息块每行的左侧槽：行首图形（图标 / 状态点）固定占这么宽，后面的文字才能落在同一条左基准线上。 */
@Composable
private fun MetaLineSlot(content: @Composable () -> Unit) {
    Box(Modifier.size(MetaLineLeadingSlot), contentAlignment = Alignment.CenterStart) { content() }
}

@Composable
private fun RuntimeStatus(
    status: String,
    title: String? = null,
    isChatSyncing: Boolean = false,
    modelLabel: String? = null,
    modifier: Modifier = Modifier,
) {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        RuntimeStatusIndicator(status, title, isChatSyncing)
        modelLabel?.takeIf(String::isNotBlank)?.let { label ->
            MotionText(
                "$label",
                modifier = Modifier.weight(1f, fill = false),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

    }
}

@Composable
internal fun RuntimeStatusIndicator(status: String, title: String? = null, syncing: Boolean = false) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        RuntimeStatusDot(status, syncing)
        MotionText(title ?: runtimeStatusText(status), color = runtimeStatusColor(status), style = MaterialTheme.typography.labelSmall,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun RuntimeStatusDot(status: String, syncing: Boolean = false) {
    NeumorphStatusDot(runtimeStatusColor(status), pulsing = syncing || status in setOf("running", "compacting", "starting", "background"),
        idle = !syncing && status in setOf("idle", "unknown", "tasks_unknown"))
}

@Composable
private fun runtimeStatusColor(status: String): Color = when (status) {
    "unknown", "tasks_unknown", "idle" -> LocalOrbisPalette.current.faint
    // ADR-0049 §6.8：启动中是进行中的状态，与运行中同色；启动未确认待核对，与等待同色，不显示为错误。
    // S60 / SC108: a running command alone is the working colour but static, so it never reads as the agent working.
    "running", "compacting", "starting", "background", "background_commands" -> LocalOrbisPalette.current.success
    "waiting_local_interaction", "launch_unconfirmed" -> LocalOrbisPalette.current.warning
    else -> MaterialTheme.colorScheme.error
}

/** User messages share the soft base; right alignment and the author label establish identity. */
@Composable
internal fun UserMessageCard(
    runtimeId: String,
    message: ChatMessage,
    downloads: Map<String, ArtifactDownload>,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    onRewind: (() -> Unit)? = null,
    rewindEnabled: Boolean = false,
    /** ADR-0049：本地待确认发送的状态；权威行为 null。 */
    pending: PendingSendState? = null,
    pendingSubmissionConfirmed: Boolean = false,
    /** ADR-0049 §6.1：本地待发送消息带的附件（上传任务），气泡内显示缩略图 / 文件名与上传进度。 */
    uploads: List<UploadTask> = emptyList(),
    canResend: Boolean = false,
    onPendingAction: (PendingSendAction) -> Unit = {},
    openInWorkspace: ((String, Boolean) -> Unit)? = null,
) {
    // 右对齐、按内容收窄的气泡，最宽 85%：位置已说明是谁发的，不再加「你」（与 iOS 一致）。
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        Spacer(Modifier.weight(0.15f))
        Column(Modifier.weight(0.85f, fill = false), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
            MessageActions(id = "$runtimeId:${message.messageId}",
                text = message.content.mapNotNull { it.text }.joinToString("\n"), rewindEnabled = rewindEnabled,
                onRewind = if (pending == null) onRewind else null) { openActions ->
            NeumorphSurface(modifier = Modifier.messageSendFlightTarget(message.clientMessageId ?: message.messageId),
                style = NeumorphStyle.Pressed, shadowScale = 0.55f, contentPadding = 14.dp,
                onClick = {}, onLongClick = openActions) {
                Column(Modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (message.isError == true) Text(L10n.tr("发送异常"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                    MessageBlocks(
                        runtimeId = runtimeId,
                        message = message,
                        downloads = downloads,
                        downloadArtifact = downloadArtifact,
                        downloadFile = downloadFile,
                        openInWorkspace = openInWorkspace,
                    )
                    if (uploads.isNotEmpty()) PendingAttachments(uploads)
                }
            }
            }
            if (shouldShowPendingStatus(pending, pendingSubmissionConfirmed)) {
                PendingSendStatus(requireNotNull(pending), canResend, onPendingAction)
            }
        }
    }
}

internal enum class PendingSendAction { Resend, Restore, Discard, Check, Cancel }

/** 用户气泡下方原本放复制 / 回退的位置，替换为发送状态与恢复操作，不在聊天里另起提示行。 */
@Composable
private fun PendingSendStatus(state: PendingSendState, canResend: Boolean, onAction: (PendingSendAction) -> Unit) {
    Row(Modifier.testTag("pending-send-status"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        val muted = MaterialTheme.colorScheme.onSurfaceVariant
        when (state) {
            PendingSendState.Sending -> {
                CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = muted)
                Text(L10n.tr("发送中"), style = MaterialTheme.typography.labelSmall, color = muted)
            }
            PendingSendState.Accepted -> {
                CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = muted)
                Text(L10n.tr("电脑已接收，等待处理"), style = MaterialTheme.typography.labelSmall, color = muted)
            }
            is PendingSendState.Waiting -> {
                // ADR-0049 §6.2：标明在等什么（上传中的附件名、等待前一条）。
                CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = muted)
                Text(state.label, style = MaterialTheme.typography.labelSmall, color = muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            PendingSendState.Queued -> {
                Text(L10n.tr("已排队"), style = MaterialTheme.typography.labelSmall, color = muted)
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Cancel) }, icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("撤回排队消息"), size = 28.dp, enabled = canResend)
            }
            PendingSendState.Unconfirmed -> {
                Icon(OrbisSymbols.Error, contentDescription = null, tint = muted, modifier = Modifier.size(14.dp))
                Text(L10n.tr("未确认是否送达"), style = MaterialTheme.typography.labelSmall, color = muted)
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Check) }, icon = OrbisSymbols.Refresh,
                    contentDescription = L10n.tr("核对送达状态"), size = 28.dp, enabled = canResend)
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Discard) }, icon = OrbisSymbols.Delete,
                    contentDescription = L10n.tr("删除"), size = 28.dp)
            }
            is PendingSendState.Failed -> {
                Icon(OrbisSymbols.Error, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(14.dp))
                Text(state.reason, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error,
                    maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Resend) }, icon = OrbisSymbols.Refresh,
                    contentDescription = L10n.tr("重新发送"), size = 28.dp, enabled = canResend)
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Restore) }, icon = OrbisSymbols.Edit,
                    contentDescription = L10n.tr("放回输入框"), size = 28.dp)
                NeumorphIconButton(onClick = { onAction(PendingSendAction.Discard) }, icon = OrbisSymbols.Delete,
                    contentDescription = L10n.tr("删除"), size = 28.dp)
            }
        }
    }
}

/** One shared panel per visible reasoning/text/tool step, independent of native turns. */
@Composable
internal fun AssistantTurnCard(
    runtimeId: String,
    messages: List<ChatMessage>,
    turnTiming: TurnTiming?,
    nowMs: Long,
    toolActivities: Map<String, ToolActivity>,
    toolResults: Map<String, ChatMessage>,
    downloads: Map<String, ArtifactDownload>,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    streamingMessageIds: Set<String> = emptySet(),
    replyArrivals: ReplyCardArrivals? = null,
    copyMessages: List<ChatMessage> = messages,
    cardId: String = messages.first().messageId,
    openInWorkspace: ((String, Boolean) -> Unit)? = null,
    workspaceCwd: String = "",
    fileChanges: @Composable () -> Unit = {},
) {
    val motionParts = remember(messages) { messages.flatMap { message -> message.content.mapIndexed { index, block ->
        ReplyCardPart("${message.messageId}:$index:${block.type}", block.text.orEmpty())
    } } }
    val segments = remember(messages) { assistantCardSegments(messages) }
    val proseMessages = remember(segments) {
        segments.filterIsInstance<AssistantCardSegment.Prose>().flatMap { it.messages }
    }
    val replyCopyText = remember(copyMessages, messages, segments) {
        if (copyMessages === messages) assistantCardReplyCopyText(messages, segments)
        else assistantCardReplyCopyText(copyMessages)
    }
    val cardStreaming = messages.any { it.messageId in streamingMessageIds }
    val turnLive = cardStreaming || (turnTiming != null && turnTiming.durationMs == null)
    val processTailLive = remember(messages, turnLive) {
        turnLive && assistantCardEndsWithProcessItem(messages)
    }
    GrowingReplyCard(cardId, motionParts, cardStreaming, replyArrivals) {
        Column(Modifier, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AgentLabel(LocalAgentBrand.current)
                Spacer(Modifier.weight(1f))
                turnTiming?.let { TurnStartLabel(it.startedAt) }
                // 整段回复的复制入口，与 iOS 卡片右上角一致。
                if (replyCopyText.isNotEmpty()) {
                    CopyIconButton(L10n.tr("复制回复"), size = 30.dp) {
                        replyCopyText
                    }
                }
            }
            segments.forEach { segment ->
                key(runtimeId, segment.key) {
                    when (segment) {
                        is AssistantCardSegment.Process -> ChatActivityTrace(
                            runtimeId = runtimeId,
                            cardId = cardId,
                            items = segment.items,
                            activities = toolActivities,
                            results = toolResults,
                            processTailLive = processTailLive,
                        )
                        is AssistantCardSegment.Prose -> Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            segment.messages.forEach { message ->
                                key(runtimeId, message.messageId) {
                                    CompositionLocalProvider(LocalStreamingText provides (message.messageId in streamingMessageIds)) {
                                        AssistantTurnMessage(
                                            runtimeId = runtimeId,
                                            message = message,
                                            toolActivities = toolActivities,
                                            toolResults = toolResults,
                                            downloads = downloads,
                                            downloadArtifact = downloadArtifact,
                                            downloadFile = downloadFile,
                                            openInWorkspace = openInWorkspace,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if (openInWorkspace != null) {
                val groups = remember(proseMessages, streamingMessageIds, workspaceCwd) {
                    assistantCardWorkspaceDirectoryGroups(proseMessages, streamingMessageIds, workspaceCwd)
                }
                if (groups.isNotEmpty()) WorkspaceDirectoryCards(groups) { openInWorkspace(it, false) }
            }
            turnTiming?.let { TurnDurationLabel(it, nowMs) }
            fileChanges()
        }
    }
}

private fun ChatToolCategory.iconVector(): ImageVector = when (this) {
    ChatToolCategory.READ -> OrbisSymbols.Description
    ChatToolCategory.EDIT, ChatToolCategory.WRITE -> OrbisSymbols.Edit
    ChatToolCategory.SEARCH -> OrbisSymbols.Search
    ChatToolCategory.LIST -> OrbisSymbols.Folder
    ChatToolCategory.COMMAND -> OrbisSymbols.Terminal
    ChatToolCategory.WEB -> OrbisSymbols.Cloud
    ChatToolCategory.SUBAGENT -> OrbisSymbols.AccountTree
    ChatToolCategory.OTHER -> OrbisSymbols.Build
}

/** Unified Scheme-A activity trace: merges consecutive thinking + tool steps into one compact capsule & flat semantic timeline. */
@Composable
private fun ChatActivityTrace(
    runtimeId: String,
    cardId: String,
    items: List<ChatProcessItem>,
    activities: Map<String, ToolActivity>,
    results: Map<String, ChatMessage>,
    processTailLive: Boolean = false,
) {
    if (items.isEmpty()) return
    val openDetail = LocalToolDetailAction.current
    val canRead = LocalToolContentAvailable.current
    val expandFolded = LocalExpandFoldedProcessAction.current
    val expansionUiState = LocalFoldedProcessExpansionState.current
    val expandingAnchors = expansionUiState.expanding[runtimeId].orEmpty()
    val expandErrors = expansionUiState.errors[runtimeId].orEmpty()
    val palette = LocalOrbisPalette.current

    fun summaryFor(call: ChatCardTool): ToolSummary? =
        results[call.block.toolCallId]?.toolSummary
            ?: activities[call.block.toolCallId]?.summary
            ?: call.block.summary

    fun descriptorFor(call: ChatCardTool): ChatToolDescriptor {
        val sum = summaryFor(call)
        val act = call.block.toolCallId?.let { activities[it] }
        val res = call.block.toolCallId?.let { results[it] }
        val rawName = sum?.toolName ?: call.block.toolName ?: act?.toolName ?: res?.toolName ?: call.message.toolName
        val inputText = sum?.inputSummary?.text ?: call.block.arguments?.toString() ?: call.block.text
        return describeChatTool(rawName, call.block.arguments, inputText)
    }

    fun isRunning(call: ChatCardTool): Boolean {
        val sum = summaryFor(call)
        if (sum != null) return sum.phase !in setOf("finished", "cancelled")
        val act = call.block.toolCallId?.let { activities[it] }
        if (act != null) return act.state != "finished"
        return call.block.toolCallId == null && call.block.arguments == null && !call.block.text.isNullOrBlank()
    }

    fun isFailed(call: ChatCardTool): Boolean =
        summaryFor(call)?.isError == true ||
            call.block.toolCallId?.let { activities[it]?.isError } == true ||
            call.block.toolCallId?.let { results[it]?.isError } == true

    // Hoist expansion & paging state to cardId at the top of ChatActivityTrace so a user expanding
    // a single thinking row keeps it expanded when the first tool call arrives and upgrades to multi-step trace.
    var expanded by rememberSaveable(cardId) { mutableStateOf(false) }
    var visible by rememberSaveable(cardId) { mutableIntStateOf(CHAT_TOOL_PAGE_SIZE) }
    val foldedItems = items.filterIsInstance<ChatProcessItem.Folded>()

    LaunchedEffect(expanded, visible, foldedItems.firstOrNull()?.span?.anchorEntryId) {
        if (!expanded || foldedItems.isEmpty()) return@LaunchedEffect
        val nextFolded = items.take(visible).filterIsInstance<ChatProcessItem.Folded>().firstOrNull()
            ?: foldedItems.firstOrNull()?.takeIf { items.size - foldedItems.size < visible }
            ?: return@LaunchedEffect
        val anchor = nextFolded.span.anchorEntryId
        if (anchor !in expandingAnchors && anchor !in expandErrors) {
            expandFolded(runtimeId, nextFolded.span)
        }
    }

    // Single thinking only
    if (foldedItems.isEmpty() && items.size == 1 && items[0] is ChatProcessItem.Thinking) {
        CollapsedThinking(
            text = (items[0] as ChatProcessItem.Thinking).text,
            externalExpanded = expanded,
            onExternalToggle = { expanded = !expanded },
        )
        return
    }

    // Single tool only
    if (foldedItems.isEmpty() && items.size == 1 && items[0] is ChatProcessItem.Tool) {
        val call = (items[0] as ChatProcessItem.Tool).call
        val sum = summaryFor(call)
        val desc = descriptorFor(call)
        val act = call.block.toolCallId?.let { activities[it] }
        val res = call.block.toolCallId?.let { results[it] }
        val live = call.block.toolCallId == null && call.block.arguments == null && !call.block.text.isNullOrBlank()
        if (sum != null) {
            ToolSummaryDisclosure(
                summary = sum.copy(toolName = desc.singleLineTitle),
                canRead = canRead,
                onReadPart = { part -> openDetail(runtimeId, sum, part) },
            )
        } else {
            CollapsedTool(
                toolName = desc.singleLineTitle,
                arguments = call.block.arguments?.toString() ?: call.block.text,
                activity = act,
                result = res,
                live = live,
                summary = null,
                canRead = canRead,
            )
        }
        return
    }

    // Multi-step unified trace (2+ process items or folded history span)
    val tools = items.filterIsInstance<ChatProcessItem.Tool>().map { it.call }
    val totalDurationMs = tools.mapNotNull { summaryFor(it)?.durationMs }.sum() +
        foldedItems.sumOf { it.span.durationMs ?: 0L }
    val headerSpec = computeChatActivityHeader(
        items = items,
        processTailLive = processTailLive,
        descriptorFor = ::descriptorFor,
        isRunning = ::isRunning,
        isFailed = ::isFailed,
    )
    val headerIcon = when (headerSpec.kind) {
        ChatActivityHeaderKind.RUNNING_TOOL -> descriptorFor(requireNotNull(headerSpec.runningTool)).category.iconVector()
        ChatActivityHeaderKind.THINKING_LIVE, ChatActivityHeaderKind.COMPLETED_THINKING -> OrbisSymbols.Psychology
        ChatActivityHeaderKind.FAILED -> OrbisSymbols.Error
        ChatActivityHeaderKind.COMPLETED_TOOLS -> OrbisSymbols.Build
    }

    val a11yDetail = headerSpec.secondary ?: when {
        headerSpec.isActive -> L10n.tr("执行中")
        headerSpec.isError -> L10n.tr("执行失败")
        else -> L10n.tr("已完成")
    }

    NeumorphSurface(
        modifier = Modifier
            .fillMaxWidth()
            .orbisAgentAuraWell(
                active = headerSpec.isActive && LocalChatInk.current == ChatInk.Tool,
                tint = MaterialTheme.colorScheme.primary,
                shape = RoundedCornerShape(14.dp),
            ),
        style = NeumorphStyle.Pressed,
        shape = RoundedCornerShape(14.dp),
        shadowScale = 0.35f,
        contentInset = 12.dp,
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
            Row(
                Modifier.fillMaxWidth()
                    .testTag("chat-tool-group")
                    .semantics {
                        contentDescription = L10n.tr(
                            "{0}{1}，{2}",
                            if (expanded) L10n.tr("收起") else L10n.tr("展开"),
                            headerSpec.primary,
                            a11yDetail,
                        )
                    }
                    .orbisKeyboardFocus()
                    .clickable(
                        interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                        indication = null,
                        role = androidx.compose.ui.semantics.Role.Button,
                    ) { expanded = !expanded }
                    .heightIn(min = 42.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    headerIcon,
                    contentDescription = null,
                    tint = when {
                        headerSpec.isError -> MaterialTheme.colorScheme.error
                        headerSpec.isActive -> MaterialTheme.colorScheme.primary
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    headerSpec.primary,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = if (headerSpec.isError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                )
                if (!headerSpec.secondary.isNullOrBlank()) {
                    Text(
                        headerSpec.secondary,
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                if (totalDurationMs > 0L) {
                    Text(
                        String.format(L10n.locale, "%.1fs", totalDurationMs / 1000.0),
                        style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                        color = palette.faint,
                        maxLines = 1,
                    )
                }
                Icon(
                    if (expanded) Icons.Rounded.ExpandLess else OrbisSymbols.KeyboardArrowDown,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp),
                )
            }

            OrbisCollapse(expanded) {
                Column(
                    Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box(
                        Modifier.fillMaxWidth().height(0.75.dp)
                            .background(palette.hairline.copy(alpha = 0.55f)),
                    )
                    Spacer(Modifier.height(2.dp))
                    items.take(visible).forEachIndexed { itemIndex, item ->
                        key(item.key) {
                            Box(Modifier.orbisMicroStagger(itemIndex)) {
                                when (item) {
                                    is ChatProcessItem.Thinking -> TimelineThinkingRow(item.key, item.text)
                                    is ChatProcessItem.Commentary -> TimelineCommentaryRow(item.text)
                                    is ChatProcessItem.Folded -> TimelineFoldedSpanRow(
                                        span = item.span,
                                        loading = item.span.anchorEntryId in expandingAnchors,
                                        error = expandErrors[item.span.anchorEntryId],
                                        onExpand = { expandFolded(runtimeId, item.span) },
                                    )
                                    is ChatProcessItem.Tool -> {
                                        val call = item.call
                                        val sum = summaryFor(call)
                                        val desc = descriptorFor(call)
                                        val res = call.block.toolCallId?.let { results[it] }
                                        val act = call.block.toolCallId?.let { activities[it] }
                                        TimelineToolRow(
                                            call = call,
                                            descriptor = desc,
                                            summary = sum,
                                            activity = act,
                                            result = res,
                                            running = isRunning(call),
                                            failed = isFailed(call),
                                            canRead = canRead,
                                            onOpenSheet = { s, part -> openDetail(runtimeId, s, part) },
                                        )
                                    }
                                }
                            }
                        }
                    }
                    if (visible < items.size) {
                        NeumorphTextButton(
                            L10n.tr("显示更多步骤（剩余 {0} 项）", items.size - visible),
                            onClick = { visible += CHAT_TOOL_PAGE_SIZE },
                            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TimelineFoldedSpanRow(
    span: SessionFoldedProcessSpan,
    loading: Boolean,
    error: String?,
    onExpand: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val stepCount = maxOf(1, if (span.toolCount > 0) span.toolCount else span.thinkingCount.coerceAtLeast(span.entryCount))
    Row(
        Modifier.fillMaxWidth()
            .clickable(
                enabled = !loading,
                interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                indication = null,
                role = androidx.compose.ui.semantics.Role.Button,
                onClick = onExpand,
            )
            .padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(14.dp),
                strokeWidth = 1.6.dp,
                color = MaterialTheme.colorScheme.primary,
            )
            Text(
                L10n.tr("正在加载其余 {0} 步操作…", stepCount),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        } else if (!error.isNullOrBlank()) {
            Icon(
                OrbisSymbols.Error,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.error,
                modifier = Modifier.size(14.dp),
            )
            Text(
                error,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                L10n.tr("重试"),
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.primary,
            )
        } else {
            Icon(
                OrbisSymbols.KeyboardArrowDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(14.dp),
            )
            Text(
                L10n.tr("继续加载前序 {0} 步操作", stepCount),
                style = MaterialTheme.typography.bodySmall,
                color = palette.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun TimelineCommentaryRow(text: String) {
    val palette = LocalOrbisPalette.current
    val displayText = remember(text) { copyableMessageText(text).trim() }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 5.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Icon(
            OrbisSymbols.ChatBubble,
            contentDescription = null,
            tint = palette.faint,
            modifier = Modifier.padding(top = 2.dp).size(14.dp),
        )
        SelectionContainer(modifier = Modifier.weight(1f)) {
            Text(
                displayText,
                modifier = Modifier.fillMaxWidth(),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
    }
}

@Composable
private fun TimelineThinkingRow(itemKey: String, text: String) {
    var open by rememberSaveable(itemKey) { mutableStateOf(false) }
    val palette = LocalOrbisPalette.current
    val firstLine = remember(text) {
        text.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: L10n.tr("思考过程")
    }
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth()
                .clickable(
                    interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                    indication = null,
                    role = androidx.compose.ui.semantics.Role.Button,
                ) { open = !open }
                .padding(horizontal = 4.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Icon(OrbisSymbols.Psychology, contentDescription = null, tint = palette.faint, modifier = Modifier.size(14.dp))
            Text(L10n.tr("思考"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (!open) {
                Text(
                    firstLine,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            } else {
                Spacer(Modifier.weight(1f))
            }
            Text(
                if (open) L10n.tr("收起") else L10n.tr("展开"),
                style = MaterialTheme.typography.labelSmall,
                color = palette.faint,
            )
        }
        OrbisCollapse(open) {
            Row(Modifier.height(androidx.compose.foundation.layout.IntrinsicSize.Min).padding(start = 21.dp, top = 2.dp, bottom = 5.dp)) {
                Box(Modifier.width(2.dp).fillMaxHeight().background(palette.hairline))
                Spacer(Modifier.width(8.dp))
                SelectionContainer {
                    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun TimelineToolRow(
    call: ChatCardTool,
    descriptor: ChatToolDescriptor,
    summary: ToolSummary?,
    activity: ToolActivity?,
    result: ChatMessage?,
    running: Boolean,
    failed: Boolean,
    canRead: Boolean,
    onOpenSheet: (ToolSummary, String) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val directPart = if (canRead && summary != null) preferredToolDetailPart(summary) else null
    var inlineOpen by rememberSaveable(call.key) { mutableStateOf(false) }
    val metaText = when {
        running -> L10n.tr("执行中")
        failed -> {
            val code = summary?.exitCode
            if (code != null && code != 0) L10n.tr("退出码 {0} · 失败", code) else L10n.tr("执行失败")
        }
        summary?.durationMs != null -> String.format(L10n.locale, "%.1fs", summary.durationMs / 1000.0)
        else -> L10n.tr("已完成")
    }

    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth()
                .clickable(
                    interactionSource = remember { androidx.compose.foundation.interaction.MutableInteractionSource() },
                    indication = null,
                    role = androidx.compose.ui.semantics.Role.Button,
                ) {
                    if (summary != null && directPart != null) {
                        onOpenSheet(summary, directPart)
                    } else {
                        inlineOpen = !inlineOpen
                    }
                }
                .padding(horizontal = 4.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Icon(
                if (failed) OrbisSymbols.Error else descriptor.category.iconVector(),
                contentDescription = null,
                tint = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(14.dp),
            )
            if (!descriptor.target.isNullOrBlank()) {
                Text(
                    descriptor.verb,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
                Text(
                    descriptor.target,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            } else {
                Text(
                    descriptor.baseName,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                metaText,
                style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                fontWeight = if (failed) FontWeight.SemiBold else FontWeight.Normal,
                color = if (failed) MaterialTheme.colorScheme.error else palette.faint,
                maxLines = 1,
            )
            Icon(
                if (directPart != null) OrbisSymbols.ChevronRight else if (inlineOpen) Icons.Rounded.ExpandLess else OrbisSymbols.KeyboardArrowDown,
                contentDescription = null,
                tint = if (failed) MaterialTheme.colorScheme.error else palette.faint,
                modifier = Modifier.size(14.dp),
            )
        }

        OrbisCollapse(directPart == null && inlineOpen) {
            Column(
                Modifier.fillMaxWidth().padding(start = 21.dp, top = 2.dp, bottom = 6.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (summary != null) {
                    if (summary.durationMs != null || summary.exitCode != null) {
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            summary.durationMs?.let {
                                Text(L10n.tr("耗时 {0} 秒", String.format(L10n.locale, "%.1f", it / 1000.0)),
                                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            summary.exitCode?.let {
                                Text(L10n.tr("退出码 {0}", it),
                                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                    listOfNotNull(summary.inputSummary, summary.resultSummary, summary.errorSummary).forEach { part ->
                        SelectionContainer {
                            Text(part.text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                        }
                    }
                    summary.contents.filter { it.availability != "absent" }.forEach { part ->
                        NeumorphActionButton(
                            text = L10n.tr("查看") + toolPartTitle(part.part),
                            icon = OrbisSymbols.Search,
                            onClick = { onOpenSheet(summary, part.part) },
                            modifier = Modifier.fillMaxWidth(),
                            enabled = canRead && part.readCapability != "none" && part.availability in setOf("readable", "pending"),
                        )
                    }
                } else {
                    val argsText = call.block.arguments?.toString() ?: call.block.text
                    val resText = result?.content.orEmpty().mapNotNull { it.text }.joinToString("\n").trim().ifBlank { activity?.detail }
                    listOfNotNull(argsText?.takeIf { it.isNotBlank() }, resText?.takeIf { it.isNotBlank() }).forEach { txt ->
                        SelectionContainer {
                            Text(txt, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }
        }
    }
}

/** 轮次里的单条消息：正常内容直接平铺；出错的包一层错误染色面。 */
@Composable
private fun AssistantTurnMessage(
    runtimeId: String,
    message: ChatMessage,
    toolActivities: Map<String, ToolActivity>,
    toolResults: Map<String, ChatMessage>,
    downloads: Map<String, ArtifactDownload>,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    openInWorkspace: ((String, Boolean) -> Unit)? = null,
) {
    if (message.isError == true) {
        NeumorphSurface(
            style = NeumorphStyle.Pressed,
            shape = RemoteUi.ControlShape,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(horizontal = 11.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(L10n.tr("回复异常"), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelMedium)
                MessageBlocks(runtimeId, message, toolActivities, toolResults, downloads, downloadArtifact, downloadFile, openInWorkspace)
            }
        }
    } else {
        MessageBlocks(runtimeId, message, toolActivities, toolResults, downloads, downloadArtifact, downloadFile, openInWorkspace)
    }
}

/** 一条消息的内容块：artifact 卡片 / 正文 / 思考 / 工具调用。 */
@Composable
private fun MessageBlocks(
    runtimeId: String,
    message: ChatMessage,
    toolActivities: Map<String, ToolActivity> = emptyMap(),
    toolResults: Map<String, ChatMessage> = emptyMap(),
    downloads: Map<String, ArtifactDownload>,
    downloadArtifact: (RemoteArtifact) -> Unit,
    downloadFile: (String) -> Unit,
    openInWorkspace: ((String, Boolean) -> Unit)? = null,
) {
    val thumbnailIndices = remember(message.messageId, message.content) {
        ChatImageThumbnails.inlineThumbnailIndices(message)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        message.content.forEachIndexed { index, block ->
            key(block.toolCallId ?: "${message.messageId}:$index:${block.type}") {
            if (block.type == "render") {
                val action = block.messageFileAction()
                if (action != null) {
                    val download = downloads.values.firstOrNull { it.sourcePath == action }
                    val fileName = block.file?.fileName ?: block.messageRenderLabel()
                    val allowsPreview = (message.role == "assistant" && block.purpose == "output") ||
                        (message.role == "user" && block.renderKind == "file_reference")
                    val openFolder = openInWorkspace?.let { open -> { open(action, false) } }
                    ChatImageThumbnailCard("${message.messageId}:$index", ChatFilePreview.Source(reference = action),
                        fileName, isUser = message.role == "user", allowsPreview = allowsPreview,
                        allowsThumbnail = index in thumbnailIndices,
                        downloading = download?.status == "downloading" || download?.status == "queued", onDownload = { downloadFile(action) },
                        onOpenInWorkspace = openFolder) {
                        MessageReferenceCard(block, download, onDownload = { downloadFile(action) }, onOpenInWorkspace = openFolder)
                    }
                } else {
                    Text(block.messageRenderLabel(), color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.labelMedium, modifier = Modifier.testTag("message-content-placeholder"))
                }
            } else if (block.type == "artifact" && block.artifact != null) {
                val download = downloads[artifactDownloadKey(block.artifact)]
                val artifactPath = block.artifact.path?.takeIf { it.isNotBlank() }
                val openFolder = if (openInWorkspace != null && artifactPath != null) {
                    { openInWorkspace(artifactPath, false) }
                } else null
                ChatImageThumbnailCard("${message.messageId}:$index", ChatFilePreview.Source(artifactId = block.artifact.artifactId), block.artifact.fileName,
                    isUser = message.role == "user", allowsThumbnail = index in thumbnailIndices,
                    downloading = download?.status == "downloading" || download?.status == "queued", downloadTag = "message-artifact",
                    onDownload = { downloadArtifact(block.artifact) }, onOpenInWorkspace = openFolder) {
                    ArtifactCard(
                        artifact = block.artifact,
                        download = download,
                        onDownload = { downloadArtifact(block.artifact) },
                        onOpenInWorkspace = openFolder,
                    )
                }
            } else when (contentPresentation(message.role, block.type)) {
                ContentPresentation.MESSAGE -> MarkdownText(
                    markdown = block.text.orEmpty(),
                    downloadFile = downloadFile,
                    openWorkspacePath = openInWorkspace?.let { open -> { path -> open(path, true) } },
                )
                ContentPresentation.THINKING -> CollapsedThinking(block.text.orEmpty())
                ContentPresentation.TOOL -> {
                    val toolId = block.toolCallId
                    val activity = toolId?.let { toolActivities[it] }
                    val result = toolId?.let { toolResults[it] }
                    val summary = result?.toolSummary ?: activity?.summary ?: block.summary
                    val openDetail = LocalToolDetailAction.current
                    // A live streamed tool call has no id/arguments yet: its raw argument fragments
                    // are accumulated in `text` and only the finalized message carries the real
                    // tool_call metadata.
                    val live = toolId == null && block.arguments == null && !block.text.isNullOrBlank()
                    CollapsedTool(
                        toolName = block.toolName ?: activity?.toolName ?: message.toolName ?: L10n.tr("工具"),
                        arguments = block.arguments?.toString() ?: block.text,
                        activity = activity,
                        result = result,
                        live = live,
                        summary = summary,
                        canRead = LocalToolContentAvailable.current,
                        openDetail = { part -> summary?.let { openDetail(runtimeId, it, part) } },
                    )
                }
            }
            }
        }
    }
}

@Composable
private fun WorkspaceDirectoryCards(groups: List<WorkspaceDirectoryGroup>, onOpen: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        groups.forEach { group ->
            NeumorphSurface(
                shape = RemoteUi.ControlShape,
                shadowScale = 0.45f,
                onClick = { onOpen(group.directoryPath) },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        OrbisSymbols.FolderFill,
                        contentDescription = L10n.tr("在工作区查看"),
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = group.displayName,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Text(
                        text = L10n.tr("{0} 个文件", group.fileCount),
                        style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                    Icon(
                        OrbisSymbols.ChevronRight,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun MessageReferenceCard(
    block: RemoteContent,
    download: ArtifactDownload?,
    onDownload: () -> Unit,
    onOpenInWorkspace: (() -> Unit)? = null,
) {
    val busy = download?.status == "downloading" || download?.status == "queued"
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        NeumorphSurface(onClick = onDownload, enabled = !busy, shape = RemoteUi.ControlShape,
            modifier = Modifier.weight(1f).testTag("message-file-reference")) {
            Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(OrbisSymbols.Download, contentDescription = L10n.tr("下载文件"), tint = MaterialTheme.colorScheme.primary)
                FileNameText(block.messageRenderLabel(), Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                if (busy) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            }
        }
        if (onOpenInWorkspace != null) {
            NeumorphIconButton(
                onClick = onOpenInWorkspace,
                icon = OrbisSymbols.Folder,
                contentDescription = L10n.tr("在工作区查看所在目录"),
                compact = true,
            )
        }
    }
}

@Composable
private fun ArtifactCard(
    artifact: RemoteArtifact,
    download: ArtifactDownload?,
    onDownload: () -> Unit,
    onOpenInWorkspace: (() -> Unit)? = null,
) {
    val isDownloading = download?.status == "downloading" || download?.status == "queued"
    val status = when (download?.status) {
        "queued" -> L10n.tr("正在请求文件")
        "downloading" -> L10n.tr("正在下载 {0}/{1}", formatByteCount(download.receivedBytes), formatByteCount(artifact.size))
        "completed" -> L10n.tr("已保存到手机")
        "failed" -> download.error ?: L10n.tr("下载失败")
        "paused" -> L10n.tr("已暂停，可在下载页面继续")
        else -> L10n.tr("点击下载")
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        NeumorphSurface(
            onClick = onDownload,
            enabled = !isDownloading,
            shape = RemoteUi.ControlShape,
            modifier = Modifier.weight(1f),
            contentInset = 16.dp,
        ) {
            Row(
                Modifier.padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(OrbisSymbols.Download, contentDescription = L10n.tr("下载文件"), tint = MaterialTheme.colorScheme.primary)
                Column(Modifier.weight(1f)) {
                    FileNameText(artifact.fileName, fontWeight = FontWeight.SemiBold)
                    Text(
                        L10n.tr("{0}，{1}", formatByteCount(artifact.size), status),
                        style = MaterialTheme.typography.bodySmall,
                        color = if (download?.status == "failed") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (isDownloading) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            }
        }
        if (onOpenInWorkspace != null) {
            NeumorphIconButton(
                onClick = onOpenInWorkspace,
                icon = OrbisSymbols.Folder,
                contentDescription = L10n.tr("在工作区查看所在目录"),
                compact = true,
            )
        }
    }
}

internal fun formatByteCount(bytes: Long): String = when {
    bytes >= 1024 * 1024 -> "%.1f MB".format(bytes / (1024.0 * 1024.0))
    bytes >= 1024 -> "%.1f KB".format(bytes / 1024.0)
    else -> "$bytes B"
}

@Composable
private fun CollapsedThinking(
    text: String,
    externalExpanded: Boolean? = null,
    onExternalToggle: (() -> Unit)? = null,
) {
    var localExpanded by rememberSaveable { mutableStateOf(false) }
    val expanded = externalExpanded ?: localExpanded
    CompactDisclosure(
        icon = OrbisSymbols.Psychology,
        title = L10n.tr("思考过程"),
        summary = text,
        collapsedSummary = "",
        expanded = expanded,
        onClick = { onExternalToggle?.invoke() ?: run { localExpanded = !localExpanded } },
        tint = MaterialTheme.colorScheme.secondary,
    )
}

@Composable
private fun CollapsedTool(
    toolName: String,
    arguments: String?,
    activity: ToolActivity?,
    result: ChatMessage?,
    live: Boolean = false,
    summary: ToolSummary? = null,
    canRead: Boolean = false,
    openDetail: (String) -> Unit = {},
) {
    if (summary != null) {
        ToolSummaryDisclosure(summary, canRead, openDetail)
        return
    }
    var expanded by rememberSaveable { mutableStateOf(false) }
    val resultText = result?.content.orEmpty().mapNotNull { it.text }.joinToString("\n").trim()
    val detail = resultText.ifBlank { activity?.detail }
    val failed = activity?.isError == true || result?.isError == true
    val status = when {
        failed -> L10n.tr("执行失败")
        live -> L10n.tr("参数接收中")
        else -> activity?.let { toolStateText(it.state) } ?: L10n.tr("已完成")
    }
    CompactDisclosure(
        icon = OrbisSymbols.Build,
        title = toolName,
        status = status,
        summary = listOfNotNull(arguments, detail).joinToString("\n"),
        collapsedSummary = detail?.let(::compactActivitySummary).orEmpty(),
        expanded = expanded,
        onClick = { expanded = !expanded },
        tint = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
    )
}

@Composable
private fun CompactDisclosure(
    icon: ImageVector,
    title: String,
    summary: String,
    expanded: Boolean,
    onClick: () -> Unit,
    tint: Color,
    collapsedSummary: String? = null,
    /** Short state shown beside the title on the same line (iOS: 「read  已完成」). */
    status: String? = null,
) {
    val preview = collapsedSummary ?: summary.lineSequence().firstOrNull().orEmpty()
    NeumorphSurface(
        onClick = onClick,
        style = NeumorphStyle.Pressed,
        shape = RemoteUi.ControlShape,
        shadowScale = 0.5f,
        modifier = Modifier.fillMaxWidth(),
        contentInset = 12.dp,
    ) {
        Row(Modifier.heightIn(min = 56.dp).padding(12.dp),
            verticalAlignment = if (expanded || preview.isNotBlank()) Alignment.Top else Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(17.dp))
            Column(Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(title, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    status?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1) }
                }
                if (preview.isNotBlank()) OrbisCollapse(expanded = !expanded) {
                    Text(preview, style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                OrbisCollapse(expanded = expanded) {
                    Text(summary, style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, fontFamily = FontFamily.Monospace)
                }
            }
            Icon(
                if (expanded) Icons.Rounded.ExpandLess else OrbisSymbols.KeyboardArrowDown,
                contentDescription = if (expanded) L10n.tr("收起") else L10n.tr("展开"),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun ToolCard(tool: ToolActivity) {
    // S6：工具输出 = 真凹陷（inset 面 + 内阴影），不用默认容器色（未归入蓝灰家族会发灰紫）。
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth(),
        shape = RemoteUi.ControlShape,
        style = NeumorphStyle.Pressed,
        contentPadding = 12.dp,
    ) {
        Column(Modifier) {
            Text(L10n.tr("{0}，{1}", tool.toolName, toolStateText(tool.state)), style = MaterialTheme.typography.titleSmall)
            tool.detail?.let { Text(it.take(2_000), fontFamily = FontFamily.Monospace) }
            if (tool.isError) Text(L10n.tr("工具执行失败"), color = MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
private fun PendingMessagesPanel(
    messages: List<QueuedMessage>,
    unconfirmed: Set<String>,
    canSend: Boolean,
    onCancel: (String) -> String?,
    allowCancel: Boolean = true,
) {
    if (messages.isEmpty()) return
    // S6：附属物用真凹陷面（inset 面 + 内阴影）；半透明叠加的色随底板漂移，和其他凹陷面对不上。
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
        shape = RemoteUi.ControlShape,
        style = NeumorphStyle.Pressed,
    ) {
        Column(Modifier.fillMaxWidth().padding(top = 8.dp)) {
            Text(
                L10n.tr("排队消息"),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp),
            )
            LazyColumn(
                modifier = Modifier.fillMaxWidth().heightIn(max = 168.dp),
                contentPadding = PaddingValues(bottom = 6.dp),
            ) {
                items(messages, key = { "queued:${it.queueId}" }) { message ->
                    // ADR-0049 §6.3：撤回结果不明时回到原位并标“撤回未确认”，核对前不能再撤回。
                    QueuedMessageRow(message, message.queueId in unconfirmed, canSend, allowCancel) { onCancel(message.queueId) }
                }
            }
        }
    }
}

@Composable
private fun QueuedMessageRow(message: QueuedMessage, unconfirmed: Boolean, canSend: Boolean, allowCancel: Boolean, onCancel: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(message.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
            Text(
                L10n.tr("{0}，{1}{2}", queuedMessageDeliveryText(message.delivery), queuedMessageStateText(message.state), message.error?.let { "：$it" }.orEmpty()),
                style = MaterialTheme.typography.bodySmall,
                color = if (message.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        // 只有还没送进上下文的消息能撤回；结果由队列事件回报（与 iOS 一致）。
        if (allowCancel && message.state == "accepted") {
            NeumorphTextButton(if (unconfirmed) L10n.tr("撤回未确认") else L10n.tr("撤回"), onClick = onCancel, icon = OrbisSymbols.Close,
                enabled = canSend && !unconfirmed)
        }
    }
}

/** How a message sent during a running turn is delivered; the same words on iOS. */
internal fun queuedMessageDeliveryText(delivery: String): String = when (delivery) {
    "steer" -> L10n.tr("插入当前任务")
    else -> L10n.tr("完成后发送")
}

private fun queuedMessageStateText(state: String): String = when (state) {
    "submitting" -> L10n.tr("提交中")
    "unconfirmed" -> L10n.tr("未确认")
    "accepted" -> L10n.tr("已排队")
    "delivered" -> L10n.tr("已送入上下文")
    "cancelled" -> L10n.tr("已取消")
    "rejected" -> L10n.tr("已拒绝")
    "not_cancelable" -> L10n.tr("不可取消")
    else -> state
}


/** Docked F4 connection banner: occupies its own top strip so TopAppBar and navigation controls stay reachable. */
@Composable
internal fun FeedbackBannerSlot(
    notice: AppFeedback?,
    visibleState: MutableTransitionState<Boolean>,
    onDismiss: () -> Unit,
    onAction: (FeedbackAction) -> Unit,
) {
    var last by remember { mutableStateOf(notice) }
    if (notice != null) last = notice
    AnimatedVisibility(
        visibleState = visibleState,
        enter = fadeIn(tween(InteractionMotion.duration(InteractionMotion.Panel))) +
            expandVertically(tween(InteractionMotion.duration(InteractionMotion.Panel)), expandFrom = Alignment.Top),
        exit = fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))) +
            shrinkVertically(tween(InteractionMotion.duration(InteractionMotion.Exit)), shrinkTowards = Alignment.Top),
        label = "connection-banner",
    ) {
        last?.let { shown ->
            Box(
                Modifier
                    .fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface)
                    .statusBarsPadding(),
            ) {
                FeedbackNoticeCard(shown, bottom = false, onDismiss = onDismiss, onAction = onAction)
            }
        }
    }
}

/** SC92: overlays retain the page geometry and never consume touches outside the Notice surface. */
@Composable
internal fun FeedbackOverlay(notice: AppFeedback?, bottom: Boolean, anchor: Float? = null, quiet: Boolean = false, onDismiss: (String) -> Unit, onAction: (FeedbackAction) -> Unit) {
    var rootBottom by remember { mutableFloatStateOf(0f) }
    var rootHeight by remember { mutableFloatStateOf(0f) }
    val density = LocalDensity.current
    val maxOffsetPx = (rootHeight - with(density) { 96.dp.toPx() }).coerceAtLeast(0f)
    val bottomPadding = if (bottom && anchor != null && rootBottom > 0f) {
        with(density) { (rootBottom - anchor).coerceIn(0f, maxOffsetPx).toDp() }
    } else 0.dp
    Box(
        Modifier
            .fillMaxSize()
            .onGloballyPositioned {
                val bounds = it.boundsInWindow()
                rootBottom = bounds.bottom
                rootHeight = bounds.height
            }
            .then(
                if (bottom) Modifier.padding(bottom = bottomPadding).then(if (anchor == null) Modifier.imePadding().navigationBarsPadding() else Modifier)
                else Modifier.statusBarsPadding()
            ),
        contentAlignment = if (bottom) Alignment.BottomCenter else Alignment.TopCenter,
    ) {
        androidx.compose.animation.AnimatedContent(targetState = notice, transitionSpec = {
            (fadeIn(tween(InteractionMotion.duration(InteractionMotion.Panel))) +
                androidx.compose.animation.slideInVertically(tween(InteractionMotion.duration(InteractionMotion.Panel))) {
                    if (quiet || !android.animation.ValueAnimator.areAnimatorsEnabled()) 0
                    else with(density) { (if (bottom) 6.dp else (-6).dp).roundToPx() }
                }).togetherWith(fadeOut(tween(InteractionMotion.duration(InteractionMotion.Exit))))
                .using(null)
        }, label = if (bottom) "short-feedback" else "connection-banner") { shown ->
            // An exiting toast cannot dismiss or invoke the action of its replacement.
            shown?.let { FeedbackNoticeCard(it, bottom = bottom, onDismiss = { onDismiss(it.id) },
                onAction = { action -> if (it.id == notice?.id) onAction(action) }) }
        }
    }
}

@Composable
private fun FeedbackNoticeCard(
    notice: AppFeedback,
    bottom: Boolean,
    onDismiss: () -> Unit,
    onAction: (FeedbackAction) -> Unit,
) {
    OrbisFrostedFloaterSurface(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag(if (bottom) "feedback-f3" else "feedback-f4")
            .semantics(mergeDescendants = true) { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite },
        shape = RemoteUi.ControlShape,
        shadowScale = 0.6f,
        contentPadding = 12.dp,
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(
                if (bottom) OrbisSymbols.Info else OrbisSymbols.Error,
                null,
                modifier = Modifier.size(20.dp),
                tint = if (bottom) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
            )
            Text(notice.message, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
            notice.action?.let { action ->
                NeumorphTextButton(feedbackActionText(action, notice.condition), { onAction(action); if (bottom) onDismiss() })
            }
            NeumorphIconButton(onClick = onDismiss, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭通知"), size = 28.dp)
        }
    }
}

@Composable
private fun WarningCard(text: String) = FeedbackCard(text, isError = true)

/**
 * Notices float over the top of the transcript (never pushing the reading position). Each one is a
 * single opaque banner that carries its own close action and, when unverified, the re-check action.
 */
@Composable
internal fun RuntimeNotifications(
    projection: NoticeProjection,
    expectedEpoch: String?,
    /** 只有 Codex（含桌面版）会上报通知来源；其他运行时没有「待核对」可言，不显示核对提示。 */
    supported: Boolean,
    onRecheck: (() -> Unit)?,
    onDismiss: (String) -> Unit,
) {
    if (projection.items.isEmpty() && (!supported || projection.complete)) return
    val unverified = supported && (projection.verification == "unknown" || projection.hostEpoch != expectedEpoch)
    Column(Modifier.fillMaxWidth().heightIn(max = 200.dp)
        .verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (projection.items.isEmpty()) NoticeBanner(L10n.tr("通知状态待核对"), recheck = unverified, onRecheck = onRecheck, onClose = null)
        projection.items.forEachIndexed { index, notice ->
            NoticeBanner(notice.displayMessage, severity = notice.displaySeverity,
                recheck = index == 0 && (unverified || (supported && notice.verification == "unknown")), onRecheck = onRecheck,
                onClose = { onDismiss(notice.notificationId) })
        }
    }
}

@Composable
private fun NoticeBanner(
    text: String,
    severity: String = "info",
    recheck: Boolean,
    onRecheck: (() -> Unit)?,
    onClose: (() -> Unit)?,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    showRecheckHint: Boolean = true,
) {
    val bannerEngraving = if (severity == "info") CardEngraving.Idle else CardEngraving.Waiting
    NeumorphSurface(
        modifier.fillMaxWidth(),
        shape = RemoteUi.ControlShape,
        shadowScale = 0.6f,
        contentInset = 12.dp,
        onClick = onClick,
    ) {
        val (symbol, tint) = when (severity) {
            "error" -> OrbisSymbols.Error to MaterialTheme.colorScheme.error
            "warning" -> OrbisSymbols.Warning to LocalOrbisPalette.current.warning
            else -> OrbisSymbols.Info to MaterialTheme.colorScheme.onSurfaceVariant
        }
        Row(
            modifier = Modifier.fillMaxWidth().cloudEngraving(bannerEngraving).padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(symbol, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp).padding(top = 1.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text, style = MaterialTheme.typography.bodyMedium,
                    color = if (severity == "info") MaterialTheme.colorScheme.onSurface else tint)
                if (recheck && showRecheckHint && text != L10n.tr("通知状态待核对")) {
                    Text(L10n.tr("通知状态待核对"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (recheck && onRecheck != null) {
                    var glyphActivation by remember { mutableStateOf(0) }
                    Row(Modifier.clip(CircleShape).clickable { glyphActivation++; onRecheck() }.padding(vertical = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Icon(OrbisSymbols.Refresh, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(14.dp).actionGlyphMotion(glyphActivation))
                        Text(L10n.tr("重新核对"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                    }
                }
            }
            onClose?.let { NeumorphIconButton(onClick = it, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭通知"), size = 28.dp) }
        }
    }
}

@Composable
private fun NoticeCard(text: String) = FeedbackCard(text, isError = false)

@Composable
private fun FeedbackCard(text: String, isError: Boolean) {
    NeumorphSurface(Modifier.fillMaxWidth(), style = NeumorphStyle.Pressed, shadowScale = 0.5f, contentPadding = 14.dp) {
        Row(Modifier, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(if (isError) OrbisSymbols.Error else OrbisSymbols.Info, contentDescription = null,
                tint = if (isError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
            Text(text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun InteractionPanel(
    request: PendingInteraction,
    submitting: Boolean,
    respondConfirm: (Boolean) -> Unit,
    respondValue: (String) -> Unit,
    respondValues: (List<String>) -> Unit,
    modifier: Modifier = Modifier.fillMaxWidth().height(360.dp),
    connected: Boolean = true,
    error: String? = null,
    draftState: InteractionDraft? = null,
    onCancel: (() -> Unit)? = null,
    /** Inline above the composer: the card wraps its content instead of filling a sheet. */
    compact: Boolean = false,
    availabilityHint: String? = null,
) {
    if (!isMobileSupportedInteractionKind(request.kind)) {
        NeumorphSurface(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).testTag("interaction-unsupported"),
            shape = RemoteUi.CardShape, contentPadding = 12.dp) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(request.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(L10n.tr("当前版本不支持此交互"), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
            }
        }
        return
    }
    val localDraft = remember(request.requestId) { InteractionDraft(InteractionDraftValue(input = request.initialValue.orEmpty())) }
    val form = draftState ?: localDraft
    val input = form.value.input
    val selected = form.value.values
    var nowMs by remember(request.requestId) { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(request.requestId, request.expiresAt) {
        if (interactionHasDeadline(request)) {
            while (!isInteractionExpired(request, nowMs)) {
                delay(1_000)
                nowMs = System.currentTimeMillis()
            }
        }
    }
    val expired = isInteractionExpired(request, nowMs)
    val responseEnabled = connected && !expired && !submitting && !request.submitted
    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
    var fullPreview by remember(request.requestId) { mutableStateOf(false) }
    var summaryOverflows by remember(request.requestId) { mutableStateOf(false) }
    var linkError by remember(request.requestId, request.externalUrl) { mutableStateOf<String?>(null) }

    Column(
        modifier = modifier.fillMaxWidth().padding(horizontal = if (compact) 16.dp else 12.dp, vertical = 8.dp),
    ) {
        NeumorphSurface(modifier = if (compact) Modifier.fillMaxWidth() else Modifier.fillMaxSize(), shape = RemoteUi.CardShape, contentInset = 12.dp) {
            Column(Modifier.fillMaxWidth().then(if (compact) Modifier.cloudEngraving(CardEngraving.Approval) else Modifier.fillMaxHeight()).padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                // 状态固定在标题行右侧：提交中、已提交、过期只替换这个位置的文字，按钮不移动（与 iOS 一致）。
                Row(Modifier.fillMaxWidth().heightIn(min = 32.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(OrbisSymbols.Info, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
                    Text(request.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f), maxLines = 2,
                        overflow = TextOverflow.Ellipsis)
                    Text(
                        when {
                            expired -> L10n.tr("已过期")
                            request.submitted -> L10n.tr("已提交")
                            submitting -> L10n.tr("正在发送…")
                            else -> L10n.tr("待确认")
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (expired) LocalOrbisPalette.current.warning else MaterialTheme.colorScheme.primary,
                        maxLines = 1,
                    )
                }
                Column(
                    Modifier
                        .then(if (compact) Modifier.heightIn(max = 240.dp) else Modifier.weight(1f))
                        .fillMaxWidth()
                        .heightIn(min = 0.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(4.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    request.toolName?.let { tool ->
                        Text(tool, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    // 先说明为什么，再给出要执行的内容（与 iOS 一致）。
                    request.description?.let { SelectionContainer { Text(it) } }
                    request.argumentSummary?.let { summary ->
                        NeumorphSurface(style = NeumorphStyle.Pressed, shape = RemoteUi.ControlShape) {
                            SelectionContainer {
                                Text(summary, modifier = Modifier.fillMaxWidth().padding(10.dp), fontFamily = FontFamily.Monospace,
                                    maxLines = if (fullPreview) Int.MAX_VALUE else 8, overflow = TextOverflow.Ellipsis,
                                    onTextLayout = { if (!fullPreview) summaryOverflows = it.hasVisualOverflow })
                            }
                        }
                        // 只有内容真的被截断时才需要展开 / 复制整段；短命令可直接长按选择。
                        if (summaryOverflows || fullPreview) FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NeumorphTextButton(if (fullPreview) L10n.tr("收起内容") else L10n.tr("展开完整内容"), onClick = { fullPreview = !fullPreview })
                            CopyTextButton(L10n.tr("复制内容"), identity = request.requestId) { summary }
                        }
                    }
                    request.externalUrl?.let { url ->
                        Text(url, style = MaterialTheme.typography.bodySmall)
                        NeumorphTextButton(L10n.tr("打开网页"), enabled = responseEnabled, onClick = {
                            linkError = null
                            runCatching { uriHandler.openUri(url) }.onFailure { linkError = L10n.tr("无法打开链接，请重试") }
                        })
                        linkError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    }
                    if (interactionHasDeadline(request) && !expired) {
                        Text(L10n.tr("剩余 {0} 秒", interactionRemainingSeconds(request, nowMs)), color = MaterialTheme.colorScheme.secondary, style = MaterialTheme.typography.labelMedium)
                    }
                    when (request.kind) {
                        "select" -> request.options.forEach { option ->
                            NeumorphSurface(
                                onClick = { respondValue(option.value) },
                                enabled = responseEnabled,
                                shape = RemoteUi.ControlShape,
                                shadowScale = 0.5f,
                                modifier = Modifier.fillMaxWidth(),
                                contentInset = 12.dp,
                            ) {
                                Column(Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget).padding(12.dp)) {
                                    Text(if (request.extensionId == "claude-code") L10n.hostText(option.label) else option.label)
                                    option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                                }
                            }
                        }
                        "input" -> OutlinedTextField(
                            value = input,
                            onValueChange = { form.value = form.value.copy(input = it) },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text(request.placeholder ?: L10n.tr("输入内容")) },
                            supportingText = { interactionInputConstraintText(request)?.let { Text(it) } },
                            enabled = responseEnabled,
                            visualTransformation = if (request.secret) PasswordVisualTransformation() else VisualTransformation.None,
                            keyboardOptions = if (request.secret) KeyboardOptions(keyboardType = KeyboardType.Password) else KeyboardOptions.Default,
                        )
                        "multi-select" -> {
                            request.options.forEach { option ->
                                val checked = option.value in selected
                                val interaction = remember(option.value) { MutableInteractionSource() }
                                NeumorphSurface(
                                    modifier = Modifier.fillMaxWidth().toggleable(
                                        value = checked, enabled = responseEnabled, role = Role.Checkbox,
                                        interactionSource = interaction, indication = null,
                                    ) { checked -> form.value = form.value.copy(values = if (checked) selected + option.value else selected - option.value) },
                                    interactionSource = interaction,
                                    shape = RemoteUi.ControlShape,
                                    style = if (checked) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.45f,
                                    contentInset = 8.dp,
                                ) {
                                    Row(Modifier.padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        NeumorphCheckbox(checked = checked, onCheckedChange = null, enabled = responseEnabled)
                                        Column(Modifier.weight(1f).padding(start = 8.dp)) {
                                            Text(option.label)
                                            option.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                                        }
                                    }
                                }
                            }
                            interactionMultiSelectConstraintText(request)?.let {
                                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
                if (!expired && !request.submitted && !submitting) {
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("interaction-response-error")) }
                    if (!connected) Text(availabilityHint ?: L10n.tr("连接后可提交"), color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelSmall)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (onCancel != null && request.kind != "confirm") {
                        NeumorphTextButton(L10n.tr("取消请求"), enabled = responseEnabled, onClick = onCancel)
                    }
                    if (request.kind == "confirm") {
                        NeumorphTextButton(
                            text = if (request.extensionId == "opencode.permission") L10n.tr("拒绝") else request.cancelLabel ?: L10n.tr("拒绝"),
                            danger = true,
                            enabled = responseEnabled,
                            modifier = Modifier.weight(1f),
                            onClick = { respondConfirm(false) },
                        )
                    }
                    when (request.kind) {
                        "confirm" -> NeumorphTextButton(
                            text = if (request.extensionId == "opencode.permission") L10n.tr("允许一次") else request.confirmLabel ?: L10n.tr("允许"),
                            modifier = Modifier.weight(1f),
                            filled = true,
                            enabled = responseEnabled,
                            onClick = { respondConfirm(true) },
                        )
                        "input" -> NeumorphTextButton(
                            text = L10n.tr("提交"),
                            modifier = Modifier.weight(1f),
                            filled = true,
                            enabled = responseEnabled && isInteractionInputValid(input, request),
                            onClick = { respondValue(input) },
                        )
                        "multi-select" -> NeumorphTextButton(
                            text = L10n.tr("提交"),
                            modifier = Modifier.weight(1f),
                            filled = true,
                            enabled = responseEnabled && isInteractionMultiSelectValid(selected.size, request),
                            onClick = { respondValues(selected.toList()) },
                        )
                    }
                }
            }
        }
    }
}


private fun toolStateText(state: String): String = when (state) {
    "started" -> L10n.tr("已开始")
    "updated" -> L10n.tr("执行中")
    "finished" -> L10n.tr("已完成")
    else -> L10n.tr("状态未知")
}

/**
 * composer 上方的附件条：名字 + 进度 + 可单个删除。
 *
 * 只预览本条草稿中已检查的本机文件，上传与移除独立于预览。
 */
@Composable
internal fun AttachmentChips(uploads: List<UploadTask>, owner: ChatPresentationIdentity,
                             onPreview: (String) -> Unit, onRemove: (String) -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = RemoteUi.PagePadding, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (upload in uploads) {
            val failed = upload.status == "failed"
            val preview = upload.previewFormat(owner)
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RemoteUi.ControlShape)
                    .background(rememberNeumorphColors().insetBase)
                    .neumorphInsetOverlay(RemoteUi.ControlShape)
                    .then(if (preview == null) Modifier else Modifier
                        .testTag("attachment-preview-${upload.taskId}")
                        .clickable(onClickLabel = L10n.tr("预览")) { onPreview(upload.taskId) })
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                key(upload.taskId) { AttachmentThumbnail(upload) }
                Column(Modifier.weight(1f)) {
                    FileNameText(upload.displayName, style = MaterialTheme.typography.labelMedium)
                    Text(
                        uploadProgressText(upload),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                NeumorphIconButton(
                    onClick = { onRemove(upload.taskId) },
                    icon = OrbisSymbols.Close,
                    contentDescription = L10n.tr("移除附件"),
                    size = 40.dp,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** 附件的进度文案。失败时优先说原因，因为那是用户唯一能采取行动的信息。 */
internal fun uploadProgressText(upload: UploadTask): String {
    val total = upload.size
    val percent = if (total <= 0) 0 else ((upload.durableBytes * 100) / total).toInt().coerceIn(0, 100)
    return when (upload.status) {
        "completed" -> L10n.tr("已发送到电脑")
        "failed" -> upload.error ?: L10n.tr("发送失败")
        "paused" -> L10n.tr("已暂停，可重新发送（{0}%）", percent)
        else -> L10n.tr("发送中 {0}%", percent)
    }
}

/** 从一条完整 Entry 里取出可读正文（ADR-0038 §8 的查看入口用）。 */
private fun fullEntryText(entry: SessionGraphEntry): String {
    val message = entry.data["message"] ?: return entry.data.toString()
    val content = message.jsonObject["content"]
    if (content == null || content !is JsonArray) return message.toString()
    return content.jsonArray.joinToString("\n") { block ->
        val obj = block.jsonObject
        when (obj["type"]?.jsonPrimitive?.contentOrNull) {
            "text", "thinking" -> copyableMessageText(obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty())
            "render" -> obj["text"]?.jsonPrimitive?.contentOrNull?.let { L10n.tr(it) } ?: L10n.tr("内容暂不可显示")
            "tool_call" -> "[工具] " + (obj["toolName"]?.jsonPrimitive?.contentOrNull ?: "") + " " + (obj["arguments"]?.toString() ?: "")
            else -> block.toString()
        }
    }
}

/** ADR-0049 §6.8：启动失败或未确认时在聊天页原位说明，提供“重试”“返回”，草稿保留。 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LaunchNotice(launch: LaunchState, onRetry: () -> Unit, onBack: () -> Unit,
    onAbandon: (() -> Unit)? = null, rejected: Boolean = false) {
    var confirmAbandon by remember(launch.requestId) { mutableStateOf(false) }
    if (confirmAbandon) AlertDialog(onDismissRequest = { confirmAbandon = false },
        title = { Text(L10n.tr("结束本次等待？")) },
        text = { Text(L10n.tr("电脑上的会话可能仍在启动。结束等待后首句会保留为草稿；再次创建可能打开另一个会话。")) },
        confirmButton = { TextButton(enabled = !launch.endingWait, onClick = { confirmAbandon = false; onAbandon?.invoke() }) { Text(L10n.tr("结束等待")) } },
        dismissButton = { TextButton(onClick = { confirmAbandon = false }) { Text(L10n.tr("取消")) } })
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).testTag("launch-notice"),
        shape = RemoteUi.ControlShape, style = NeumorphStyle.Pressed,
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val unconfirmed = launch.unconfirmed && !rejected
            val title = L10n.tr(if (unconfirmed) "启动未确认" else "启动失败")
            val inlineDetail = openClawInlineLaunchDetail(launch.agentKind, launch.failure, unconfirmed)
            if (inlineDetail == null) {
                StatusWithInfo(title, launch.failure ?: L10n.tr("启动未确认：电脑端尚未报告会话上线，请稍后在会话列表中查看。"), error = !unconfirmed)
            } else {
                Text(title, style = MaterialTheme.typography.labelMedium,
                    color = if (unconfirmed) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error)
                Text(inlineDetail, Modifier.fillMaxWidth().testTag("launch-openclaw-detail")
                    .semantics { liveRegion = androidx.compose.ui.semantics.LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (rejected && onAbandon != null) {
                    NeumorphTextButton(L10n.tr("返回新建"), onClick = onAbandon, enabled = !launch.endingWait, modifier = Modifier.testTag("launch-abandon"))
                } else {
                    NeumorphTextButton(if (onAbandon == null) L10n.tr("重试") else L10n.tr("核对原启动"),
                        onClick = onRetry, enabled = !launch.endingWait, icon = OrbisSymbols.Refresh, modifier = Modifier.testTag("launch-retry"))
                    if (onAbandon != null) NeumorphTextButton(L10n.tr("结束等待"), onClick = { confirmAbandon = true },
                        enabled = !launch.endingWait, modifier = Modifier.testTag("launch-abandon"))
                }
                NeumorphTextButton(L10n.tr("返回"), onClick = onBack, modifier = Modifier.testTag("launch-back"))
            }
        }
    }
}

@Composable
internal fun InlineFeedbackError(
    message: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Row(
        modifier.fillMaxWidth().padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(OrbisSymbols.Error, null, Modifier.size(18.dp), tint = MaterialTheme.colorScheme.error)
        Text(message, Modifier.weight(1f), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        if (actionLabel != null && onAction != null) {
            NeumorphTextButton(actionLabel, onClick = onAction, dismissOnClick = false)
        }
    }
}

internal class FeedbackGeometry {
    var composerTop by mutableStateOf<Float?>(null)
    var chatOverlayTop by mutableStateOf<Float?>(null)
    var tabsTop by mutableStateOf<Float?>(null)
    var historyPreviewTop by mutableStateOf<Float?>(null)
    var chatNestedPage by mutableStateOf<String?>(null)
}
internal val LocalFeedbackGeometry = staticCompositionLocalOf { FeedbackGeometry() }
