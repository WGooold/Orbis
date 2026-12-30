package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonPrimitive

/** 只解释共同领域 schema；原生消息、日志和 runtimeId 前缀不参与业务事实。 */
internal fun RemoteState.applyAgentDomainProjection(
    runtimeId: String?,
    sessionId: String?,
    domains: Map<String, AgentStateDomainView>,
    json: Json,
    staticIdentity: Boolean = false,
    parseInteraction: (Json, JsonObject, PendingInteraction?) -> PendingInteraction?,
): RemoteState {
    val id = runtimeId ?: return this
    val existing = runtimes[id] ?: return this
    if (sessionId == null || existing.sessionId != sessionId) return this
    var runtime = existing
    var conversation = conversations[id] ?: RuntimeConversation()
    var commands = capabilities[id]
    var pending = pendingCommands
    // ADR-0049 §7.5：Host 队列是撤回的权威状态；记下这次是否完整、哪些项已投递。
    var queueStamp: Boolean? = null
    var interactionsStamp: Boolean? = null
    var delivered: Set<String> = emptySet()
    try {
        for ((name, domain) in domains) {
            runtime = runtime.copy(domainAvailability = runtime.domainAvailability + (name to domain.availability))
            // unknown/unavailable 保留最后已知值；availability 本身仍已登记在镜像内。
            if (domain.availability != "ready") {
                if (name == "execution") runtime = runtime.copy(status = "unknown", compactionPhase = null,
                    backgroundTasks = runtime.backgroundTasks?.copy(availability = "unknown", truncated = false))
                continue
            }
            val value = domain.value?.takeUnless { it is JsonNull }
            when (name) {
                "identity" -> if (value != null) {
                    val identity = value as? JsonObject ?: error(L10n.tr("identity 不是对象"))
                    require(identity.text("hostId") == null || identity.text("hostId") == hostId)
                    val hydrated = if (staticIdentity && "status" !in identity) JsonObject(identity + ("status" to kotlinx.serialization.json.JsonPrimitive(runtime.status))) else identity
                    val incoming = json.decodeFromJsonElement<RuntimeSummary>(hydrated)
                    require(incoming.runtimeId == id && incoming.sessionId == sessionId)
                    runtime = runtime.copy(name = incoming.name, cwd = incoming.cwd, hostname = incoming.hostname,
                        // Omission is unknown; the empty marker is reserved for an
                        // explicit title clear from a provider notification.
                        sessionName = when {
                            incoming.sessionName == "" -> ""
                            incoming.sessionName?.trim()?.isNotEmpty() == true -> incoming.sessionName.trim()
                            else -> runtime.sessionName
                        },
                        agentKind = incoming.agentKind,
                        codexCatalogId = incoming.codexCatalogId,
                        steerSupported = incoming.steerSupported ?: runtime.steerSupported,
                        promptSuggestion = incoming.promptSuggestion,
                        botRole = incoming.botRole ?: runtime.botRole)
                }
                "execution" -> {
                    val phase = (value as? JsonObject)?.text("phase") ?: error(L10n.tr("execution 缺少 phase"))
                    require(phase in setOf("idle", "running", "waiting_local_interaction"))
                    runtime = runtime.copy(status = phase,
                        executionTurnId = ((value as? JsonObject)?.get("turn") as? JsonObject)?.text("turnId"),
                        compactionPhase = ((value as? JsonObject)?.get("compaction") as? JsonObject)?.text("phase"))
                    val taskValue = (value as? JsonObject)?.get("tasks")?.takeUnless { it is JsonNull }
                    if (taskValue != null) {
                        val tasks = json.decodeFromJsonElement<BackgroundTaskInventory>(taskValue)
                        require(tasks.valid)
                        runtime = runtime.copy(backgroundTasks = tasks.reconciled(runtime.backgroundTasks))
                    } else if ((domain.completeness == "complete" || domain.projectionComplete == true) &&
                        runtime.backgroundTasks != null) {
                        runtime = runtime.copy(backgroundTasks = BackgroundTaskInventory("unknown", runtime.backgroundTasks?.items.orEmpty(), false))
                    }
                    conversation = conversation.copy(waitingLocalInteraction = phase == "waiting_local_interaction")
                }
                "model" -> runtime = if (value == null && domain.completeness == "complete") {
                    runtime.copy(model = null, thinkingLevel = null, currentTurnConfiguration = null,
                        currentTurnConfigurationSupported = null, modelSelection = null)
                } else if (value != null) {
                    val model = value as? JsonObject ?: error(L10n.tr("model 不是对象"))
                    runtime.copy(model = json.decodeFromJsonElement<RuntimeModelInfo>(model), thinkingLevel = model.text("thinkingLevel"),
                        currentTurnConfigurationSupported = (model["currentTurnSupported"] as? JsonPrimitive)?.booleanOrNull,
                        modelSelection = (model["selection"] as? JsonObject)?.let { json.decodeFromJsonElement<SessionConfigurationValues>(it) },
                        currentTurnConfiguration = (model["currentTurn"] as? JsonObject)?.let {
                            json.decodeFromJsonElement<RuntimeTurnConfiguration>(it).copy(thinkingKnown = "thinkingLevel" in it)
                        })
                } else runtime
                "context" -> if (value != null || domain.completeness == "complete") {
                    runtime = runtime.copy(contextUsage = value?.let { json.decodeFromJsonElement<RuntimeContextUsage>(it) })
                }
                "permissions" -> if (value != null || domain.completeness == "complete") {
                    val management = (value as? JsonObject)?.get("management")?.takeUnless { it is JsonNull }
                    runtime = runtime.copy(permissions = null,
                        permissionManagement = management?.let { json.decodeFromJsonElement<RuntimePermissionManagement>(it) })
                }
                "capabilities" -> {
                    val rows = collection(value, domain) ?: continue
                    val incoming = rows.values.map { row ->
                        val command = json.decodeFromJsonElement<RuntimeSlashCommand>(row)
                        val catalog = command.argument?.optionCatalog
                        val cached = commands?.commands?.find { it.name == command.name && it.argument?.optionCatalog == catalog }
                        if (catalog != null && cached?.argument != null) command.copy(argument = command.argument.copy(options = cached.argument.options)) else command
                    }
                    require(incoming.map { it.name }.distinct().size == incoming.size)
                    val all = if (domain.projectionComplete || domain.completeness == "complete") incoming
                        else commands?.commands.orEmpty().associateBy { it.name }.plus(incoming.associateBy { it.name }).values.toList()
                    commands = RuntimeCapabilities(all)
                }
                "interactions" -> {
                    val rows = collection(value, domain) ?: continue
                    val incoming = rows.map { (key, element) ->
                        val request = element as? JsonObject ?: error(L10n.tr("交互不是对象"))
                        val interaction = parseInteraction(json, request, conversation.interactions[key]) ?: error(L10n.tr("交互缺少可回答字段"))
                        require(interaction.requestId == key)
                        // 回答提交是本设备本地状态，不接受共享模型覆盖它。
                        val previous = conversation.interactions[key]
                        key to interaction.copy(submitted = previous?.submitted == true || interaction.submitted,
                            responseCommandId = previous?.responseCommandId, responseError = previous?.responseError)
                    }.toMap()
                    val next = if (domain.projectionComplete || domain.completeness == "complete") incoming else conversation.interactions + incoming
                    interactionsStamp = domain.projectionComplete || domain.completeness == "complete"
                    val removed = conversation.interactions.keys - next.keys
                    pending = pending - removed.mapNotNull { conversation.interactions[it]?.responseCommandId }.toSet()
                    conversation = conversation.copy(interactions = next,
                        interactionNotices = conversation.interactionNotices - removed - incoming.keys)
                }
                "delivery" -> {
                    val rows = collection(value, domain) ?: continue
                    val incoming = rows.map { (key, element) ->
                        val row = element as? JsonObject ?: error(L10n.tr("队列项不是对象"))
                        val queueId = row.text("queueId") ?: error(L10n.tr("队列项缺少身份"))
                        val delivery = row.text("delivery") ?: error(L10n.tr("队列项缺少投递方式"))
                        val state = row.text("state") ?: error(L10n.tr("队列项缺少状态"))
                        require(key == queueId && delivery in setOf("steer", "followUp") && state in setOf("accepted", "delivered", "cancelled", "rejected", "not_cancelable"))
                        key to QueuedMessage(key, row.text("text") ?: error(L10n.tr("队列项缺少正文")), delivery, state, row.text("error"))
                    }.toMap()
                    val inventory = if (domain.projectionComplete || domain.completeness == "complete") incoming else conversation.queuedMessages + incoming
                    queueStamp = domain.projectionComplete || domain.completeness == "complete"
                    delivered = incoming.filterValues { it.state == "delivered" }.keys
                    conversation = conversation.copy(queuedMessages = inventory.filterValues { it.state != "delivered" },
                        deliveredQueueIds = conversation.deliveredQueueIds + inventory.filterValues { it.state == "delivered" }.keys)
                }
            }
        }
    } catch (failure: Exception) {
        return copy(agentProjectionFailure = L10n.tr("会话内容读取失败，请重新加载"))
    }
    val catalog = if (domains["identity"]?.availability == "ready") {
        mergeLiveRuntimeCatalog(sessions, runtime, unifiedCodexHistory)
    } else sessions
    val projected = copy(agentProjectionFailure = null, runtimes = runtimes + (id to runtime), sessions = catalog, conversations = conversations + (id to conversation),
        capabilities = commands?.let { capabilities + (id to it) } ?: capabilities, pendingCommands = pending)
    // `runtime.online` carries no `agentKind`; Codex launch-mode arbitration can settle once `identity` arrives.
    val identified = if (domains["identity"]?.availability == "ready") projected.ledgerRuntimeList(read = null, complete = false) else projected
    val queued = queueStamp?.let { identified.ledgerQueue(id, delivered, it, System.currentTimeMillis()) } ?: identified
    // ADR-0049 §7.5：交互清单是回答的权威状态；model 领域是模型 / 思考级别切换的权威状态。
    val answered = interactionsStamp?.let { queued.ledgerAuthority(OperationKinds.interactionsDomain(id), null, it) } ?: queued
    return if (domains["model"]?.availability == "ready") answered.ledgerAuthority(OperationKinds.modelDomain(id), null, true) else answered
}

