package com.orbising.orbis

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

data class AgentProvider(val id: String, val kind: String, val name: String, val enabled: Boolean, val additive: Boolean, val globalDefault: Boolean = false, val subscriptionSupported: Boolean = false, val official: Boolean = false) {
    val removable: Boolean get() = kind == "pi" && enabled && additive
}
data class AgentProvidersState(
    val kind: String = "codex",
    val hostId: String? = null,
    val requestId: String? = null,
    val providers: List<AgentProvider> = emptyList(),
    val loading: Boolean = false,
    val notice: String? = null,
    val error: String? = null,
    val pendingRemovals: List<AgentProvider> = emptyList(),
    val removalCount: Int = 0,
    val quotaRequestId: String? = null,
    val quotaProviderId: String? = null,
    val quota: SubscriptionQuota? = null,
    val quotaError: String? = null,
    val quotaKind: String? = null,
    val quotaGenerations: Map<String, Long> = emptyMap(),
)

internal fun RemoteState.providersForKind(kind: String): List<AgentProvider> =
    providerCatalogs[kind] ?: agentProviders.providers.takeIf { agentProviders.kind == kind && agentProviders.hostId == hostId }.orEmpty()

internal fun RemoteState.currentProviderForKind(kind: String): AgentProvider? {
    val enabled = providersForKind(kind).filter { it.enabled }
    return enabled.firstOrNull { it.globalDefault } ?: enabled.singleOrNull()
}

internal fun RemoteState.providerNameForKind(kind: String): String {
    currentProviderForKind(kind)?.let { return it.name }
    if (providerCatalogProblems[kind] != null) return L10n.tr("尚未读取")
    val list = providersForKind(kind)
    if (list.isEmpty()) {
        if (providerAuthenticated[kind] == false) return L10n.tr("未登录")
        return if (kind in providerCatalogs) L10n.tr("未配置") else L10n.tr("尚未读取")
    }
    val enabled = list.filter { it.enabled }
    return if (enabled.isEmpty()) L10n.tr("未启用供应商") else enabled.joinToString(L10n.tr("、")) { it.name }
}

internal val AgentProvidersState.hasActiveMutation: Boolean
    get() = requestId != null || pendingRemovals.isNotEmpty()

internal fun AgentProvidersState.settleDomainRead(): AgentProvidersState =
    if (!loading || hasActiveMutation) this else copy(loading = false)

internal fun RemoteState.settleProviderDomainRead(): RemoteState {
    val settled = agentProviders.settleDomainRead()
    return if (settled === agentProviders) this else copy(agentProviders = settled)
}

internal fun RemoteState.canUseProviders(kind: String): Boolean =
    e2eReady &&
        connection == RelayConnection.ONLINE &&
        !agentProviders.hasActiveMutation &&
        agentProviders.quotaRequestId == null &&
        providerCatalogProblems[kind] == null &&
        providersForKind(kind).isNotEmpty()

data class ProviderQuotaSnapshot(val providerId: String, val quota: SubscriptionQuota?, val error: String? = null)

data class SubscriptionWindow(val name: String, val remainingPercent: Double?, val resetsAt: Long?)
data class SubscriptionQuotaPool(val id: String, val label: String, val windows: List<SubscriptionWindow>)
data class SubscriptionQuota(val checkedAt: Long, val windows: List<SubscriptionWindow>, val pools: List<SubscriptionQuotaPool> = emptyList())

