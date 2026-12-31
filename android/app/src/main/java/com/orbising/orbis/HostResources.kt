package com.orbising.orbis

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*
import java.util.Locale
import java.util.UUID

data class ResourceOwnerSplitUi(
    val hostBytes: Long = 0L,
    val agentBytes: Long = 0L,
    val terminalBytes: Long = 0L,
)

data class HostMemorySummaryUi(
    val metricKind: String = "rss",
    val trackedBytes: Long = 0L,
    val totalBytes: Long = 1L,
    val availableBytes: Long = 0L,
    val usedBytes: Long = 0L,
    val usedRatio: Double = 0.0,
    val committedBytes: Long? = null,
    val cpuCores: Int = 1,
    val totalCpuPercent: Double = 0.0,
    val loadAvg1m: Double = 0.0,
    val ownerSplit: ResourceOwnerSplitUi = ResourceOwnerSplitUi(),
)

data class HostSelfSliceUi(
    val pid: Int? = null,
    val pidCount: Int = 0,
    val cpuPercent: Double = 0.0,
    val memoryBytes: Long = 0L,
)

data class HostSelfResourceGroupUi(
    val total: HostSelfSliceUi = HostSelfSliceUi(),
    val history: List<Long> = emptyList(),
    val ui: HostSelfSliceUi? = null,
    val core: HostSelfSliceUi = HostSelfSliceUi(),
    val helpers: HostSelfSliceUi = HostSelfSliceUi(),
)

data class SessionResourceItemUi(
    val id: String,
    val runtimeId: String?,
    val sessionId: String?,
    val agentKind: String,
    val serviceId: String? = null,
    val locality: String? = null,
    val title: String,
    val cwd: String,
    val status: String,
    val pid: Int?,
    val pidCount: Int,
    val cpuPercent: Double,
    val memoryBytes: Long,
    val canTerminate: Boolean,
    val terminateMode: String,
)

data class ManagedProcessItemUi(
    val id: String,
    val pid: Int,
    val ppid: Int,
    val label: String,
    val command: String,
    val cwd: String?,
    val agentKind: String?,
    val sessionId: String?,
    val sessionTitle: String?,
    val kind: String,
    val isOrphan: Boolean,
    val pidCount: Int,
    val cpuPercent: Double,
    val memoryBytes: Long,
    val canTerminate: Boolean,
)

data class WorkspaceResourceGroupUi(
    val id: String,
    val cwd: String,
    val name: String,
    val isUnattributed: Boolean,
    val cpuPercent: Double,
    val memoryBytes: Long,
    val history: List<Long>,
    val sessions: List<SessionResourceItemUi>,
    val processes: List<ManagedProcessItemUi>,
)

data class SharedServiceResourceItemUi(
    val id: String,
    val agentKind: String,
    val label: String,
    val pid: Int?,
    val pidCount: Int,
    val status: String,
    val locality: String? = null,
    val cpuPercent: Double,
    val memoryBytes: Long,
    val canTerminate: Boolean,
    val canRestart: Boolean,
)

data class AgentResourceGroupUi(
    val id: String,
    val agentKind: String?,
    val label: String,
    val isTerminalGroup: Boolean,
    val locality: String? = null,
    val cpuPercent: Double,
    val memoryBytes: Long,
    val history: List<Long>,
    val services: List<SharedServiceResourceItemUi>,
    val sessions: List<SessionResourceItemUi>,
    val processes: List<ManagedProcessItemUi>,
) {
    val primaryService: SharedServiceResourceItemUi? get() = services.firstOrNull()
    val hasLocalMetrics: Boolean
        get() = memoryBytes > 0L || cpuPercent > 0.0
            || services.any { it.pid != null }
            || sessions.any { it.pid != null }
            || processes.isNotEmpty()

    fun fallbackBadgeText(): String {
        if (primaryService?.status == "starting") return L10n.tr("启动中")
        if (primaryService == null && sessions.isNotEmpty() && sessions.all { it.status == "starting" }) {
            return L10n.tr("启动中")
        }
        if (primaryService?.status == "attached") return L10n.tr("桌面托管")
        val loc = locality ?: primaryService?.locality
        if (loc == "remote") return L10n.tr("远程")
        if (loc == "local") return L10n.tr("本机")
        if (sessions.any { it.locality == "local" }) return L10n.tr("本机")
        if (sessions.any { it.locality == "remote" }) return L10n.tr("远程")
        if (primaryService != null) return L10n.tr("本机")
        return L10n.tr("远程")
    }
}

