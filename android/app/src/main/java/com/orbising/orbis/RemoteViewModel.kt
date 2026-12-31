package com.orbising.orbis

import android.app.Application
import android.net.Uri
import android.os.Build
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.util.UUID

/**
 * 状态页只读的配对现场（spec §5）。这些值来自凭据与 E2E 身份库，只在配对/解配时变化，
 * 按需读取即可，不进入 RemoteState 的实时事件流。pskRoot 只暴露「存在与否」，不显示内容。
 */
data class PairingStatus(
    val relayUrl: String?,
    val deviceId: String?,
    val hostId: String?,
    val hostPublicKeyFingerprint: String?,
    val pskRootPresent: Boolean,
)

/** One paired computer and the last state its connection published. */
data class HostSnapshot(
    val pairing: HostPairing,
    val state: RemoteState,
    val hasPendingInteraction: Boolean = state.hasAnyPendingInteraction(),
) {
    val hostId: String get() = pairing.hostId
    val name: String
        get() = sequenceOf(pairing.hostName, state.hostName)
            .mapNotNull { it?.trim()?.takeIf(String::isNotEmpty) }
            .firstOrNull()
            ?: L10n.tr("已配对电脑")
}

internal interface SharedWorkspaceTestHarness {
    fun onRefreshRoots() {}
    fun onListDirectory(path: String) {}
    fun onListDirectory(path: String, query: String) { onListDirectory(path) }
    fun onListDirectory(path: String, query: String, offset: Int) { onListDirectory(path, query) }
    fun onLoadMore() {}
    fun onSetSort(sort: String) {}
    fun onLocate(path: String, cwd: String?, openPreviewIfFile: Boolean): Boolean = false
    fun onScanDependencies(path: String) {}
    fun onFetchResource(
        path: String,
        maxBytes: Int,
        thumbnailMaxPx: Int?,
        onResult: (SharedWorkspaceResourceFetchResult) -> Unit,
    ) {
        onResult(SharedWorkspaceResourceFetchResult.Error(null))
    }
    fun onClearLocateNotice() {}
    fun onReadFile(path: String) {}
    fun onRequestThumbnail(entry: SharedWorkspaceEntryUi) {}
    fun onWriteFile(directoryPath: String, fileName: String, bytes: ByteArray) {}
    fun onRenameEntry(path: String, newName: String) {}
    fun onClearHighlight() {}
    fun onClearPreview() {}
    fun onDownloadFile(path: String): Boolean = false
    fun onSendMessage(text: String): String? = null
}

/**
 * The multi-Host hub.
 *
 * One [HostConnection] per paired computer, each with its own Relay socket, E2E session and
 * `RemoteState`. `state` is whatever the selected Host last published, so every single-Host screen
 * keeps working unchanged; [hosts] carries the rest for the drawer, the switcher and merged views.
 *
 * Host identity is the pairing's `hostId`. Re-pairing the same computer replaces that record in
 * [HostPairingStore] — two records with one `hostId` would open two sockets to the same Host.
 */
class RemoteViewModel(application: Application) : AndroidViewModel(application) {
    private val pairings = HostPairingStore(application)
    private val legacyCredentials = CredentialStore(application)
    private val legacyIdentity = E2eIdentityStore(application)
    private val stores = HostStores(application)

    private val lock = Any()
    private val connections = LinkedHashMap<String, HostConnection>()
    private val observationJobs = mutableMapOf<String, Job>()
    private val activeHostId = MutableStateFlow<String?>(null)
    private val pairingOrder = MutableStateFlow<List<HostPairing>>(emptyList())
    private val hostStates = MutableStateFlow<Map<String, RemoteState>>(emptyMap())
    private val pairingErrors = MutableStateFlow<String?>(null)
    private val pairingProgress = MutableStateFlow(false)
    private var feedbackForeground = false
    // StateFlow conflation compares immutable snapshots. Streamed history can make those
    // comparisons expensive, so both aggregation and publication belong to Default.
    private val publicationScope = CoroutineScope(viewModelScope.coroutineContext + Dispatchers.Default)

    private fun RemoteState.withoutShareTransfers(): RemoteState = if (downloads.values.any { it.isWorkspaceShare }) {
        copy(downloads = downloads.filterValues { !it.isWorkspaceShare },
            pendingDownloads = pendingDownloads.filterKeys { !it.isWorkspaceShareCommand() },
            pendingCommands = pendingCommands.filterKeys { !it.isWorkspaceShareCommand() })
    } else this

    /** What the selected Host last published. */
    val state: StateFlow<RemoteState> = combine(hostStates, activeHostId) { states, active ->
        (states[active] ?: RemoteState()).also { selected ->
            AgentCatalog.updateCustomAgents(selected.customAgents)
        }
    }.stateIn(publicationScope, SharingStarted.Eagerly, RemoteState())

    /** Every paired computer with its live state, in pairing order. */
    val hosts: StateFlow<List<HostSnapshot>> = combine(pairingOrder, hostStates) { order, states ->
        order.mapNotNull { pairing -> states[pairing.hostId]?.let { HostSnapshot(pairing, it) } }
    }.stateIn(publicationScope, SharingStarted.Eagerly, emptyList())

    private val homeUiWorker = HomeUiWorker()
    /** Only catalog/card/menu facts reach the retained home page; transcripts stay in state. */
    internal val homeUi: StateFlow<HomeUiSnapshot> = combine(hostStates, pairingOrder, activeHostId) { states, order, selected ->
            val all = order.mapNotNull { pairing -> states[pairing.hostId]?.let { HostSnapshot(pairing, it) } }
            (states[selected] ?: RemoteState()) to all
        }.combine(androidx.compose.runtime.snapshotFlow { AppLocalization.language }) { input, language ->
            Triple(input.first, input.second, language)
        }.conflate().map { (selected, all, language) -> homeUiWorker.resolve(selected, all, language) }
        .stateIn(publicationScope, SharingStarted.Eagerly, HomeUiSnapshot())

    /** Add-a-computer failures; the pairing screen shows these instead of the session error. */
    val pairingError: StateFlow<String?> = pairingErrors
    val pairingInProgress: StateFlow<Boolean> = pairingProgress

