import Foundation

let hostResourcesFeature = "host.resources.v1"

func readyAdmitsHostResources(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostResourcesFeature)
}

struct ResourceOwnerSplitUi: Equatable {
    let hostBytes: Int64
    let agentBytes: Int64
    let terminalBytes: Int64
}

struct HostMemorySummaryUi: Equatable {
    let metricKind: String
    let trackedBytes: Int64
    let totalBytes: Int64
    let availableBytes: Int64
    let usedBytes: Int64
    let usedRatio: Double
    let committedBytes: Int64?
    let cpuCores: Int
    let totalCpuPercent: Double
    let loadAvg1m: Double
    let ownerSplit: ResourceOwnerSplitUi
}

struct HostSelfSliceUi: Equatable {
    let pid: Int?
    let pidCount: Int
    let cpuPercent: Double
    let memoryBytes: Int64
}

struct HostSelfResourceGroupUi: Equatable {
    let total: HostSelfSliceUi
    let history: [Int64]
    let ui: HostSelfSliceUi?
    let core: HostSelfSliceUi
    let helpers: HostSelfSliceUi
}

struct SessionResourceItemUi: Identifiable, Equatable {
    let id: String
    let runtimeId: String?
    let sessionId: String?
    let agentKind: String
    let title: String
    let cwd: String
    let status: String
    let pid: Int?
    let pidCount: Int
    let cpuPercent: Double
    let memoryBytes: Int64
    let canTerminate: Bool
    let terminateMode: String
}

struct ManagedProcessItemUi: Identifiable, Equatable {
    let id: String
    let pid: Int
    let ppid: Int
    let label: String
    let command: String
    let cwd: String?
    let agentKind: String?
    let sessionId: String?
    let sessionTitle: String?
    let kind: String
    let isOrphan: Bool
    let pidCount: Int
    let cpuPercent: Double
    let memoryBytes: Int64
    let canTerminate: Bool
}

struct WorkspaceResourceGroupUi: Identifiable, Equatable {
    let id: String
    let cwd: String
    let name: String
    let isUnattributed: Bool
    let cpuPercent: Double
    let memoryBytes: Int64
    let history: [Int64]
    let sessions: [SessionResourceItemUi]
    let processes: [ManagedProcessItemUi]
}

struct SharedServiceResourceItemUi: Identifiable, Equatable {
    let id: String
    let agentKind: String
    let label: String
    let pid: Int?
    let pidCount: Int
    let status: String
    let cpuPercent: Double
    let memoryBytes: Int64
    let canTerminate: Bool
    let canRestart: Bool
}

struct HostResourceSnapshotUi: Equatable {
    let timestamp: Int64
    let platform: String
    let summary: HostMemorySummaryUi
    let hostSelf: HostSelfResourceGroupUi
    let workspaces: [WorkspaceResourceGroupUi]
    let sharedServices: [SharedServiceResourceItemUi]
    let processes: [ManagedProcessItemUi]
    let orphanCount: Int
}

private func resInt64(_ any: Any?, default def: Int64 = 0) -> Int64 {
    if let v = any as? Int64 { return v }
    if let v = any as? Int { return Int64(v) }
    if let v = any as? NSNumber { return v.int64Value }
    if let v = any as? Double, v.isFinite { return Int64(v) }
    return def
}

private func resInt(_ any: Any?, default def: Int = 0) -> Int {
    if let v = any as? Int { return v }
    if let v = any as? NSNumber { return v.intValue }
    if let v = any as? Double, v.isFinite { return Int(v) }
    return def
}

private func resDouble(_ any: Any?, default def: Double = 0) -> Double {
    if let v = any as? Double, v.isFinite { return v }
    if let v = any as? NSNumber { return v.doubleValue }
    if let v = any as? Int { return Double(v) }
    return def
}

