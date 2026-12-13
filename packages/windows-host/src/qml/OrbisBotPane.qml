import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog
import "BotAvatarCatalog.js" as BotAvatarCatalog
import "BotWorkbench.js" as Workbench

Item {
    id: root
    objectName: "orbisBotPane"
    required property var controller
    signal openProvidersRequested()
    readonly property var snapshot: controller && controller.hostBot ? controller.hostBot : ({})
    readonly property var dispatchItems: workbench.visibleItems
    property string activeCollabGroupId: ""
    // Repeater delegates are recreated on every live snapshot, even while a worker is running.
    property var expandedGroupIds: []
    property var expandedSettlementIds: []
    onLiveBotIdChanged: {
        expandedGroupIds = []
        expandedSettlementIds = []
        activeCollabGroupId = ""
    }
    readonly property var activeCollabGroup: {
        for (const card of workbench.groups) {
            if (card.group.groupId === activeCollabGroupId) return card.group
        }
        return null
    }
    readonly property var settledRecords: (snapshot.settledRecords || []).slice().sort(
        (a, b) => (b.settledAt || 0) - (a.settledAt || 0))
    readonly property var deskDigest: snapshot.deskDigest || ({})
    readonly property var externalSessions: deskDigest.externalSessions || []
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("bot") >= 0
    readonly property bool reading: activityKinds.indexOf("botRead") >= 0

    property string taskFilter: "all"

    readonly property var avatarCatalog: BotAvatarCatalog.catalog

    readonly property string liveBotId: snapshot.botId || (controller ? controller.selectedBotId : "default") || "default"
    readonly property bool liveIsDefault: snapshot.isDefault !== false && liveBotId === "default"
    readonly property var botList: snapshot.bots || []
    readonly property var botTemplates: snapshot.templates || []
    readonly property var liveProjectDirs: snapshot.projectDirs || []
    readonly property var knownDirectories: snapshot.knownDirectories || []
    readonly property bool liveEnabled: snapshot.enabled !== false
    readonly property string liveName: snapshot.name || "Orbis Bot"
    readonly property string liveSpecialty: snapshot.specialty || "全部工作区"
    readonly property string liveAvatarId: snapshot.avatarId || "mochi"
    readonly property string liveHomeDir: snapshot.homeDir || ""
    readonly property string liveDecisionMode: snapshot.decisionMode || "manual"
    readonly property bool receiptPending: Boolean(primaryNeedsYouItem?.pendingAction?.requestId?.startsWith("receipt-")
        && primaryNeedsYouItem.pendingAction.options?.[0]?.id === "resubmit_receipt")
    readonly property bool dockSelection: receiptPending || (primaryNeedsYouItem?.pendingAction?.kind === "approval"
        && primaryNeedsYouItem.pendingAction.options?.[0]?.id === "delegate_mcp_always")
    readonly property bool deliveryPending: Boolean(primaryNeedsYouItem && primaryNeedsYouItem.pendingAction && String(primaryNeedsYouItem.pendingAction.requestId).startsWith("delivery-"))
    readonly property bool liveDelegation: snapshot.allowApprovalDelegation === true
    readonly property var workerPermissionSettings: snapshot.codexWorkerPermissionSettings || []
    readonly property bool liveLookAroundEnabled: snapshot.lookAroundEnabled === true
    readonly property int liveLookAroundInterval: Number(snapshot.lookAroundIntervalMinutes || 120)
    readonly property bool liveDocsReady: snapshot.soul !== undefined || snapshot.memory !== undefined
    readonly property string liveModelId: snapshot.modelId ? String(snapshot.modelId) : ""
    readonly property string liveModelLabel: snapshot.modelLabel ? String(snapshot.modelLabel) : ""
    readonly property bool liveModelReady: snapshot.modelReady !== false
    readonly property string liveThinkingLevel: snapshot.thinkingLevel || ""
    readonly property var supportedThinkingLevels: liveModelReady ? (snapshot.supportedThinkingLevels || []) : []
    readonly property var availableModels: snapshot.availableModels || []

    property string loadedBotId: ""
    property int loadedRevision: -1

    readonly property var workbench: Workbench.project(snapshot.items || [], snapshot.collabGroups || [], liveDelegation)
    readonly property int runningCount: workbench.running
    readonly property int needsYouCount: workbench.pending
    readonly property int completedCount: workbench.completed
    readonly property var unwatchedExternalSessions: externalSessions.filter(it => !it.watched && !workbench.runtimes.has(it.runtimeId))
    readonly property var filteredExternalSessions: taskFilter === "done" ? [] : unwatchedExternalSessions
    readonly property var filteredCollabGroups: Workbench.filter(workbench.groups, taskFilter)
    readonly property var filteredDispatchItems: Workbench.filter(workbench.items, taskFilter)
    readonly property bool workbenchEmpty: !workbench.items.length && !workbench.groups.length && !unwatchedExternalSessions.length
    readonly property string workbenchSummary: {
        const parts = []
        const dispatched = workbench.items.length - workbench.watched
        if (workbench.groups.length) parts.push(workbench.groups.length + " 个协作组")
        if (dispatched) parts.push(dispatched + " 项任务")
        if (workbench.watched) parts.push(workbench.watched + " 项跟踪")
        return parts.join(" · ")
    }
    readonly property var primaryNeedsYouItem: {
        return dispatchItems.find(it => Workbench.personalItem(it, liveDelegation) && (it.agentKind !== "claude" || it.pendingAction)) ||
            dispatchItems.find(it => Workbench.personalItem(it, liveDelegation)) ||
            dispatchItems.find(it => it.status === "needs_you") || null
    }
    readonly property bool localClaudeWait: !!primaryNeedsYouItem && primaryNeedsYouItem.agentKind === "claude" && !primaryNeedsYouItem.pendingAction
    implicitHeight: studioGrid.implicitHeight
    Layout.fillWidth: true

    function agentDisplayName(kind) {
        return AgentCatalog.botDisplayName(kind)
    }

    function shortPath(path) {
        if (!path) return ""
        const m = path.match(/^\/Users\/[^/]+(\/.*)?$/)
        if (m) return "~" + (m[1] || "")
        return path
    }

    function syncFromSnapshot() {
        const rev = snapshot.revision !== undefined ? Number(snapshot.revision) : -1
        const bid = liveBotId
        if (rev < 0) return
        if (rev === loadedRevision && bid === loadedBotId) return
        loadedBotId = bid
        loadedRevision = rev
    }

    function savePatch(patch) {
        if (busyWrite || loadedRevision < 0) return
        const payload = { botId: liveBotId, expectedRevision: loadedRevision }
        const keys = Object.keys(patch)
        for (let i = 0; i < keys.length; ++i) {
            payload[keys[i]] = patch[keys[i]]
        }
        controller.saveBot(payload)
    }

    function saveWorkerPermission(id, value) {
        if (loadedBotId !== liveBotId || reading) return
        const values = {}
        for (const setting of workerPermissionSettings) {
            const selected = setting.id === id ? value : setting.currentValue
            if (selected) values[setting.id] = selected
        }
        savePatch({ codexWorkerPermissions: values })
    }

    function effectiveBotStatus(enabledFlag, st, runCnt, needCnt) {
        if (enabledFlag === false) return "offline"
        if (needCnt > 0 || st === "needs_you") return "needs_you"
        if (runCnt > 0 || st === "running") return "running"
        return "idle"
    }

    function thinkingLabel(level) {
        const labels = { off: "关闭", minimal: "极简", low: "敏捷", medium: "均衡", high: "深入", xhigh: "超深", max: "最大" }
        return labels[level] || level
    }

    function heroModelSummary() {
        if (!liveModelReady) return "未配置模型"
        let base = ""
        if (!liveModelId) {
            base = liveModelLabel ? liveModelLabel : "自动模型"
        } else {
            for (let i = 0; i < availableModels.length; ++i) {
                const item = availableModels[i]
                if (item && item.id === liveModelId) {
                    base = item.label || item.modelId || liveModelId
                    break
                }
            }
            if (!base) base = liveModelLabel || liveModelId
        }
        return liveThinkingLevel ? base + " · " + thinkingLabel(liveThinkingLevel) : base
    }

    function currentModelSummary() {
        if (!liveModelReady) return "未检测到可用模型凭据"
        if (!liveModelId) {
            return liveModelLabel ? ("自动跟随 · " + liveModelLabel) : "自动跟随默认供应商"
        }
        for (let i = 0; i < availableModels.length; ++i) {
            const item = availableModels[i]
            if (item && item.id === liveModelId) {
                const p = item.providerLabel || item.provider || ""
                return (item.label || item.modelId || liveModelId) + (p ? (" · " + p) : "")
            }
        }
        return liveModelLabel || liveModelId
    }

    function statusText() {
        if (!liveEnabled) return "未启用"
        if (needsYouCount > 0) return needsYouCount + (localClaudeWait ? " 个等待处理" : " 个等待审批")
        if (runningCount > 0) return runningCount + " 项进行中"
        if (snapshot.status === "running") return "思考中"
        if (!liveModelReady) return "等待配置模型"
        return "空闲"
    }

    function statusColor() {
        if (!liveEnabled) return Theme.inkFaint
        if (needsYouCount > 0 || snapshot.status === "needs_you") return Theme.warning
        if (runningCount > 0 || snapshot.status === "running") return Theme.success
        if (!liveModelReady) return Theme.warning
        return Theme.inkMuted
    }

    function rosterSubtitle(bot) {
        if (bot.enabled === false) return "已暂停"
        const need = bot.id === root.liveBotId ? root.needsYouCount : Number(bot.needsYouCount || 0)
        const run = bot.id === root.liveBotId ? root.runningCount : Number(bot.runningCount || 0)
        if (need > 0) return need + " 项待确认"
        if (run > 0) return run + " 项进行中"
        if (bot.specialty && String(bot.specialty).trim().length > 0) return String(bot.specialty).trim()
        return "空闲待命"
    }

    function itemStatusLabel(status, isWatched) {
        if (status === "needs_you") return "待确认"
        if (status === "running") return isWatched ? "跟踪中" : "执行中"
        if (status === "failed") return "异常待检"
        return isWatched ? "原会话就绪" : "待验收"
    }

    function itemStatusColor(status) {
        if (status === "needs_you") return Theme.warning
        if (status === "running") return Theme.success
        if (status === "failed") return Theme.danger
        return Theme.accent
    }

    function pathBasename(p) {
        const s = String(p || "").trim().replace(/[\\/]+$/, "")
        if (!s) return "project"
        const parts = s.split(/[\\/]/)
        return parts[parts.length - 1] || s
    }

    function expandLocalDirPath(rawPath) {
        let s = String(rawPath || "").trim().replace(/^["']+|["']+$/g, "")
        if (!s) return ""
        if (s === "~" || s.indexOf("~/") === 0 || s.indexOf("~\\") === 0) {
            const hm = String(root.liveHomeDir || "").match(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/)
            if (hm && hm[1]) {
                s = hm[1] + s.slice(1)
            }
        }
        if (s.length > 1) s = s.replace(/[\/]+$/, "")
        return s
    }

    function openCreateBotDialog() {
        newBotNameField.text = ""
        createBotPopup.selectedDirs = []
        createBotPopup.selectedAvatarId = "rocket"
        createBotPopup.open()
    }

    Component.onCompleted: {
        if (controller && controller.bridgeReady && snapshot.revision === undefined) {
            controller.loadBot()
        }
        syncFromSnapshot()
    }

    Connections {
        target: root.controller
        function onHostBotChanged() {
            root.syncFromSnapshot()
        }
    }

    // ─── Master-Detail Bot Studio Layout ─────────────────────────────────────
    GridLayout {
        id: studioGrid
        width: parent.width
        columns: root.width >= 680 ? 2 : 1
        columnSpacing: 16
        rowSpacing: 16

        // ─── LEFT COLUMN: Bot Team Roster ────────────────────────────────────
        Card {
            id: botRosterCard
            objectName: "botFleetBar"
            Layout.preferredWidth: studioGrid.columns === 2 ? 248 : -1
            Layout.minimumWidth: 0
            Layout.fillWidth: studioGrid.columns === 1
            Layout.alignment: Qt.AlignTop
            padding: 12
            contentWidth: availableWidth
            contentHeight: rosterCol.implicitHeight

            ColumnLayout {
                id: rosterCol
                width: botRosterCard.availableWidth
                spacing: 10

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8

                    Label {
                        text: "Bot 团队"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.DemiBold
                    }

                    Rectangle {
                        implicitHeight: 22
                        implicitWidth: Math.max(22, Theme.capsuleWidth(22, countLbl.implicitWidth, false, false, 0, 0))
                        radius: 11
                        color: Theme.surfaceLift
                        border.width: 1
                        border.color: Theme.hairline
                        Label {
                            id: countLbl
                            anchors.centerIn: parent
                            text: String(Math.max(1, root.botList.length))
                            color: Theme.inkMuted
                            font.pixelSize: 11
                            font.weight: Font.DemiBold
                            font.features: ({ "tnum": 1 })
                        }
                    }

                    Item { Layout.fillWidth: true }

                    AbstractButton {
                        id: createBotIconBtn
                        objectName: "createBotBtn"
                        implicitWidth: 28
                        implicitHeight: 28
                        padding: 0
                        hoverEnabled: true
                        enabled: !root.busyWrite && root.controller && root.controller.bridgeReady
                        Accessible.name: "新建 Bot"
                        onClicked: root.openCreateBotDialog()
                        background: Rectangle {
                            radius: Theme.concentricRadius(Theme.radiusLg, botRosterCard.padding)
                            color: createBotIconBtn.pressed ? Theme.accentSoft : (createBotIconBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                            border.width: 1
                            border.color: createBotIconBtn.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline
                        }
                        contentItem: Item {
                            SymbolIcon {
                                anchors.centerIn: parent
                                name: "add"
                                color: createBotIconBtn.hovered ? Theme.accent : Theme.ink
                                width: 15
                                height: 15
                            }
                        }
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 6

                    Repeater {
                        model: root.botList
                        delegate: AbstractButton {
                            id: rosterItem
                            required property var modelData
                            readonly property string itemBotId: modelData.id || "default"
                            readonly property bool selected: itemBotId === root.liveBotId
                            readonly property int pendingCount: itemBotId === root.liveBotId ? root.needsYouCount : Number(modelData.needsYouCount || 0)
                            readonly property int activeCount: itemBotId === root.liveBotId ? root.runningCount : Number(modelData.runningCount || 0)
                            readonly property string itemStatus: root.effectiveBotStatus(modelData.enabled, modelData.status, activeCount, pendingCount)
                            objectName: "botChip_" + itemBotId
                            Layout.fillWidth: true
                            implicitHeight: 62
                            leftPadding: 12
                            rightPadding: 12
                            topPadding: 0
                            bottomPadding: 0
                            hoverEnabled: true
                            onClicked: if (root.controller) root.controller.selectBot(itemBotId)

                            background: Rectangle {
                                radius: Theme.concentricRadius(Theme.radiusLg, botRosterCard.padding)
                                color: rosterItem.selected
                                    ? Theme.surfaceTop
                                    : (rosterItem.hovered ? Qt.alpha(Theme.surfaceTop, 0.65) : "transparent")
                                border.width: rosterItem.selected ? 1.5 : 1
                                border.color: rosterItem.selected
                                    ? Qt.alpha(Theme.accent, 0.5)
                                    : (rosterItem.hovered ? Theme.hairline : "transparent")

                                Rectangle {
                                    visible: rosterItem.selected
                                    width: 3
                                    height: 24
                                    radius: 1.5
                                    color: Theme.accent
                                    anchors.left: parent.left
                                    anchors.leftMargin: 4
                                    anchors.verticalCenter: parent.verticalCenter
                                }
                            }

                            contentItem: Item {
                                clip: true
                                RowLayout {
                                    anchors.fill: parent
                                    spacing: 10

                                OrbisBotAvatar {
                                    Layout.preferredWidth: 42
                                    Layout.preferredHeight: 42
                                    avatarId: modelData.avatarId || "mochi"
                                    status: rosterItem.itemStatus
                                    showStatusDot: true
                                    ringColor: rosterItem.selected ? Theme.surfaceTop : Theme.surfaceLift
                                }

                                ColumnLayout {
                                    Layout.fillWidth: true
                                    Layout.minimumWidth: 0
                                    spacing: 2

                                    Label {
                                        Layout.fillWidth: true
                                        text: modelData.name || rosterItem.itemBotId
                                        color: rosterItem.selected ? Theme.ink : Theme.ink
                                        font.pixelSize: Theme.label
                                        font.weight: rosterItem.selected ? Font.DemiBold : Font.Medium
                                        elide: Text.ElideRight
                                    }

                                    Label {
                                        Layout.fillWidth: true
                                        text: root.rosterSubtitle(modelData)
                                        color: rosterItem.pendingCount > 0 ? Theme.warning
                                            : (rosterItem.activeCount > 0 ? Theme.success : Theme.inkMuted)
                                        font.pixelSize: 11
                                        elide: Text.ElideRight
                                    }
                                }

                                Rectangle {
                                    visible: rosterItem.pendingCount > 0
                                    implicitHeight: 20
                                    implicitWidth: Math.max(20, Theme.capsuleWidth(20, rosterBadgeLbl.implicitWidth, false, false, 0, 0))
                                    radius: 10
                                    color: Theme.warning
                                    Label {
                                        id: rosterBadgeLbl
                                        anchors.centerIn: parent
                                        text: String(rosterItem.pendingCount)
                                        color: "#FFFFFF"
                                        font.pixelSize: 11
                                        font.weight: Font.DemiBold
                                        font.features: ({ "tnum": 1 })
                                    }
                                }
                                }
                            }
                        }
                    }
                }

            }
        }

        // ─── RIGHT COLUMN: Focused Bot Workspace ─────────────────────────────
        ColumnLayout {
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.minimumWidth: 0
            Layout.alignment: Qt.AlignTop
            spacing: 16

            // 1. Compact Focused Bot Hero Card
            Card {
                id: botHeaderCard
                objectName: "botHeaderCard"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                padding: 16
                contentWidth: availableWidth
                contentHeight: heroCol.implicitHeight

                ColumnLayout {
                    id: heroCol
                    width: botHeaderCard.availableWidth
                    spacing: 10

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 14

                        OrbisBotAvatar {
                            objectName: "botHeaderMascot"
                            Layout.preferredWidth: 52
                            Layout.preferredHeight: 52
                            avatarId: root.liveAvatarId
                            interactive: !root.busyWrite && root.loadedRevision >= 0
                            showStatusDot: true
                            ringColor: Theme.surfaceLift
                            status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                            animated: status === "running"
                            onClicked: avatarPickerPopup.open()
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 6

                            RowLayout {
                                id: heroTitleRow
                                Layout.fillWidth: true
                                spacing: 10

                                Label {
                                    Layout.maximumWidth: Math.max(72, heroTitleRow.width - botStatusCapsule.implicitWidth - 10)
                                    text: root.liveName
                                    color: Theme.ink
                                    font.pixelSize: Theme.title
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                }

                                Rectangle {
                                    id: botStatusCapsule
                                    implicitHeight: 24
                                    implicitWidth: Theme.capsuleWidth(24, statusPillRow.implicitWidth, true, false, 8, 0)
                                    radius: 12
                                    color: Qt.alpha(root.statusColor(), Theme.dark ? 0.18 : 0.10)
                                    border.width: 1
                                    border.color: Qt.alpha(root.statusColor(), 0.28)
                                    RowLayout {
                                        id: statusPillRow
                                        anchors.verticalCenter: parent.verticalCenter
                                        anchors.left: parent.left
                                        anchors.leftMargin: Theme.capsuleIconPadding(24, 8)
                                        anchors.right: parent.right
                                        anchors.rightMargin: Theme.capsuleTextPadding(24)
                                        spacing: 6
                                        StatusDot {
                                            color: root.statusColor()
                                            idle: !root.liveEnabled || (root.snapshot.status !== "running" && root.runningCount === 0 && root.needsYouCount === 0)
                                            syncing: root.liveEnabled && root.needsYouCount === 0 && (root.snapshot.status === "running" || root.runningCount > 0)
                                        }
                                        Label {
                                            objectName: "botStatusLabel"
                                            text: root.statusText()
                                            color: root.statusColor()
                                            font.pixelSize: Theme.caption
                                            font.weight: Font.DemiBold
                                            font.features: ({ "tnum": 1 })
                                        }
                                    }
                                }

                                Item { Layout.fillWidth: true }
                            }

                            Label {
                                visible: root.liveProjectDirs.length === 0
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                text: root.liveSpecialty
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                elide: Text.ElideRight
                                maximumLineCount: 1
                            }

                            Flow {
                                id: heroMetaFlow
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                spacing: 6

                                Repeater {
                                    model: root.liveProjectDirs
                                    delegate: AbstractButton {
                                        id: projDirChip
                                        required property string modelData
                                        required property int index
                                        objectName: "botProjectDirChip_" + index
                                        implicitHeight: 24
                                        leftPadding: 8
                                        rightPadding: 9
                                        hoverEnabled: true
                                        onClicked: if (root.controller) root.controller.openBotPath(modelData)
                                        background: Rectangle {
                                            radius: 12
                                            color: projDirChip.hovered ? Theme.surfaceTop : Theme.surfaceLift
                                            border.width: 1
                                            border.color: projDirChip.hovered ? Qt.alpha(Theme.accent, 0.4) : Theme.hairline
                                        }
                                        contentItem: Row {
                                            spacing: 5
                                            SymbolIcon {
                                                anchors.verticalCenter: parent.verticalCenter
                                                name: "folder"
                                                color: projDirChip.hovered ? Theme.accent : Theme.inkMuted
                                                width: 13
                                                height: 13
                                            }
                                            Label {
                                                anchors.verticalCenter: parent.verticalCenter
                                                text: root.pathBasename(modelData)
                                                color: projDirChip.hovered ? Theme.accent : Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                font.weight: Font.Medium
                                            }
                                        }
                                    }
                                }



                                AbstractButton {
                                    id: botModelSelectBtn
                                    objectName: "botModelSelectBtn"
                                    implicitHeight: 24
                                    width: Math.min(implicitWidth, Math.max(120, heroMetaFlow.width))
                                    leftPadding: 9
                                    rightPadding: 7
                                    hoverEnabled: true
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    onClicked: modelPickerPopup.open()
                                    background: Rectangle {
                                        radius: 12
                                        color: !root.liveModelReady
                                            ? Qt.alpha(Theme.warning, Theme.dark ? 0.16 : 0.10)
                                            : (botModelSelectBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                        border.width: 1
                                        border.color: !root.liveModelReady
                                            ? Qt.alpha(Theme.warning, 0.45)
                                            : (botModelSelectBtn.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline)
                                    }
                                    contentItem: RowLayout {
                                        spacing: 4
                                        Label {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            text: root.heroModelSummary()
                                            color: !root.liveModelReady ? Theme.warning : (botModelSelectBtn.hovered ? Theme.ink : Theme.inkMuted)
                                            font.pixelSize: Theme.caption
                                            font.weight: Font.Medium
                                            elide: Text.ElideRight
                                        }
                                        SymbolIcon {
                                            Layout.preferredWidth: 14
                                            Layout.preferredHeight: 14
                                            name: "keyboard_arrow_down"
                                            color: !root.liveModelReady ? Theme.warning : Theme.inkMuted
                                        }
                                    }
                                }

                                AbstractButton {
                                    id: openBotDocsBtn
                                    objectName: "openBotDocsBtn"
                                    implicitHeight: 24
                                    leftPadding: 8
                                    rightPadding: 9
                                    hoverEnabled: true
                                    enabled: root.loadedRevision >= 0 && root.liveDocsReady && !root.reading
                                    onClicked: botDocsPopup.openEditor()
                                    background: Rectangle {
                                        radius: 12
                                        color: openBotDocsBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift
                                        border.width: 1
                                        border.color: openBotDocsBtn.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline
                                    }
                                    contentItem: Row {
                                        spacing: 5
                                        SymbolIcon {
                                            anchors.verticalCenter: parent.verticalCenter
                                            name: "description"
                                            color: openBotDocsBtn.hovered ? Theme.accent : Theme.inkMuted
                                            width: 13
                                            height: 13
                                        }
                                        Label {
                                            anchors.verticalCenter: parent.verticalCenter
                                            text: "准则与记忆"
                                            color: openBotDocsBtn.hovered ? Theme.ink : Theme.inkMuted
                                            font.pixelSize: Theme.caption
                                            font.weight: Font.Medium
                                        }
                                    }
                                }
                            }
                        }

                        RowLayout {
                            Layout.alignment: Qt.AlignVCenter
                            spacing: 8

                            AgentLatch {
                                objectName: "toggleBotEnabledBtn"
                                powered: root.liveEnabled
                                enabled: !root.busyWrite && root.loadedRevision >= 0
                                Accessible.name: "启用 " + root.liveName
                                onClicked: root.savePatch({ enabled: !root.liveEnabled })
                            }

                            ActionButton {
                                objectName: "resetBotBtn"
                                text: "新对话"
                                compact: true
                                pill: true
                                implicitHeight: 32
                                font.pixelSize: Theme.caption
                                enabled: !root.busyWrite && root.loadedRevision >= 0
                                onClicked: confirmResetPopup.open()
                            }

                            AbstractButton {
                                id: openBotSettingsBtn
                                objectName: "openBotSettingsBtn"
                                implicitWidth: 32
                                implicitHeight: 32
                                padding: 0
                                hoverEnabled: true
                                enabled: root.loadedRevision >= 0
                                Accessible.name: "Bot 设置"
                                onClicked: botSettingsPopup.open()
                                background: Rectangle {
                                    radius: 16
                                    color: openBotSettingsBtn.pressed ? Theme.accentSoft : (openBotSettingsBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                    border.width: 1
                                    border.color: openBotSettingsBtn.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline
                                }
                                contentItem: Item {
                                    SymbolIcon {
                                        anchors.centerIn: parent
                                        name: "settings"
                                        color: openBotSettingsBtn.hovered ? Theme.accent : Theme.inkMuted
                                        width: 16
                                        height: 16
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // 2. 0-Token Decision Dock
            Card {
                id: botDecisionDockCard
                objectName: "botDecisionDockCard"
                visible: root.primaryNeedsYouItem !== null
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                padding: 14
                contentWidth: availableWidth
                contentHeight: dockCol.implicitHeight

                ColumnLayout {
                    id: dockCol
                    width: botDecisionDockCard.availableWidth
                    spacing: 10

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 12

                        SymbolIcon {
                            name: "warning"
                            color: Theme.warning
                            Layout.preferredWidth: 20
                            Layout.preferredHeight: 20
                            Layout.alignment: Qt.AlignTop
                            Layout.topMargin: 2
                        }

                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.minimumWidth: 0
                            spacing: 3
                            Label {
                                text: root.primaryNeedsYouItem ? ((root.localClaudeWait ? "等待电脑端处理  " : "待确认  ") + (root.primaryNeedsYouItem.title || "")) : ""
                                color: Theme.ink
                                font.pixelSize: Theme.body
                                font.weight: Font.DemiBold
                                elide: Text.ElideRight
                                Layout.fillWidth: true
                            }
                            Label {
                                text: root.primaryNeedsYouItem
                                    ? String((root.primaryNeedsYouItem.pendingAction && root.primaryNeedsYouItem.pendingAction.prompt) || root.primaryNeedsYouItem.pendingPrompt || "等待确认")
                                    : ""
                                color: Theme.inkMuted
                                font.pixelSize: Theme.label
                                wrapMode: Text.Wrap
                                Layout.fillWidth: true
                            }
                        }
                    }

                    RowLayout {
                        visible: !root.localClaudeWait && !(root.primaryNeedsYouItem?.pendingAction?.kind === "approval"
                                && !root.primaryNeedsYouItem.pendingAction.options?.length)
                        Layout.fillWidth: true
                        spacing: 8
                        Item { Layout.fillWidth: true }
                        ActionButton {
                            objectName: "dockRejectBtn"
                            visible: !root.dockSelection
                            text: root.deliveryPending ? "停止托管" : "驳回"
                            compact: true
                            pill: true
                            implicitHeight: 34
                            font.pixelSize: Theme.caption
                            enabled: !root.busyWrite && root.primaryNeedsYouItem !== null
                            onClicked: {
                                const it = root.primaryNeedsYouItem
                                if (!it) return
                                const reqId = (it.pendingAction && it.pendingAction.requestId) ? it.pendingAction.requestId : ("act-" + it.id)
                                root.controller.respondBotAction(it.id, reqId, "reject", "", "")
                            }
                        }
                        ActionButton {
                            objectName: "dockApproveBtn"
                            text: root.dockSelection || root.deliveryPending ? root.primaryNeedsYouItem.pendingAction.options[0].label : "批准一次"
                            primary: true
                            compact: true
                            pill: true
                            implicitHeight: 34
                            font.pixelSize: Theme.caption
                            enabled: !root.busyWrite && root.primaryNeedsYouItem !== null
                            onClicked: {
                                const it = root.primaryNeedsYouItem
                                if (!it) return
                                const reqId = (it.pendingAction && it.pendingAction.requestId) ? it.pendingAction.requestId : ("act-" + it.id)
                                if (root.dockSelection)
                                    root.controller.respondBotAction(it.id, reqId, "select", it.pendingAction.options[0].id, "")
                                else
                                    root.controller.respondBotAction(it.id, reqId, "approve_once", "", "")
                            }
                        }
                    }
                }
            }

            // 3. Focused Live Workbench Card
            Card {
                id: botDispatchCard
                objectName: "botDispatchCard"
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                padding: 14
                contentWidth: availableWidth
                contentHeight: dispatchCol.implicitHeight

                ColumnLayout {
                    id: dispatchCol
                    width: botDispatchCard.availableWidth
                    spacing: 14

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 10

                        Label {
                            text: "工作台"
                            color: Theme.ink
                            font.pixelSize: Theme.body
                            font.weight: Font.DemiBold
                        }

                        RowLayout {
                            spacing: 6
                            Repeater {
                                model: [
                                    { id: "all", label: "全部" },
                                    { id: "active", label: "进行中" },
                                    { id: "done", label: "待结项" }
                                ]
                                delegate: AbstractButton {
                                    required property var modelData
                                    readonly property bool selected: root.taskFilter === modelData.id
                                    objectName: "botTaskFilter_" + modelData.id
                                    implicitHeight: 28
                                    implicitWidth: Theme.capsuleWidth(28, filterLbl.implicitWidth, false, false, 0, 0)
                                    padding: 0
                                    hoverEnabled: true
                                    onClicked: root.taskFilter = modelData.id
                                    background: Rectangle {
                                        radius: 14
                                        color: selected ? Theme.accentSoft : (parent.hovered ? Theme.surfaceTop : "transparent")
                                        border.width: 1
                                        border.color: selected ? Qt.alpha(Theme.accent, 0.35) : Theme.hairline
                                    }
                                    contentItem: Label {
                                        id: filterLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: selected ? Theme.accent : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: selected ? Font.DemiBold : Font.Normal
                                    }
                                }
                            }
                        }

                        Item { Layout.fillWidth: true }

                        ActionButton {
                            objectName: "clearCompletedBotBtn"
                            visible: root.workbench.canClear && root.taskFilter !== "active"
                            text: "清理已就绪"
                            compact: true
                            pill: true
                            implicitHeight: 30
                            font.pixelSize: Theme.caption
                            enabled: !root.busyWrite
                            onClicked: root.controller.clearCompletedBotItems()
                        }
                    }

                    Label {
                        objectName: "botWorkbenchSummary"
                        text: root.workbenchSummary
                        visible: text.length > 0
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        Layout.fillWidth: true
                        wrapMode: Text.WordWrap
                    }

                    // Collaboration groups
                    Repeater {
                        model: root.filteredCollabGroups
                        delegate: Rectangle {
                            id: groupCard
                            required property var modelData
                            readonly property var group: modelData.group
                            readonly property bool showingMembers: root.expandedGroupIds.includes(group.groupId)
                            objectName: "botCollabGroup_" + (groupCard.group.groupId || "")
                            Layout.fillWidth: true
                            implicitHeight: collabCol.implicitHeight + 28
                            radius: Theme.concentricRadius(Theme.radiusLg, botDispatchCard.padding, 10)
                            color: Theme.surfaceTop
                            border.width: 1
                            border.color: (modelData.status === "needs_you" || modelData.status === "draft") ? Qt.alpha(Theme.warning, 0.45) : Theme.hairline

                            ColumnLayout {
                                id: collabCol
                                anchors.fill: parent
                                anchors.margins: 14
                                spacing: 10

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 8
                                    Rectangle {
                                        implicitHeight: 22
                                        implicitWidth: Theme.capsuleWidth(22, modeLbl.implicitWidth, false, false, 0, 0)
                                        radius: 11
                                        color: Theme.accentSoft
                                        Label {
                                            id: modeLbl
                                            anchors.centerIn: parent
                                            text: groupCard.group.mode === "dag" ? "并行分治" : (groupCard.group.mode === "review_loop" ? "审查闭环" : (groupCard.group.mode === "race" ? "多方案并行" : "自由编排"))
                                            color: Theme.accent
                                            font.pixelSize: Theme.caption
                                            font.weight: Font.DemiBold
                                        }
                                    }
                                    Label {
                                        text: groupCard.group.title || ""
                                        color: Theme.ink
                                        font.pixelSize: Theme.body
                                        font.weight: Font.DemiBold
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                    ActionButton {
                                        objectName: "startCollabGroup_" + groupCard.group.groupId
                                        visible: groupCard.group.status === "draft"
                                        enabled: !root.busyWrite
                                        text: "开始执行"
                                        compact: true
                                        pill: true
                                        primary: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: root.controller.controlBot("start_collab_group", "", "", false, groupCard.group.groupId, "")
                                    }
                                    ActionButton {
                                        objectName: "openCollabCanvasBtn_" + (groupCard.group.groupId || "")
                                        text: "拓扑画布"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: root.activeCollabGroupId = groupCard.group.groupId
                                    }
                                }

                                Label {
                                    objectName: "botGroupTime_" + groupCard.group.groupId
                                    text: Workbench.creationTime(groupCard.group.createdAt, false)
                                    visible: text.length > 0
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                }
                                RowLayout {
                                    Layout.fillWidth: true
                                    Label {
                                        objectName: "botGroupProgress_" + groupCard.group.groupId
                                        Layout.fillWidth: true
                                        text: Workbench.progress(groupCard.modelData, root.agentDisplayName)
                                        color: groupCard.modelData.status === "needs_you" ? Theme.warning : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        wrapMode: Text.WordWrap
                                    }
                                    ActionButton {
                                        objectName: "botMembers_" + groupCard.group.groupId
                                        visible: groupCard.modelData.members.length > 0
                                        text: (groupCard.showingMembers ? "收起" : "展开") + "节点任务（" + groupCard.modelData.members.length + "）"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: {
                                            const gid = groupCard.group.groupId
                                            root.expandedGroupIds = groupCard.showingMembers
                                                ? root.expandedGroupIds.filter(id => id !== gid)
                                                : root.expandedGroupIds.concat([gid])
                                        }
                                    }
                                }

                                Flow {
                                    Layout.fillWidth: true
                                    spacing: 6
                                    Repeater {
                                        model: groupCard.group.nodes || []
                                        delegate: Rectangle {
                                            required property var modelData
                                            implicitHeight: 26
                                            implicitWidth: Theme.capsuleWidth(26, nodeStripRow.implicitWidth, true, false, 8, 0)
                                            radius: 13
                                            color: Theme.surfaceLift
                                            border.width: 1
                                            border.color: Theme.hairline
                                            RowLayout {
                                                id: nodeStripRow
                                                anchors.verticalCenter: parent.verticalCenter
                                                anchors.left: parent.left
                                                anchors.leftMargin: Theme.capsuleIconPadding(26, 8)
                                                anchors.right: parent.right
                                                anchors.rightMargin: Theme.capsuleTextPadding(26)
                                                spacing: 6
                                                StatusDot {
                                                    color: root.itemStatusColor(modelData.status)
                                                    idle: modelData.status === "completed" || modelData.status === "queued" || modelData.status === "skipped"
                                                    syncing: modelData.status === "running"
                                                }
                                                Label {
                                                    text: modelData.title || modelData.nodeId
                                                    color: Theme.inkMuted
                                                    font.pixelSize: Theme.caption
                                                }
                                            }
                                        }
                                    }
                                }
                                Repeater {
                                    model: groupCard.showingMembers ? groupCard.modelData.members : []
                                    delegate: workbenchItemRow
                                }
                            }
                        }
                    }

                    // Friendly Empty State
                    ColumnLayout {
                        objectName: "botWorkbenchEmpty"
                        visible: !root.filteredCollabGroups.length && !root.filteredDispatchItems.length && !root.filteredExternalSessions.length
                        Layout.fillWidth: true
                        Layout.topMargin: 20
                        Layout.bottomMargin: 20
                        spacing: 10

                        OrbisBotAvatar {
                            Layout.alignment: Qt.AlignHCenter
                            Layout.preferredWidth: 52
                            Layout.preferredHeight: 52
                            avatarId: root.liveAvatarId
                            animated: true
                            opacity: 0.85
                        }

                        Label {
                            Layout.fillWidth: true
                            horizontalAlignment: Text.AlignHCenter
                            wrapMode: Text.WordWrap
                            text: root.workbenchEmpty
                                ? (root.liveName + " 准备就绪")
                                : "当前筛选下暂无事项"
                            color: Theme.ink
                            font.pixelSize: Theme.body
                            font.weight: Font.DemiBold
                        }

                        Label {
                            Layout.fillWidth: true
                            horizontalAlignment: Text.AlignHCenter
                            wrapMode: Text.WordWrap
                            text: root.workbenchEmpty
                                ? "派发跨仓库任务或跟踪电脑会话后，进展与审批将在此汇总"
                                : "切换上方筛选查看其他状态的任务"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.caption
                        }
                    }

                    // Dispatched & Watched Items
                    Repeater {
                        model: root.filteredDispatchItems
                        delegate: workbenchItemRow
                    }
                    Component {
                        id: workbenchItemRow
                        Rectangle {
                            required property var modelData
                            readonly property bool isWatched: modelData.origin === "watched"
                            readonly property bool needsYou: modelData.status === "needs_you"
                            readonly property bool isRunningItem: modelData.status === "running"
                            readonly property bool hasPrompt: (!root.primaryNeedsYouItem || root.primaryNeedsYouItem.id !== modelData.id) && Boolean(modelData.pendingPrompt && String(modelData.pendingPrompt).trim().length > 0)
                            readonly property string itemSummary: String((isRunningItem && !isWatched && modelData.activitySummary) || modelData.summary || "")
                            readonly property bool hasSummary: itemSummary.trim().length > 0
                            objectName: "botItem_" + (modelData.id || "")
                            Layout.fillWidth: true
                            implicitHeight: itemCol.implicitHeight + 28
                            radius: Theme.concentricRadius(Theme.radiusLg, botDispatchCard.padding, 10)
                            color: Theme.surfaceTop
                            border.width: 1
                            border.color: needsYou ? Qt.alpha(Theme.warning, 0.45) : Theme.hairline

                            ColumnLayout {
                                id: itemCol
                                anchors.fill: parent
                                anchors.margins: 14
                                spacing: 10

                                RowLayout {
                                    Layout.fillWidth: true
                                    spacing: 10

                                    AgentMark {
                                        kind: modelData.agentKind || "codex"
                                        width: 20
                                        height: 20
                                    }

                                    ColumnLayout {
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        spacing: 3

                                        RowLayout {
                                            Layout.fillWidth: true
                                            spacing: 8
                                            Label {
                                                text: modelData.title || ""
                                                color: Theme.ink
                                                font.pixelSize: Theme.body
                                                font.weight: Font.DemiBold
                                                elide: Text.ElideRight
                                                Layout.fillWidth: true
                                            }
                                            Rectangle {
                                                implicitHeight: 20
                                                implicitWidth: Theme.capsuleWidth(20, originLbl.implicitWidth, false, false, 0, 0)
                                                radius: 10
                                                color: isWatched ? Theme.surfaceLift : Theme.accentSoft
                                                Label {
                                                    id: originLbl
                                                    anchors.centerIn: parent
                                                    text: isWatched ? "跟踪" : "任务"
                                                    color: isWatched ? Theme.inkMuted : Theme.accent
                                                    font.pixelSize: 11
                                                    font.weight: Font.Medium
                                                }
                                            }
                                            Rectangle {
                                                implicitHeight: 22
                                                implicitWidth: stRow.implicitWidth + 14
                                                radius: 11
                                                color: Qt.alpha(root.itemStatusColor(modelData.status), Theme.dark ? 0.18 : 0.10)
                                                RowLayout {
                                                    id: stRow
                                                    anchors.centerIn: parent
                                                    spacing: 5
                                                    StatusDot {
                                                        color: root.itemStatusColor(modelData.status)
                                                        idle: modelData.status === "completed" || modelData.status === "failed"
                                                        syncing: modelData.status === "running"
                                                    }
                                                    Label {
                                                        text: root.itemStatusLabel(modelData.status, isWatched)
                                                        color: root.itemStatusColor(modelData.status)
                                                        font.pixelSize: 11
                                                        font.weight: Font.Medium
                                                    }
                                                }
                                            }
                                        }

                                        Label {
                                            text: root.agentDisplayName(modelData.agentKind)
                                                  + (modelData.round > 1 ? " · 第 " + modelData.round + " 轮" : "")
                                                  + "  " + (modelData.branch || root.shortPath(modelData.cwd || ""))
                                                  + (modelData.diffAdditions != null || modelData.diffDeletions != null
                                                     ? "  +" + (modelData.diffAdditions || 0) + " / -" + (modelData.diffDeletions || 0) : "")
                                            color: Theme.inkMuted
                                            font.family: "monospace"
                                            font.pixelSize: Theme.caption
                                            elide: Text.ElideMiddle
                                            Layout.fillWidth: true
                                        }
                                    }

                                    ActionButton {
                                        visible: Boolean(modelData.cwd)
                                        text: "目录"
                                        symbol: "folder"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        onClicked: root.controller.openBotPath(modelData.cwd)
                                    }

                                    ActionButton {
                                        objectName: "unwatchBotItem_" + (modelData.id || "")
                                        visible: isWatched && isRunningItem && Boolean(modelData.runtimeId)
                                        text: "取消跟踪"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        enabled: !root.busyWrite
                                        onClicked: root.controller.watchBotSession(modelData.runtimeId, false)
                                    }

                                    ActionButton {
                                        objectName: "stopBotItem_" + (modelData.id || "")
                                        visible: !isWatched && isRunningItem
                                        text: "停止"
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        enabled: !root.busyWrite
                                        onClicked: root.controller.controlBot("stop_worker", modelData.id, "", false)
                                    }

                                    ActionButton {
                                        objectName: "settleBotItem_" + (modelData.id || "")
                                        visible: !isRunningItem && !needsYou
                                        text: isWatched ? "确认结项" : "结项归档"
                                        primary: true
                                        compact: true
                                        pill: true
                                        implicitHeight: 30
                                        font.pixelSize: Theme.caption
                                        enabled: !root.busyWrite
                                        onClicked: root.controller.controlBot("settle_item", modelData.id, "", false)
                                    }
                                }

                                Label {
                                    objectName: "botItemTime_" + modelData.id
                                    text: Workbench.creationTime(modelData.createdAt, isWatched)
                                    visible: text.length > 0
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                }
                                ActionButton {
                                    objectName: "botOrigin_" + modelData.id
                                    visible: Boolean(modelData.sessionId || modelData.runtimeId)
                                    text: "查看原会话与 Diff"
                                    compact: true
                                    enabled: root.controller && root.controller.bridgeReady
                                    onClicked: itemPreview.showItem(modelData)
                                }

                                Rectangle {
                                    visible: hasPrompt
                                    Layout.fillWidth: true
                                    implicitHeight: promptRow.implicitHeight + 16
                                    radius: Theme.radiusSm
                                    color: Qt.alpha(Theme.warning, Theme.dark ? 0.16 : 0.10)
                                    border.width: 1
                                    border.color: Qt.alpha(Theme.warning, 0.35)
                                    RowLayout {
                                        id: promptRow
                                        anchors.fill: parent
                                        anchors.margins: 10
                                        spacing: 8
                                        SymbolIcon {
                                            name: "warning"
                                            color: Theme.warning
                                            Layout.preferredWidth: 16
                                            Layout.preferredHeight: 16
                                        }
                                        Label {
                                            text: String(modelData.pendingPrompt || "")
                                            color: Theme.ink
                                            font.pixelSize: Theme.label
                                            wrapMode: Text.WordWrap
                                            Layout.fillWidth: true
                                        }
                                    }
                                }

                                ActionButton {
                                    id: activityToggle
                                    readonly property var lines: modelData && modelData.activityLog || []
                                    property bool expanded: false
                                    visible: lines.length > 0
                                    text: (expanded ? "▾ " : "▸ ") + "任务活动"
                                    onClicked: expanded = !expanded
                                }
                                Label {
                                    visible: activityToggle.visible && activityToggle.expanded
                                    text: Array.prototype.join.call(activityToggle.lines, "\n")
                                    textFormat: Text.PlainText
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    wrapMode: Text.WordWrap
                                    Layout.fillWidth: true
                                }
                                Label {
                                    visible: hasSummary && !hasPrompt
                                    text: itemSummary
                                    color: Theme.inkMuted
                                    font.pixelSize: Theme.label
                                    wrapMode: Text.WordWrap
                                    Layout.fillWidth: true
                                }
                            }
                        }
                    }

                    // External unwatched sessions
                    ColumnLayout {
                        visible: root.filteredExternalSessions.length > 0
                        Layout.fillWidth: true
                        Layout.topMargin: 6
                        spacing: 8

                        Label {
                            text: "电脑其他运行会话"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                        }

                        Repeater {
                            model: root.filteredExternalSessions
                            delegate: Rectangle {
                                required property var modelData
                                objectName: "extSession_" + (modelData.runtimeId || "")
                                Layout.fillWidth: true
                                implicitHeight: 48
                                radius: Theme.concentricRadius(Theme.radiusLg, botDispatchCard.padding, 10)
                                color: Theme.surfaceLift
                                border.width: 1
                                border.color: Theme.hairline

                                RowLayout {
                                    anchors.fill: parent
                                    anchors.leftMargin: 12
                                    anchors.rightMargin: 12
                                    spacing: 10

                                    AgentMark {
                                        kind: modelData.agentKind || "codex"
                                        width: 18
                                        height: 18
                                    }

                                    Label {
                                        text: modelData.title || ""
                                        color: Theme.ink
                                        font.pixelSize: Theme.label
                                        font.weight: Font.Medium
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }

                                    Label {
                                        text: root.shortPath(modelData.cwd || "")
                                        color: Theme.inkMuted
                                        font.family: "monospace"
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideMiddle
                                    }

                                    ActionButton {
                                        objectName: "watchSessionBtn_" + (modelData.runtimeId || "")
                                        text: "加入跟踪"
                                        implicitHeight: 30
                                        implicitWidth: 92
                                        enabled: !root.busyWrite && Boolean(modelData.runtimeId)
                                        onClicked: root.controller.watchBotSession(modelData.runtimeId, true)
                                    }
                                }
                            }
                        }
                    }

                    // Recent settled archive
                    ColumnLayout {
                        visible: root.settledRecords.length > 0
                        Layout.fillWidth: true
                        Layout.topMargin: 4
                        Layout.minimumWidth: 0
                        spacing: 8

                        Label {
                            text: "近期结项记录"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.caption
                            font.weight: Font.DemiBold
                        }

                        Repeater {
                            model: root.settledRecords
                            delegate: Rectangle {
                                id: receipt
                                required property var modelData
                                readonly property string key: modelData.id || ""
                                readonly property bool expanded: root.expandedSettlementIds.includes(key)
                                readonly property string summary: modelData.summary || ""
                                objectName: "settledRow_" + key
                                Layout.fillWidth: true
                                Layout.minimumWidth: 0
                                implicitHeight: receiptContent.implicitHeight + 20
                                radius: Theme.concentricRadius(Theme.radiusLg, botDispatchCard.padding, 10)
                                color: Theme.surfaceTop
                                border.color: Theme.hairline

                                ColumnLayout {
                                    id: receiptContent
                                    anchors.fill: parent
                                    anchors.margins: 10
                                    spacing: 5

                                    RowLayout {
                                        Layout.fillWidth: true
                                        spacing: 8
                                        ColumnLayout {
                                            Layout.fillWidth: true
                                            Layout.minimumWidth: 0
                                            spacing: 3
                                            Label {
                                                objectName: "settledTitle_" + receipt.key
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                text: receipt.modelData.title || receipt.key
                                                textFormat: Text.PlainText
                                                color: Theme.ink
                                                font.pixelSize: Theme.body
                                                font.weight: Font.DemiBold
                                                wrapMode: Text.Wrap
                                                maximumLineCount: receipt.expanded ? 2147483647 : 1
                                                elide: receipt.expanded ? Text.ElideNone : Text.ElideRight
                                            }
                                            Label {
                                                objectName: "settledMeta_" + receipt.key
                                                Layout.fillWidth: true
                                                Layout.minimumWidth: 0
                                                text: {
                                                    const r = receipt.modelData
                                                    const fields = [r.delivery ? "已合并" : r.finding ? "调研结论" : "已结项"]
                                                    if (r.worktreeCleaned === true) fields.push("工作树已清理")
                                                    const date = new Date(Number(r.settledAt))
                                                    if (r.settledAt > 0 && isFinite(date.getTime()))
                                                        fields.push(Qt.formatDateTime(date, "yyyy-MM-dd hh:mm"))
                                                    return fields.join(" · ")
                                                }
                                                textFormat: Text.PlainText
                                                color: Theme.inkMuted
                                                font.pixelSize: Theme.caption
                                                wrapMode: Text.Wrap
                                            }
                                        }
                                        ActionButton {
                                            objectName: "settledToggle_" + receipt.key
                                            text: receipt.expanded ? "收起" : "展开"
                                            compact: true
                                            pill: true
                                            implicitHeight: 28
                                            font.pixelSize: Theme.caption
                                            onClicked: root.expandedSettlementIds = receipt.expanded
                                                ? root.expandedSettlementIds.filter(id => id !== receipt.key)
                                                : root.expandedSettlementIds.concat([receipt.key])
                                        }
                                    }
                                    Label {
                                        objectName: "settledSummary_" + receipt.key
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        visible: receipt.summary.trim().length > 0
                                        text: receipt.summary
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.body
                                        textFormat: Text.PlainText
                                        wrapMode: Text.Wrap
                                        maximumLineCount: receipt.expanded ? 2147483647 : 2
                                        elide: receipt.expanded ? Text.ElideNone : Text.ElideRight
                                    }
                                    Label {
                                        objectName: "settledDetails_" + receipt.key
                                        Layout.fillWidth: true
                                        Layout.minimumWidth: 0
                                        visible: receipt.expanded
                                        text: {
                                            if (!receipt.expanded) return ""
                                            const r = receipt.modelData
                                            const fields = [receipt.key]
                                            if (r.delivery) {
                                                const d = r.delivery
                                                fields.push(d.target + "@" + d.commit, d.base + " → " + d.head, d.checks, d.review)
                                            } else if (r.finding) {
                                                fields.push(r.finding.source + " @ " + r.finding.base)
                                            }
                                            return fields.filter(Boolean).join("\n")
                                        }
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        textFormat: Text.PlainText
                                        wrapMode: Text.Wrap
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Bot Provider & Model Picker Popup ───────────────────────────────────
    Popup {
        id: modelPickerPopup
        objectName: "botModelPickerPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 460
        padding: 20
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "Bot 模型"
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                    color: Theme.ink
                    Layout.fillWidth: true
                }
                ActionButton {
                    visible: !root.liveModelReady || root.availableModels.length === 0
                    text: "配置供应商"
                    primary: true
                    compact: true
                    pill: true
                    implicitHeight: 30
                    font.pixelSize: Theme.caption
                    onClicked: {
                        modelPickerPopup.close()
                        root.openProvidersRequested()
                    }
                }
            }

            ScrollView {
                id: modelScroll
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(360, modelOptionsCol.implicitHeight)
                contentWidth: availableWidth
                clip: true
                ScrollBar.horizontal.policy: ScrollBar.AlwaysOff

                ColumnLayout {
                    id: modelOptionsCol
                    width: modelScroll.availableWidth
                    spacing: 6

                    AbstractButton {
                        id: autoModelOptionBtn
                        objectName: "botModelOption_auto"
                        readonly property bool chosen: root.liveModelId === ""
                        Layout.fillWidth: true
                        implicitHeight: 54
                        leftPadding: 12
                        rightPadding: 12
                        hoverEnabled: true
                        onClicked: {
                            root.savePatch({ modelId: "" })
                            modelPickerPopup.close()
                        }
                        background: Rectangle {
                            radius: Theme.radiusSm
                            color: autoModelOptionBtn.chosen ? Theme.accentSoft : (autoModelOptionBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                            border.width: autoModelOptionBtn.chosen ? 1.5 : 1
                            border.color: autoModelOptionBtn.chosen ? Qt.alpha(Theme.accent, 0.5) : Theme.hairline
                        }
                        contentItem: ColumnLayout {
                            spacing: 2
                            Label {
                                Layout.fillWidth: true
                                text: "自动跟随默认供应商"
                                color: autoModelOptionBtn.chosen ? Theme.accent : Theme.ink
                                font.pixelSize: Theme.label
                                font.weight: autoModelOptionBtn.chosen ? Font.DemiBold : Font.Medium
                                elide: Text.ElideRight
                            }
                            Label {
                                Layout.fillWidth: true
                                text: root.liveModelReady && root.liveModelLabel
                                    ? ("当前生效：" + root.liveModelLabel)
                                    : "自动复用已启用供应商的默认模型与凭据"
                                color: Theme.inkMuted
                                font.pixelSize: Theme.caption
                                elide: Text.ElideRight
                            }
                        }
                    }

                    Repeater {
                        model: root.availableModels
                        delegate: AbstractButton {
                            id: modelOptBtn
                            required property var modelData
                            readonly property string optId: modelData.id || ""
                            readonly property bool chosen: optId.length > 0 && root.liveModelId === optId
                            objectName: "botModelOption_" + optId
                            Layout.fillWidth: true
                            implicitHeight: 52
                            leftPadding: 12
                            rightPadding: 12
                            hoverEnabled: true
                            onClicked: {
                                if (optId.length > 0) root.savePatch({ modelId: optId })
                                modelPickerPopup.close()
                            }
                            background: Rectangle {
                                radius: Theme.radiusSm
                                color: modelOptBtn.chosen ? Theme.accentSoft : (modelOptBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                border.width: modelOptBtn.chosen ? 1.5 : 1
                                border.color: modelOptBtn.chosen ? Qt.alpha(Theme.accent, 0.5) : Theme.hairline
                            }
                            contentItem: RowLayout {
                                spacing: 10
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 2
                                    Label {
                                        Layout.fillWidth: true
                                        text: modelData.label || modelData.modelId || optId
                                        color: modelOptBtn.chosen ? Theme.accent : Theme.ink
                                        font.pixelSize: Theme.label
                                        font.weight: modelOptBtn.chosen ? Font.DemiBold : Font.Medium
                                        elide: Text.ElideRight
                                    }
                                    Label {
                                        Layout.fillWidth: true
                                        text: (modelData.providerLabel || modelData.provider || "") + (modelData.modelId ? ("  " + modelData.modelId) : "")
                                        color: Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideRight
                                    }
                                }
                            }
                        }
                    }

                    Label {
                        visible: root.availableModels.length === 0
                        Layout.fillWidth: true
                        Layout.topMargin: 6
                        Layout.bottomMargin: 4
                        wrapMode: Text.WordWrap
                        text: "暂未检测到可用模型凭据。点击右上角管理供应商，配置 Claude、Codex、DeepSeek 等任意供应商后会自动同步。"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                    }
                }
            }
        }
    }

    // ─── Avatar Quick Picker Popup ───────────────────────────────────────────
    Popup {
        id: avatarPickerPopup
        objectName: "avatarPickerPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 420
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            spacing: 14

            Label {
                text: "选择 " + root.liveName + " 的头像"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                Layout.fillWidth: true
            }

            GridLayout {
                Layout.fillWidth: true
                columns: 4
                columnSpacing: 12
                rowSpacing: 12

                Repeater {
                    model: root.avatarCatalog
                    delegate: AbstractButton {
                        id: avatarOptionBtn
                        required property var modelData
                        readonly property bool chosen: root.liveAvatarId === modelData.id
                        Layout.fillWidth: true
                        implicitHeight: 92
                        padding: 0
                        hoverEnabled: true
                        onClicked: {
                            root.savePatch({ avatarId: modelData.id })
                            avatarPickerPopup.close()
                        }
                        background: Rectangle {
                            radius: Theme.concentricRadius(Theme.radiusLg, 14, 10)
                            color: parent.chosen ? Theme.accentSoft : (parent.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                            border.width: parent.chosen ? 1.5 : 1
                            border.color: parent.chosen ? Qt.alpha(Theme.accent, 0.55) : Theme.hairline
                        }
                        contentItem: Item {
                            ColumnLayout {
                                anchors.centerIn: parent
                                spacing: 6
                            OrbisBotAvatar {
                                Layout.alignment: Qt.AlignHCenter
                                Layout.preferredWidth: 52
                                Layout.preferredHeight: 52
                                avatarId: modelData.id
                                animated: avatarOptionBtn.chosen || avatarOptionBtn.hovered
                            }
                            Label {
                                Layout.alignment: Qt.AlignHCenter
                                text: modelData.label
                                color: parent.parent.chosen ? Theme.accent : Theme.inkMuted
                                font.pixelSize: Theme.caption
                                font.weight: parent.parent.parent.chosen ? Font.DemiBold : Font.Normal
                            }
                            }
                        }
                    }
                }
            }
        }
    }

    // ─── Confirmation Popup for Resetting Conversation ───────────────────────
    Popup {
        id: confirmResetPopup
        objectName: "confirmResetBotPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 390
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            spacing: 16
            Label {
                text: "开启新的 " + root.liveName + " 对话"
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            Label {
                text: "旧对话上下文归档保留，准则与长期记忆继续生效。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    objectName: "cancelResetBotBtn"
                    text: "取消"
                    onClicked: confirmResetPopup.close()
                }
                ActionButton {
                    objectName: "confirmResetBotBtn"
                    text: "确认开启"
                    primary: true
                    onClicked: {
                        confirmResetPopup.close()
                        root.controller.resetBotSession()
                    }
                }
            }
        }
    }

    Popup {
        id: itemPreview
        objectName: "botItemPreview"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: Math.min((parent ? parent.width : 800) - 40, 680)
        height: Math.min((parent ? parent.height : 640) - 40, 560)
        padding: 20
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        property int generation: 0
        property string botId: ""
        property string itemId: ""
        property string sessionId: ""
        property string content: ""
        function showItem(item) {
            ++generation
            botId = root.liveBotId
            itemId = item.id
            sessionId = item.sessionId || ""
            content = "正在读取原会话…"
            open()
            root.controller.readBotItemPreview(itemId, generation)
        }
        onClosed: { ++generation; content = ""; itemId = ""; sessionId = "" }
        Connections {
            target: root.controller
            function onHostBotChanged() {
                if (itemPreview.visible && (itemPreview.botId !== root.liveBotId || !root.dispatchItems.some(
                    it => it.id === itemPreview.itemId && (it.sessionId || "") === itemPreview.sessionId))) itemPreview.close()
            }
            function onBotItemPreviewReady(generation, itemId, preview) {
                if (itemPreview.generation !== generation || itemPreview.itemId !== itemId || itemPreview.botId !== root.liveBotId) return
                if (itemPreview.sessionId && preview.sessionId !== itemPreview.sessionId) {
                    itemPreview.content = "原会话暂不可用"
                    return
                }
                const messages = (preview.messages || []).map(m => (m.role === "user" ? "用户" : "助手") + "\n" + m.text)
                itemPreview.content = (itemPreview.sessionId || preview.sessionId || "") + "\n\n"
                    + (messages.join("\n\n") || "暂无可预览的会话消息")
                    + "\n\n最近一次已记录的 Diff（预览）\n" + (preview.diff || "暂无可用的 Diff")
            }
        }
        contentItem: ColumnLayout {
            spacing: 12
            RowLayout {
                Label { text: "原会话 · 近期消息与 Diff"; color: Theme.ink; font.pixelSize: Theme.title; Layout.fillWidth: true }
                ActionButton { text: "关闭"; compact: true; onClicked: itemPreview.close() }
            }
            ScrollView {
                Layout.fillWidth: true
                Layout.fillHeight: true
                contentWidth: availableWidth
                clip: true
                TextArea {
                    text: itemPreview.content
                    textFormat: TextEdit.PlainText
                    readOnly: true
                    selectByMouse: true
                    wrapMode: TextEdit.Wrap
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    background: null
                }
            }
        }
    }

    OrbisBotCollabCanvas {
        group: root.activeCollabGroup
        connected: root.controller && root.controller.bridgeReady
        onCloseRequested: root.activeCollabGroupId = ""
        onControlRequested: function(action, gid, nid) {
            if (root.controller) {
                root.controller.controlBot(action, "", "", false, gid, nid)
            }
        }
    }

    // ─── Minimalist Multi-Directory Scope Selector (Create & Per-Bot Settings) ─
    component BotProjectDirsEditor: ColumnLayout {
        id: dirsEditor
        property string idPrefix: "create"
        property var selectedDirs: []
        property bool allowUnrestricted: false
        property bool showSuggestions: false
        property bool controlsEnabled: true
        signal dirsEdited(var nextDirs)
        signal firstDirPicked(string folderName)

        readonly property var unselectedKnownDirs: {
            const out = []
            const known = root.knownDirectories || []
            const chosen = dirsEditor.selectedDirs || []
            for (let i = 0; i < known.length && out.length < 6; ++i) {
                if (chosen.indexOf(known[i]) < 0) out.push(known[i])
            }
            return out
        }

        Layout.fillWidth: true
        spacing: 8

        function addDirs(rawList) {
            if (!rawList || !rawList.length) return
            const next = (dirsEditor.selectedDirs || []).slice()
            const wasEmpty = next.length === 0
            let changed = false
            let firstAdded = ""
            for (let i = 0; i < rawList.length; ++i) {
                const d = root.expandLocalDirPath(rawList[i])
                if (!d || next.indexOf(d) >= 0) continue
                if (next.length >= 16) break
                next.push(d)
                if (!firstAdded) firstAdded = d
                changed = true
            }
            if (!changed) return
            if (wasEmpty && firstAdded) {
                dirsEditor.firstDirPicked(root.pathBasename(firstAdded))
            }
            dirsEditor.dirsEdited(next)
        }

        function toggleDir(rawDir) {
            const d = root.expandLocalDirPath(rawDir)
            if (!d) return
            const next = (dirsEditor.selectedDirs || []).slice()
            const idx = next.indexOf(d)
            if (idx >= 0) {
                next.splice(idx, 1)
                dirsEditor.dirsEdited(next)
            } else {
                if (next.length >= 16) return
                const wasEmpty = next.length === 0
                next.push(d)
                if (wasEmpty) {
                    dirsEditor.firstDirPicked(root.pathBasename(d))
                }
                dirsEditor.dirsEdited(next)
            }
        }

        function removeDir(rawDir) {
            const d = String(rawDir || "").trim()
            if (!d) return
            const next = (dirsEditor.selectedDirs || []).filter(function(item) { return item !== d })
            if (next.length !== (dirsEditor.selectedDirs || []).length) {
                dirsEditor.dirsEdited(next)
            }
        }

        RowLayout {
            Layout.fillWidth: true
            spacing: 8

            Label {
                objectName: dirsEditor.idPrefix + "DirCountBadge"
                text: dirsEditor.selectedDirs.length > 0
                    ? ("负责目录 · " + dirsEditor.selectedDirs.length)
                    : "负责目录"
                font.pixelSize: Theme.caption
                font.weight: Font.DemiBold
                color: Theme.inkMuted
                font.features: ({ "tnum": 1 })
            }

            Item { Layout.fillWidth: true }

            ActionButton {
                objectName: dirsEditor.idPrefix + "BrowseBotDirsBtn"
                text: "添加目录"
                symbol: "add"
                compact: true
                pill: true
                implicitHeight: 28
                font.pixelSize: Theme.caption
                enabled: dirsEditor.controlsEnabled && root.controller !== null
                onClicked: {
                    if (!root.controller) return
                    const seed = dirsEditor.selectedDirs.length > 0 ? dirsEditor.selectedDirs[dirsEditor.selectedDirs.length - 1] : ""
                    const picked = root.controller.pickBotDirectories(seed)
                    if (picked && picked.length > 0) {
                        dirsEditor.addDirs(picked)
                    }
                }
            }
        }

        Label {
            visible: dirsEditor.selectedDirs.length === 0
            Layout.fillWidth: true
            text: dirsEditor.allowUnrestricted ? "全部工作区" : "尚未选择目录，点击右上角可一次多选"
            color: Theme.inkMuted
            font.pixelSize: Theme.caption
            wrapMode: Text.WordWrap
        }

        Flow {
            visible: dirsEditor.selectedDirs.length > 0
            Layout.fillWidth: true
            spacing: 6

            Repeater {
                model: dirsEditor.selectedDirs
                delegate: Rectangle {
                    id: selectedDirChip
                    required property string modelData
                    required property int index
                    objectName: dirsEditor.idPrefix + "SelectedDir_" + index
                    implicitHeight: 28
                    implicitWidth: Math.min(dirsEditor.width, selectedChipRow.implicitWidth + 14)
                    radius: 14
                    color: Theme.accentSoft
                    border.width: 1
                    border.color: Qt.alpha(Theme.accent, 0.36)

                    RowLayout {
                        id: selectedChipRow
                        anchors.verticalCenter: parent.verticalCenter
                        anchors.left: parent.left
                        anchors.leftMargin: 9
                        anchors.right: parent.right
                        anchors.rightMargin: 4
                        spacing: 5

                        SymbolIcon {
                            name: "folder"
                            color: Theme.accent
                            Layout.preferredWidth: 13
                            Layout.preferredHeight: 13
                        }

                        Label {
                            text: root.pathBasename(modelData)
                            font.pixelSize: Theme.caption
                            font.weight: Font.Medium
                            color: Theme.accent
                            elide: Text.ElideRight
                            Layout.maximumWidth: Math.max(80, dirsEditor.width - 70)
                        }

                        AbstractButton {
                            id: removeDirIconBtn
                            objectName: dirsEditor.idPrefix + "RemoveDirBtn_" + index
                            implicitWidth: 20
                            implicitHeight: 20
                            padding: 0
                            hoverEnabled: true
                            enabled: dirsEditor.controlsEnabled
                            Accessible.name: "移除目录 " + root.pathBasename(modelData)
                            ToolTip.visible: removeDirIconBtn.hovered
                            ToolTip.delay: 350
                            ToolTip.text: root.shortPath(modelData)
                            onClicked: dirsEditor.removeDir(modelData)
                            background: Rectangle {
                                radius: 10
                                color: removeDirIconBtn.hovered ? Qt.alpha(Theme.danger, 0.16) : "transparent"
                            }
                            contentItem: Item {
                                SymbolIcon {
                                    anchors.centerIn: parent
                                    name: "close"
                                    color: removeDirIconBtn.hovered ? Theme.danger : Theme.accent
                                    width: 11
                                    height: 11
                                }
                            }
                        }
                    }
                }
            }
        }

        Flow {
            visible: dirsEditor.showSuggestions && dirsEditor.unselectedKnownDirs.length > 0
            Layout.fillWidth: true
            spacing: 6

            Repeater {
                model: dirsEditor.unselectedKnownDirs
                delegate: AbstractButton {
                    id: dirSuggestChip
                    required property string modelData
                    objectName: dirsEditor.idPrefix + "KnownDir_" + root.pathBasename(modelData)
                    implicitHeight: 26
                    leftPadding: 8
                    rightPadding: 9
                    hoverEnabled: true
                    enabled: dirsEditor.controlsEnabled
                    ToolTip.visible: dirSuggestChip.hovered
                    ToolTip.delay: 350
                    ToolTip.text: root.shortPath(modelData)
                    onClicked: dirsEditor.toggleDir(modelData)
                    background: Rectangle {
                        radius: 13
                        color: dirSuggestChip.hovered ? Theme.surfaceTop : Theme.surfaceLift
                        border.width: 1
                        border.color: dirSuggestChip.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline
                    }
                    contentItem: Row {
                        spacing: 4
                        SymbolIcon {
                            anchors.verticalCenter: parent.verticalCenter
                            name: "add"
                            color: dirSuggestChip.hovered ? Theme.accent : Theme.inkMuted
                            width: 12
                            height: 12
                        }
                        Label {
                            anchors.verticalCenter: parent.verticalCenter
                            text: root.pathBasename(modelData)
                            color: dirSuggestChip.hovered ? Theme.ink : Theme.inkMuted
                            font.pixelSize: Theme.caption
                            font.weight: Font.Medium
                        }
                    }
                }
            }
        }
    }

    // ─── Studio Create Project Bot Popup (ADR-0111 Multi-Directory Scope) ────
    Popup {
        id: createBotPopup
        objectName: "createBotPopup"
        property var selectedDirs: []
        property string selectedAvatarId: "rocket"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: parent ? Math.min(parent.width - 80, 500) : 500
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }

        function toggleDir(dir) {
            createDirsEditor.toggleDir(dir)
        }

        function addDir(dir) {
            createDirsEditor.addDirs([dir])
        }

        function addDirs(list) {
            createDirsEditor.addDirs(list)
        }

        contentItem: ColumnLayout {
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                OrbisBotAvatar {
                    Layout.preferredWidth: 52
                    Layout.preferredHeight: 52
                    avatarId: createBotPopup.selectedAvatarId
                    animated: true
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2
                    Label {
                        text: newBotNameField.text.trim().length > 0 ? newBotNameField.text.trim() : "新建项目 Bot"
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        color: Theme.ink
                        elide: Text.ElideRight
                        Layout.fillWidth: true
                    }
                    Label {
                        text: "可绑定一个或多个目录，独立隔离上下文与记忆"
                        font.pixelSize: Theme.caption
                        color: Theme.inkMuted
                        Layout.fillWidth: true
                    }
                }
            }

            BotProjectDirsEditor {
                id: createDirsEditor
                idPrefix: "create"
                selectedDirs: createBotPopup.selectedDirs
                allowUnrestricted: false
                showSuggestions: true
                controlsEnabled: !root.busyWrite
                onDirsEdited: function(nextDirs) {
                    createBotPopup.selectedDirs = nextDirs
                }
                onFirstDirPicked: function(folderName) {
                    if (!newBotNameField.text.trim()) {
                        newBotNameField.text = folderName
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 6
                Label {
                    text: "项目名称"
                    font.pixelSize: Theme.caption
                    font.weight: Font.Medium
                    color: Theme.inkMuted
                }
                TextField {
                    id: newBotNameField
                    objectName: "newBotNameField"
                    Layout.fillWidth: true
                    implicitHeight: 40
                    placeholderText: "留空则按首个负责目录自动命名"
                    color: Theme.ink
                    placeholderTextColor: Theme.inkMuted
                    font.pixelSize: Theme.body
                    leftPadding: 12
                    rightPadding: 12
                    background: Rectangle {
                        radius: Theme.radiusSm
                        color: Theme.surfaceLift
                        border.width: 1
                        border.color: newBotNameField.activeFocus ? Theme.accent : Theme.hairline
                    }
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 8
                Label {
                    text: "头像"
                    font.pixelSize: Theme.caption
                    font.weight: Font.Medium
                    color: Theme.inkMuted
                }
                RowLayout {
                    Layout.fillWidth: true
                    spacing: 8
                    Repeater {
                        model: root.avatarCatalog
                        delegate: AbstractButton {
                            required property var modelData
                            readonly property bool chosen: createBotPopup.selectedAvatarId === modelData.id
                            Layout.fillWidth: true
                            implicitHeight: 50
                            padding: 0
                            hoverEnabled: true
                            onClicked: createBotPopup.selectedAvatarId = modelData.id
                            background: Item {}
                            contentItem: OrbisBotAvatar {
                                anchors.centerIn: parent
                                width: 44
                                height: 44
                                avatarId: modelData.id
                                selected: parent.chosen
                                animated: parent.chosen || parent.hovered
                                interactive: false
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "取消"
                    implicitHeight: 36
                    onClicked: createBotPopup.close()
                }
                ActionButton {
                    objectName: "confirmCreateBotBtn"
                    text: "创建项目 Bot"
                    primary: true
                    enabled: createBotPopup.selectedDirs.length > 0 && !root.busyWrite
                    implicitHeight: 36
                    onClicked: {
                        if (root.controller) {
                            root.controller.createBot(newBotNameField.text, "", "", "", createBotPopup.selectedAvatarId, createBotPopup.selectedDirs)
                        }
                        createBotPopup.close()
                    }
                }
            }
        }
    }

    // ─── Confirmation Popup for Deleting Non-Default Bot ─────────────────────
    Popup {
        id: confirmDeleteBotPopup
        objectName: "confirmDeleteBotPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: 390
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }
        contentItem: ColumnLayout {
            spacing: 16
            Label {
                text: "删除 " + root.liveName
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
                color: Theme.ink
                Layout.fillWidth: true
            }
            Label {
                text: "将移除该 Bot 的独立配置、准则与长期记忆目录，不影响电脑上的代码仓库与其他会话。"
                font.pixelSize: Theme.body
                color: Theme.inkMuted
                wrapMode: Text.Wrap
                Layout.fillWidth: true
            }
            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Item { Layout.fillWidth: true }
                ActionButton {
                    text: "取消"
                    implicitHeight: 36
                    onClicked: confirmDeleteBotPopup.close()
                }
                ActionButton {
                    objectName: "confirmDeleteBotBtn"
                    text: "确认删除"
                    danger: true
                    implicitHeight: 36
                    onClicked: {
                        if (root.controller) root.controller.deleteBot(root.liveBotId)
                        confirmDeleteBotPopup.close()
                    }
                }
            }
        }
    }

    // ─── Per-Bot SOUL.md & MEMORY.md Workbench Popup ─────────────────────────
    Popup {
        id: botDocsPopup
        objectName: "botDocsPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: parent ? Math.min(parent.width - 80, 740) : 740
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside

        property int activeDocTab: 0
        property string draftSoul: ""
        property string draftMemory: ""
        property string savedSoul: ""
        property string savedMemory: ""
        property string loadedBotId: ""
        property int loadedRevision: -1
        readonly property bool docsDirty: loadedRevision >= 0 && (draftSoul !== savedSoul || draftMemory !== savedMemory)
        readonly property string homeDir: root.liveHomeDir

        function syncFromSnapshot(forceReset) {
            const rev = root.loadedRevision
            const bid = root.liveBotId
            if (rev < 0 || !bid) return
            if (!forceReset && !root.liveDocsReady) return
            const botSwitched = loadedBotId.length > 0 && loadedBotId !== bid
            const nextSoul = root.snapshot.soul || ""
            const nextMemory = root.snapshot.memory || ""
            if (forceReset || botSwitched || loadedRevision < 0 || !docsDirty) {
                draftSoul = nextSoul
                draftMemory = nextMemory
            }
            savedSoul = nextSoul
            savedMemory = nextMemory
            loadedBotId = bid
            loadedRevision = rev
        }

        function openEditor() {
            syncFromSnapshot(true)
            open()
        }

        function saveDocs() {
            if (root.busyWrite || root.loadedRevision < 0 || !docsDirty || !root.controller) return
            root.controller.saveBot({
                botId: loadedBotId || root.liveBotId,
                expectedRevision: root.loadedRevision,
                soul: draftSoul,
                memory: draftMemory
            })
        }

        function discardDocs() {
            draftSoul = savedSoul
            draftMemory = savedMemory
        }

        Connections {
            target: root.controller
            function onHostBotChanged() {
                if (botDocsPopup.visible || botDocsPopup.loadedRevision >= 0) {
                    botDocsPopup.syncFromSnapshot(false)
                }
            }
        }

        Shortcut {
            sequences: [StandardKey.Save]
            enabled: botDocsPopup.visible && botDocsPopup.docsDirty && !root.busyWrite
            onActivated: botDocsPopup.saveDocs()
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                OrbisBotAvatar {
                    Layout.preferredWidth: 38
                    Layout.preferredHeight: 38
                    avatarId: root.liveAvatarId
                    status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                    showStatusDot: false
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 2

                    Label {
                        objectName: "botDocsTitleLabel"
                        Layout.fillWidth: true
                        text: root.liveName + " · 准则与记忆"
                        color: Theme.ink
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        elide: Text.ElideRight
                    }

                    Label {
                        objectName: "botDocsHomeDirLabel"
                        Layout.fillWidth: true
                        text: (root.liveIsDefault ? "主 Bot 独立目录 · " : "项目 Bot 独立目录 · ") + root.shortPath(botDocsPopup.homeDir)
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        elide: Text.ElideMiddle
                    }
                }

                ActionButton {
                    objectName: "openBotDocsHomeDirBtn"
                    text: "目录"
                    symbol: "folder"
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    enabled: botDocsPopup.homeDir.length > 0 && root.controller !== null
                    onClicked: root.controller.openBotPath(botDocsPopup.homeDir)
                }

                ActionButton {
                    objectName: "openDocExternalBtn"
                    text: "外部打开"
                    symbol: "open_in_new"
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    enabled: botDocsPopup.homeDir.length > 0 && root.controller !== null
                    onClicked: {
                        const fileName = botDocsPopup.activeDocTab === 0 ? "SOUL.md" : "MEMORY.md"
                        root.controller.openBotPath(botDocsPopup.homeDir + "/" + fileName)
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Item {
                    Layout.preferredHeight: 44
                    Layout.preferredWidth: popupDocTabRow.implicitWidth + 20
                    Surface {
                        anchors.fill: parent
                        cornerRadius: 18
                        inset: true
                        margin: 5
                        shadowScale: 0.4
                    }
                    RowLayout {
                        id: popupDocTabRow
                        anchors.centerIn: parent
                        spacing: 4
                        Repeater {
                            model: [
                                { idx: 0, id: "soul", label: "行事准则 SOUL.md", dirty: botDocsPopup.draftSoul !== botDocsPopup.savedSoul },
                                { idx: 1, id: "memory", label: "长期记忆 MEMORY.md", dirty: botDocsPopup.draftMemory !== botDocsPopup.savedMemory }
                            ]
                            delegate: AbstractButton {
                                required property var modelData
                                readonly property bool selected: botDocsPopup.activeDocTab === modelData.idx
                                objectName: "botDocTab_" + modelData.id
                                implicitHeight: 30
                                implicitWidth: popupDocPillRow.implicitWidth + 24
                                padding: 0
                                hoverEnabled: true
                                onClicked: botDocsPopup.activeDocTab = modelData.idx
                                background: Rectangle {
                                    radius: 15
                                    color: selected ? Theme.surfaceTop : (parent.hovered ? Qt.alpha(Theme.surfaceTop, 0.5) : "transparent")
                                    border.width: selected ? 1 : 0
                                    border.color: selected ? Qt.alpha(Theme.hairline, 0.8) : "transparent"
                                }
                                contentItem: Item {
                                    Row {
                                        id: popupDocPillRow
                                        anchors.centerIn: parent
                                        spacing: 6
                                        Label {
                                            anchors.verticalCenter: parent.verticalCenter
                                            text: modelData.label
                                            color: selected ? Theme.accent : Theme.inkMuted
                                            font.pixelSize: Theme.label
                                            font.weight: selected ? Font.DemiBold : Font.Medium
                                        }
                                        Rectangle {
                                            visible: modelData.dirty
                                            anchors.verticalCenter: parent.verticalCenter
                                            width: 6
                                            height: 6
                                            radius: 3
                                            color: Theme.warning
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                Label {
                    text: (botDocsPopup.activeDocTab === 0 ? botDocsPopup.draftSoul.length : botDocsPopup.draftMemory.length) + " 字符"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    font.features: ({ "tnum": 1 })
                }
            }

            StackLayout {
                Layout.fillWidth: true
                Layout.preferredHeight: 360
                currentIndex: botDocsPopup.activeDocTab

                ScrollView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusMd
                        inset: true
                        focused: popupSoulEditor.activeFocus
                    }
                    TextArea {
                        id: popupSoulEditor
                        objectName: "botSoulEditor"
                        text: botDocsPopup.draftSoul
                        onTextChanged: if (text !== botDocsPopup.draftSoul) botDocsPopup.draftSoul = text
                        wrapMode: TextArea.Wrap
                        selectByMouse: true
                        leftPadding: 18; rightPadding: 18; topPadding: 14; bottomPadding: 14
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                        placeholderText: "SOUL.md"
                        placeholderTextColor: Theme.inkFaint
                    }
                }

                ScrollView {
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    clip: true
                    background: Surface {
                        anchors.fill: parent
                        anchors.margins: -8
                        margin: 8
                        cornerRadius: Theme.radiusMd
                        inset: true
                        focused: popupMemoryEditor.activeFocus
                    }
                    TextArea {
                        id: popupMemoryEditor
                        objectName: "botMemoryEditor"
                        text: botDocsPopup.draftMemory
                        onTextChanged: if (text !== botDocsPopup.draftMemory) botDocsPopup.draftMemory = text
                        wrapMode: TextArea.Wrap
                        selectByMouse: true
                        leftPadding: 18; rightPadding: 18; topPadding: 14; bottomPadding: 14
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        background: null
                        placeholderText: "MEMORY.md"
                        placeholderTextColor: Theme.inkFaint
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                StatusDot {
                    color: botDocsPopup.docsDirty ? Theme.warning : Theme.success
                    idle: !botDocsPopup.docsDirty
                }
                Label {
                    text: botDocsPopup.docsDirty ? "未保存" : "已同步"
                    color: botDocsPopup.docsDirty ? Theme.warning : Theme.inkMuted
                    font.pixelSize: Theme.label
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "discardBotDocsBtn"
                    visible: botDocsPopup.docsDirty
                    text: "放弃更改"
                    implicitHeight: 38
                    enabled: !root.busyWrite
                    onClicked: botDocsPopup.discardDocs()
                }

                ActionButton {
                    objectName: "closeBotDocsBtn"
                    text: "关闭"
                    implicitHeight: 38
                    onClicked: botDocsPopup.close()
                }

                ActionButton {
                    objectName: "saveBotBtn"
                    text: "保存文档"
                    primary: true
                    implicitHeight: 38
                    enabled: !root.busyWrite && root.loadedRevision >= 0 && botDocsPopup.docsDirty
                    loading: root.busyWrite
                    onClicked: botDocsPopup.saveDocs()
                }
            }
        }
    }

    // ─── Per-Bot Behavior & Lifecycle Settings Popup ─────────────────────────
    Popup {
        id: botSettingsPopup
        objectName: "botSettingsPopup"
        parent: Overlay.overlay
        anchors.centerIn: parent
        width: parent ? Math.min(parent.width - 80, 540) : 540
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside

        function addDirs(list) {
            settingsDirsEditor.addDirs(list)
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -14; margin: 14
            cornerRadius: Theme.radiusLg; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            spacing: 16

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                OrbisBotAvatar {
                    Layout.preferredWidth: 38
                    Layout.preferredHeight: 38
                    avatarId: root.liveAvatarId
                    status: root.effectiveBotStatus(root.liveEnabled, root.snapshot.status, root.runningCount, root.needsYouCount)
                    showStatusDot: false
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    Layout.minimumWidth: 0
                    spacing: 2

                    Label {
                        objectName: "botSettingsTitleLabel"
                        Layout.fillWidth: true
                        text: root.liveName + " · Bot 设置"
                        color: Theme.ink
                        font.pixelSize: Theme.title
                        font.weight: Font.DemiBold
                        elide: Text.ElideRight
                    }

                    Label {
                        Layout.fillWidth: true
                        text: root.shortPath(root.liveHomeDir)
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        elide: Text.ElideMiddle
                    }
                }

                ActionButton {
                    objectName: "openBotDirBtn"
                    text: "数据目录"
                    symbol: "folder"
                    compact: true
                    pill: true
                    implicitHeight: 32
                    font.pixelSize: Theme.caption
                    enabled: root.liveHomeDir.length > 0 && root.controller !== null
                    onClicked: root.controller.openBotPath(root.liveHomeDir)
                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: Theme.hairline
                opacity: 0.65
            }

            Flickable {
                id: settingsScrollFlick
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(
                    settingsScrollCol.implicitHeight,
                    botSettingsPopup.parent ? Math.max(300, botSettingsPopup.parent.height - 220) : 500
                )
                contentHeight: settingsScrollCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: settingsScrollCol
                    width: settingsScrollFlick.width
                    spacing: 16

                    BotProjectDirsEditor {
                        id: settingsDirsEditor
                        objectName: "botSettingsDirsSection"
                        idPrefix: "settings"
                        selectedDirs: root.liveProjectDirs
                        allowUnrestricted: root.liveIsDefault
                        showSuggestions: false
                        controlsEnabled: !root.busyWrite && root.loadedRevision >= 0
                        onDirsEdited: function(nextDirs) {
                            root.savePatch({ projectDirs: nextDirs })
                        }
                    }

                    Rectangle {
                        Layout.fillWidth: true
                        height: 1
                        color: Theme.hairline
                        opacity: 0.65
                    }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 10

                Label {
                    text: "推理配置"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    font.weight: Font.DemiBold
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 10

                    Label {
                        text: "模型"
                        color: Theme.ink
                        font.pixelSize: Theme.label
                        font.weight: Font.Medium
                    }

                    AbstractButton {
                        id: botSettingsModelBtn
                        objectName: "botSettingsModelBtn"
                        Layout.fillWidth: true
                        implicitHeight: 34
                        leftPadding: 12
                        rightPadding: 10
                        hoverEnabled: true
                        enabled: !root.busyWrite && root.loadedRevision >= 0
                        onClicked: modelPickerPopup.open()
                        background: Rectangle {
                            radius: Theme.radiusSm
                            color: botSettingsModelBtn.hovered ? Theme.surfaceTop : Theme.surfaceLift
                            border.width: 1
                            border.color: !root.liveModelReady
                                ? Qt.alpha(Theme.warning, 0.45)
                                : (botSettingsModelBtn.hovered ? Qt.alpha(Theme.accent, 0.45) : Theme.hairline)
                        }
                        contentItem: RowLayout {
                            spacing: 6
                            Label {
                                Layout.fillWidth: true
                                text: root.currentModelSummary()
                                color: !root.liveModelReady ? Theme.warning : Theme.ink
                                font.pixelSize: Theme.caption
                                font.weight: Font.Medium
                                elide: Text.ElideRight
                            }
                            SymbolIcon {
                                name: "keyboard_arrow_down"
                                color: Theme.inkMuted
                                Layout.preferredWidth: 16
                                Layout.preferredHeight: 16
                            }
                        }
                    }
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    visible: root.supportedThinkingLevels.length > 0
                    spacing: 6

                    Label {
                        text: "思考深度"
                        color: Theme.ink
                        font.pixelSize: Theme.label
                        font.weight: Font.Medium
                    }

                    Flow {
                        Layout.fillWidth: true
                        spacing: 6
                        Repeater {
                            model: root.supportedThinkingLevels
                            delegate: AbstractButton {
                                required property string modelData
                                readonly property bool selected: root.liveThinkingLevel === modelData
                                objectName: "botThinkingBtn_" + modelData
                                Accessible.name: root.thinkingLabel(modelData) + " (" + modelData + ")"
                                ToolTip.text: modelData
                                ToolTip.visible: hovered
                                implicitHeight: 30
                                implicitWidth: Theme.capsuleWidth(30, thinkLbl.implicitWidth, false, false, 0, 0)
                                padding: 0
                                hoverEnabled: true
                                enabled: root.supportedThinkingLevels.length > 1 && !root.busyWrite && root.loadedRevision >= 0
                                onClicked: if (!selected) root.savePatch({ thinkingLevel: modelData })
                                background: Rectangle {
                                    radius: 15
                                    color: parent.selected ? Theme.accentSoft : (parent.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                    border.width: 1
                                    border.color: parent.selected ? Qt.alpha(Theme.accent, 0.42) : Theme.hairline
                                }
                                contentItem: Label {
                                    id: thinkLbl
                                    horizontalAlignment: Text.AlignHCenter
                                    verticalAlignment: Text.AlignVCenter
                                    text: root.thinkingLabel(modelData)
                                    color: parent.selected ? Theme.accent : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: parent.selected ? Font.DemiBold : Font.Normal
                                }
                            }
                        }
                    }
                }

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 10

                    Label {
                        text: "交付决策"
                        color: Theme.ink
                        font.pixelSize: Theme.label
                        font.weight: Font.Medium
                    }

                    Item { Layout.fillWidth: true }

                    RowLayout {
                        spacing: 6
                        Repeater {
                            model: [
                                { id: "manual", label: "人工决策" },
                                { id: "smart", label: "智能托管" },
                                { id: "full", label: "全程托管" }
                            ]
                            delegate: AbstractButton {
                                required property var modelData
                                readonly property bool selected: root.liveDecisionMode === modelData.id
                                objectName: "botDecisionBtn_" + modelData.id
                                implicitHeight: 30
                                implicitWidth: Theme.capsuleWidth(30, decisionLbl.implicitWidth, false, false, 0, 0)
                                padding: 0
                                hoverEnabled: true
                                enabled: !root.busyWrite && root.loadedRevision >= 0 && (modelData.id === "manual" || root.liveProjectDirs.length > 0)
                                onClicked: if (!selected) root.savePatch({ decisionMode: modelData.id })
                                background: Rectangle {
                                    radius: 15
                                    color: parent.selected ? Theme.accentSoft : (parent.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                    border.width: 1
                                    border.color: parent.selected ? Qt.alpha(Theme.accent, 0.42) : Theme.hairline
                                }
                                contentItem: Label {
                                    id: decisionLbl
                                    horizontalAlignment: Text.AlignHCenter
                                    verticalAlignment: Text.AlignVCenter
                                    text: modelData.label
                                    color: parent.selected ? Theme.accent : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: parent.selected ? Font.DemiBold : Font.Normal
                                }
                            }
                        }
                    }
                }
                Label {
                    Layout.fillWidth: true
                    text: (root.liveProjectDirs.length ? "" : "请先绑定项目仓库。") + "人工不自动合并；智能遇重大事项先问；全程在授权内推进，不能安全完成时再问。 在绑定仓库的本地 main，单任务和写审组经审查、测试后自动合并结项，无需体验确认。全程可发「接管 任务编号 合入本地 main」接管合格在途任务。仅清理干净的专属临时树，不含命令代批、提权、推送或部署。切回人工可撤回。"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.WordWrap
                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: Theme.hairline
                opacity: 0.65
            }

            ColumnLayout {
                objectName: "botCodexWorkerPermissions"
                Layout.fillWidth: true
                visible: root.workerPermissionSettings.length > 0
                spacing: 8
                Label {
                    text: "Codex 子会话权限"
                    color: Theme.ink
                    font.pixelSize: Theme.body
                    font.weight: Font.Medium
                }
                Label {
                    Layout.fillWidth: true
                    text: "新建可写 Codex 任务和协作节点默认请求完全访问，可联网并读写工作区外的账户文件，不关闭审批。绑定项目目录时仅限受限模式。可改选工作区可写、只读或跟随原生默认。"
                    color: Theme.inkMuted
                    font.pixelSize: Theme.caption
                    wrapMode: Text.WordWrap
                }
                Repeater {
                    model: root.workerPermissionSettings
                    delegate: RowLayout {
                        id: permissionRow
                        required property var modelData
                        Layout.fillWidth: true
                        Label {
                            Layout.fillWidth: true
                            text: permissionRow.modelData.label
                            color: Theme.ink
                            font.pixelSize: Theme.caption
                            wrapMode: Text.WordWrap
                        }
                        ComboBox {
                            objectName: "botCodexPermission-" + permissionRow.modelData.id
                            Layout.preferredWidth: 200
                            Accessible.name: permissionRow.modelData.label
                            enabled: !root.busyWrite && root.loadedRevision >= 0 && !permissionRow.modelData.disabledReason
                            model: permissionRow.modelData.options
                            textRole: "label"
                            valueRole: "value"
                            currentIndex: {
                                const options = permissionRow.modelData.options
                                for (let i = 0; i < options.length; ++i) {
                                    if (options[i].value === permissionRow.modelData.currentValue) return i
                                }
                                return -1
                            }
                            ToolTip.visible: hovered && ToolTip.text.length > 0
                            ToolTip.text: permissionRow.modelData.disabledReason || (currentIndex >= 0 ? model[currentIndex].description || "" : "")
                            onActivated: function(index) {
                                root.saveWorkerPermission(permissionRow.modelData.id, model[index].value)
                            }
                        }
                    }
                }
                Rectangle { Layout.fillWidth: true; Layout.preferredHeight: 1; color: Theme.hairline; opacity: 0.65 }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 14

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 2

                    Label {
                        text: "低风险自动审批"
                        color: Theme.ink
                        font.pixelSize: Theme.body
                        font.weight: Font.Medium
                    }

                    Label {
                        Layout.fillWidth: true
                        text: "允许该 Bot 自动放行只读与低风险工具调用"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        wrapMode: Text.WordWrap
                    }
                }

                AgentLatch {
                    objectName: "toggleBotDelegationBtn"
                    powered: root.liveDelegation
                    enabled: !root.busyWrite && root.loadedRevision >= 0
                    Accessible.name: "低风险自动审批"
                    onClicked: root.savePatch({ allowApprovalDelegation: !root.liveDelegation })
                }
            }

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 10

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 2

                        Label {
                            text: "定时巡检"
                            color: Theme.ink
                            font.pixelSize: Theme.body
                            font.weight: Font.Medium
                        }

                        Label {
                            Layout.fillWidth: true
                            text: "按固定间隔自动检查关联工作区与待处理任务"
                            color: Theme.inkMuted
                            font.pixelSize: Theme.caption
                            wrapMode: Text.WordWrap
                        }
                    }

                    AgentLatch {
                        objectName: "toggleBotLookAroundBtn"
                        powered: root.liveLookAroundEnabled
                        enabled: !root.busyWrite && root.loadedRevision >= 0
                        Accessible.name: "定时巡检"
                        onClicked: root.savePatch({ lookAroundEnabled: !root.liveLookAroundEnabled })
                    }
                }

                RowLayout {
                    visible: root.liveLookAroundEnabled
                    Layout.fillWidth: true
                    spacing: 8

                    Label {
                        text: "巡检间隔"
                        color: Theme.inkMuted
                        font.pixelSize: Theme.caption
                        font.weight: Font.Medium
                    }

                    Item { Layout.fillWidth: true }

                    Item {
                        Layout.preferredHeight: 40
                        Layout.preferredWidth: botLookIntervalRow.implicitWidth + 16
                        Surface {
                            anchors.fill: parent
                            cornerRadius: 16
                            inset: true
                            margin: 4
                            shadowScale: 0.4
                        }
                        RowLayout {
                            id: botLookIntervalRow
                            anchors.centerIn: parent
                            spacing: 4
                            Repeater {
                                model: [
                                    { mins: 60, label: "1 小时" },
                                    { mins: 120, label: "2 小时" },
                                    { mins: 240, label: "4 小时" }
                                ]
                                delegate: AbstractButton {
                                    required property var modelData
                                    readonly property bool selected: root.liveLookAroundInterval === modelData.mins
                                    objectName: "botLookInterval_" + modelData.mins
                                    implicitHeight: 28
                                    implicitWidth: botIvLbl.implicitWidth + 20
                                    padding: 0
                                    enabled: !root.busyWrite && root.loadedRevision >= 0
                                    hoverEnabled: true
                                    onClicked: if (!selected) root.savePatch({ lookAroundIntervalMinutes: modelData.mins })
                                    background: Rectangle {
                                        radius: 14
                                        color: selected ? Theme.accent : (parent.hovered ? Theme.surfaceTop : "transparent")
                                    }
                                    contentItem: Label {
                                        id: botIvLbl
                                        horizontalAlignment: Text.AlignHCenter
                                        verticalAlignment: Text.AlignVCenter
                                        text: modelData.label
                                        color: selected ? Theme.value("#ffffff", "#16233a", "#ffffff", "#173322") : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        font.weight: selected ? Font.DemiBold : Font.Normal
                                    }
                                }
                            }
                        }
                    }
                }
            }

                }
            }

            Rectangle {
                Layout.fillWidth: true
                height: 1
                color: Theme.hairline
                opacity: 0.65
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                ActionButton {
                    objectName: "deleteBotBtn"
                    visible: !root.liveIsDefault
                    text: "删除此 Bot"
                    danger: true
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    enabled: !root.busyWrite && root.loadedRevision >= 0
                    onClicked: {
                        botSettingsPopup.close()
                        confirmDeleteBotPopup.open()
                    }
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    objectName: "closeBotSettingsBtn"
                    text: "完成"
                    primary: true
                    compact: true
                    pill: true
                    implicitHeight: 34
                    font.pixelSize: Theme.caption
                    onClicked: botSettingsPopup.close()
                }
            }
        }
    }
}