    init {
        migrateLegacyPairing()
        val stored = pairings.hosts()
        // Preserve single-Host migration before any connection's IO hydration reads the stores.
        stores.legacyHostId = stored.singleOrNull()?.hostId
        stored.forEach { install(it, makeActive = false) }
        setActiveHost(pairings.activeHostId() ?: stored.firstOrNull()?.hostId)
    }

    // ── Host lifecycle ──────────────────────────────────────────────────────

    private fun migrateLegacyPairing() {
        if (pairings.hosts().isNotEmpty()) return
        val identity = legacyIdentity.loadPairedHost() ?: return
        val credential = legacyCredentials.load() ?: return
        pairings.add(
            HostPairing(
                hostId = identity.hostId,
                hostName = identity.hostName,
                hostPub = identity.hostPub,
                pskRoot = identity.pskRoot,
                lanEndpoints = identity.lanEndpoints,
                relayUrl = credential.relayUrl,
                deviceId = credential.deviceId,
                credential = credential.credential,
            ),
        )
    }

    private fun install(pairing: HostPairing, makeActive: Boolean) {
        pairings.add(pairing)
        val existing = synchronized(lock) { connections.remove(pairing.hostId) }
        existing?.shutdown()
        observationJobs.remove(pairing.hostId)?.cancel()
        val connection = HostConnection(
            application = getApplication(),
            scope = viewModelScope,
            initial = pairing,
            stores = stores,
            deviceKeyPair = { legacyIdentity.loadOrCreateDeviceKeyPair() },
            onPairingUpdated = { updated ->
                pairings.add(updated)
                pairingOrder.update { order ->
                    order.map { if (it.hostId == updated.hostId) updated else it }
                }
            },
        )
        connection.setAppForeground(feedbackForeground)
        synchronized(lock) { connections[pairing.hostId] = connection }
        hostStates.update { it + (pairing.hostId to connection.state.value.withoutShareTransfers()) }
        pairingOrder.value = pairings.hosts()
        observationJobs[pairing.hostId] = viewModelScope.launch(Dispatchers.Default) {
            connection.state.collect { latest ->
                hostStates.update { current ->
                    // A cancelled collector may already be publishing on Default. Recheck
                    // on each CAS attempt so removal/re-pairing cannot resurrect its state.
                    if (synchronized(lock) { connections[pairing.hostId] === connection })
                        current + (pairing.hostId to latest.withoutShareTransfers()) else current
                }
            }
        }
        if (makeActive) setActiveHost(pairing.hostId)
    }

    /** Selects the Host the interactive screens operate on. */
    fun selectHost(hostId: String) {
        setActiveHost(hostId)
    }

    fun setAgentEnabled(hostId: String?, kind: String, enabled: Boolean, review: AgentDialReview? = null, expectedRevision: Long? = null) {
        active()?.takeIf { it.hostId == hostId }?.setAgentEnabled(kind, enabled, review, expectedRevision)
    }
    fun dismissAgentDialReview(hostId: String?, review: AgentDialReview) {
        active()?.takeIf { it.hostId == hostId }?.dismissAgentDialReview(review)
    }
    fun refreshAgentEnablement(hostId: String?) { active()?.takeIf { it.hostId == hostId }?.refreshAgentEnablement() }
    fun refreshAgentExtensions(hostId: String?) { active()?.takeIf { it.hostId == hostId }?.refreshAgentExtensions() }
    fun toggleExtensionMcp(hostId: String?, serverId: String, target: String, enabled: Boolean) {
        active()?.takeIf { it.hostId == hostId }?.toggleExtensionMcp(serverId, target, enabled)
    }
    fun toggleExtensionSkill(hostId: String?, skillId: String, target: String, enabled: Boolean) {
        active()?.takeIf { it.hostId == hostId }?.toggleExtensionSkill(skillId, target, enabled)
    }
    fun resyncAgentExtensions(hostId: String?, target: String? = null) {
        active()?.takeIf { it.hostId == hostId }?.resyncAgentExtensions(target)
    }

    fun hasActiveRelayPairing(): Boolean = pairingOrder.value.any { it.hostId == activeHostId.value }

    suspend fun relayTelemetryConsent(): Boolean? {
        val pairing = pairingOrder.value.firstOrNull { it.hostId == activeHostId.value } ?: return null
        return RelayClient().telemetryConsent(pairing.credential())
    }

    suspend fun setRelayTelemetryConsent(enabled: Boolean): Boolean? {
        val pairing = pairingOrder.value.firstOrNull { it.hostId == activeHostId.value } ?: return null
        return RelayClient().setTelemetryConsent(pairing.credential(), enabled)
    }

    private fun setActiveHost(hostId: String?) {
        if (active()?.hostId != hostId) active()?.cancelQueuedAgentDial()
        active()?.closeToolDetail()
        active()?.closeChangeViewer()
        val resolved = synchronized(lock) { hostId?.takeIf { connections.containsKey(it) } }
            ?: pairingOrder.value.firstOrNull()?.hostId
        if (activeHostId.value != resolved) {
            active()?.browserPreview?.close()
            active()?.remoteDesktop?.stopSession(sendStop = true, preservePreferences = true)
            active()?.dismissBrowse(forDownload = true)
            active()?.clearFeedbackScope()
            active()?.setFeedbackVisible(false, appForeground = feedbackForeground)
        }
        activeHostId.value = resolved
        active()?.setFeedbackVisible(feedbackForeground, appForeground = feedbackForeground)
        pairings.setActiveHostId(resolved)
    }

    private fun active(): HostConnection? {
        val id = activeHostId.value ?: return null
        return synchronized(lock) { connections[id] }
    }