private fun collection(value: JsonElement?, domain: AgentStateDomainView): JsonObject? = when {
    value is JsonObject -> value
    value == null && (domain.projectionComplete || domain.completeness == "complete") -> JsonObject(emptyMap())
    value == null -> null
    else -> error(L10n.tr("集合领域不是对象"))
}

internal fun RemoteState.applyHostDomainProjection(domains: Map<String, AgentStateDomainView>, json: Json): RemoteState {
    var state = this
    domains["catalog"]?.takeIf { it.availability == "ready" }?.value?.let { element ->
        val value = element as? JsonObject ?: return@let
        val entries = value["sessions"]?.let { runCatching { json.decodeFromJsonElement<List<SessionCatalogEntry>>(it) }.getOrNull() }
            ?: return@let
        // 不完整目录只增加已知条目；失败后端的缺席不能删除缓存或归档状态。
        val listed = entries.map { it.sessionId }.toSet()
        val rangeComplete = value.text("nextCursor") == null && value["truncated"]?.jsonPrimitive?.booleanOrNull != true
        val completeKinds = if (!rangeComplete) emptySet() else (value["backends"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            .filter { it["complete"]?.jsonPrimitive?.booleanOrNull == true }.mapNotNull { it.text("kind") }.toSet()
        val onlineDirectoryIds = state.runtimes.values.mapNotNull { it.directorySessionId }.toSet()
        val supersededWireIds = state.runtimes.values.mapNotNull { rt ->
            rt.sessionId?.takeIf { rt.codexCatalogId != null && it != rt.codexCatalogId }
        }.toSet()
        val incomingNormalized = entries.map(SessionCatalogEntry::withInferredAgentKind).filter { entry ->
            supportsGeminiWeb(kind = entry.agentKind, runtimeId = entry.sessionId, negotiated = state.geminiWebNegotiated)
        }
        val normalizedCurrent = state.sessions.mapValues { (_, row) -> row.withInferredAgentKind() }.filterValues { entry ->
            supportsGeminiWeb(kind = entry.agentKind, runtimeId = entry.sessionId, negotiated = state.geminiWebNegotiated)
        }
        val shadowIndex = buildUnifiedCodexShadowIndex(
            (normalizedCurrent + incomingNormalized.associateBy(SessionCatalogEntry::sessionId)).values,
        )
        val merged = normalizedCurrent.filterValues { entry ->
            if (entry.sessionId in listed) return@filterValues true
            if (entry.sessionId in supersededWireIds && (entry.isUnverifiedRuntimeStub || entry.isRuntimeOnlyPlaceholder)) {
                return@filterValues false
            }
            if (entry.sessionId in onlineDirectoryIds) return@filterValues true
            if (isPhantomCodexStub(entry, shadowIndex, onlineDirectoryIds)) return@filterValues false
            if (entry.isUnverifiedRuntimeStub && completeKinds.isNotEmpty()) return@filterValues false
            val effectiveKind = entry.agentKind ?: "pi"
            if (state.unifiedCodexHistory && "codex" in completeKinds && entry.isRuntimeOnlyPlaceholder &&
                effectiveKind in setOf("codex", "codexDesktop") && !isCodexCatalogId(entry.sessionId)) {
                return@filterValues false
            }
            // Local history is not evidence of active directory membership. Leave the transcript alone.
            if (state.unifiedCodexHistory && "codex" in completeKinds && effectiveKind == "codex" &&
                isCodexCatalogId(entry.sessionId) && entry.archived != true) return@filterValues false
            if (entry.hasHistoryCache) return@filterValues true
            effectiveKind !in completeKinds ||
                (effectiveKind in setOf("codex", "codexDesktop") &&
                    isCodexCatalogId(entry.sessionId) != state.unifiedCodexHistory &&
                    !entry.isRuntimeOnlyPlaceholder)
        }.toMutableMap()
        for (entry in incomingNormalized) {
            val previous = merged[entry.sessionId]
            merged[entry.sessionId] = mergeSessionCatalogEntry(previous, entry)
        }
        // ADR-0049 §7.5：完整目录是归档的权威状态。
        state = state.copy(sessions = merged).ledgerAuthority(OperationKinds.CATALOG_DOMAIN, null, true)
    }
    domains["backends"]?.let { backends ->
        val value = backends.value.takeIf { backends.availability == "ready" } as? JsonObject
        state = state.copy(openClawBackendAdvice = value?.takeIf { state.e2eReady && state.openClawNegotiated }?.let(::openClawBackendAdvice))
        if (value == null) return@let
        fun kinds(key: String) = (value[key] as? JsonArray)?.mapNotNull { it.jsonPrimitive.contentOrNull }?.toSet()
            ?.let { if (state.geminiWebNegotiated) it else it - GEMINI_WEB_KIND }
        state = state.copy(supportedAgents = kinds("agents") ?: state.supportedAgents,
            launchableAgents = kinds("launchableAgents") ?: state.launchableAgents,
            openCodeAvailability = openCodeAvailability(value),
            codexDesktop = value["codexDesktop"]?.takeUnless { it is JsonNull }?.let {
                runCatching { json.decodeFromJsonElement<CodexDesktopAttach>(it) }.getOrNull()
            },
            agyDesktop = value["agyDesktop"]?.takeUnless { it is JsonNull }?.let {
                runCatching { json.decodeFromJsonElement<CodexDesktopAttach>(it) }.getOrNull()
            },
            geminiWeb = if (state.geminiWebNegotiated) value["geminiWeb"]?.takeUnless { it is JsonNull }?.let {
                runCatching { json.decodeFromJsonElement<GeminiWebAttach>(it) }.getOrNull()
            }?.takeIf { it.valid } else null)
    }
    domains["providers"]?.let { providersDomain ->
        if (providersDomain.availability != "ready") {
            state = state.settleProviderDomainRead()
            return@let
        }
        val rows = ((providersDomain.value as? JsonObject)?.get("providers") as? JsonArray) ?: run {
            state = state.settleProviderDomainRead()
            return@let
        }
        val current = mutableMapOf<String, String>()
        val catalogs = mutableMapOf<String, List<AgentProvider>>()
        val authenticated = mutableMapOf<String, Boolean?>()
        val problems = mutableMapOf<String, String>()
        for (row in rows.filterIsInstance<JsonObject>()) {
            val kind = row.text("agentKind") ?: continue
            authenticated[kind] = (row["authenticated"] as? kotlinx.serialization.json.JsonPrimitive)?.booleanOrNull
            row.text("modelProvider")?.takeIf(String::isNotBlank)?.let { current[kind] = it }
            val profiles = row["profiles"] as? JsonArray
            if (profiles == null || row.text("availability")?.let { it != "ready" } == true ||
                row["profilesTruncated"]?.jsonPrimitive?.booleanOrNull == true) {
                problems[kind] = L10n.tr("供应商清单尚未就绪，请刷新后重试"); continue
            }
            val providers = profiles.filterIsInstance<JsonObject>().mapNotNull { profile ->
                val id = profile.text("id")?.takeIf { it.isNotBlank() && it.length <= 128 } ?: return@mapNotNull null
                AgentProvider(id, kind, profile.text("name") ?: id, profile["enabled"]?.jsonPrimitive?.booleanOrNull == true,
                    profile.text("mode") == "additive", profile["globalDefault"]?.jsonPrimitive?.booleanOrNull == true,
                    profile["subscriptionSupported"]?.jsonPrimitive?.booleanOrNull == true,
                    profile["official"]?.jsonPrimitive?.booleanOrNull == true || profile["subscriptionSupported"]?.jsonPrimitive?.booleanOrNull == true)
            }
            if (providers.size != profiles.size || providers.size > 64 || providers.map { it.id }.toSet().size != providers.size) {
                problems[kind] = L10n.tr("供应商清单格式无法识别，请刷新后重试"); continue
            }
            catalogs[kind] = providers
            if (row["switching"]?.jsonPrimitive?.booleanOrNull == true) problems[kind] = L10n.tr("电脑正在切换供应商")
        }
        var providerState = state.agentProviders.settleDomainRead()
        catalogs[providerState.kind]?.let { providers ->
            providerState = providerState.copy(providers = providers)
        }
        state = state.copy(currentProviders = current, providerCatalogs = catalogs, providerAuthenticated = authenticated,
            providerCatalogProblems = problems, agentProviders = providerState)
        // The Host's provider projection is partial. Only a verified list for this Agent can invalidate its quota owner.
        for ((kind, providers) in catalogs) {
            val owner = state.subscriptionQuotas[kind]?.providerId ?: providerState.quotaProviderId?.takeIf {
                (providerState.quotaKind ?: providerState.kind) == kind
            }
            if (owner != null && providers.none { it.id == owner && it.enabled && it.subscriptionSupported }) {
                state = state.clearProviderQuota(kind)
            }
        }
    }
    return state
}

private fun JsonObject.text(key: String): String? = (get(key) as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull
