// Shared by the QML editor and its behavioral tests. No Host/native writes.
var nativeKinds = ["opencode", "openclaw", "hermes", "kimiCode"]
function isNative(kind) { return nativeKinds.indexOf(kind) >= 0 }
// The provider's identifier is its key in the Agent's own file, next to other enabled providers.
function ownsKey(kind) { return kind === "pi" || isNative(kind) }
function nativeFile(kind) { return ({opencode: "opencode.json", openclaw: "openclaw.json", hermes: "config.yaml", kimiCode: "config.toml"})[kind] || "models.json" }
function hasMaxTokens(kind) { return kind !== "hermes" && kind !== "codex" }
function apiFormats(kind) {
    var common = ["openai-completions", "openai-responses", "anthropic-messages"]
    return kind === "opencode" ? common.concat(["google-generative-ai", "bedrock-converse-stream"])
        : kind === "hermes" ? common.concat(["bedrock-converse-stream"])
        : kind === "kimiCode" ? ["kimi"].concat(common, ["google-generative-ai", "vertexai"])
        : [""].concat(common, ["google-generative-ai", "bedrock-converse-stream"])
}

function newModel(kind, id, name) {
    var defaultVision = kind === "codex" && id ? !/^(deepseek-(chat|reasoner)|qwq-32b)$/i.test(String(id).split("/").pop()) : false
    var model = {id: id || "", name: name || id || "", input: defaultVision ? ["text", "image"] : ["text"], contextWindow: kind === "dsh" ? 262144 : kind === "kimiCode" ? 131072 : "", maxTokens: kind === "dsh" ? 32768 : ""}
    if (kind === "dsh") model.reasoningEfforts = defaultReasoningEfforts()
    else model.reasoning = kind === "codex"
    return model
}