    /** Removes a pairing, its live connection and everything cached under it. */
    fun unpair(hostId: String? = activeHostId.value) {
        val id = hostId ?: return
        val connection = synchronized(lock) { connections.remove(id) }
        observationJobs.remove(id)?.cancel()
        if (connection != null) {
            connection.remoteDesktop.purgeHostIconCache()
            connection.shutdown()
        } else {
            StageHostIconDiskStore.purgeAppHost(getApplication(), id)
        }
        val pairing = pairingOrder.value.firstOrNull { it.hostId == id }
        pairings.remove(id)
        hostStates.update { it - id }
        pairingOrder.value = pairings.hosts()
        stores.lastSession.clear(id)
        StageDockStore.reset(getApplication(), id)
        pairing?.let { removed ->
            val credential = removed.credential()
            viewModelScope.launch(Dispatchers.IO) {
                stores.downloadBrowserPaths.clear(id)
                val downloadIds = stores.downloads.load().filter { it.hostId == id }.map(ArtifactDownload::taskId).toSet()
                val uploadIds = stores.uploads.load().filter { it.hostId == id }.map(UploadTask::taskId).toSet()
                if (downloadIds.isNotEmpty()) stores.downloads.delete(downloadIds)
                if (uploadIds.isNotEmpty()) stores.uploads.delete(uploadIds)
                stores.draft.clear(credential)
                runCatching { SessionCatalogStore(getApplication(), id).clear() }
                runCatching { stores.sessionGraph.clearDevice(credential) }
                runCatching { RelayClient().revoke(credential) }
            }
        }
        setActiveHost(activeHostId.value)
    }

    // ── Pairing a new computer ──────────────────────────────────────────────

    fun clearPairingError() {
        pairingErrors.value = null
    }

    /**
     * Pairs one more computer. Uses a dedicated Relay socket so an add-host attempt can never
     * disconnect the computers that are already online.
     */
    fun pair(relayUrl: String, code: String, qrRaw: String? = null, onSuccess: (() -> Unit)? = null) {
        if (pairingProgress.value) return
        pairingErrors.value = null
        pairingProgress.value = true
        viewModelScope.launch {
            try {
                val qr = qrRaw?.let(::parsePairingQrV2)
                if (qr == null) {
                    pairingErrors.value = L10n.tr("二维码缺少端到端加密材料或格式无效：请在电脑上重新执行 orbis pair，扫描新二维码")
                    return@launch
                }
                if (qr.exp * 1000 < System.currentTimeMillis()) {
                    pairingErrors.value = L10n.tr("配对二维码已过期，请在电脑上重新生成（配对窗口只有几分钟）")
                    return@launch
                }
                val relay = RelayClient()
                val paired = runCatching { relay.pair(relayUrl.trim(), code, Build.MODEL) }.getOrElse { error ->
                    pairingErrors.value = localizedError(error, L10n.tr("配对失败，请检查中继服务器地址、配对码和网络连接"))
                    return@launch
                }
                val keyPair = legacyIdentity.loadOrCreateDeviceKeyPair()
                val session = runCatching {
                    DevicePairingSession.create(
                        hostPublicRaw = Crypto.fromBase64UrlFixed(qr.hostPub, Crypto.X25519_KEY_BYTES, "hostPub"),
                        psk = Crypto.fromBase64UrlFixed(qr.psk, Crypto.SYMMETRIC_KEY_BYTES, "psk"),
                        deviceId = paired.deviceId,
                        deviceKeyPair = keyPair,
                    )
                }.getOrElse { error ->
                    pairingErrors.value = localizedError(error, L10n.tr("配对材料无效，请重新扫码"))
                    return@launch
                }
                val accepted = CompletableDeferred<Unit>()
                relay.connect(
                    device = paired,
                    onMessage = { _, _ -> },
                    onOpen = {},
                    onClosed = { accepted.completeExceptionally(IllegalStateException(L10n.tr("配对连接已断开"))) },
                    e2eOptions = E2eConnectOptions(
                        hostId = qr.hostId,
                        deviceId = paired.deviceId,
                        deviceKeyPair = keyPair,
                        pairingSession = session,
                        onPairAccepted = { accepted.complete(Unit) },
                    ),
                )
                val outcome = runCatching { withTimeout(10_000) { accepted.await() } }
                relay.disconnect()
                outcome.onSuccess {
                    install(
                        HostPairing(
                            hostId = qr.hostId,
                            hostName = qr.hostName,
                            hostPub = qr.hostPub,
                            pskRoot = Crypto.toBase64Url(session.pskRoot),
                            lanEndpoints = qr.lan,
                            relayUrl = paired.relayUrl,
                            deviceId = paired.deviceId,
                            credential = paired.credential,
                        ),
                        makeActive = true,
                    )
                    onSuccess?.invoke()
                }.onFailure {
                    pairingErrors.value = L10n.tr("配对没有完成：电脑没有回确认（配对窗口可能已关闭或过期）。") +
                        L10n.tr("请确认电脑上的配对窗口还开着，再扫一次二维码")
                }
            } finally {
                pairingProgress.value = false
            }
        }
    }

    // ── Selected-Host facade ────────────────────────────────────────────────
    // Every session, download and interaction command addresses exactly one paired computer; the
    // user selects which one with the Host switcher.

    fun refreshSessions() = active()?.refreshSessions()
    fun refreshHome() = active()?.refreshHome()

