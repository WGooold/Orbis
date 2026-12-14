/* global Qt:readonly */
// Display projection only. Keep the original items (including old rounds) for actions and the dock.
function personalItem(item, delegating) {
    return item.status === "needs_you" && !(delegating && item.origin !== "watched" &&
        item.pendingAction && item.pendingAction.kind === "approval" &&
        item.pendingAction.options?.[0]?.id !== "delegate_mcp_always")
}

function personalGroup(card, delegating) {
    if (card.status === "draft") return true
    if (card.status !== "needs_you") return false
    const pending = card.members.filter(it => it.status === "needs_you")
    return !pending.length || pending.some(it => personalItem(it, delegating)) ||
        (card.group.nodes || []).some(n => n.status === "needs_you" && !pending.some(it => it.id === n.itemId))
}

function project(items, groups, delegating) {
    const cards = []
    const byId = new Map()
    const legacyOwners = new Map()
    for (const group of groups) {
        if (!group.groupId || byId.has(group.groupId)) continue
        const card = { group: group, members: [], status: group.status }
        if (group.status !== "cancelled") cards.push(card)
        byId.set(group.groupId, card)
        for (const node of group.nodes || []) {
            if (!node.itemId) continue
            const previous = legacyOwners.get(node.itemId)
            legacyOwners.set(node.itemId, previous === undefined || previous === card ? card : null)
        }
    }

    const standalone = []
    const visibleItems = []
    const runtimes = new Set()
    let watched = 0
    let hasSettledMember = false
    for (const item of items) {
        if (item.runtimeId) runtimes.add(item.runtimeId)
        // Never reassign a truncated group to another one on the strength of a stale node link.
        const owner = item.pipelineGroupId ? byId.get(item.pipelineGroupId) : legacyOwners.get(item.id)
        // Older Hosts also send cancelled groups. Keep their ownership links, but not their dock actions.
        if (item.origin !== "watched" && owner && owner.status === "cancelled") continue
        visibleItems.push(item)
        if (item.origin === "watched" || !owner) {
            standalone.push(item)
            if (item.origin === "watched") ++watched
        } else {
            owner.members.push(item)
            if (item.status === "completed" || item.status === "failed") hasSettledMember = true
        }
    }
    for (const card of cards) {
        if (card.status !== "draft" && (card.members.some(it => it.status === "needs_you") ||
                (card.status === "running" && (card.group.nodes || []).some(n => n.status === "needs_you")))) {
            card.status = "needs_you"
        }
    }
    const entries = cards.concat(standalone)
    return {
        groups: cards, items: standalone, visibleItems: visibleItems, runtimes: runtimes, watched: watched,
        running: entries.filter(it => it.status === "running").length,
        personal: cards.filter(card => personalGroup(card, delegating)).length +
            standalone.filter(it => personalItem(it, delegating)).length,
        pending: entries.filter(it => it.status === "needs_you" || it.status === "draft").length,
        completed: entries.filter(it => !isActive(it)).length,
        // The Host bulk action operates on *all* items, not just the visible cards.
        canClear: standalone.some(it => !isActive(it)) || cards.some(c => !isActive(c) && String(c.group.groupId || "").startsWith("dispatch:"))
    }
}

function isActive(entry) {
    return entry.status === "running" || entry.status === "needs_you" || entry.status === "draft"
}

function filter(entries, mode) {
    if (mode === "all") return entries
    return entries.filter(it => isActive(it) === (mode === "active"))
}

function statusLabel(status) {
    switch (status) {
    case "draft": return "草案待确认"
    case "completed": return "已完成"
    case "running": return "执行中"
    case "needs_you": return "待确认"
    case "failed": return "失败"
    case "skipped": return "已跳过"
    case "rejected": return "已驳回"
    case "cancelled": return "已取消"
    default: return "排队中"
    }
}

function creationTime(createdAt, watched) {
    if (!(createdAt > 0)) return ""
    const date = new Date(Number(createdAt))
    if (!isFinite(date.getTime())) return ""
    return (watched ? "开始跟踪于 " : "创建于 ") + Qt.formatDateTime(date, "yyyy-MM-dd hh:mm")
}

function progress(card, displayName) {
    const group = card.group
    const nodes = group.nodes || []
    const parts = [nodes.filter(n => n.status === "completed").length + "/" + nodes.length]
    if (group.currentRound > 1) parts.push("第 " + group.currentRound + " 轮")
    function stage(node) {
        const status = node.status === "completed" && node.verdict === "request_changes" ? "rejected" : node.status
        const label = status === "running" && node.role === "reviewer" ? "审查中" : statusLabel(status)
        return displayName(node.agentKind) + " " + label
    }
    const pending = card.members.find(it => it.status === "needs_you")
    if (card.status === "needs_you" && pending) {
        parts.push(displayName(pending.agentKind) + " 待确认")
    } else if (card.status !== "running") {
        if (card.status === "needs_you" && nodes.some(n => n.verdict === "request_changes")) parts.push("已驳回")
        parts.push(statusLabel(card.status))
    } else if (nodes.length === 2 && (nodes[1].dependsOn || []).includes(nodes[0].nodeId)) {
        parts.push(stage(nodes[0]) + " → " + stage(nodes[1]))
    } else if (nodes.length === 2 && (nodes[0].dependsOn || []).includes(nodes[1].nodeId)) {
        parts.push(stage(nodes[1]) + " → " + stage(nodes[0]))
    } else {
        const active = nodes.filter(n => n.status === "running" || n.status === "rejected" || n.verdict === "request_changes")
        parts.push(active.slice(0, 2).map(stage).join(" + ") || statusLabel(card.status))
    }
    return parts.join("  ")
}

// Mirror the canvas gates: a graph may have several independent pick_one joins.
function canPickWinner(group, node) {
    if (!node || node.status !== "completed") return false
    const nodes = group.nodes || []
    const settled = n => n && ["completed", "failed", "skipped"].includes(n.status)
    const gates = nodes.filter(n => n.joinMode === "pick_one")
    const targeted = n => gates.some(g => (g.dependsOn || []).includes(n.nodeId))
    if (targeted(node)) {
        return gates.some(g => g.status === "queued" && !g.selectedUpstreamId
            && (g.dependsOn || []).includes(node.nodeId)
            && g.dependsOn.every(id => settled(nodes.find(n => n.nodeId === id))))
    }
    const contestants = nodes.filter(n => n.role === "contestant" && !targeted(n))
    return node.role === "contestant" && !group.winnerNodeId && contestants.length >= 2 && contestants.every(settled)
}