data class HostResourceSnapshotUi(
    val timestamp: Long = 0L,
    val platform: String = "other",
    val summary: HostMemorySummaryUi = HostMemorySummaryUi(),
    val hostSelf: HostSelfResourceGroupUi = HostSelfResourceGroupUi(),
    val agents: List<AgentResourceGroupUi>? = null,
    val workspaces: List<WorkspaceResourceGroupUi> = emptyList(),
    val sharedServices: List<SharedServiceResourceItemUi> = emptyList(),
    val processes: List<ManagedProcessItemUi> = emptyList(),
    val orphanCount: Int = 0,
) {
    /** Uses Host-computed per-Agent groups when present, or synthesizes them from legacy snapshots. */
    fun resolvedAgentGroups(): List<AgentResourceGroupUi> {
        if (agents != null) return agents
        val servicesByKind = sharedServices.groupBy { it.agentKind }
        val sessionsByKind = workspaces.flatMap { it.sessions }.groupBy { it.agentKind }
        val terminalProcs = workspaces.flatMap { it.processes }
        val kinds = (servicesByKind.keys + sessionsByKind.keys).toSet()
        val groups = mutableListOf<AgentResourceGroupUi>()
        for (kind in kinds) {
            val svcs = servicesByKind[kind].orEmpty()
            val sess = sessionsByKind[kind].orEmpty()
            var mem = 0L
            var cpu = 0.0
            val seenPids = mutableSetOf<Int>()
            for (sv in svcs) {
                val p = sv.pid
                if (p != null && !seenPids.add(p)) continue
                mem += sv.memoryBytes
                cpu += sv.cpuPercent
            }
            for (s in sess) {
                val p = s.pid
                if (p != null && !seenPids.add(p)) continue
                mem += s.memoryBytes
                cpu += s.cpuPercent
            }
            val inferredLocality = when {
                seenPids.isNotEmpty() || svcs.any { it.locality == "local" || it.status == "attached" } || sess.any { it.locality == "local" } -> "local"
                svcs.any { it.locality == "remote" } || sess.any { it.locality == "remote" } -> "remote"
                else -> null
            }
            groups += AgentResourceGroupUi(
                id = "agent:$kind",
                agentKind = kind,
                label = AgentCatalog.variantTitle(kind) ?: kind,
                isTerminalGroup = false,
                locality = inferredLocality,
                cpuPercent = cpu,
                memoryBytes = mem,
                history = emptyList(),
                services = svcs,
                sessions = sess,
                processes = emptyList(),
            )
        }
        if (terminalProcs.isNotEmpty()) {
            var mem = 0L
            var cpu = 0.0
            val seenPids = mutableSetOf<Int>()
            for (p in terminalProcs) {
                if (!seenPids.add(p.pid)) continue
                mem += p.memoryBytes
                cpu += p.cpuPercent
            }
            groups += AgentResourceGroupUi(
                id = "__terminals__",
                agentKind = null,
                label = "终端与孤儿进程",
                isTerminalGroup = true,
                cpuPercent = cpu,
                memoryBytes = mem,
                history = emptyList(),
                services = emptyList(),
                sessions = emptyList(),
                processes = terminalProcs,
            )
        }
        return groups.sortedWith(compareBy<AgentResourceGroupUi> { it.isTerminalGroup }.thenByDescending { it.memoryBytes }.thenBy { it.label.lowercase(Locale.ROOT) })
    }
}