    fun refreshDiagnostics(cursor: String? = null) = active()?.refreshDiagnostics(cursor)
    fun refreshHostResources() = active()?.refreshHostResources()
    internal fun remoteDesktopFor(hostId: String? = null): RemoteDesktopController? =
        (hostId?.let(::connectionFor) ?: active())?.remoteDesktop
    fun refreshHostBot() = active()?.refreshHostBot()
    fun addBotFolder(save: BotFolderSave): Boolean = active()?.takeIf { it.hostId == save.target.hostId }?.addBotFolder(save) == true
    fun selectHostBot(botId: String) = active()?.selectHostBot(botId)
    fun createHostBot(name: String? = null, templateId: String? = null, soul: String? = null, avatarColor: String? = null, avatarId: String? = null, projectDirs: List<String>? = null, engineKind: String? = null) = active()?.createHostBot(name, templateId, soul, avatarColor, avatarId, projectDirs, engineKind)
    fun deleteHostBot(botId: String) = active()?.deleteHostBot(botId)
    fun openHostBot(prompt: String? = null) = active()?.openHostBot(prompt)
    fun configureHostBot(rev: Int, soul: String? = null, mem: String? = null, allowApprovalDelegation: Boolean? = null, autoTidyUp: Boolean? = null, lookAroundEnabled: Boolean? = null, lookAroundIntervalMinutes: Int? = null, modelId: String? = null, thinkingLevel: String? = null, avatarId: String? = null, projectDirs: List<String>? = null, codexWorkerPermissions: Map<String, String>? = null, decisionMode: String? = null, memoryTopics: List<HostBotMemoryTopicPatch>? = null, engineKind: String? = null, dispatchPool: BotDispatchPoolConfigUi? = null) = active()?.configureHostBot(rev, soul, mem, allowApprovalDelegation, autoTidyUp, lookAroundEnabled, lookAroundIntervalMinutes, modelId, thinkingLevel, avatarId, projectDirs, codexWorkerPermissions, decisionMode, memoryTopics, engineKind, dispatchPool)
    fun resetHostBotSession() = active()?.resetHostBotSession()
    fun dismissHostBotItem(itemId: String? = null, clearCompleted: Boolean? = null) = active()?.dismissHostBotItem(itemId, clearCompleted)
    fun watchHostBotSession(runtimeId: String, watch: Boolean) = active()?.watchHostBotSession(runtimeId, watch)
    fun respondHostBotAction(itemId: String, actionRequestId: String, decision: String, optionId: String? = null, note: String? = null) = active()?.respondHostBotAction(itemId, actionRequestId, decision, optionId, note)
    fun respondHostBotDecision(decisionId: String, action: String, optionIds: List<String>? = null, note: String? = null) = active()?.respondHostBotDecision(decisionId, action, optionIds, note)
    internal fun closeWorkbenchCards(request: WorkbenchCloseRequest): Boolean =
        activeHostId.value == request.hostId && connectionFor(request.hostId)?.closeWorkbenchCards(request) == true
    fun controlHostBot(
        action: String,
        itemId: String? = null,
        groupId: String? = null,
        nodeId: String? = null,
        memoryEntry: String? = null,
        force: Boolean? = null,
        agentKind: String? = null,
    ) = active()?.controlHostBot(action, itemId, groupId, nodeId, memoryEntry, force, agentKind)
    fun upsertBotConnector(
        expectedRevision: Int,
        config: kotlinx.serialization.json.JsonObject,
        connectorId: String? = null,
        label: String? = null,
        enabled: Boolean? = null,
        access: BotConnectorAccessPolicyUi? = null,
        secrets: Map<String, String?>? = null,
        rotateSigningSecret: Boolean = false,
    ) = active()?.upsertBotConnector(expectedRevision, config, connectorId, label, enabled, access, secrets, rotateSigningSecret)
    fun removeBotConnector(expectedRevision: Int, connectorId: String) = active()?.removeBotConnector(expectedRevision, connectorId)
    fun testBotConnector(
        connectorId: String? = null,
        config: kotlinx.serialization.json.JsonObject? = null,
        secrets: Map<String, String?>? = null,
    ) = active()?.testBotConnector(connectorId, config, secrets)
    fun clearConnectorTestResult() = active()?.clearConnectorTestResult()
    fun dismissGeneratedWebhookSecret() = active()?.dismissGeneratedWebhookSecret()
    fun upsertBotSchedule(draft: BotScheduleUpsertDraft, botId: String? = null) = active()?.upsertBotSchedule(draft, botId)
    fun toggleBotSchedule(scheduleId: String, enabled: Boolean, botId: String? = null) = active()?.toggleBotSchedule(scheduleId, enabled, botId)
    fun deleteBotSchedule(scheduleId: String, botId: String? = null) = active()?.deleteBotSchedule(scheduleId, botId)
    fun runBotScheduleNow(scheduleId: String, botId: String? = null) = active()?.runBotScheduleNow(scheduleId, botId)
    fun runHostResourceAction(action: kotlinx.serialization.json.JsonObject) = active()?.runHostResourceAction(action)
    fun clearHostResourceError() = active()?.clearHostResourceError()
    internal var sharedWorkspaceTestHarness: SharedWorkspaceTestHarness? = null

    fun refreshSharedWorkspaceRoots() { sharedWorkspaceTestHarness?.onRefreshRoots() ?: active()?.refreshSharedWorkspaceRoots() }
    fun listSharedWorkspace(path: String, query: String = "", offset: Int = 0) {
        sharedWorkspaceTestHarness?.onListDirectory(path, query, offset) ?: active()?.listSharedWorkspace(path, query, offset)
    }
    fun loadMoreSharedWorkspace() {
        sharedWorkspaceTestHarness?.onLoadMore() ?: active()?.loadMoreSharedWorkspace()
    }
    fun setSharedWorkspaceSort(sort: String) {
        val normalized = normalizeSharedWorkspaceSort(sort)
        sharedWorkspaceTestHarness?.onSetSort(normalized) ?: active()?.setSharedWorkspaceSort(normalized)
    }
    fun toggleSharedWorkspaceSort() {
        val next = if (state.value.sharedWorkspaceSort == "modified") "name" else "modified"
        setSharedWorkspaceSort(next)
    }
    fun readSharedWorkspaceFile(path: String) { sharedWorkspaceTestHarness?.onReadFile(path) ?: active()?.readSharedWorkspaceFile(path) }
    fun fetchSharedWorkspaceResource(
        path: String,
        maxBytes: Int = 1536 * 1024,
        thumbnailMaxPx: Int? = null,
        onResult: (SharedWorkspaceResourceFetchResult) -> Unit,
    ) {
        val harness = sharedWorkspaceTestHarness
        if (harness != null) {
            harness.onFetchResource(path, maxBytes, thumbnailMaxPx, onResult)
            return
        }
        val conn = active()
        if (conn == null) {
            onResult(SharedWorkspaceResourceFetchResult.Error(null))
        } else {
            conn.fetchSharedWorkspaceResource(path, maxBytes, thumbnailMaxPx, onResult)
        }
    }
    fun scanSharedWorkspaceDependencies(path: String) {
        sharedWorkspaceTestHarness?.onScanDependencies(path) ?: active()?.scanSharedWorkspaceDependencies(path)
    }
    internal suspend fun prepareWorkspaceShare(hostId: String?, entry: SharedWorkspaceEntryUi): ShareFile {
        val owner = active()?.takeIf { it.hostId == hostId } ?: throw kotlinx.coroutines.CancellationException()
        val share = owner.prepareWorkspaceShare(entry)
        if (active() !== owner) {
            share.discard()
            throw kotlinx.coroutines.CancellationException()
        }
        return share
    }

