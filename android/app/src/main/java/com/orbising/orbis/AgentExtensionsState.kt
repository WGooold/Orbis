package com.orbising.orbis

import kotlinx.serialization.json.*

data class AgentExtensionTargetInfo(
    val target: String,
    val installed: Boolean,
    val remote: Boolean,
    val supportsMcp: Boolean,
    val supportsSkills: Boolean,
    val mcpReloadEffect: String,
    val skillReloadEffect: String,
)

data class AgentExtensionBinding(
    val target: String,
    val enabled: Boolean,
    val state: String,
    val detail: String? = null,
)

data class AgentSkillItem(
    val id: String,
    val directory: String,
    val name: String,
    val description: String? = null,
    val source: String,
    val targets: List<AgentExtensionBinding>,
    val origin: String = "user",
)

data class AgentMcpItem(
    val id: String,
    val name: String,
    val transport: String,
    val endpointSummary: String,
    val envKeys: List<String>,
    val headerKeys: List<String>,
    val description: String? = null,
    val source: String,
    val targets: List<AgentExtensionBinding>,
    val origin: String = "user",
)

data class AgentUnmanagedExtension(
    val kind: String,
    val target: String,
    val id: String,
    val name: String,
    val transport: String? = null,
    val description: String? = null,
    val origin: String = "user",
)

data class AgentExtensionsSnapshot(
    val revision: Long,
    val skillDeployMode: String,
    val targets: List<AgentExtensionTargetInfo>,
    val skills: List<AgentSkillItem>,
    val mcpServers: List<AgentMcpItem>,
    val unmanaged: List<AgentUnmanagedExtension>,
) {
    val builtinCount: Int
        get() = mcpServers.count { it.origin == "builtin" } +
            skills.count { it.origin == "builtin" } +
            unmanaged.count { it.origin == "builtin" }

    val driftedCount: Int
        get() = mcpServers.filter { it.origin != "builtin" }.sumOf { s -> s.targets.count { it.state == "drifted" } } +
            skills.filter { it.origin != "builtin" }.sumOf { s -> s.targets.count { it.state == "drifted" } }
}

data class AgentExtensionsSync(
    val available: Boolean = false,
    val snapshot: AgentExtensionsSnapshot? = null,
    val requestId: String? = null,
    val notice: String? = null,
) {
    fun disconnected() = AgentExtensionsSync()
}

private fun JsonObject.str(key: String): String? =
    (get(key) as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull

private fun JsonObject.bool(key: String): Boolean? =
    (get(key) as? JsonPrimitive)?.booleanOrNull

private fun JsonObject.strList(key: String): List<String> =
    (get(key) as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull }

private fun parseBindings(array: JsonArray?): List<AgentExtensionBinding>? {
    if (array == null) return emptyList()
    return array.map { elem ->
        val obj = elem as? JsonObject ?: return null
        val target = obj.str("target")?.takeIf { it.isNotBlank() } ?: return null
        val enabled = obj.bool("enabled") ?: return null
        val state = obj.str("state")?.takeIf { it.isNotBlank() } ?: return null
        AgentExtensionBinding(target, enabled, state, obj.str("detail"))
    }
}

internal fun parseAgentExtensionsSnapshot(raw: JsonObject?): AgentExtensionsSnapshot? {
    if (raw == null) return null
    val revision = (raw["revision"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L } ?: return null
    val deployMode = raw.str("skillDeployMode") ?: "auto"
    val targets = (raw["targets"] as? JsonArray).orEmpty().mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val target = obj.str("target") ?: return@mapNotNull null
        AgentExtensionTargetInfo(
            target = target,
            installed = obj.bool("installed") == true,
            remote = obj.bool("remote") == true,
            supportsMcp = obj.bool("supportsMcp") == true,
            supportsSkills = obj.bool("supportsSkills") == true,
            mcpReloadEffect = obj.str("mcpReloadEffect") ?: "next_session",
            skillReloadEffect = obj.str("skillReloadEffect") ?: "next_session",
        )
    }
    val skills = (raw["skills"] as? JsonArray).orEmpty().map { elem ->
        val obj = elem as? JsonObject ?: return null
        val id = obj.str("id")?.takeIf { it.isNotBlank() } ?: return null
        val dir = obj.str("directory")?.takeIf { it.isNotBlank() } ?: id
        val name = obj.str("name")?.takeIf { it.isNotBlank() } ?: id
        val bindings = parseBindings(obj["targets"] as? JsonArray) ?: return null
        val origin = if (obj.str("origin") == "builtin") "builtin" else "user"
        AgentSkillItem(id, dir, name, obj.str("description"), obj.str("source") ?: "manual", bindings, origin)
    }
    val mcpServers = (raw["mcpServers"] as? JsonArray).orEmpty().map { elem ->
        val obj = elem as? JsonObject ?: return null
        val id = obj.str("id")?.takeIf { it.isNotBlank() } ?: return null
        val name = obj.str("name")?.takeIf { it.isNotBlank() } ?: id
        val transport = obj.str("transport") ?: "stdio"
        val endpoint = obj.str("endpointSummary") ?: transport
        val bindings = parseBindings(obj["targets"] as? JsonArray) ?: return null
        val origin = if (obj.str("origin") == "builtin") "builtin" else "user"
        AgentMcpItem(
            id = id,
            name = name,
            transport = transport,
            endpointSummary = endpoint,
            envKeys = obj.strList("envKeys"),
            headerKeys = obj.strList("headerKeys"),
            description = obj.str("description"),
            source = obj.str("source") ?: "manual",
            targets = bindings,
            origin = origin,
        )
    }
    val unmanaged = (raw["unmanaged"] as? JsonArray).orEmpty().mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val kind = obj.str("kind") ?: return@mapNotNull null
        val target = obj.str("target") ?: return@mapNotNull null
        val id = obj.str("id") ?: return@mapNotNull null
        val origin = if (obj.str("origin") == "builtin") "builtin" else "user"
        AgentUnmanagedExtension(kind, target, id, obj.str("name") ?: id, obj.str("transport"), obj.str("description"), origin)
    }
    return AgentExtensionsSnapshot(revision, deployMode, targets, skills, mcpServers, unmanaged)
}

internal fun AgentExtensionsSync.withSnapshot(
    incoming: AgentExtensionsSnapshot,
    requestId: String?,
    status: String?,
    message: String?,
): AgentExtensionsSync {
    if (!available) return this
    if (requestId != null && requestId != this.requestId) return this
    val currentRev = snapshot?.revision ?: -1L
    val nextSnapshot = if (incoming.revision >= currentRev) incoming else snapshot
    val nextNotice = when {
        status == "conflict" -> message?.takeIf { it.isNotBlank() } ?: L10n.tr("扩展配置已在其他设备更新，请确认后重试")
        requestId != null -> message?.takeIf { it.isNotBlank() }
        else -> notice
    }
    return copy(
        snapshot = nextSnapshot,
        requestId = if (requestId != null && requestId == this.requestId) null else this.requestId,
        notice = nextNotice,
    )
}