function defaultReasoningEfforts() {
    return {off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max"}
}

function reasoningMode(value) {
    return value === undefined ? "inherit" : value === false ? "disabled" : "custom"
}

function editReasoningEffort(current, level, value, enabled) {
    var next = Object.assign({}, current && typeof current === "object" ? current : {})
    if (!enabled) delete next[level]
    else next[level] = level === "off" && !value.trim() ? null : value.trim()
    return Object.keys(next).length ? next : false
}

function applyDiscoveredModels(kind, current, selected, defaultModel, index) {
    if (!selected.length) return {models: current, defaultModel: defaultModel}
    var models = current.slice()
    if (index >= 0) {
        if (index >= models.length) return {error: "模型行已变化，请重新选择。"}
        var id = selected[0].id
        if (models.some(function(row, position) { return position !== index && row.id === id })) return {error: "该模型已在目录中，请选择其他模型。"}
        var previous = models[index]
        // Changing an ID keeps capabilities and explicit names from that row.
        models[index] = Object.assign({}, previous, {id: id, name: !previous.name || previous.name === previous.id ? selected[0].name || id : previous.name})
        return {models: models, defaultModel: !defaultModel || defaultModel === previous.id ? id : defaultModel}
    }
    models = models.filter(function(row) { return typeof row.id === "string" && row.id.trim().length > 0 })
    selected.forEach(function(row) {
        if (!row.id || models.some(function(existing) { return existing.id === row.id })) return
        models.push(newModel(kind, row.id, row.name))
    })
    return {models: models, defaultModel: defaultModel || selected[0].id}
}

function matchesProvider(provider, query) {
    var normalized = query.trim().toLowerCase()
    return !normalized || [provider.name, provider.id, provider.notes, provider.websiteUrl].join(" ").toLowerCase().indexOf(normalized) >= 0
}

function reorderedIds(providers, source, target) {
    var ids = providers.map(function(provider) { return provider.id })
    var from = ids.indexOf(source), to = ids.indexOf(target)
    if (from < 0 || to < 0 || from === to) return null
    ids.splice(to, 0, ids.splice(from, 1)[0])
    return ids
}

function matchesPreset(preset, groupFilter, query) {
    if (groupFilter && groupFilter !== "all" && (preset.group || "cloud_router") !== groupFilter) return false
    var normalized = (query || "").trim().toLowerCase()
    if (!normalized) return true
    return [preset.familyName, preset.name, preset.variantLabel, preset.websiteUrl, preset.id].join(" ").toLowerCase().indexOf(normalized) >= 0
}

function presetFamilies(presets, groupFilter, query) {
    var families = [], byId = {}
    for (var i = 0; i < (presets || []).length; ++i) {
        var preset = presets[i]
        if (!matchesPreset(preset, groupFilter, query)) continue
        var fid = preset.familyId || preset.id
        if (!byId[fid]) {
            byId[fid] = { familyId: fid, familyName: preset.familyName || preset.name, group: preset.group || "cloud_router", websiteUrl: preset.websiteUrl || "", variants: [] }
            families.push(byId[fid])
        }
        byId[fid].variants.push(preset)
    }
    return families
}

function familyForPreset(presets, presetId) {
    if (!presetId || presetId === "custom") return null
    var target = null
    for (var i = 0; i < (presets || []).length; ++i) {
        if (presets[i].id === presetId) { target = presets[i]; break }
    }
    if (!target) return null
    var fid = target.familyId || target.id, variants = []
    for (var j = 0; j < presets.length; ++j) {
        if ((presets[j].familyId || presets[j].id) === fid) variants.push(presets[j])
    }
    return { familyId: fid, familyName: target.familyName || target.name, websiteUrl: target.websiteUrl || "", current: target, variants: variants }
}

function codexCatalogToModels(catalog) {
    return (catalog || []).map(function(entry) {
        var id = entry.model || ""
        var modalities = Array.isArray(entry.inputModalities) && entry.inputModalities.length
            ? entry.inputModalities.slice()
            : (/^(deepseek-(chat|reasoner)|qwq-32b)$/i.test(String(id).split("/").pop()) ? ["text"] : ["text", "image"])
        var levels = Array.isArray(entry.reasoningLevels) ? entry.reasoningLevels : null
        var reasoning = levels ? !(levels.length === 1 && levels[0] === "none") : true
        var row = {
            id: id,
            name: entry.displayName || id,
            input: modalities.indexOf("image") >= 0 ? ["text", "image"] : ["text"],
            contextWindow: entry.contextWindow === undefined ? "" : entry.contextWindow,
            maxTokens: "",
            reasoning: reasoning,
            codexExtra: JSON.parse(JSON.stringify(entry))
        }
        return row
    })
}

function modelsToCodexCatalog(models) {
    return (models || []).map(function(row) {
        var base = row.codexExtra && typeof row.codexExtra === "object" ? JSON.parse(JSON.stringify(row.codexExtra)) : {}
        base.model = (row.id || "").trim()
        if (row.name && row.name.trim() && row.name.trim() !== base.model) base.displayName = row.name.trim()
        else delete base.displayName
        if (row.contextWindow !== undefined && row.contextWindow !== "") base.contextWindow = Number(row.contextWindow)
        else delete base.contextWindow
        base.inputModalities = Array.isArray(row.input) && row.input.indexOf("image") >= 0 ? ["text", "image"] : ["text"]
        if (row.reasoning === false) {
            base.reasoningLevels = ["none"]
            base.defaultReasoningLevel = "none"
        } else if (Array.isArray(base.reasoningLevels) && base.reasoningLevels.length === 1 && base.reasoningLevels[0] === "none") {
            delete base.reasoningLevels
            delete base.defaultReasoningLevel
        }
        return base
    })
}

function promoteModel(models, index) {
    if (!Array.isArray(models) || index <= 0 || index >= models.length) return models
    var next = models.slice()
    var picked = next.splice(index, 1)[0]
    next.unshift(picked)
    return next
}