    fun requestSharedWorkspaceThumbnail(entry: SharedWorkspaceEntryUi) { sharedWorkspaceTestHarness?.onRequestThumbnail(entry) ?: active()?.requestSharedWorkspaceThumbnail(entry) }
    fun writeSharedWorkspaceFile(directoryPath: String, fileName: String, bytes: ByteArray) { sharedWorkspaceTestHarness?.onWriteFile(directoryPath, fileName, bytes) ?: active()?.writeSharedWorkspaceFile(directoryPath, fileName, bytes) }
    fun renameSharedWorkspaceEntry(path: String, newName: String) { sharedWorkspaceTestHarness?.onRenameEntry(path, newName) ?: active()?.renameSharedWorkspaceEntry(path, newName) }
    fun clearSharedWorkspaceHighlight() { sharedWorkspaceTestHarness?.onClearHighlight() ?: active()?.clearSharedWorkspaceHighlight() }
    fun clearSharedWorkspaceLocateNotice() { sharedWorkspaceTestHarness?.onClearLocateNotice() ?: active()?.clearSharedWorkspaceLocateNotice() }
    fun locateInSharedWorkspace(hostPath: String, cwd: String? = null, openPreviewIfFile: Boolean = true): Boolean =
        sharedWorkspaceTestHarness?.onLocate(hostPath, cwd, openPreviewIfFile)
            ?: (active()?.locateInSharedWorkspace(hostPath, cwd, openPreviewIfFile) == true)
    fun locateSharedWorkspace(path: String, cwd: String? = null, openPreviewIfFile: Boolean = true): Boolean =
        locateInSharedWorkspace(path, cwd, openPreviewIfFile)
    fun clearSharedWorkspacePreview() { sharedWorkspaceTestHarness?.onClearPreview() ?: active()?.clearSharedWorkspacePreview() }

    fun refreshProviderFacts() = active()?.refreshProviderModel()
    fun refreshHostModel(domains: List<String> = HOME_HOST_MODEL_DOMAINS, force: Boolean = false) = active()?.refreshHostModel(domains, force)
    fun setCatalogVisible(hostId: String?, visible: Boolean) { hostId?.let { connectionFor(it)?.setCatalogVisible(visible) } }
    fun loadNextCatalogPage(hostId: String?) { hostId?.let { connectionFor(it)?.loadNextCatalogPage() } }
    fun setCatalogQuery(hostId: String?, query: CatalogQuery) { hostId?.let { connectionFor(it)?.setCatalogQuery(query) } }

    fun setAgentModelInterest(hostId: String?, runtimeId: String, owner: String, domains: List<String>) {
        if (hostId != null) connectionFor(hostId)?.setAgentModelInterest(runtimeId, owner, domains)
    }

    fun setMenuOptionInterest(hostId: String?, runtimeId: String, name: String?) {
        if (hostId != null) connectionFor(hostId)?.setMenuOptionInterest(runtimeId, name)
    }

    fun setHistoryWindowVisible(hostId: String?, runtimeId: String, visible: Boolean) {
        if (hostId != null) connectionFor(hostId)?.setHistoryWindowVisible(runtimeId, visible)
    }

    /** 前台和定期核对按领域重读；聊天与通知仍保留各自事务和恢复水位。 */
    suspend fun reconcileModels() = withContext(Dispatchers.Default) {
        // The lifecycle caller waits for this pass before its next tick. Model reads can
        // take the state-writer/encryption locks; keep that work away from IME/layout.
        val connection = active() ?: return@withContext
        connection.reconcileHostModel()
        connection.refreshVoiceWorkspaceContext()
        connection.state.value.runtimes.keys.forEach { connection.refreshAgentModel(it) }
    }

    /** Retain the originating Host while the lifecycle refresh leaves Main. */
    suspend fun reconcileChat(runtimeId: String) {
        val connection = active() ?: return
        withContext(Dispatchers.Default) {
            connection.syncNotifications(runtimeId)
            connection.reconcileRuntime(runtimeId)
            connection.refreshWorkingBranch(runtimeId)
            connection.refreshVoiceWorkspaceContext(runtimeId)
        }
    }

    /** Switches to [hostId] and opens its runtime (or activates the Session) in one step. */
    fun openSession(hostId: String, sessionId: String, codexLaunchMode: String? = null) {
        val connection = connectionFor(hostId) ?: return
        setActiveHost(hostId)
        val runtime = if (codexLaunchMode == null) connection.state.value.runtimes.values.singleOrNull { it.directorySessionId == sessionId } else null
        if (runtime != null) connection.selectRuntime(runtime.runtimeId) else connection.activateSession(sessionId, codexLaunchMode)
    }

    fun openOfflineSession(hostId: String, sessionId: String) {
        val connection = connectionFor(hostId) ?: return
        setActiveHost(hostId)
        connection.selectOfflineSession(sessionId)
    }

    fun openRuntime(hostId: String, runtimeId: String) {
        val connection = connectionFor(hostId) ?: return
        setActiveHost(hostId)
        connection.selectRuntime(runtimeId)
    }

    internal suspend fun externalImportDestinations(): List<ExternalImportChoice> = withContext(Dispatchers.Default) {
        val (current, activeHost) = synchronized(lock) { connections.values.toList() to activeHostId.value }
        current.flatMap { connection ->
            val pairing = connection.pairing
            val state = connection.state.value
            val pairingKey = externalImportPairingKey(pairing)
            val hostName = HostSnapshot(pairing, state, hasPendingInteraction = false).name
            val snap = state.botSnapshot
            state.externalImportRuntimes().mapNotNull { runtime ->
                val session = runtime.sessionId ?: return@mapNotNull null
                val isBotMain = isBotMainRuntime(runtime, snap)
                if (isBotOwnedRuntime(runtime, snap) && !isBotMain) return@mapNotNull null
                val displayName = if (isBotMain) (snap?.name ?: "Orbis Bot") else state.sessionDisplayName(session, runtime)
                ExternalImportChoice(
                    ExternalImportDestination(ExternalImportTarget(pairing.hostId, pairingKey, session, runtime.cwd),
                        hostName, displayName),
                    agentKind = runtime.agentKind ?: state.sessions[session]?.agentKind,
                    running = runtime.status == "running",
                    current = pairing.hostId == activeHost && state.selectedRuntimeId == runtime.runtimeId,
                    isBotMain = isBotMain,
                    botAvatarId = if (isBotMain) resolvedBotAvatarId(snap?.avatarId) else null,
                )
            }
        }
    }