internal fun parseSubscriptionQuota(value: JsonObject): SubscriptionQuota? {
    val checkedAt = (value["checkedAt"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 } ?: return null
    fun parseWindows(value: JsonElement): List<SubscriptionWindow>? {
        val rows = value as? JsonArray ?: return null
        if (rows.size != 2) return null
        val windows = rows.map { item ->
            val row = item as? JsonObject ?: return null
            val name = (row["name"] as? JsonPrimitive)?.contentOrNull ?: return null
            val remaining = if (row["remainingPercent"] == JsonNull) null else
                (row["remainingPercent"] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() && it in 0.0..100.0 } ?: return null
            val resetsAt = if (row["resetsAt"] == JsonNull) null else
                (row["resetsAt"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0 } ?: return null
            SubscriptionWindow(name, remaining, resetsAt)
        }
        return windows.takeIf { it.map(SubscriptionWindow::name).toSet() == setOf("five_hour", "seven_day") }
    }
    val windows = parseWindows(value["windows"] ?: return null) ?: return null
    val pools = if (value["pools"] == null) emptyList() else {
        val rows = value["pools"] as? JsonArray ?: return null
        if (rows.size > 32) return null
        rows.map { item ->
            val pool = item as? JsonObject ?: return null
            val id = (pool["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() && it.length <= 256 } ?: return null
            val label = (pool["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() && it.length <= 128 } ?: return null
            val poolWindows = parseWindows(pool["windows"] ?: return null) ?: return null
            SubscriptionQuotaPool(id, label, poolWindows)
        }.also { if (it.map(SubscriptionQuotaPool::id).toSet().size != it.size) return null }
    }
    return SubscriptionQuota(checkedAt, windows, pools)
}

internal fun RemoteState.beginSubscriptionQuery(provider: AgentProvider, request: String): RemoteState {
    val previous = subscriptionQuotas[provider.kind]?.takeIf { it.providerId == provider.id }
    return copy(subscriptionQuotas = subscriptionQuotas +
        (provider.kind to ProviderQuotaSnapshot(provider.id, previous?.quota)),
        agentProviders = agentProviders.copy(hostId = hostId, quotaRequestId = request,
            quotaProviderId = provider.id, quotaKind = provider.kind, quota = previous?.quota, quotaError = null))
}

internal fun RemoteState.failSubscriptionQuery(request: String, error: String): RemoteState {
    val current = agentProviders
    if (current.quotaRequestId != request || current.hostId != hostId) return this
    val kind = current.quotaKind ?: current.kind
    val id = current.quotaProviderId ?: return this
    val previous = subscriptionQuotas[kind]?.takeIf { it.providerId == id }?.quota
    return copy(subscriptionQuotas = subscriptionQuotas + (kind to ProviderQuotaSnapshot(id, previous, error)),
        agentProviders = current.copy(quotaRequestId = null, quota = previous, quotaError = error))
}

// Preserve the last successful reading through a disconnect; views and request state share one result.
internal fun RemoteState.interruptSubscriptionQuery(): RemoteState = agentProviders.quotaRequestId?.let {
    failSubscriptionQuery(it, L10n.tr("连接已断开，请重新查询配额"))
} ?: this

internal fun RemoteState.withSubscriptionResult(message: JsonObject): RemoteState {
    val current = agentProviders
    val request = message["requestId"]?.jsonPrimitive?.contentOrNull ?: return this
    val id = message["id"]?.jsonPrimitive?.contentOrNull ?: return this
    val kind = current.quotaKind ?: current.kind
    if (request != current.quotaRequestId || id != current.quotaProviderId || current.hostId != hostId ||
        message["kind"]?.jsonPrimitive?.contentOrNull != kind) return this
    val knownProviders = providerCatalogs[kind] ?: current.providers.takeIf {
        current.kind == kind && kind !in providerCatalogProblems && it.isNotEmpty()
    }
    // A temporary catalog gap does not disown a query registered for a known configuration.
    val matchesProvider = knownProviders?.any { it.id == id && it.enabled && it.subscriptionSupported }
        ?: (subscriptionQuotas[kind]?.providerId == id)
    if (!matchesProvider) return this
    val failure = (message["error"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank)
    val quota = (message["quota"] as? JsonObject)?.let(::parseSubscriptionQuota)
    val error = failure ?: if (quota == null) L10n.tr("配额数据格式无法识别，请升级 Host 后重试") else null
    if (error != null) return failSubscriptionQuery(request,
        feedbackFailureText(error, L10n.tr("配额查询失败，请重试")))
    return copy(subscriptionQuotas = subscriptionQuotas + (kind to ProviderQuotaSnapshot(id, quota)),
        agentProviders = current.copy(quotaRequestId = null, quota = quota, quotaError = null))
}

internal fun RemoteState.clearProviderQuota(kind: String? = null): RemoteState {
    val bumpedGenerations = if (kind == null) {
        val affected = subscriptionQuotas.keys +
            listOfNotNull(agentProviders.quotaKind, agentProviders.kind) +
            agentProviders.quotaGenerations.keys
        affected.associateWith { k -> (agentProviders.quotaGenerations[k] ?: 0L) + 1L }
    } else {
        agentProviders.quotaGenerations + (kind to (agentProviders.quotaGenerations[kind] ?: 0L) + 1L)
    }
    val resetCurrentQuota = kind == null || (agentProviders.quotaKind ?: agentProviders.kind) == kind
    return copy(
        subscriptionQuotas = if (kind == null) emptyMap() else subscriptionQuotas - kind,
        agentProviders = if (resetCurrentQuota) {
            agentProviders.copy(
                quotaRequestId = null,
                quotaProviderId = null,
                quotaKind = null,
                quota = null,
                quotaError = null,
                quotaGenerations = bumpedGenerations,
            )
        } else {
            agentProviders.copy(quotaGenerations = bumpedGenerations)
        },
    )
}

internal fun AgentProvidersState.stopOperation(error: String): AgentProvidersState = copy(
    requestId = null, loading = false, pendingRemovals = emptyList(), removalCount = 0,
    error = if (removalCount > 0) L10n.tr("批量移除已停止：{0}", error) else error,
)

internal fun AgentProvidersState.canRemove(providers: List<AgentProvider>, expectedHostId: String?): Boolean =
    expectedHostId != null && hostId == expectedHostId && !loading && error == null &&
        providers.isNotEmpty() && providers.map { it.id }.distinct().size == providers.size &&
        providers.all { it.removable && it.kind == kind && it in this.providers }

internal fun RemoteState.withProviderResult(message: JsonObject): RemoteState {
    val request = message["requestId"]?.jsonPrimitive?.contentOrNull
    val kind = message["kind"]?.jsonPrimitive?.contentOrNull
    val current = agentProviders
    if (request == null || request != current.requestId || kind != current.kind || current.hostId != hostId) return this
    val failure = message["error"]?.jsonPrimitive?.contentOrNull
    if (failure != null) return copy(agentProviders = current.stopOperation(failure))
    val remaining = current.pendingRemovals.drop(1)
    val notice = message["notice"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank)
    return copy(agentProviders = current.copy(requestId = null, loading = remaining.isNotEmpty(), pendingRemovals = remaining,
        error = null, notice = if (current.removalCount > 0 && remaining.isEmpty())
            L10n.tr("已移除 {0} 个供应商。", current.removalCount) + notice.orEmpty() else notice,
        removalCount = if (remaining.isEmpty()) 0 else current.removalCount))
}