func parseHostResourceSnapshot(_ raw: [String: Any]) -> HostResourceSnapshotUi? {
    guard let sumDict = raw["summary"] as? [String: Any],
          let selfDict = raw["hostSelf"] as? [String: Any] else { return nil }

    let splitDict = sumDict["ownerSplit"] as? [String: Any] ?? [:]
    let summary = HostMemorySummaryUi(
        metricKind: sumDict["metricKind"] as? String ?? "rss",
        trackedBytes: resInt64(sumDict["trackedBytes"]),
        totalBytes: max(1, resInt64(sumDict["totalBytes"], default: 1)),
        availableBytes: resInt64(sumDict["availableBytes"]),
        usedBytes: resInt64(sumDict["usedBytes"]),
        usedRatio: resDouble(sumDict["usedRatio"]),
        committedBytes: sumDict["committedBytes"] == nil || sumDict["committedBytes"] is NSNull ? nil : resInt64(sumDict["committedBytes"]),
        cpuCores: max(1, resInt(sumDict["cpuCores"], default: 1)),
        totalCpuPercent: resDouble(sumDict["totalCpuPercent"]),
        loadAvg1m: resDouble(sumDict["loadAvg1m"]),
        ownerSplit: ResourceOwnerSplitUi(
            hostBytes: resInt64(splitDict["hostBytes"]),
            agentBytes: resInt64(splitDict["agentBytes"]),
            terminalBytes: resInt64(splitDict["terminalBytes"])
        )
    )

    func parseSlice(_ any: Any?) -> HostSelfSliceUi? {
        guard let d = any as? [String: Any] else { return nil }
        let pidVal = d["pid"] == nil || d["pid"] is NSNull ? nil : resInt(d["pid"])
        return HostSelfSliceUi(
            pid: pidVal,
            pidCount: resInt(d["pidCount"]),
            cpuPercent: resDouble(d["cpuPercent"]),
            memoryBytes: resInt64(d["memoryBytes"])
        )
    }

    func parseHistory(_ any: Any?) -> [Int64] {
        (any as? [Any] ?? []).map { resInt64($0) }
    }

    let emptySlice = HostSelfSliceUi(pid: nil, pidCount: 0, cpuPercent: 0, memoryBytes: 0)
    let hostSelf = HostSelfResourceGroupUi(
        total: parseSlice(selfDict["total"]) ?? emptySlice,
        history: parseHistory(selfDict["history"]),
        ui: parseSlice(selfDict["ui"]),
        core: parseSlice(selfDict["core"]) ?? emptySlice,
        helpers: parseSlice(selfDict["helpers"]) ?? emptySlice
    )

    func parseProcess(_ d: [String: Any]) -> ManagedProcessItemUi? {
        guard let id = d["id"] as? String else { return nil }
        return ManagedProcessItemUi(
            id: id,
            pid: resInt(d["pid"]),
            ppid: resInt(d["ppid"]),
            label: d["label"] as? String ?? "process",
            command: d["command"] as? String ?? "",
            cwd: d["cwd"] as? String,
            agentKind: d["agentKind"] as? String,
            sessionId: d["sessionId"] as? String,
            sessionTitle: d["sessionTitle"] as? String,
            kind: d["kind"] as? String ?? "terminal",
            isOrphan: d["isOrphan"] as? Bool ?? false,
            pidCount: max(1, resInt(d["pidCount"], default: 1)),
            cpuPercent: resDouble(d["cpuPercent"]),
            memoryBytes: resInt64(d["memoryBytes"]),
            canTerminate: d["canTerminate"] as? Bool ?? false
        )
    }

    let workspaces = (raw["workspaces"] as? [[String: Any]] ?? []).compactMap { w -> WorkspaceResourceGroupUi? in
        guard let id = w["id"] as? String else { return nil }
        let sessions = (w["sessions"] as? [[String: Any]] ?? []).compactMap { s -> SessionResourceItemUi? in
            guard let sid = s["id"] as? String else { return nil }
            let pidVal = s["pid"] == nil || s["pid"] is NSNull ? nil : resInt(s["pid"])
            return SessionResourceItemUi(
                id: sid,
                runtimeId: s["runtimeId"] as? String,
                sessionId: s["sessionId"] as? String,
                agentKind: s["agentKind"] as? String ?? "pi",
                title: s["title"] as? String ?? "Session",
                cwd: s["cwd"] as? String ?? "",
                status: s["status"] as? String ?? "idle",
                pid: pidVal,
                pidCount: resInt(s["pidCount"]),
                cpuPercent: resDouble(s["cpuPercent"]),
                memoryBytes: resInt64(s["memoryBytes"]),
                canTerminate: s["canTerminate"] as? Bool ?? false,
                terminateMode: s["terminateMode"] as? String ?? "none"
            )
        }
        let procs = (w["processes"] as? [[String: Any]] ?? []).compactMap(parseProcess)
        return WorkspaceResourceGroupUi(
            id: id,
            cwd: w["cwd"] as? String ?? "",
            name: w["name"] as? String ?? "",
            isUnattributed: w["isUnattributed"] as? Bool ?? false,
            cpuPercent: resDouble(w["cpuPercent"]),
            memoryBytes: resInt64(w["memoryBytes"]),
            history: parseHistory(w["history"]),
            sessions: sessions,
            processes: procs
        )
    }

    let services = (raw["sharedServices"] as? [[String: Any]] ?? []).compactMap { sv -> SharedServiceResourceItemUi? in
        guard let id = sv["id"] as? String else { return nil }
        let pidVal = sv["pid"] == nil || sv["pid"] is NSNull ? nil : resInt(sv["pid"])
        return SharedServiceResourceItemUi(
            id: id,
            agentKind: sv["agentKind"] as? String ?? "codex",
            label: sv["label"] as? String ?? "",
            pid: pidVal,
            pidCount: resInt(sv["pidCount"]),
            status: sv["status"] as? String ?? "running",
            cpuPercent: resDouble(sv["cpuPercent"]),
            memoryBytes: resInt64(sv["memoryBytes"]),
            canTerminate: sv["canTerminate"] as? Bool ?? false,
            canRestart: sv["canRestart"] as? Bool ?? false
        )
    }

    let processes = (raw["processes"] as? [[String: Any]] ?? []).compactMap(parseProcess)

    return HostResourceSnapshotUi(
        timestamp: resInt64(raw["timestamp"]),
        platform: raw["platform"] as? String ?? "other",
        summary: summary,
        hostSelf: hostSelf,
        workspaces: workspaces,
        sharedServices: services,
        processes: processes,
        orphanCount: resInt(raw["orphanCount"])
    )
}

func buildHostResourcesReadMessage(protocolVersion: Int, requestId: String) -> [String: Any] {
    [
        "type": "host.resources.read",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
    ]
}

func buildHostResourcesActionMessage(protocolVersion: Int, requestId: String, action: [String: Any]) -> [String: Any] {
    [
        "type": "host.resources.action",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "action": action,
    ]
}

func formatResourceBytes(_ bytes: Int64) -> String {
    if bytes <= 0 { return "0 MB" }
    let gb = 1024.0 * 1024.0 * 1024.0
    let mb = 1024.0 * 1024.0
    let value = Double(bytes)
    if value >= gb {
        return String(format: value >= 10 * gb ? "%.1f GB" : "%.2f GB", locale: Locale(identifier: "en_US_POSIX"), value / gb)
    }
    if value >= mb {
        return "\(Int((value / mb).rounded())) MB"
    }
    return "\(max(1, Int((value / 1024.0).rounded()))) KB"
}

func formatResourceCpu(_ pct: Double) -> String {
    String(format: "%.1f%%", locale: Locale(identifier: "en_US_POSIX"), max(0, pct))
}