    /** True while a paired computer may still publish sessions, so an empty picker is not yet final. */
    internal fun externalImportConnecting(): Boolean = synchronized(lock) { connections.values.toList() }.any { connection ->
        val state = connection.state.value
        state.connection == RelayConnection.CONNECTING || state.connection == RelayConnection.RECONNECTING ||
            (state.connection == RelayConnection.ONLINE && !state.homeDirectoryReceived)
    }

    internal fun externalImportAgent(target: ExternalImportTarget): String? {
        val connection = connectionFor(target.hostId) ?: return null
        return externalImportRuntime(target)?.agentKind ?: connection.state.value.sessions[target.sessionId]?.agentKind
    }

    internal fun externalImportBotAvatar(target: ExternalImportTarget): String? {
        val connection = connectionFor(target.hostId) ?: return null
        val state = connection.state.value
        val rt = externalImportRuntime(target)
        val identity = resolveBotChatIdentity(runtimeId = rt?.runtimeId ?: target.sessionId, runtime = rt, snap = state.botSnapshot)
        return identity?.avatarId
    }

    internal suspend fun deliverExternalImport(batch: ExternalImportBatch, inbox: ExternalImportStore, instruction: String?,
                                               phase: (ImportPhase) -> Unit = {}) {
        val hostId = batch.destination?.target?.hostId ?: batch.launch?.hostId ?: reject(ImportProblem.TARGET_UNAVAILABLE)
        val connection = connectionFor(hostId) ?: reject(ImportProblem.TARGET_UNAVAILABLE)
        if (batch.destination == null && instruction == null) connection.recoverImportLaunch(batch, inbox, phase)
        else connection.deliverImport(batch, inbox, instruction, phase)
    }

    internal fun externalImportHosts(): List<Pair<HostSnapshot, HostConnection>> = synchronized(lock) {
        connections.values.mapNotNull { connection ->
            if (!connection.canLaunchExternalImport()) null else HostSnapshot(connection.pairing, connection.state.value, false) to connection
        }
    }

    internal fun externalImportConnection(hostId: String): HostConnection? = connectionFor(hostId)

    internal fun externalImportRuntime(target: ExternalImportTarget): RuntimeSummary? {
        val connection = connectionFor(target.hostId) ?: return null
        if (externalImportPairingKey(connection.pairing) != target.pairingKey) return null
        val state = connection.state.value
        if (state.hostId != target.hostId) return null
        return state.externalImportRuntimes().firstOrNull { it.sessionId == target.sessionId && it.cwd == target.cwd }
    }

    fun setSessionArchived(sessionId: String, archived: Boolean): Boolean =
        active()?.setSessionArchived(sessionId, archived) == true

    fun browseSessions(path: String? = null) = active()?.browseSessions(path)

    fun browseInto(name: String) = active()?.browseInto(name)

    fun browseUp() = active()?.browseUp()

    fun dismissBrowse() = active()?.dismissBrowse()

    fun activateSession(sessionId: String) = active()?.activateSession(sessionId)

    fun reviewPreviousLaunch() { active()?.reviewPreviousLaunch() }

    internal fun currentLaunchPresentation(): LaunchState? = active()?.state?.value?.launching

    fun createSession(agentKind: String, cwd: String, expectedHostId: String?, spawnMode: String? = null): Boolean =
        active()?.createSession(agentKind, cwd, expectedHostId, spawnMode) == true

    internal fun sendFirstSessionMessage(kind: String, cwd: String, text: String, expectedHost: String?): FirstSessionSubmission? =
        active()?.sendFirstSessionMessage(kind, cwd, text, expectedHost)

    fun loadAgentProviders(kind: String) = active()?.loadAgentProviders(kind)
    fun querySubscription(provider: AgentProvider, expectedHostId: String?) = active()?.querySubscription(provider, expectedHostId)

    fun switchAgentProvider(provider: AgentProvider, expectedHostId: String?) =
        active()?.switchAgentProvider(provider, expectedHostId)

    fun removeAgentProviders(providers: List<AgentProvider>, expectedHostId: String?) =
        active()?.removeAgentProviders(providers, expectedHostId)

    fun clearActivationNotice() = active()?.clearActivationNotice()

    fun selectRuntime(runtimeId: String?) = active()?.selectRuntime(runtimeId)

    fun refreshWorkingBranch(runtimeId: String) = active()?.refreshWorkingBranch(runtimeId)

    fun refreshVoiceWorkspaceContext(runtimeId: String? = null) = active()?.refreshVoiceWorkspaceContext(runtimeId)

    fun refreshRuntime(runtimeId: String? = null, explicitRetry: Boolean = false): Boolean {
        val connection = active() ?: return false
        return if (runtimeId == null) connection.refreshRuntime(explicitRetry = explicitRetry)
        else connection.refreshRuntime(runtimeId, explicitRetry)
    }

    fun refreshAfterBranchAction(runtimeId: String) = active()?.refreshAfterBranchAction(runtimeId)

    fun selectOfflineSession(sessionId: String?) = active()?.selectOfflineSession(sessionId)

    fun loadOlderHistory(runtimeId: String? = null): HistoryReadAcceptance {
        val connection = active() ?: return HistoryReadAcceptance(rejection = L10n.tr("没有选中的历史窗口"))
        return if (runtimeId == null) connection.loadOlderHistory() else connection.loadOlderHistory(runtimeId)
    }

    // Local read admission reconciles graph coverage. Keep it off Main as well as the
    // subsequent disk read, and route using the actual active Host, not a UI snapshot.
    internal suspend fun loadChatHistory(owner: ChatPresentationIdentity, deviceId: String?, retrying: Boolean): HistoryReadAcceptance =
        withContext(Dispatchers.Default) {
            val host = owner.host ?: return@withContext HistoryReadAcceptance()
            val connection = synchronized(lock) { connections[host] }
            connection?.loadChatHistory(owner, deviceId, retrying) { activeHostId.value == host }
                ?: HistoryReadAcceptance(rejection = L10n.tr("没有选中的历史窗口"))
        }