internal fun parseHostResourceSnapshot(obj: JsonObject): HostResourceSnapshotUi {
    fun JsonObject.str(k: String, def: String = ""): String = (this[k] as? JsonPrimitive)?.contentOrNull ?: def
    fun JsonObject.strNull(k: String): String? = (this[k] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull
    fun JsonObject.long(k: String, def: Long = 0L): Long = (this[k] as? JsonPrimitive)?.longOrNull ?: (this[k] as? JsonPrimitive)?.doubleOrNull?.toLong() ?: def
    fun JsonObject.longNull(k: String): Long? = (this[k] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.let { it.longOrNull ?: it.doubleOrNull?.toLong() }
    fun JsonObject.int(k: String, def: Int = 0): Int = (this[k] as? JsonPrimitive)?.intOrNull ?: def
    fun JsonObject.intNull(k: String): Int? = (this[k] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.intOrNull
    fun JsonObject.dbl(k: String, def: Double = 0.0): Double = (this[k] as? JsonPrimitive)?.doubleOrNull ?: def
    fun JsonObject.bool(k: String, def: Boolean = false): Boolean = (this[k] as? JsonPrimitive)?.booleanOrNull ?: def
    fun parseHistory(arr: JsonElement?): List<Long> = (arr as? JsonArray).orEmpty().mapNotNull {
        (it as? JsonPrimitive)?.let { p -> p.longOrNull ?: p.doubleOrNull?.toLong() }
    }
    fun parseSlice(el: JsonElement?): HostSelfSliceUi? {
        val o = el as? JsonObject ?: return null
        return HostSelfSliceUi(
            pid = o.intNull("pid"),
            pidCount = o.int("pidCount"),
            cpuPercent = o.dbl("cpuPercent"),
            memoryBytes = o.long("memoryBytes"),
        )
    }

    val sumObj = obj["summary"] as? JsonObject ?: JsonObject(emptyMap())
    val splitObj = sumObj["ownerSplit"] as? JsonObject ?: JsonObject(emptyMap())
    val summary = HostMemorySummaryUi(
        metricKind = sumObj.str("metricKind", "rss"),
        trackedBytes = sumObj.long("trackedBytes"),
        totalBytes = sumObj.long("totalBytes", 1L).coerceAtLeast(1L),
        availableBytes = sumObj.long("availableBytes"),
        usedBytes = sumObj.long("usedBytes"),
        usedRatio = sumObj.dbl("usedRatio"),
        committedBytes = sumObj.longNull("committedBytes"),
        cpuCores = sumObj.int("cpuCores", 1).coerceAtLeast(1),
        totalCpuPercent = sumObj.dbl("totalCpuPercent"),
        loadAvg1m = sumObj.dbl("loadAvg1m"),
        ownerSplit = ResourceOwnerSplitUi(
            hostBytes = splitObj.long("hostBytes"),
            agentBytes = splitObj.long("agentBytes"),
            terminalBytes = splitObj.long("terminalBytes"),
        ),
    )

    val selfObj = obj["hostSelf"] as? JsonObject ?: JsonObject(emptyMap())
    val hostSelf = HostSelfResourceGroupUi(
        total = parseSlice(selfObj["total"]) ?: HostSelfSliceUi(),
        history = parseHistory(selfObj["history"]),
        ui = parseSlice(selfObj["ui"]),
        core = parseSlice(selfObj["core"]) ?: HostSelfSliceUi(),
        helpers = parseSlice(selfObj["helpers"]) ?: HostSelfSliceUi(),
    )

    fun parseProcess(o: JsonObject) = ManagedProcessItemUi(
        id = o.str("id"),
        pid = o.int("pid"),
        ppid = o.int("ppid"),
        label = o.str("label", "process"),
        command = o.str("command"),
        cwd = o.strNull("cwd"),
        agentKind = o.strNull("agentKind"),
        sessionId = o.strNull("sessionId"),
        sessionTitle = o.strNull("sessionTitle"),
        kind = o.str("kind", "terminal"),
        isOrphan = o.bool("isOrphan"),
        pidCount = o.int("pidCount", 1),
        cpuPercent = o.dbl("cpuPercent"),
        memoryBytes = o.long("memoryBytes"),
        canTerminate = o.bool("canTerminate"),
    )

    fun parseSession(s: JsonObject) = SessionResourceItemUi(
        id = s.str("id"),
        runtimeId = s.strNull("runtimeId"),
        sessionId = s.strNull("sessionId"),
        agentKind = s.str("agentKind", "pi"),
        serviceId = s.strNull("serviceId"),
        locality = s.strNull("locality"),
        title = s.str("title", "Session"),
        cwd = s.str("cwd"),
        status = s.str("status", "idle"),
        pid = s.intNull("pid"),
        pidCount = s.int("pidCount"),
        cpuPercent = s.dbl("cpuPercent"),
        memoryBytes = s.long("memoryBytes"),
        canTerminate = s.bool("canTerminate"),
        terminateMode = s.str("terminateMode", "none"),
    )

    fun parseService(sv: JsonObject) = SharedServiceResourceItemUi(
        id = sv.str("id"),
        agentKind = sv.str("agentKind", "codex"),
        label = sv.str("label"),
        pid = sv.intNull("pid"),
        pidCount = sv.int("pidCount"),
        status = sv.str("status", "running"),
        locality = sv.strNull("locality"),
        cpuPercent = sv.dbl("cpuPercent"),
        memoryBytes = sv.long("memoryBytes"),
        canTerminate = sv.bool("canTerminate"),
        canRestart = sv.bool("canRestart"),
    )

    val agents = (obj["agents"] as? JsonArray)?.mapNotNull { gEl ->
        val g = gEl as? JsonObject ?: return@mapNotNull null
        AgentResourceGroupUi(
            id = g.str("id"),
            agentKind = g.strNull("agentKind"),
            label = g.str("label"),
            isTerminalGroup = g.bool("isTerminalGroup"),
            locality = g.strNull("locality"),
            cpuPercent = g.dbl("cpuPercent"),
            memoryBytes = g.long("memoryBytes"),
            history = parseHistory(g["history"]),
            services = (g["services"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseService) },
            sessions = (g["sessions"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseSession) },
            processes = (g["processes"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseProcess) },
        )
    }

    val workspaces = (obj["workspaces"] as? JsonArray).orEmpty().mapNotNull { wsEl ->
        val w = wsEl as? JsonObject ?: return@mapNotNull null
        val sessions = (w["sessions"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseSession) }
        val procs = (w["processes"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseProcess) }
        WorkspaceResourceGroupUi(
            id = w.str("id"),
            cwd = w.str("cwd"),
            name = w.str("name"),
            isUnattributed = w.bool("isUnattributed"),
            cpuPercent = w.dbl("cpuPercent"),
            memoryBytes = w.long("memoryBytes"),
            history = parseHistory(w["history"]),
            sessions = sessions,
            processes = procs,
        )
    }

    val services = (obj["sharedServices"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseService) }
    val processes = (obj["processes"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.let(::parseProcess) }

    return HostResourceSnapshotUi(
        timestamp = obj.long("timestamp"),
        platform = obj.str("platform", "other"),
        summary = summary,
        hostSelf = hostSelf,
        agents = agents,
        workspaces = workspaces,
        sharedServices = services,
        processes = processes,
        orphanCount = obj.int("orphanCount"),
    )
}

internal fun buildHostResourcesReadPayload(protocolVersion: Int, requestId: String = "res-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject {
        put("type", "host.resources.read")
        put("protocolVersion", protocolVersion)
        put("requestId", requestId)
    }

internal fun buildHostResourcesActionPayload(protocolVersion: Int, action: JsonObject, requestId: String = "res-act-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject {
        put("type", "host.resources.action")
        put("protocolVersion", protocolVersion)
        put("requestId", requestId)
        put("action", action)
    }

internal fun formatResourceBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 MB"
    val gb = 1024.0 * 1024.0 * 1024.0
    val mb = 1024.0 * 1024.0
    return when {
        bytes >= gb -> String.format(Locale.US, if (bytes >= 10 * gb) "%.1f GB" else "%.2f GB", bytes / gb)
        bytes >= mb -> "${Math.round(bytes / mb)} MB"
        else -> "${(bytes / 1024L).coerceAtLeast(1L)} KB"
    }
}

internal fun formatResourceCpu(pct: Double): String =
    String.format(Locale.US, "%.1f%%", pct.coerceAtLeast(0.0))

private data class PendingResourceConfirmation(
    val title: String,
    val detail: String,
    val action: JsonObject,
    val destructive: Boolean = true,
)

@Composable
internal fun ResourceSparkline(values: List<Long>, color: Color, modifier: Modifier = Modifier.size(width = 64.dp, height = 20.dp)) {
    Canvas(modifier = modifier) {
        if (values.size < 2) return@Canvas
        val minV = values.minOrNull() ?: 0L
        val maxV = values.maxOrNull() ?: 0L
        val span = (maxV - minV).coerceAtLeast(1L).toFloat()
        val path = Path()
        values.forEachIndexed { idx, v ->
            val x = 2.dp.toPx() + (idx.toFloat() / (values.size - 1).toFloat()) * (size.width - 4.dp.toPx())
            val norm = if (maxV == minV) 0.5f else (v - minV).toFloat() / span
            val y = size.height - 3.dp.toPx() - norm * (size.height - 6.dp.toPx())
            if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path, color = color, style = Stroke(width = 1.6.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

@Composable
fun ResourceManagerScreen(
    snapshot: HostResourceSnapshotUi?,
    loading: Boolean,
    actionBusy: Boolean,
    errorMessage: String?,
    connected: Boolean,
    supported: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onRunAction: (JsonObject) -> Unit,
    onDismissError: () -> Unit,
    onOpenSession: ((String) -> Unit)? = null,
) {
    var activeTab by remember { mutableStateOf("resources") }
    var sortKey by remember { mutableStateOf("memory") }
    var expandedIds by remember { mutableStateOf(mapOf<String, Boolean>()) }
    var hostExpanded by remember { mutableStateOf(false) }
    var selectedIds by remember { mutableStateOf(setOf<String>()) }
    var pendingConfirm by remember { mutableStateOf<PendingResourceConfirmation?>(null) }

    val tabularStyle = TextStyle(fontFeatureSettings = "tnum")
    val palette = LocalOrbisPalette.current

    LaunchedEffect(connected, supported) {
        if (!connected || !supported) return@LaunchedEffect
        while (true) {
            onRefresh()
            delay(2_000L)
        }
    }

    val confirm = pendingConfirm
    if (confirm != null) {
        AlertDialog(
            onDismissRequest = { pendingConfirm = null },
            containerColor = MaterialTheme.colorScheme.surface,
            title = { Text(confirm.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold) },
            text = { Text(confirm.detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) },
            dismissButton = {
                TextButton(onClick = { pendingConfirm = null }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(L10n.tr("取消"))
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val act = confirm.action
                        pendingConfirm = null
                        selectedIds = emptySet()
                        onRunAction(act)
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        if (confirm.destructive) L10n.tr("确认结束") else L10n.tr("确认重启"),
                        color = if (confirm.destructive) palette.danger else MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
        )
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.surface,
        topBar = {
            RemoteTopAppBar(
                title = { Text(L10n.tr("资源管理"), fontWeight = FontWeight.SemiBold) },
                navigationIcon = { NeumorphIconButton(onBack, OrbisSymbols.ArrowBack, L10n.tr("返回")) },
                actions = {
                    if (connected && supported) {
                        NeumorphIconButton(onRefresh, OrbisSymbols.Refresh, L10n.tr("刷新"))
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp)
                .testTag("resource-manager-screen"),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            if (!connected) {
                SettingsGroup(L10n.tr("状态")) {
                    Text(
                        L10n.tr("电脑尚未连接，连接后可查看实时进程、内存与 CPU 占用。"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                return@Column
            }
            if (!supported && snapshot == null) {
                SettingsGroup(L10n.tr("状态")) {
                    Text(
                        L10n.tr("请将电脑上的 Orbis 更新到支持资源管理的版本。"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                return@Column
            }

            if (!errorMessage.isNullOrBlank()) {
                SettingsGroup(L10n.tr("提示")) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(errorMessage, color = palette.danger, style = MaterialTheme.typography.labelMedium, modifier = Modifier.weight(1f))
                        ResourceActionButton(
                            label = L10n.tr("关闭"),
                            color = MaterialTheme.colorScheme.primary,
                            enabled = true,
                            onClick = onDismissError,
                        )
                    }
                }
            }

            val snap = snapshot
            if (snap == null) {
                if (errorMessage.isNullOrBlank()) {
                    ResourceManagerSkeleton()
                } else {
                    SettingsGroup(L10n.tr("概览")) {
                        Text(
                            if (loading) L10n.tr("正在读取电脑资源占用…") else L10n.tr("暂无资源采样数据"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                return@Column
            }

            // Mode Tabs (`资源` / `进程`)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                ResourceModePill(
                    label = L10n.tr("资源"),
                    selected = activeTab == "resources",
                    onClick = { activeTab = "resources" },
                )
                ResourceModePill(
                    label = if (snap.processes.isNotEmpty()) "${L10n.tr("进程")} ${snap.processes.size}" else L10n.tr("进程"),
                    selected = activeTab == "processes",
                    onClick = { activeTab = "processes" },
                )
                Spacer(Modifier.weight(1f))
                if (snap.orphanCount > 0) {
                    ResourceActionButton(
                        label = "${L10n.tr("清理孤儿")} (${snap.orphanCount})",
                        color = palette.warning,
                        enabled = !actionBusy,
                        style = MaterialTheme.typography.labelLarge.merge(tabularStyle),
                        fontWeight = FontWeight.SemiBold,
                        onClick = {
                            pendingConfirm = PendingResourceConfirmation(
                                title = L10n.tr("清理 {0} 个孤儿进程？", snap.orphanCount.toString()),
                                detail = L10n.tr("这些进程不再关联活跃会话，结束后不会删除历史会话。"),
                                action = buildJsonObject { put("kind", "cleanup_orphans") },
                            )
                        },
                    )
                }
            }

            // Summary Card
            val sum = snap.summary
            val split = sum.ownerSplit
            val metricName = when (sum.metricKind) {
                "footprint" -> "Footprint"
                "workingSet" -> "Working Set"
                else -> "RSS"
            }
            SettingsGroup("${L10n.tr("内存与 CPU")} ($metricName)") {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Bottom) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                formatResourceBytes(sum.trackedBytes),
                                style = MaterialTheme.typography.headlineSmall.merge(tabularStyle),
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                softWrap = false,
                            )
                            Text(
                                "${L10n.tr("物理内存")} ${formatResourceBytes(sum.totalBytes)}  ${L10n.tr("可用")} ${formatResourceBytes(sum.availableBytes)}",
                                style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Column(horizontalAlignment = Alignment.End) {
                            Text(
                                "CPU ${formatResourceCpu(sum.totalCpuPercent)}",
                                style = MaterialTheme.typography.titleSmall.merge(tabularStyle),
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                softWrap = false,
                            )
                            Text(
                                "${sum.cpuCores} ${L10n.tr("核")}",
                                style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }

                    val totalSplit = (split.hostBytes + split.agentBytes + split.terminalBytes).coerceAtLeast(1L).toFloat()
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(10.dp)
                            .clip(RoundedCornerShape(5.dp)),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        if (split.hostBytes > 0L) {
                            Surface(color = MaterialTheme.colorScheme.primary, modifier = Modifier.fillMaxHeight().weight((split.hostBytes / totalSplit).coerceAtLeast(0.05f))) {}
                        }
                        if (split.agentBytes > 0L) {
                            Surface(color = palette.success, modifier = Modifier.fillMaxHeight().weight((split.agentBytes / totalSplit).coerceAtLeast(0.05f))) {}
                        }
                        if (split.terminalBytes > 0L) {
                            Surface(color = palette.warning, modifier = Modifier.fillMaxHeight().weight((split.terminalBytes / totalSplit).coerceAtLeast(0.05f))) {}
                        }
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        LegendItem(MaterialTheme.colorScheme.primary, L10n.tr("电脑服务核心"), formatResourceBytes(split.hostBytes), tabularStyle)
                        LegendItem(palette.success, L10n.tr("Agent 会话与后台"), formatResourceBytes(split.agentBytes), tabularStyle)
                        LegendItem(palette.warning, L10n.tr("终端与孤儿进程"), formatResourceBytes(split.terminalBytes), tabularStyle)
                    }
                }
            }

            if (activeTab == "resources") {
                val agentGroups = remember(snap) { snap.resolvedAgentGroups() }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    listOf("memory" to L10n.tr("内存"), "cpu" to "CPU", "name" to L10n.tr("名称")).forEach { (key, label) ->
                        ResourceModePill(
                            label = label,
                            selected = sortKey == key,
                            onClick = { sortKey = key },
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (agentGroups.isNotEmpty()) {
                        ResourceActionButton(
                            label = L10n.tr("全部结束"),
                            color = palette.danger,
                            enabled = !actionBusy,
                            fontWeight = FontWeight.SemiBold,
                            onClick = {
                                pendingConfirm = PendingResourceConfirmation(
                                    title = L10n.tr("结束全部受管会话？"),
                                    detail = L10n.tr("将关闭由 Orbis 启动或接管的会话与孤儿进程，不影响独立桌面应用。"),
                                    action = buildJsonObject { put("kind", "terminate_all_managed") },
                                )
                            },
                        )
                    }
                }

                val sortedGroups = remember(agentGroups, sortKey) {
                    agentGroups.sortedWith { a, b ->
                        if (a.isTerminalGroup != b.isTerminalGroup) {
                            if (a.isTerminalGroup) 1 else -1
                        } else when (sortKey) {
                            "cpu" -> b.cpuPercent.compareTo(a.cpuPercent)
                            "name" -> a.label.compareTo(b.label, ignoreCase = true)
                            else -> b.memoryBytes.compareTo(a.memoryBytes)
                        }
                    }
                }

                SettingsGroup(L10n.tr("Agent 与进程"), padding = 0.dp, spacing = 0.dp) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                        if (sortedGroups.isEmpty()) {
                            Text(
                                L10n.tr("当前无活跃 Agent 会话或受管终端进程"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(vertical = 8.dp),
                            )
                        }
                        sortedGroups.forEachIndexed { index, group ->
                            if (index > 0) ResourceRowDivider()
                            val hasChildren = group.sessions.isNotEmpty() || group.processes.isNotEmpty()
                            val expanded = expandedIds[group.id] ?: true
                            val svc = group.primaryService
                            val hasMetrics = group.hasLocalMetrics
                            val hasSparkline = hasMetrics && group.history.size >= 2
                            val hasServiceActions = svc != null && (svc.canRestart || svc.canTerminate)
                            val showSecondaryRow = hasSparkline || hasServiceActions
                            val subtitle = remember(group) {
                                buildList {
                                    if (group.isTerminalGroup) {
                                        val orphans = group.processes.count { it.isOrphan }
                                        if (orphans > 0) add("$orphans ${L10n.tr("个孤儿进程")}")
                                        val rest = group.processes.size - orphans
                                        if (rest > 0) add("$rest ${L10n.tr("个终端进程")}")
                                    } else {
                                        if (svc != null) {
                                            if (svc.status == "attached") add(L10n.tr("桌面端托管"))
                                            else if (svc.status == "starting") add(L10n.tr("启动中"))
                                            if (svc.pid != null) add("PID ${svc.pid}")
                                        }
                                        if (group.sessions.isNotEmpty()) add("${group.sessions.size} ${L10n.tr("个会话")}")
                                        else if (svc != null) add(L10n.tr("空闲"))
                                    }
                                }.joinToString(" · ")
                            }
                            Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                                // Primary row: brand icon + name/subtitle + right-aligned metrics/badge (+ chevron)
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 48.dp)
                                        .let { m -> if (hasChildren) m.clickable { expandedIds = expandedIds + (group.id to !expanded) } else m }
                                        .padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    ResourceGroupIcon(group, palette)
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            if (group.isTerminalGroup) L10n.tr("终端与孤儿进程") else group.label,
                                            style = MaterialTheme.typography.titleSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (subtitle.isNotEmpty()) {
                                            Text(
                                                subtitle,
                                                style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    Column(horizontalAlignment = Alignment.End) {
                                        if (hasMetrics) {
                                            Text(
                                                formatResourceBytes(group.memoryBytes),
                                                style = MaterialTheme.typography.labelLarge.merge(tabularStyle),
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                            Text(
                                                formatResourceCpu(group.cpuPercent),
                                                style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                        } else {
                                            Text(
                                                group.fallbackBadgeText(),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                        }
                                    }
                                    if (hasChildren) {
                                        Icon(
                                            if (expanded) OrbisSymbols.KeyboardArrowDown else OrbisSymbols.ChevronRight,
                                            contentDescription = null,
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }

                                // Secondary row: sparkline trend + service action buttons (never crowds group title)
                                if (showSecondaryRow) {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(start = 28.dp)
                                            .let { m -> if (hasServiceActions) m else m.padding(bottom = 4.dp) },
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        if (hasSparkline) {
                                            ResourceSparkline(
                                                values = group.history,
                                                color = if (group.isTerminalGroup) palette.warning else MaterialTheme.colorScheme.primary,
                                                modifier = Modifier.size(width = 88.dp, height = 20.dp),
                                            )
                                        }
                                        Spacer(Modifier.weight(1f))
                                        if (svc != null && svc.canRestart) {
                                            ResourceActionButton(
                                                label = L10n.tr("重启"),
                                                color = MaterialTheme.colorScheme.primary,
                                                enabled = !actionBusy,
                                                onClick = {
                                                    pendingConfirm = PendingResourceConfirmation(
                                                        title = L10n.tr("重启 {0}？", svc.label),
                                                        detail = L10n.tr("重启期间相关会话连接会短暂重连。"),
                                                        action = buildJsonObject {
                                                            put("kind", "restart_service")
                                                            put("serviceId", svc.id)
                                                        },
                                                        destructive = false,
                                                    )
                                                },
                                            )
                                        }
                                        if (svc != null && svc.canTerminate) {
                                            ResourceActionButton(
                                                label = L10n.tr("结束"),
                                                color = palette.danger,
                                                enabled = !actionBusy,
                                                onClick = {
                                                    pendingConfirm = PendingResourceConfirmation(
                                                        title = L10n.tr("结束 {0}？", svc.label),
                                                        detail = L10n.tr("停止后将在下次打开会话时按需启动。"),
                                                        action = buildJsonObject {
                                                            put("kind", "terminate_service")
                                                            put("serviceId", svc.id)
                                                        },
                                                    )
                                                },
                                            )
                                        }
                                    }
                                }

                                if (hasChildren && expanded) {
                                    Column(Modifier.padding(start = 28.dp, top = 2.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        group.sessions.forEach { sess ->
                                            val wsName = remember(sess.cwd) {
                                                sess.cwd.replace('\\', '/').trimEnd('/').substringAfterLast('/', "")
                                            }
                                            Row(
                                                Modifier
                                                    .fillMaxWidth()
                                                    .heightIn(min = 48.dp)
                                                    .let { m -> if (sess.runtimeId != null && onOpenSession != null) m.clickable { onOpenSession(sess.runtimeId) } else m },
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                NeumorphStatusDot(if (sess.status == "running") palette.success else MaterialTheme.colorScheme.outline, sess.status == "running")
                                                Column(Modifier.weight(1f)) {
                                                    Text(sess.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    val statusLabel = when (sess.status) {
                                                        "running" -> L10n.tr("运行中")
                                                        "starting" -> L10n.tr("启动中")
                                                        else -> L10n.tr("空闲")
                                                    }
                                                    Text(
                                                        buildList {
                                                            add(statusLabel)
                                                            if (wsName.isNotEmpty()) add(wsName)
                                                            if (sess.pid != null) add("PID ${sess.pid}")
                                                        }.joinToString(" · "),
                                                        style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                if (sess.pid != null) {
                                                    Column(horizontalAlignment = Alignment.End) {
                                                        Text(
                                                            formatResourceBytes(sess.memoryBytes),
                                                            style = MaterialTheme.typography.labelMedium.merge(tabularStyle),
                                                            maxLines = 1,
                                                            softWrap = false,
                                                        )
                                                        Text(
                                                            formatResourceCpu(sess.cpuPercent),
                                                            style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                            maxLines = 1,
                                                            softWrap = false,
                                                        )
                                                    }
                                                }
                                                if (sess.canTerminate) {
                                                    ResourceActionButton(
                                                        label = L10n.tr("结束"),
                                                        color = palette.danger,
                                                        enabled = !actionBusy,
                                                        onClick = {
                                                            pendingConfirm = PendingResourceConfirmation(
                                                                title = L10n.tr("结束会话 {0}？", sess.title),
                                                                detail = L10n.tr("会话进程将被结束，历史消息仍会保留。"),
                                                                action = buildJsonObject {
                                                                    put("kind", "terminate_session")
                                                                    put("sessionItemId", sess.id)
                                                                    if (sess.runtimeId != null) put("runtimeId", sess.runtimeId)
                                                                    if (sess.pid != null) put("pid", sess.pid)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            }
                                        }

                                        group.processes.forEach { proc ->
                                            Row(
                                                Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                NeumorphStatusDot(if (proc.isOrphan) palette.warning else palette.success, false)
                                                Column(Modifier.weight(1f)) {
                                                    Text("${proc.label} (PID ${proc.pid})", style = MaterialTheme.typography.bodyMedium.merge(tabularStyle), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    Text(
                                                        (if (proc.isOrphan) "${L10n.tr("孤儿进程")}  " else "") + (proc.cwd ?: proc.command),
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = if (proc.isOrphan) palette.warning else MaterialTheme.colorScheme.onSurfaceVariant,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                Column(horizontalAlignment = Alignment.End) {
                                                    Text(
                                                        formatResourceBytes(proc.memoryBytes),
                                                        style = MaterialTheme.typography.labelMedium.merge(tabularStyle),
                                                        maxLines = 1,
                                                        softWrap = false,
                                                    )
                                                    Text(
                                                        formatResourceCpu(proc.cpuPercent),
                                                        style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        maxLines = 1,
                                                        softWrap = false,
                                                    )
                                                }
                                                if (proc.canTerminate) {
                                                    ResourceActionButton(
                                                        label = L10n.tr("结束"),
                                                        color = palette.danger,
                                                        enabled = !actionBusy,
                                                        onClick = {
                                                            pendingConfirm = PendingResourceConfirmation(
                                                                title = L10n.tr("结束进程 {0}？", "${proc.label} (${proc.pid})"),
                                                                detail = L10n.tr("将验证进程身份并终止其子进程树。"),
                                                                action = buildJsonObject {
                                                                    put("kind", "terminate_process")
                                                                    put("targetId", proc.id)
                                                                    put("pid", proc.pid)
                                                                },
                                                            )
                                                        },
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

                SettingsGroup(L10n.tr("电脑端自身占用"), padding = 0.dp, spacing = 0.dp) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable { hostExpanded = !hostExpanded },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(OrbisSymbols.Computer, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
                            Text(
                                L10n.tr("电脑端服务"),
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (snap.hostSelf.history.size >= 2) {
                                ResourceSparkline(
                                    snap.hostSelf.history,
                                    MaterialTheme.colorScheme.primary,
                                    Modifier.size(width = 56.dp, height = 18.dp),
                                )
                            }
                            Column(horizontalAlignment = Alignment.End) {
                                Text(
                                    formatResourceBytes(snap.hostSelf.total.memoryBytes),
                                    style = MaterialTheme.typography.labelLarge.merge(tabularStyle),
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                                Text(
                                    formatResourceCpu(snap.hostSelf.total.cpuPercent),
                                    style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                            Icon(
                                if (hostExpanded) OrbisSymbols.KeyboardArrowDown else OrbisSymbols.ChevronRight,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        if (hostExpanded) {
                            snap.hostSelf.ui?.let { uiSlice ->
                                HostSliceRow(L10n.tr("桌面界面"), uiSlice, tabularStyle)
                            }
                            HostSliceRow(L10n.tr("服务核心"), snap.hostSelf.core, tabularStyle)
                            if (snap.hostSelf.helpers.pidCount > 0) {
                                HostSliceRow("${L10n.tr("辅助子进程")} (${snap.hostSelf.helpers.pidCount})", snap.hostSelf.helpers, tabularStyle)
                            }
                        }
                    }
                }
            } else {
                // Tab 2: Processes multi-select list
                val terminable = snap.processes.filter { it.canTerminate }
                val activeSelected = selectedIds.intersect(terminable.map { it.id }.toSet())
                SettingsGroup("${L10n.tr("受管进程")} (${snap.processes.size})", padding = 0.dp, spacing = 0.dp) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                        if (terminable.isNotEmpty()) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                ResourceActionButton(
                                    label = if (activeSelected.size == terminable.size) L10n.tr("取消全选") else L10n.tr("全选"),
                                    color = MaterialTheme.colorScheme.primary,
                                    enabled = true,
                                    onClick = {
                                        selectedIds = if (activeSelected.size == terminable.size) emptySet() else terminable.map { it.id }.toSet()
                                    },
                                )
                                if (activeSelected.isNotEmpty()) {
                                    ResourceActionButton(
                                        label = "${L10n.tr("结束已选")} (${activeSelected.size})",
                                        color = palette.danger,
                                        enabled = !actionBusy,
                                        fontWeight = FontWeight.SemiBold,
                                        onClick = {
                                            val chosen = terminable.filter { it.id in activeSelected }
                                            pendingConfirm = PendingResourceConfirmation(
                                                title = L10n.tr("结束已选的 {0} 个进程？", chosen.size.toString()),
                                                detail = L10n.tr("所选受管进程及其子进程树将被立即终止。"),
                                                action = buildJsonObject {
                                                    put("kind", "terminate_processes")
                                                    putJsonArray("targets") {
                                                        chosen.forEach { p ->
                                                            addJsonObject {
                                                                put("targetId", p.id)
                                                                put("pid", p.pid)
                                                            }
                                                        }
                                                    }
                                                },
                                            )
                                        },
                                    )
                                }
                            }
                        }
                        if (snap.processes.isEmpty()) {
                            Text(
                                L10n.tr("当前没有由 Orbis 拉起或托管的子进程"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(vertical = 8.dp),
                            )
                        }
                        snap.processes.forEachIndexed { index, proc ->
                            if (index > 0) ResourceRowDivider()
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                if (proc.canTerminate) {
                                    Checkbox(
                                        checked = proc.id in activeSelected,
                                        onCheckedChange = { checked ->
                                            selectedIds = if (checked) selectedIds + proc.id else selectedIds - proc.id
                                        },
                                    )
                                }
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        "${proc.label}  PID ${proc.pid}",
                                        style = MaterialTheme.typography.bodyMedium.merge(tabularStyle),
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        buildString {
                                            if (proc.isOrphan) append("${L10n.tr("未关联会话")}  ")
                                            append(proc.cwd ?: proc.command)
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (proc.isOrphan) palette.warning else MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Column(horizontalAlignment = Alignment.End) {
                                    Text(
                                        formatResourceBytes(proc.memoryBytes),
                                        style = MaterialTheme.typography.labelMedium.merge(tabularStyle),
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                    Text(
                                        formatResourceCpu(proc.cpuPercent),
                                        style = MaterialTheme.typography.labelSmall.merge(tabularStyle),
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                                if (proc.canTerminate) {
                                    ResourceActionButton(
                                        label = L10n.tr("结束"),
                                        color = palette.danger,
                                        enabled = !actionBusy,
                                        onClick = {
                                            pendingConfirm = PendingResourceConfirmation(
                                                title = L10n.tr("结束进程 {0}？", "${proc.label} (${proc.pid})"),
                                                detail = L10n.tr("将验证进程身份并终止其子进程树。"),
                                                action = buildJsonObject {
                                                    put("kind", "terminate_process")
                                                    put("targetId", proc.id)
                                                    put("pid", proc.pid)
                                                },
                                            )
                                        },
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
private fun ResourceModePill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    NeumorphSurface(
        modifier = modifier
            .heightIn(min = 48.dp)
            .semantics { this.selected = selected },
        shape = RemoteUi.ControlShape,
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = if (selected) 0.55f else 0.35f,
        onClick = onClick,
    ) {
        Box(
            Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun ResourceActionButton(
    label: String,
    color: Color,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    style: TextStyle = MaterialTheme.typography.labelLarge,
    fontWeight: FontWeight = FontWeight.Medium,
) {
    TextButton(
        enabled = enabled,
        onClick = onClick,
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
        modifier = modifier.heightIn(min = 48.dp).defaultMinSize(minWidth = 1.dp),
    ) {
        Text(
            label,
            color = color,
            style = style,
            fontWeight = fontWeight,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun ResourceRowDivider() {
    Box(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .height(1.dp)
            .background(LocalOrbisPalette.current.hairline.copy(alpha = 0.6f)),
    )
}

@Composable
private fun ResourceGroupIcon(group: AgentResourceGroupUi, palette: OrbisPalette) {
    when {
        group.isTerminalGroup -> Icon(
            OrbisSymbols.Terminal,
            contentDescription = null,
            tint = palette.warning,
            modifier = Modifier.size(18.dp),
        )
        group.id == "agent:orbisBot" || group.agentKind == "orbisBot" -> Icon(
            OrbisSymbols.Bot,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.size(18.dp),
        )
        else -> {
            val brand = knownAgentBrand(group.agentKind)
            if (brand != null) {
                AgentIcon(brand, Modifier.size(18.dp))
            } else if (AgentCatalog.isExtKind(group.agentKind)) {
                AgentKindIcon(group.agentKind, Modifier.size(18.dp))
            } else {
                Icon(
                    OrbisSymbols.Computer,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

@Composable
private fun LegendItem(color: Color, label: String, value: String, tabular: TextStyle) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Surface(color = color, shape = CircleShape, modifier = Modifier.size(8.dp)) {}
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            value,
            style = MaterialTheme.typography.labelSmall.merge(tabular),
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun HostSliceRow(title: String, slice: HostSelfSliceUi, tabular: TextStyle) {
    Row(
        Modifier.fillMaxWidth().padding(start = 28.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            buildString {
                append(title)
                if (slice.pid != null) append(" (PID ${slice.pid})")
            },
            style = MaterialTheme.typography.labelMedium.merge(tabular),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            "${formatResourceCpu(slice.cpuPercent)}  ${formatResourceBytes(slice.memoryBytes)}",
            style = MaterialTheme.typography.labelMedium.merge(tabular),
            maxLines = 1,
            softWrap = false,
        )
    }
}