    internal fun ownsBotComposer(host: String?, runtimeId: String, sessionId: String?): Boolean =
        active()?.let { it.hostId == host && it.state.value.ownsBotComposer(runtimeId, sessionId) } == true

    fun loadDraft(runtimeId: String): String = active()?.loadDraft(runtimeId).orEmpty()

    fun saveDraft(runtimeId: String, value: String) = active()?.saveDraft(runtimeId, value)

    fun clearDraft(runtimeId: String) = active()?.clearDraft(runtimeId)

    fun setComposerError(runtimeId: String, message: String) = active()?.setComposerError(runtimeId, message)

    fun clearComposerError(runtimeId: String) = active()?.clearComposerError(runtimeId)

    fun setSessionArchivedOn(hostId: String, sessionId: String, archived: Boolean) {
        connectionFor(hostId)?.setSessionArchived(sessionId, archived)
    }

    fun sendMessage(
        text: String,
        delivery: String? = null,
        attachments: List<String> = emptyList(),
        uploadTaskIds: List<String> = emptyList(),
    ): String? = sharedWorkspaceTestHarness?.onSendMessage(text) ?: active()?.sendMessage(text, delivery, attachments, uploadTaskIds)

    fun uploadsOf(messageId: String): List<String> = active()?.uploadsOf(messageId).orEmpty()

    fun retryLaunch() { active()?.retryLaunch() }
    fun canAbandonConfiguredLaunch(requestId: String): Boolean = active()?.canAbandonConfiguredLaunch(requestId) == true
    fun isRejectedConfiguredLaunch(requestId: String): Boolean = active()?.isRejectedConfiguredLaunch(requestId) == true
    suspend fun abandonConfiguredLaunch(hostId: String?, requestId: String, mayReturnToDraft: () -> Boolean): Boolean {
        val owner = active()?.takeIf { it.hostId == hostId } ?: return false
        return owner.abandonConfiguredLaunch(requestId) { active() === owner && mayReturnToDraft() }
    }
    internal fun recoveredLaunchDraft(hostId: String?, launchId: String): RecoveredLaunchDraft? = synchronized(lock) {
        hostId?.takeIf { it == activeHostId.value }?.let(connections::get)?.recoveredLaunchDraft(launchId)
    }

    fun producesMessage(command: RuntimeSlashCommand, runtime: RuntimeSummary?): Boolean =
        runtime != null && active()?.producesMessage(command, runtime) == true

    /** Exact receipt from the connection that accepted this command; never infer it from display text. */
    fun submittedSend(commandId: String): PendingSend? =
        active()?.state?.value?.pendingSends?.values?.firstOrNull { it.commandId == commandId }

    fun detachUploads(taskIds: Set<String>) = active()?.detachUploads(taskIds)

    fun attachedTaskIds(sessionKey: String): Set<String> =
        active()?.attachedTaskIds(sessionKey).orEmpty()

    fun setAttachedTaskIds(sessionKey: String, taskIds: Set<String>) =
        active()?.setAttachedTaskIds(sessionKey, taskIds)

    fun executeSlashCommand(name: String, args: String): String? =
        active()?.executeSlashCommand(name, args)

    internal fun closeRuntimesOn(hostId: String, runtimeIds: Set<String>, plan: RuntimeClosePlan?, confirmed: Boolean): Set<String> =
        if (activeHostId.value == hostId) connectionFor(hostId)?.closeRuntimes(runtimeIds, plan, confirmed).orEmpty() else emptySet()

    internal fun closeSessionFromChat(hostId: String, runtimeId: String, plan: RuntimeClosePlan?, confirmed: Boolean): Boolean =
        activeHostId.value == hostId && connectionFor(hostId)?.closeRuntimes(setOf(runtimeId), plan, confirmed, fromChat = true)?.contains(runtimeId) == true

    internal fun updateBotPermissions(target: BotPermissionTarget, settingId: String, value: String): String? =
        active()?.takeIf { it.hostId == target.hostId }?.updatePermissions(settingId, value, target)

    fun updatePermissions(settingId: String, value: String): String? =
        active()?.updatePermissions(settingId, value)

    fun loadSessionConfiguration(kind: String, cwd: String) { active()?.loadSessionConfiguration(kind, cwd) }
    fun saveSessionConfiguration(values: SessionConfigurationValues) { active()?.saveSessionConfiguration(values) }

    fun consumeCommandResult(commandId: String) = active()?.consumeCommandResult(commandId)

    fun stopRuntime(): String? = active()?.stopRuntime()
    fun cancelQueuedMessage(queueId: String): String? = active()?.cancelQueuedMessage(queueId)
    fun requestChangeSummaries(runtimeId: String, entries: List<String>, turns: List<String>) = active()?.requestChangeSummaries(runtimeId, entries, turns)
    fun readChangeManifest(runtimeId: String, summary: TurnChangeSummary) = active()?.readChangeManifest(runtimeId, summary)
    fun openChangeViewer(runtimeId: String, summary: TurnChangeSummary, file: FileChangeMetadata) = active()?.openChangeViewer(runtimeId, summary, file)
    fun selectChangeFile(fileId: String) = active()?.selectChangeFile(fileId)
    fun closeChangeViewer() = active()?.closeChangeViewer()
    fun closeAllChangeViewers() { synchronized(lock) { connections.values.forEach { it.closeChangeViewer() } } }
    fun readChangeDetail() = active()?.readChangeDetail()
    fun rememberChangePosition(fileId: String, index: Int, offset: Int) = active()?.rememberChangePosition(fileId, index, offset)

    fun resendPendingSend(messageId: String): String? = active()?.resendPendingSend(messageId)
    fun restorePendingSend(messageId: String): String? = active()?.restorePendingSend(messageId)
    fun discardPendingSend(messageId: String) = active()?.discardPendingSend(messageId)
    fun openToolDetail(runtimeId: String, summary: ToolSummary,
        part: String = summary.contents.firstOrNull { it.availability != "absent" }?.part ?: "arguments",
    ) = active()?.openToolDetail(runtimeId, summary, part)
    fun changeToolPart(part: String) { state.value.toolDetail?.let { active()?.openToolDetail(it.runtimeId, it.summary, part) } }
    fun closeToolDetail() = active()?.closeToolDetail()
    fun exportToolDetail(uri: Uri, detail: ToolDetailView) {
        if (state.value.hostId == detail.summary.tool.agent.hostId) active()?.exportToolDetail(uri, detail.runtimeId, detail.summary, detail.part)
    }
    fun closeAllToolDetails() { synchronized(lock) { connections.values.forEach { it.closeToolDetail() } } }
    fun readToolDetail(follow: Boolean? = null, clear: Boolean = false) = active()?.readToolDetail(follow, clear)
    fun stopToolFollow() = active()?.stopToolFollow()

    fun requestFullEntry(runtimeId: String, entryId: String) =
        active()?.requestFullEntry(runtimeId, entryId)

    fun expandFoldedProcessSpan(runtimeId: String, span: SessionFoldedProcessSpan) =
        active()?.expandFoldedProcessSpan(runtimeId, span)

    internal fun filePreviewConnection(hostId: String?): HostConnection? = active()?.takeIf { it.hostId == hostId }

    fun downloadArtifact(artifact: RemoteArtifact): Boolean = active()?.downloadArtifact(artifact) == true

    fun downloadFile(path: String, fromSharedWorkspace: Boolean = false): Boolean =
        sharedWorkspaceTestHarness?.takeIf { fromSharedWorkspace }?.onDownloadFile(path)
            ?: (active()?.downloadFile(path, fromSharedWorkspace) == true)

    fun cancelDownload(taskId: String) = active()?.cancelDownload(taskId)

    fun deleteDownloads(taskIds: Set<String>) = active()?.deleteDownloads(taskIds)

    fun retryDownload(taskId: String) = active()?.retryDownload(taskId)

    fun respondConfirm(request: PendingInteraction, approved: Boolean): Boolean =
        active()?.respondConfirm(request, approved) == true

    fun respondValue(request: PendingInteraction, value: String): Boolean = active()?.respondValue(request, value) == true

    fun respondValues(request: PendingInteraction, values: List<String>): Boolean =
        active()?.respondValues(request, values) == true

    fun respondQuestionnaire(request: PendingInteraction, answers: List<QuestionnaireAnswer>?): Boolean =
        active()?.respondQuestionnaire(request, answers) == true

    fun cancelInteraction(request: PendingInteraction) = active()?.cancelInteraction(request)

    fun clearError() = active()?.clearError()
    fun setTransferFeedbackScope(downloads: Boolean, uploadIds: Set<String> = emptySet()) = active()?.setTransferFeedbackScope(downloads, uploadIds)
    fun setFeedbackVisible(visible: Boolean, backgroundGraceMs: Long = 0L) {
        feedbackForeground = visible
        val allConnections = synchronized(lock) { connections.values.toList() }
        val currentActive = active()
        for (conn in allConnections) {
            if (conn === currentActive) {
                conn.setFeedbackVisible(visible, appForeground = visible, backgroundGraceMs = backgroundGraceMs)
            } else {
                conn.setAppForeground(visible, backgroundGraceMs = backgroundGraceMs)
            }
        }
        if (!visible) currentActive?.browserPreview?.close()
    }
    fun dismissToast(key: String) = active()?.dismissToast(key)
    fun showShortFeedback(message: String, key: String, action: FeedbackAction? = null) = active()?.showShortFeedback(message, key, action)
    fun retryFeedbackConnection() = active()?.retryFeedbackConnection()

    fun syncNotifications(runtimeId: String) {
        // Every online Host pushes its own notifications; a single runtimeId belongs to one of them.
        hosts.value.firstOrNull { it.state.runtimes.containsKey(runtimeId) }
            ?.let { snapshot -> connectionFor(snapshot.hostId)?.syncNotifications(runtimeId) }
            ?: active()?.syncNotifications(runtimeId)
    }

    fun dismissNotification(runtimeId: String, notificationId: String) {
        hosts.value.firstOrNull { it.state.runtimes.containsKey(runtimeId) }
            ?.let { connectionFor(it.hostId)?.dismissNotification(runtimeId, notificationId) }
            ?: active()?.dismissNotification(runtimeId, notificationId)
    }

    fun queueUpload(uri: Uri, runtimeId: String, onQueued: (String) -> Unit = {}) =
        active()?.queueUpload(uri, runtimeId, onQueued)

    fun removeUploads(taskIds: Set<String>) = active()?.removeUploads(taskIds)



    internal fun connectionFor(hostId: String): HostConnection? = synchronized(lock) { connections[hostId] }

    // ── Diagnostics ─────────────────────────────────────────────────────────

    fun pairingStatus(): PairingStatus {
        val pairing = active()?.pairing
        return PairingStatus(
            relayUrl = pairing?.relayUrl,
            deviceId = pairing?.deviceId,
            hostId = pairing?.hostId,
            hostPublicKeyFingerprint = pairing?.hostPub?.take(12),
            pskRootPresent = !pairing?.pskRoot.isNullOrBlank(),
        )
    }

    fun diagnosticReport(): String = buildString {
        val order = pairingOrder.value
        appendLine(L10n.tr("已配对电脑 {0} 台", order.size))
        order.forEachIndexed { index, pairing ->
            val snapshot = hosts.value.firstOrNull { it.hostId == pairing.hostId }
            val current = snapshot?.state
            appendLine(
                "  ${index + 1}. ${pairing.hostName ?: pairing.hostId}" +
                    L10n.tr(" [{0}] 连接 {1}", pairing.hostId, current?.connection ?: RelayConnection.OFFLINE) +
                    if (activeHostId.value == pairing.hostId) L10n.tr("（当前）") else "",
            )
        }
        appendLine(L10n.tr("──── 当前电脑 ────"))
        append(active()?.diagnosticReport() ?: L10n.tr("未选择电脑"))
    }

    private fun localizedError(error: Throwable, fallback: String): String {
        val message = error.message
        return if (message?.any { it in '\u4e00'..'\u9fff' } == true) message else fallback
    }

    override fun onCleared() {
        synchronized(lock) { connections.values.toList() }.forEach(HostConnection::shutdown)
        synchronized(lock) { connections.clear() }
        stores.sessionGraph.close()
        super.onCleared()
    }
}
