import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host
import "AgentCatalog.js" as AgentCatalog

ColumnLayout {
    id: root
    objectName: "extensionsPane"
    required property var controller
    property int initialSection: 0
    onInitialSectionChanged: if (initialSection >= 0 && initialSection <= 3) sectionIndex = initialSection
    readonly property var snapshot: controller ? (controller.agentExtensions || ({})) : ({})
    readonly property var customSnapshot: controller ? (controller.customAgents || ({})) : ({})
    readonly property var customAgentRows: customSnapshot.agents || []
    onCustomAgentRowsChanged: Theme.syncCustomAgents(customAgentRows)
    Component.onCompleted: {
        Theme.syncCustomAgents(customAgentRows)
        if (initialSection >= 0 && initialSection <= 3) sectionIndex = initialSection
    }
    readonly property var mcpRows: snapshot.mcpServers || []
    readonly property var skillRows: snapshot.skills || []
    readonly property var unmanagedRows: snapshot.unmanaged || []
    readonly property var targetInfos: snapshot.targets || []
    readonly property var botTargets: snapshot.botTargets || []
    readonly property string deployMode: snapshot.skillDeployMode || "auto"
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("extensions") >= 0
    readonly property bool reading: activityKinds.indexOf("extensionsRead") >= 0 || activityKinds.indexOf("customAgentsRead") >= 0
    readonly property bool busyCustomAgents: !controller || !controller.bridgeReady || activityKinds.indexOf("customAgents") >= 0

    property int sectionIndex: 0
    property string searchQuery: ""
    property string targetFilter: ""
    property bool showBuiltin: false
    property string selectedMcpId: ""
    property string selectedSkillId: ""
    property string selectedCustomSlug: ""
    property string pendingToggleKey: ""
    property string deleteMcpId: ""
    property bool deleteMcpIsBuiltin: false
    property string deleteSkillId: ""
    property bool deleteSkillIsBuiltin: false
    property string deleteCustomSlug: ""
    property string popupSkillId: ""

    onBusyWriteChanged: if (!busyWrite) pendingToggleKey = ""
    onSectionIndexChanged: {
        if (sectionIndex === 0 && isBotTarget(targetFilter)) targetFilter = ""
        if (botTargetPopup.opened) botTargetPopup.close()
    }

    readonly property var managedTargets: AgentCatalog.managedExtensionTargets

    function isBuiltinItem(item) {
        return !!(item && item.origin === "builtin")
    }
    function isBotTarget(targetId) {
        return typeof targetId === "string" && targetId.indexOf("bot:") === 0
    }
    function botTargetFor(targetId) {
        return botTargets.find(b => b.target === targetId) || null
    }
    function targetLabel(target) {
        if (isBotTarget(target)) {
            const b = botTargetFor(target)
            return b && b.name ? b.name : "Orbis Bot"
        }
        return AgentCatalog.extensionTargetLabel(target)
    }
    function enabledBotCountFor(item) {
        if (!item || !item.targets || !botTargets.length) return 0
        let count = 0
        for (const b of botTargets) {
            if (bindingFor(item, b.target).enabled === true) count++
        }
        return count
    }
    function botAggregateState(item) {
        if (!item || !item.targets || !botTargets.length) return "disabled"
        let hasDrifted = false
        let hasEnabled = false
        for (const b of botTargets) {
            const bind = bindingFor(item, b.target)
            if (bind.state === "conflict") return "conflict"
            if (bind.state === "drifted") hasDrifted = true
            if (bind.enabled === true) hasEnabled = true
        }
        if (hasDrifted) return "drifted"
        return hasEnabled ? "synced" : "disabled"
    }
    function botPendingForItem(skillId) {
        if (!pendingToggleKey.length) return false
        return pendingToggleKey.indexOf("skill:" + skillId + ":bot:") === 0
    }
    function openBotTargetPopup(anchorItem, skillId) {
        popupSkillId = skillId
        if (!anchorItem) return
        const pt = anchorItem.mapToItem(root, anchorItem.width - botTargetPopup.width, anchorItem.height + 6)
        botTargetPopup.x = Math.max(8, Math.min(root.width - botTargetPopup.width - 8, pt.x))
        botTargetPopup.y = Math.max(8, pt.y)
        botTargetPopup.open()
    }
    function targetInfoFor(target) {
        return targetInfos.find(t => t.target === target) || null
    }
    function reloadText(effect) {
        if (effect === "immediate") return "立即生效"
        if (effect === "restart_required") return "重启服务后生效"
        return "新会话生效"
    }
    function stateColor(state) {
        if (state === "synced") return Theme.success
        if (state === "drifted" || state === "conflict" || state === "unsupported") return Theme.warning
        if (state === "remote_skipped" || state === "target_missing") return Theme.inkMuted
        return Theme.inkFaint
    }
    function stateText(state) {
        return ({ synced: "已同步", disabled: "未启用", drifted: "待同步", conflict: "存在冲突", target_missing: "目录未就绪", remote_skipped: "远程跳过", unsupported: "不支持" })[state] || state
    }
    function sourceLabel(src) {
        return ({ "manual": "手动添加", "native-import": "本机导入", "cc-switch": "CC Switch" })[src] || src
    }
    function deployModeLabel(mode) {
        return ({ "auto": "自动", "symlink": "符号链接", "copy": "复制目录" })[mode] || mode
    }
    function bindingFor(item, targetId) {
        if (!item || !item.targets) return ({ enabled: false, state: "disabled", detail: "" })
        return item.targets.find(b => b.target === targetId) || ({ enabled: false, state: "disabled", detail: "" })
    }
    function enabledCountFor(item) {
        if (!item || !item.targets) return 0
        let count = 0
        for (const b of item.targets) if (b.enabled === true) count++
        return count
    }

    readonly property var visibleMcpRows: showBuiltin ? mcpRows : mcpRows.filter(m => !isBuiltinItem(m))
    readonly property var visibleSkillRows: showBuiltin ? skillRows : skillRows.filter(s => !isBuiltinItem(s))
    readonly property var visibleUnmanagedRows: showBuiltin ? unmanagedRows : unmanagedRows.filter(u => !isBuiltinItem(u))

    readonly property int builtinTotalCount: {
        let count = 0
        for (const m of mcpRows) if (isBuiltinItem(m)) count++
        for (const s of skillRows) if (isBuiltinItem(s)) count++
        for (const u of unmanagedRows) if (isBuiltinItem(u)) count++
        return count
    }

    readonly property int driftedCount: {
        let count = 0
        for (const m of mcpRows) {
            if (isBuiltinItem(m)) continue
            for (const b of (m.targets || [])) if (b.state === "drifted") count++
        }
        for (const s of skillRows) {
            if (isBuiltinItem(s)) continue
            for (const b of (s.targets || [])) if (b.state === "drifted") count++
        }
        return count
    }

    function matchesItem(item) {
        const q = searchQuery.trim().toLowerCase()
        if (q.length > 0) {
            const hay = ((item.name || "") + " " + (item.id || "") + " " + (item.description || "") + " " + (item.endpointSummary || "")).toLowerCase()
            if (hay.indexOf(q) < 0) return false
        }
        if (targetFilter.length > 0 && item.targets) {
            const hit = item.targets.find(b => b.target === targetFilter)
            if (!hit || !hit.enabled) return false
        }
        return true
    }

    readonly property var filteredMcpRows: visibleMcpRows.filter(m => matchesItem(m))
    readonly property var filteredSkillRows: visibleSkillRows.filter(s => matchesItem(s))
    readonly property var filteredUnmanagedRows: visibleUnmanagedRows.filter(u => {
        if (targetFilter.length > 0 && u.target !== targetFilter) return false
        const q = searchQuery.trim().toLowerCase()
        if (!q.length) return true
        return ((u.name || "") + " " + (u.id || "") + " " + (u.description || "")).toLowerCase().indexOf(q) >= 0
    })

    readonly property var importableUnmanagedRows: filteredUnmanagedRows.filter(u => !isBuiltinItem(u) && u.target !== "openclaw")
    readonly property var readonlyUnmanagedRows: filteredUnmanagedRows.filter(u => isBuiltinItem(u) || u.target === "openclaw")

    readonly property var activeMcpItem: {
        const hit = filteredMcpRows.find(m => m.id === selectedMcpId)
        return hit || (filteredMcpRows.length > 0 ? filteredMcpRows[0] : null)
    }
    readonly property var activeSkillItem: {
        const hit = filteredSkillRows.find(s => s.id === selectedSkillId)
        return hit || (filteredSkillRows.length > 0 ? filteredSkillRows[0] : null)
    }
    readonly property var filteredCustomAgentRows: customAgentRows.filter(a => {
        const q = searchQuery.trim().toLowerCase()
        if (!q.length) return true
        const hay = ((a.title || "") + " " + (a.shortTitle || "") + " " + (a.kind || "") + " " + (a.slug || "") + " " + (a.endpointSummary || "") + " " + (a.transport || "")).toLowerCase()
        return hay.indexOf(q) >= 0
    })
    readonly property var activeCustomAgentItem: {
        const hit = filteredCustomAgentRows.find(a => a.slug === selectedCustomSlug)
        return hit || (filteredCustomAgentRows.length > 0 ? filteredCustomAgentRows[0] : null)
    }

    function customTransportLabel(mode) {
        if (mode === "acp-ws") return "ACP WS"
        if (mode === "acp-stdio") return "ACP STDIO"
        if (mode === "loopback") return "LOOPBACK"
        return String(mode || "").toUpperCase()
    }
    function customStatusText(item) {
        if (!item) return "待连接"
        if (item.enabled === false) return "已停用"
        const n = Number(item.onlineSessions || 0)
        if (n > 0) return n + " 会话在线"
        if (item.ready === true) return "已就绪"
        if (item.launchable === true) return "按需启动"
        return item.transport === "loopback" ? "待终端接入" : "待连接"
    }
    function customStatusColor(item) {
        if (!item || item.enabled === false) return Theme.inkFaint
        if (Number(item.onlineSessions || 0) > 0 || item.ready === true) return Theme.success
        if (item.launchable === true) return Theme.accent
        return Theme.inkMuted
    }
    function slugifyDraft(text) {
        return String(text || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 31).replace(/-+$/g, "")
    }

    component OriginBadge: Rectangle {
        id: badge
        property bool builtin: false
        property bool onTopSurface: false
        implicitHeight: 22
        implicitWidth: Theme.capsuleWidth(22, badgeLabel.implicitWidth, false, false, 0, 0)
        radius: 11
        color: badge.onTopSurface ? Theme.surfaceBase : Theme.surfaceTop
        Label {
            id: badgeLabel
            anchors.centerIn: parent
            text: badge.builtin ? "Agent 自带" : "第三方导入"
            color: badge.builtin ? Theme.warning : Theme.inkMuted
            font.pixelSize: Theme.caption
            font.weight: Font.DemiBold
        }
    }

    component QuietIconButton: AbstractButton {
        id: iconBtn
        property string symbol: ""
        property bool loading: false
        property bool active: false
        property string tipText: ""
        padding: 0
        implicitWidth: 38; implicitHeight: 38
        hoverEnabled: true
        Accessible.role: Accessible.Button
        Accessible.name: tipText || symbol
        ToolTip.visible: hovered && tipText.length > 0
        ToolTip.delay: 350
        ToolTip.text: tipText
        HoverHandler { cursorShape: iconBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
        background: Surface {
            anchors.fill: parent
            anchors.margins: -6
            margin: 6
            cornerRadius: 19
            shadowScale: 0.38
            inset: iconBtn.active || iconBtn.down
            hovered: iconBtn.hovered && !iconBtn.active
            focused: iconBtn.activeFocus
            disabled: !iconBtn.enabled && !iconBtn.loading
        }
        contentItem: Item {
            SymbolIcon {
                anchors.centerIn: parent
                visible: !iconBtn.loading
                width: Theme.iconSm; height: Theme.iconSm
                name: iconBtn.symbol
                color: !iconBtn.enabled ? Theme.inkFaint : iconBtn.active ? Theme.accent : iconBtn.hovered ? Theme.ink : Theme.inkMuted
            }
            Canvas {
                id: iconSpinner
                anchors.centerIn: parent; width: 16; height: 16
                visible: iconBtn.loading
                property color color: Theme.accent
                onColorChanged: requestPaint()
                onPaint: {
                    var ctx = getContext("2d")
                    ctx.clearRect(0, 0, width, height)
                    ctx.strokeStyle = color
                    ctx.lineWidth = 2; ctx.lineCap = "round"
                    ctx.beginPath()
                    ctx.arc(width / 2, height / 2, width / 2 - 2, -Math.PI / 2, Math.PI)
                    ctx.stroke()
                }
                RotationAnimator on rotation {
                    from: 0; to: 360; duration: Theme.durLoop; loops: Animation.Infinite
                    running: iconSpinner.visible && Theme.motionEnabled
                }
            }
        }
    }

    component FilterPill: AbstractButton {
        id: pill
        property string mark: ""
        property string botAvatarId: ""
        property bool useBotEntryIcon: false
        property bool active: false
        property bool inTrack: false
        property string tipText: ""
        readonly property bool showsBotGlyph: useBotEntryIcon || botAvatarId.length > 0
        readonly property bool showsAgentGlyph: !showsBotGlyph && mark.length > 0
        readonly property bool showsGlyph: showsBotGlyph || showsAgentGlyph
        readonly property bool showsText: text.length > 0
        padding: 0
        leftPadding: 0
        rightPadding: 0
        topPadding: 0
        bottomPadding: 0
        implicitHeight: 32
        implicitWidth: showsGlyph && !showsText
            ? implicitHeight
            : Theme.capsuleWidth(implicitHeight, pillRow.implicitWidth, showsGlyph, false, 16, 0)
        hoverEnabled: true
        Accessible.role: Accessible.Button
        Accessible.name: showsText ? text : tipText
        Accessible.checked: active
        ToolTip.visible: hovered && tipText.length > 0
        ToolTip.delay: 300
        ToolTip.text: tipText
        HoverHandler { cursorShape: pill.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
        background: Item {
            Rectangle {
                visible: pill.inTrack
                anchors.fill: parent
                radius: Math.round(pill.height / 2)
                color: pill.active
                    ? Theme.surfaceTop
                    : (pill.hovered && pill.enabled ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                border.width: pill.visualFocus ? 1 : 0
                border.color: Theme.accent
            }
            Surface {
                visible: !pill.inTrack
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: Math.round(pill.height / 2)
                shadowScale: 0.38
                inset: pill.active || pill.down
                hovered: pill.hovered && !pill.active
                focused: pill.activeFocus
                disabled: !pill.enabled
            }
        }
        contentItem: Item {
            scale: pill.down ? 0.95 : 1
            opacity: pill.down ? 0.84 : 1
            Behavior on scale {
                enabled: Theme.motionEnabled
                NumberAnimation { duration: pill.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic }
            }
            Row {
                id: pillRow
                anchors.centerIn: parent
                anchors.horizontalCenterOffset: pill.showsText
                    ? Theme.capsuleOpticalShift(pill.height, pill.showsGlyph, false)
                    : 0
                spacing: 6
                OrbisBotAvatar {
                    visible: pill.showsBotGlyph
                    anchors.verticalCenter: parent.verticalCenter
                    useEntryIcon: pill.useBotEntryIcon
                    avatarId: pill.botAvatarId.length > 0 ? pill.botAvatarId : "mochi"
                    width: 16; height: 16
                    opacity: pill.active || pill.hovered ? 1 : 0.78
                }
                AgentMark {
                    visible: pill.showsAgentGlyph
                    anchors.verticalCenter: parent.verticalCenter
                    kind: pill.mark
                    width: 16; height: 16
                    opacity: pill.active || pill.hovered ? 1 : 0.72
                }
                Label {
                    visible: pill.showsText
                    anchors.verticalCenter: parent.verticalCenter
                    text: pill.text
                    color: !pill.enabled
                        ? Theme.inkFaint
                        : pill.active
                            ? Theme.accent
                            : pill.hovered
                                ? Theme.ink
                                : Theme.inkMuted
                    font.pixelSize: Theme.caption
                    font.weight: pill.active ? Font.DemiBold : Font.Medium
                }
            }
        }
    }

    component BotMatrixCell: AbstractButton {
        id: botCell
        property string botAvatarId: "mochi"
        property bool useEntryIcon: false
        property string labelText: "Orbis Bot"
        property bool activeState: false
        property int countValue: 0
        property string syncState: "disabled"
        property string detailText: ""
        property bool pending: false
        padding: 0
        implicitWidth: countValue > 0 && useEntryIcon ? 46 : 28
        implicitHeight: 28
        hoverEnabled: true
        Accessible.role: Accessible.Button
        Accessible.name: labelText + "，" + root.stateText(syncState)
        Accessible.checked: activeState
        ToolTip.visible: hovered
        ToolTip.delay: 250
        ToolTip.text: detailText.length > 0
            ? detailText
            : (labelText + "，" + root.stateText(syncState) + "（立即生效）")
        HoverHandler { cursorShape: botCell.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
        background: Rectangle {
            radius: botCell.width > 32 ? 14 : Theme.radiusXs
            color: botCell.activeState || (botCell.hovered && botCell.enabled)
                ? Theme.surfaceTop
                : "transparent"
            border.width: botCell.visualFocus ? 1 : (botCell.activeState ? 1 : 0)
            border.color: botCell.visualFocus ? Theme.accent : Qt.alpha(Theme.hairline, 0.75)
        }
        contentItem: Item {
            Row {
                anchors.centerIn: parent
                anchors.horizontalCenterOffset: botCell.useEntryIcon && botCell.countValue > 0 ? -1 : 0
                spacing: 4
                visible: !botCell.pending
                OrbisBotAvatar {
                    anchors.verticalCenter: parent.verticalCenter
                    useEntryIcon: botCell.useEntryIcon
                    avatarId: botCell.botAvatarId.length > 0 ? botCell.botAvatarId : "mochi"
                    width: 16; height: 16
                    opacity: botCell.activeState ? 1 : (botCell.hovered && botCell.enabled ? 0.75 : 0.36)
                }
                Label {
                    visible: botCell.useEntryIcon && botCell.countValue > 0
                    anchors.verticalCenter: parent.verticalCenter
                    text: String(botCell.countValue)
                    color: Theme.accent
                    font.pixelSize: Theme.caption
                    font.weight: Font.DemiBold
                    font.features: ({ "tnum": 1 })
                }
            }
            Rectangle {
                visible: !botCell.pending && (botCell.activeState || botCell.syncState === "drifted" || botCell.syncState === "conflict")
                anchors.top: parent.top; anchors.right: parent.right
                anchors.topMargin: 2; anchors.rightMargin: 2
                width: 6; height: 6; radius: 3
                color: root.stateColor(botCell.syncState)
            }
            Canvas {
                id: botCellSpinner
                anchors.centerIn: parent; width: 16; height: 16
                visible: botCell.pending
                onPaint: {
                    var ctx = getContext("2d")
                    ctx.clearRect(0, 0, width, height)
                    ctx.strokeStyle = Theme.accent
                    ctx.lineWidth = 1.8; ctx.lineCap = "round"
                    ctx.beginPath()
                    ctx.arc(width / 2, height / 2, width / 2 - 2, -Math.PI / 2, Math.PI)
                    ctx.stroke()
                }
                RotationAnimator on rotation {
                    from: 0; to: 360; duration: Theme.durLoop; loops: Animation.Infinite
                    running: botCellSpinner.visible && Theme.motionEnabled
                }
            }
        }
    }

    component MatrixTargetCell: AbstractButton {
        id: cell
        property string targetMark: ""
        property string labelText: ""
        property bool activeState: false
        property string syncState: "disabled"
        property string detailText: ""
        property string reloadHint: ""
        property bool pending: false
        padding: 0
        implicitWidth: 28; implicitHeight: 28
        hoverEnabled: true
        Accessible.role: Accessible.CheckBox
        Accessible.name: labelText + "，" + root.stateText(syncState)
        Accessible.checked: activeState
        ToolTip.visible: hovered
        ToolTip.delay: 250
        ToolTip.text: labelText + "，" + root.stateText(syncState)
            + (detailText.length > 0 ? "：" + detailText : "")
            + (reloadHint.length > 0 ? "（" + reloadHint + "）" : "")
        background: Rectangle {
            radius: Theme.radiusXs
            color: cell.activeState || (cell.hovered && cell.enabled)
                ? Theme.surfaceTop
                : "transparent"
            border.width: cell.visualFocus ? 1 : (cell.activeState ? 1 : 0)
            border.color: cell.visualFocus ? Theme.accent : Qt.alpha(Theme.hairline, 0.75)
        }
        contentItem: Item {
            AgentMark {
                anchors.centerIn: parent
                width: 16; height: 16
                kind: cell.targetMark
                opacity: cell.pending ? 0.35 : (cell.activeState ? 1 : (cell.hovered && cell.enabled ? 0.65 : 0.26))
            }
            Rectangle {
                visible: !cell.pending && (cell.activeState || cell.syncState === "drifted" || cell.syncState === "conflict")
                anchors.top: parent.top; anchors.right: parent.right
                anchors.topMargin: 2; anchors.rightMargin: 2
                width: 6; height: 6; radius: 3
                color: root.stateColor(cell.syncState)
            }
            Canvas {
                id: cellSpinner
                anchors.centerIn: parent; width: 16; height: 16
                visible: cell.pending
                onPaint: {
                    var ctx = getContext("2d")
                    ctx.clearRect(0, 0, width, height)
                    ctx.strokeStyle = Theme.accent
                    ctx.lineWidth = 1.8; ctx.lineCap = "round"
                    ctx.beginPath()
                    ctx.arc(width / 2, height / 2, width / 2 - 2, -Math.PI / 2, Math.PI)
                    ctx.stroke()
                }
                RotationAnimator on rotation {
                    from: 0; to: 360; duration: Theme.durLoop; loops: Animation.Infinite
                    running: cellSpinner.visible && Theme.motionEnabled
                }
            }
        }
    }

    component ExtField: TextField {
        implicitHeight: Theme.fieldHeight; leftPadding: 14; rightPadding: 14
        selectByMouse: true; color: Theme.ink; placeholderTextColor: Theme.inkMuted; font.pixelSize: Theme.body
        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; inset: true; focused: parent.activeFocus; disabled: !parent.enabled }
    }
    component ExtArea: TextArea {
        implicitHeight: 96; leftPadding: 14; rightPadding: 14; topPadding: 12; bottomPadding: 12
        selectByMouse: true; color: Theme.ink; placeholderTextColor: Theme.inkMuted; font.pixelSize: Theme.body; wrapMode: TextEdit.Wrap
        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; focused: parent.activeFocus; disabled: !parent.enabled }
    }
    component ExtDialog: Dialog {
        id: dlg
        readonly property int orbisSurfaceLevel: 0
        padding: 20; modal: true; anchors.centerIn: Overlay.overlay
        closePolicy: Popup.CloseOnEscape
        palette.window: Theme.surfaceBase; palette.windowText: Theme.ink
        background: Surface { anchors.fill: parent; anchors.margins: -16; margin: 16; cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true }
        header: Label { text: dlg.title; visible: text.length > 0; padding: 20; bottomPadding: 8; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink }
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.34) }
    }
    component ExtCheck: CheckBox {
        id: chk
        spacing: 10; implicitHeight: Theme.controlHeight
        indicator: Item {
            implicitWidth: 24; implicitHeight: 24
            x: chk.leftPadding; y: (chk.height - height) / 2
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; inset: chk.checked || chk.down; shadowScale: 0.4; disabled: !chk.enabled; focused: chk.activeFocus; cornerRadius: Theme.radiusXs }
            SymbolIcon { anchors.centerIn: parent; visible: chk.checked; name: "check"; width: 16; height: 16; color: chk.enabled ? Theme.accent : Theme.inkFaint }
        }
        contentItem: Label { text: chk.text; leftPadding: chk.indicator.width + chk.spacing; verticalAlignment: Text.AlignVCenter; color: chk.enabled ? Theme.ink : Theme.inkFaint; font.pixelSize: Theme.label }
    }
    component ExtMenuItem: MenuItem {
        id: mi
        property bool checkedMark: false
        property bool danger: false
        implicitHeight: visible ? 36 : 0
        leftPadding: 12; rightPadding: 12
        contentItem: RowLayout {
            spacing: 8
            Label {
                text: mi.text
                Layout.fillWidth: true
                verticalAlignment: Text.AlignVCenter
                font.pixelSize: Theme.label
                color: !mi.enabled ? Theme.inkFaint : mi.danger ? Theme.danger : mi.checkedMark ? Theme.accent : Theme.ink
                font.weight: mi.checkedMark ? Font.DemiBold : Font.Normal
            }
            SymbolIcon {
                visible: mi.checkedMark
                name: "check"; Layout.preferredWidth: 15; Layout.preferredHeight: 15
                color: Theme.accent
            }
        }
        background: Rectangle {
            radius: Theme.radiusXs
            color: mi.highlighted && mi.enabled ? Theme.surfaceTop : "transparent"
        }
    }

    property bool mcpCreateMode: true
    property int mcpTransportIdx: 0
    property string mcpFormError: ""
    property var mcpTargetDraft: ({})
    property string skillFormError: ""
    property int skillSourceMode: 0
    property var skillTargetDraft: ({})
    property bool customCreateMode: true
    property int customTransportIdx: 0
    property string customFormError: ""
    property string importAgentServersError: ""

    function openCreateCustomAgent() {
        customCreateMode = true
        customFormError = ""
        customTransportIdx = 0
        customSlugField.text = ""
        customTitleField.text = ""
        customShortTitleField.text = ""
        customMonogramField.text = ""
        customWsUrlField.text = ""
        customWsHeadersArea.text = "{}"
        customStdioCmdField.text = ""
        customStdioArgsArea.text = ""
        customEnvArea.text = "{}"
        customLoopbackViewOnlyCheck.checked = false
        customAgentEditorDialog.open()
    }
    function formatArgsForEditor(args) {
        if (!Array.isArray(args) || args.length === 0) return ""
        var needsJson = false
        for (var i = 0; i < args.length; ++i) {
            var item = typeof args[i] === "string" ? args[i] : String(args[i])
            if (item.length === 0 || item !== item.trim() || item.indexOf("\n") >= 0 || item.indexOf("\r") >= 0 || (i === 0 && item.trim().indexOf("[") === 0)) {
                needsJson = true
                break
            }
        }
        return needsJson ? JSON.stringify(args) : args.join("\n")
    }
    function parseArgsFromEditor(rawText) {
        var trimmed = String(rawText || "").trim()
        if (!trimmed.length) return { ok: true, args: [] }
        if (trimmed.charAt(0) === "[") {
            var parsed = null
            try { parsed = JSON.parse(trimmed) } catch (e) { return { ok: false, error: "启动参数 JSON 数组格式无效" } }
            if (!Array.isArray(parsed) || parsed.some(function(a) { return typeof a !== "string" })) {
                return { ok: false, error: "启动参数 JSON 数组的元素必须全部为字符串" }
            }
            return { ok: true, args: parsed }
        }
        return { ok: true, args: String(rawText || "").split(/\r?\n/).map(function(s) { return s.trim() }).filter(Boolean) }
    }
    function openEditCustomAgent(item) {
        if (!item) return
        const reg = item.registration || ({})
        const tr = reg.transport || ({ mode: item.transport || "acp-ws" })
        const br = reg.brand || ({})
        customCreateMode = false
        customFormError = ""
        customSlugField.text = reg.slug || item.slug || ""
        customTitleField.text = reg.title || item.title || ""
        customShortTitleField.text = reg.shortTitle || ""
        customMonogramField.text = br.monogram || ""
        const mode = tr.mode || item.transport || "acp-ws"
        customTransportIdx = mode === "loopback" ? 2 : mode === "acp-stdio" ? 1 : 0
        customWsUrlField.text = mode === "acp-ws" ? (tr.url || "") : ""
        customWsHeadersArea.text = JSON.stringify((mode === "acp-ws" && tr.headers) ? tr.headers : ({}), null, 2)
        if (mode === "acp-stdio") {
            customStdioCmdField.text = tr.command || ""
            customStdioArgsArea.text = formatArgsForEditor(tr.args)
            customEnvArea.text = JSON.stringify(tr.env || ({}), null, 2)
            customLoopbackViewOnlyCheck.checked = false
        } else if (mode === "loopback") {
            customStdioCmdField.text = tr.launchCommand || ""
            customStdioArgsArea.text = formatArgsForEditor(tr.launchArgs)
            customEnvArea.text = JSON.stringify(tr.env || ({}), null, 2)
            customLoopbackViewOnlyCheck.checked = tr.viewOnlyClose === true
        } else {
            customStdioCmdField.text = ""
            customStdioArgsArea.text = ""
            customEnvArea.text = "{}"
            customLoopbackViewOnlyCheck.checked = false
        }
        customAgentEditorDialog.open()
    }
    function openImportCustomAgentDialog() {
        importAgentServersError = ""
        importAgentServersArea.text = ""
        importAgentServersDialog.open()
    }
    function submitCustomAgentEditor() {
        const title = customTitleField.text.trim()
        if (!title.length) { customFormError = "请填写显示名称"; return }
        let slug = customSlugField.text.trim().toLowerCase().replace(/^ext\./, "")
        if (!slug.length && customCreateMode) slug = slugifyDraft(title)
        if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(slug)) {
            customFormError = "标识需为 1-31 位小写字母、数字或连字符，且以字母或数字开头"
            return
        }
        const existing = customAgentRows.find(a => a.slug === slug)
        if (customCreateMode && existing) {
            customFormError = "标识 ext." + slug + " 已存在，请更换标识或直接编辑现有项"
            return
        }
        let transport = null
        if (customTransportIdx === 0) {
            const url = customWsUrlField.text.trim()
            if (!url.length) { customFormError = "请填写 ACP WebSocket 地址"; return }
            let headers = {}
            try { headers = JSON.parse(customWsHeadersArea.text.trim() || "{}") } catch (e) { customFormError = "请求头必须是有效 JSON 对象"; return }
            if (!headers || Array.isArray(headers) || typeof headers !== "object") { customFormError = "请求头必须是键值对象"; return }
            transport = { mode: "acp-ws", url: url }
            if (Object.keys(headers).length > 0) transport.headers = headers
        } else if (customTransportIdx === 1) {
            const cmd = customStdioCmdField.text.trim()
            if (!cmd.length) { customFormError = "请填写启动命令"; return }
            let envObj = {}
            try { envObj = JSON.parse(customEnvArea.text.trim() || "{}") } catch (e) { customFormError = "环境变量必须是有效 JSON 对象"; return }
            if (!envObj || Array.isArray(envObj) || typeof envObj !== "object") { customFormError = "环境变量必须是键值对象"; return }
            const parsedArgs = parseArgsFromEditor(customStdioArgsArea.text)
            if (!parsedArgs.ok) { customFormError = parsedArgs.error; return }
            transport = { mode: "acp-stdio", command: cmd, args: parsedArgs.args }
            if (Object.keys(envObj).length > 0) transport.env = envObj
        } else {
            let envObj = {}
            try { envObj = JSON.parse(customEnvArea.text.trim() || "{}") } catch (e) { customFormError = "环境变量必须是有效 JSON 对象"; return }
            if (!envObj || Array.isArray(envObj) || typeof envObj !== "object") { customFormError = "环境变量必须是键值对象"; return }
            const cmd = customStdioCmdField.text.trim()
            const parsedArgs = parseArgsFromEditor(customStdioArgsArea.text)
            if (!parsedArgs.ok) { customFormError = parsedArgs.error; return }
            const args = parsedArgs.args
            const prevTransport = (existing && existing.registration && existing.registration.transport && existing.registration.transport.mode === "loopback")
                ? existing.registration.transport
                : null
            transport = { mode: "loopback", launchArgs: cmd.length ? args : [] }
            if (cmd.length) transport.launchCommand = cmd
            if (prevTransport && typeof prevTransport.listCommand === "string" && prevTransport.listCommand.trim().length > 0) {
                transport.listCommand = prevTransport.listCommand
                transport.listArgs = Array.isArray(prevTransport.listArgs) ? prevTransport.listArgs : []
            }
            if (Object.keys(envObj).length > 0) transport.env = envObj
            if (customLoopbackViewOnlyCheck.checked) transport.viewOnlyClose = true
        }
        const payload = {
            slug: slug,
            title: title,
            enabled: existing ? (existing.enabled !== false) : true,
            transport: transport
        }
        const shortTitle = customShortTitleField.text.trim()
        if (shortTitle.length > 0) payload.shortTitle = shortTitle.slice(0, 32)
        const existingBrand = (existing && existing.registration && existing.registration.brand) ? Object.assign({}, existing.registration.brand) : ({})
        const monogram = customMonogramField.text.trim().toUpperCase()
        if (monogram.length > 0) existingBrand.monogram = monogram.slice(0, 3)
        else delete existingBrand.monogram
        if (Object.keys(existingBrand).length > 0) payload.brand = existingBrand
        customFormError = ""
        root.selectedCustomSlug = slug
        controller.upsertCustomAgent(payload, !customCreateMode)
    }
    function submitImportAgentServers() {
        const raw = importAgentServersArea.text.trim()
        if (!raw.length) { importAgentServersError = "请粘贴 JSON 配置"; return }
        try { JSON.parse(raw) } catch (e) { importAgentServersError = "JSON 格式无效"; return }
        importAgentServersError = ""
        controller.importCustomAgentServers(raw)
    }

    function toggleMcpDraftTarget(id, checked) {
        const next = Object.assign({}, mcpTargetDraft); next[id] = checked; mcpTargetDraft = next
    }
    function toggleSkillDraftTarget(id, checked) {
        const next = Object.assign({}, skillTargetDraft); next[id] = checked; skillTargetDraft = next
    }
    function setAllDraftTargets(kind, checked) {
        if (kind === "mcp") {
            const next = ({})
            for (const t of managedTargets) next[t.id] = checked
            mcpTargetDraft = next
        } else if (kind === "skillBot") {
            const next = Object.assign({}, skillTargetDraft)
            for (const b of botTargets) next[b.target] = checked
            skillTargetDraft = next
        } else {
            const next = Object.assign({}, skillTargetDraft)
            for (const t of managedTargets) next[t.id] = checked
            skillTargetDraft = next
        }
    }
    function openCreateMcp() {
        mcpCreateMode = true; mcpFormError = ""; mcpTransportIdx = 0
        mcpIdField.text = ""; mcpNameField.text = ""; mcpDescField.text = ""
        mcpCommandField.text = ""; mcpArgsArea.text = ""; mcpCwdField.text = ""
        mcpEnvArea.text = "{}"; mcpAddrField.text = ""; mcpHdrArea.text = "{}"
        mcpTargetDraft = ({ claude: true, codex: true })
        mcpEditorDialog.open()
    }
    function openInstallSkill() {
        skillFormError = ""; skillSourceMode = 0
        skillDirIdField.text = ""; skillNameField.text = ""; skillDescField.text = ""
        skillSourcePathField.text = ""; skillMarkdownArea.text = ""
        skillOverwriteCheck.checked = false
        skillTargetDraft = ({ claude: true, codex: true })
        skillInstallDialog.open()
    }
    function requestToggleMcp(serverId, targetId, nextEnabled) {
        pendingToggleKey = "mcp:" + serverId + ":" + targetId
        controller.toggleExtensionMcp(serverId, targetId, nextEnabled)
    }
    function requestToggleSkill(skillId, targetId, nextEnabled) {
        pendingToggleKey = "skill:" + skillId + ":" + targetId
        controller.toggleExtensionSkill(skillId, targetId, nextEnabled)
    }

    Connections {
        target: root.controller
        function onExtensionMcpLoaded(detail) {
            if (!detail || !detail.id) return
            root.mcpCreateMode = false; root.mcpFormError = ""
            mcpIdField.text = detail.id || ""; mcpNameField.text = detail.name || ""; mcpDescField.text = detail.description || ""
            const spec = detail.spec || ({})
            const t = spec.type || "stdio"
            root.mcpTransportIdx = t === "sse" ? 2 : t === "http" ? 1 : 0
            mcpCommandField.text = spec.command || ""
            mcpArgsArea.text = Array.isArray(spec.args) ? spec.args.join("\n") : ""
            mcpCwdField.text = spec.cwd || ""
            mcpEnvArea.text = JSON.stringify(spec.env || ({}), null, 2)
            mcpAddrField.text = spec.url || ""
            mcpHdrArea.text = JSON.stringify(spec.headers || ({}), null, 2)
            const nextTargets = ({}), savedTargets = detail.targets || ({})
            for (const item of root.managedTargets) nextTargets[item.id] = savedTargets[item.id]?.enabled === true
            root.mcpTargetDraft = nextTargets
            mcpEditorDialog.open()
        }
        function onExtensionSaved(kind) {
            if (kind === "mcp") mcpEditorDialog.close()
            else if (kind === "skill") skillInstallDialog.close()
        }
        function onCustomAgentsSaved(action) {
            if (action === "upsert") customAgentEditorDialog.close()
            else if (action === "import") importAgentServersDialog.close()
        }
    }

    function submitMcpEditor() {
        const id = mcpIdField.text.trim()
        if (!id.length) { mcpFormError = "请填写服务标识"; return }
        const transport = mcpTransportIdx === 2 ? "sse" : mcpTransportIdx === 1 ? "http" : "stdio"
        const spec = { type: transport }
        if (transport === "stdio") {
            const cmd = mcpCommandField.text.trim()
            if (!cmd.length) { mcpFormError = "请填写启动命令"; return }
            let envObj = {}
            try { envObj = JSON.parse(mcpEnvArea.text.trim() || "{}") } catch (e) { mcpFormError = "环境变量必须是有效 JSON 对象"; return }
            if (!envObj || Array.isArray(envObj) || typeof envObj !== "object") { mcpFormError = "环境变量必须是键值对象"; return }
            const args = mcpArgsArea.text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            spec.command = cmd; if (args.length) spec.args = args
            if (mcpCwdField.text.trim().length) spec.cwd = mcpCwdField.text.trim()
            spec.env = envObj
        } else {
            const addr = mcpAddrField.text.trim()
            if (!addr.length) { mcpFormError = "请填写远程地址"; return }
            let hdrObj = {}
            try { hdrObj = JSON.parse(mcpHdrArea.text.trim() || "{}") } catch (e) { mcpFormError = "请求头必须是有效 JSON 对象"; return }
            if (!hdrObj || Array.isArray(hdrObj) || typeof hdrObj !== "object") { mcpFormError = "请求头必须是键值对象"; return }
            spec.url = addr; spec.headers = hdrObj
        }
        mcpFormError = ""
        controller.saveExtensionMcp({ id: id, name: mcpNameField.text.trim() || id, description: mcpDescField.text.trim(), spec: spec, enabledTargets: mcpTargetDraft, create: mcpCreateMode })
    }

    function submitSkillInstall() {
        const dir = skillDirIdField.text.trim()
        if (!dir.length) { skillFormError = "请填写目录标识"; return }
        const draft = { directory: dir, overwriteExisting: skillOverwriteCheck.checked, enabledTargets: skillTargetDraft }
        if (skillNameField.text.trim().length) draft.name = skillNameField.text.trim()
        if (skillDescField.text.trim().length) draft.description = skillDescField.text.trim()
        if (skillSourceMode === 0) {
            const src = skillSourcePathField.text.trim()
            if (!src.length) { skillFormError = "请选择本地目录"; return }
            draft.sourceDir = src
        } else {
            const md = skillMarkdownArea.text
            if (!md.trim().length) { skillFormError = "请填写技能说明内容"; return }
            draft.markdown = md
        }
        skillFormError = ""
        controller.installExtensionSkill(draft)
    }

    spacing: 14

    // Row 1: Segmented Tabs + Minimal Focused Actions
    RowLayout {
        Layout.fillWidth: true; spacing: 8
        Item {
            implicitHeight: 44
            implicitWidth: tabRow.implicitWidth + 8
            Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: 22
                inset: true
                shadowScale: 0.4
            }
            RowLayout {
                id: tabRow
                anchors.centerIn: parent
                spacing: 2
                Repeater {
                    model: [
                        { label: "MCP（" + root.visibleMcpRows.length + "）", idx: 0 },
                        { label: "Skill（" + root.visibleSkillRows.length + "）", idx: 1 },
                        { label: "未纳管（" + root.visibleUnmanagedRows.length + "）", idx: 2 },
                        { label: "接入 Agent（" + root.customAgentRows.length + "）", idx: 3 }
                    ]
                    delegate: AbstractButton {
                        id: segTabBtn
                        required property var modelData
                        readonly property bool selected: root.sectionIndex === modelData.idx
                        objectName: "extensionsTab-" + modelData.idx
                        padding: 0
                        implicitHeight: 36
                        implicitWidth: Theme.capsuleWidth(36, tabText.implicitWidth, false, false, 0, 0)
                        hoverEnabled: true
                        HoverHandler { cursorShape: Qt.PointingHandCursor }
                        onClicked: root.sectionIndex = modelData.idx
                        background: Rectangle {
                            radius: 18
                            color: segTabBtn.selected
                                ? Theme.surfaceTop
                                : (segTabBtn.hovered ? Qt.alpha(Theme.surfaceTop, 0.55) : "transparent")
                        }
                        contentItem: Label {
                            id: tabText
                            text: segTabBtn.modelData.label
                            horizontalAlignment: Text.AlignHCenter
                            verticalAlignment: Text.AlignVCenter
                            color: segTabBtn.selected ? Theme.accent : (segTabBtn.hovered ? Theme.ink : Theme.inkMuted)
                            font.pixelSize: Theme.label
                            font.weight: segTabBtn.selected ? Font.DemiBold : Font.Medium
                        }
                    }
                }
            }
        }
        Item { Layout.fillWidth: true }
        QuietIconButton {
            objectName: "refreshExtensionsBtn"
            symbol: "refresh"; tipText: "刷新"
            enabled: root.controller && root.controller.bridgeReady && !root.reading
            loading: root.reading
            onClicked: {
                root.controller.loadExtensions()
                root.controller.refreshCustomAgents()
            }
        }
        ActionButton {
            objectName: "resyncExtensionsBtn"
            visible: root.sectionIndex !== 3 && root.driftedCount > 0
            text: "重新同步（" + root.driftedCount + "）"
            symbol: "sync"; primary: true
            enabled: !root.busyWrite
            onClicked: root.controller.resyncExtensions("")
        }
        ActionButton {
            objectName: "addMcpBtn"
            visible: root.sectionIndex === 0
            text: "添加 MCP"; symbol: "add"
            primary: root.driftedCount === 0
            enabled: !root.busyWrite
            onClicked: root.openCreateMcp()
        }
        ActionButton {
            objectName: "installSkillBtn"
            visible: root.sectionIndex === 1
            text: "安装 Skill"; symbol: "add"
            primary: root.driftedCount === 0
            enabled: !root.busyWrite
            onClicked: root.openInstallSkill()
        }
        ActionButton {
            objectName: "importAgentServersBtn"
            visible: root.sectionIndex === 3
            text: "导入配置"; symbol: "download"
            enabled: !root.busyCustomAgents
            onClicked: root.openImportCustomAgentDialog()
        }
        ActionButton {
            objectName: "addCustomAgentBtn"
            visible: root.sectionIndex === 3
            text: "添加 Agent"; symbol: "add"
            primary: true
            enabled: !root.busyCustomAgents
            onClicked: root.openCreateCustomAgent()
        }
        QuietIconButton {
            id: moreMenuBtn
            visible: root.sectionIndex !== 3
            objectName: "extensionsMoreBtn"
            symbol: "more_horiz"; tipText: "导入与部署设置"
            active: extensionsMoreMenu.visible
            onClicked: extensionsMoreMenu.visible ? extensionsMoreMenu.close() : extensionsMoreMenu.popup(moreMenuBtn, moreMenuBtn.width - extensionsMoreMenu.width, moreMenuBtn.height + 6)
        }
        Menu {
            id: extensionsMoreMenu
            objectName: "extensionsMoreMenu"
            padding: 6
            background: Surface {
                implicitWidth: 204
                anchors.fill: parent; anchors.margins: -16; margin: 16
                cornerRadius: Theme.radiusMd; surface: Theme.surfaceBase; shadowScale: 0.85
                frostedFloater: true
            }
            ExtMenuItem {
                objectName: "importExtensionsBtn"
                text: "导入本机与 CC Switch 配置"
                enabled: !root.busyWrite
                onTriggered: root.controller.importExtensions([])
            }
            ExtMenuItem {
                text: "全部重新同步"
                enabled: !root.busyWrite
                onTriggered: root.controller.resyncExtensions("")
            }
            MenuSeparator {
                contentItem: Rectangle { implicitHeight: 1; color: Theme.hairline }
            }
            MenuItem {
                enabled: false
                implicitHeight: 26
                leftPadding: 12
                contentItem: Label { text: "Skill 部署模式"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                background: Item {}
            }
            ExtMenuItem {
                objectName: "deployMode-auto"
                text: "自动（优先符号链接）"
                checkedMark: root.deployMode === "auto"
                enabled: !root.busyWrite && root.deployMode !== "auto"
                onTriggered: root.controller.setExtensionDeployMode("auto")
            }
            ExtMenuItem {
                objectName: "deployMode-symlink"
                text: "符号链接"
                checkedMark: root.deployMode === "symlink"
                enabled: !root.busyWrite && root.deployMode !== "symlink"
                onTriggered: root.controller.setExtensionDeployMode("symlink")
            }
            ExtMenuItem {
                objectName: "deployMode-copy"
                text: "复制目录"
                checkedMark: root.deployMode === "copy"
                enabled: !root.busyWrite && root.deployMode !== "copy"
                onTriggered: root.controller.setExtensionDeployMode("copy")
            }
        }
    }

    // Row 2: Search + Compact Agent Filter Strip + Separated Builtin Toggle
    RowLayout {
        Layout.fillWidth: true; spacing: 10
        ExtField {
            id: searchInput; objectName: "extensionsSearch"
            Layout.fillWidth: true; Layout.minimumWidth: 160; implicitHeight: 40
            placeholderText: "搜索名称、标识或说明"
            onTextChanged: root.searchQuery = text
        }
        Item {
            visible: root.sectionIndex !== 3
            implicitHeight: 40; implicitWidth: filterStripRow.implicitWidth + 8
            Surface { anchors.fill: parent; anchors.margins: -6; margin: 6; cornerRadius: 20; inset: true; shadowScale: 0.35 }
            RowLayout {
                id: filterStripRow
                anchors.centerIn: parent; spacing: 2
                FilterPill {
                    objectName: "targetFilter-all"
                    inTrack: true
                    text: "全部"
                    active: root.targetFilter === ""
                    tipText: "显示全部目标 Agent"
                    onClicked: root.targetFilter = ""
                }
                Repeater {
                    model: root.managedTargets
                    delegate: FilterPill {
                        required property var modelData
                        objectName: "targetFilter-" + modelData.id
                        inTrack: true
                        mark: modelData.mark
                        text: root.targetFilter === modelData.id ? modelData.shortLabel : ""
                        active: root.targetFilter === modelData.id
                        tipText: "筛选：" + modelData.label
                        onClicked: root.targetFilter = root.targetFilter === modelData.id ? "" : modelData.id
                    }
                }
                Rectangle {
                    visible: root.sectionIndex !== 0 && root.botTargets.length > 0
                    width: 1; height: 16; color: Theme.hairline
                    Layout.leftMargin: 3; Layout.rightMargin: 3
                }
                Repeater {
                    model: root.sectionIndex !== 0 && root.botTargets.length <= 3 ? root.botTargets : []
                    delegate: FilterPill {
                        required property var modelData
                        objectName: "targetFilter-" + modelData.target
                        inTrack: true
                        botAvatarId: modelData.avatarId || "mochi"
                        text: root.targetFilter === modelData.target ? modelData.name : ""
                        active: root.targetFilter === modelData.target
                        tipText: "筛选 Bot：" + modelData.name
                        onClicked: root.targetFilter = root.targetFilter === modelData.target ? "" : modelData.target
                    }
                }
                FilterPill {
                    id: botFilterMenuBtn
                    visible: root.sectionIndex !== 0 && root.botTargets.length > 3
                    objectName: "targetFilter-botMenu"
                    inTrack: true
                    readonly property var activeBot: root.isBotTarget(root.targetFilter) ? root.botTargetFor(root.targetFilter) : null
                    useBotEntryIcon: activeBot === null
                    botAvatarId: activeBot ? (activeBot.avatarId || "mochi") : ""
                    text: activeBot ? activeBot.name : "Bot"
                    active: activeBot !== null || botFilterMenu.visible
                    tipText: "按独立 Bot 筛选已启用 Skill"
                    onClicked: botFilterMenu.visible ? botFilterMenu.close() : botFilterMenu.popup(botFilterMenuBtn, 0, botFilterMenuBtn.height + 6)
                }
                Menu {
                    id: botFilterMenu
                    objectName: "botFilterMenu"
                    padding: 6
                    background: Surface {
                        implicitWidth: 210
                        anchors.fill: parent; anchors.margins: -16; margin: 16
                        cornerRadius: Theme.radiusMd; surface: Theme.surfaceBase; shadowScale: 0.85
                        frostedFloater: true
                    }
                    Repeater {
                        model: root.botTargets
                        delegate: ExtMenuItem {
                            required property var modelData
                            objectName: "botFilterMenuItem-" + modelData.target
                            text: modelData.name
                            checkedMark: root.targetFilter === modelData.target
                            onTriggered: root.targetFilter = root.targetFilter === modelData.target ? "" : modelData.target
                        }
                    }
                }
            }
        }
        FilterPill {
            objectName: "toggleBuiltinBtn"
            visible: root.sectionIndex !== 3 && (root.builtinTotalCount > 0 || root.showBuiltin)
            implicitHeight: 38
            text: root.builtinTotalCount > 0 ? ("显示自带（" + root.builtinTotalCount + "）") : "显示自带"
            active: root.showBuiltin
            tipText: root.showBuiltin ? "隐藏 Agent 内置项" : "显示 Agent 内置只读项"
            onClicked: root.showBuiltin = !root.showBuiltin
        }
    }

    // Section 0: MCP Split View (Left Compact Matrix + Right Inspector)
    RowLayout {
        visible: root.sectionIndex === 0
        Layout.fillWidth: true; spacing: 16

        // Empty state
        Card {
            visible: root.filteredMcpRows.length === 0
            Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label {
                    text: root.visibleMcpRows.length === 0 ? "尚未添加第三方 MCP 服务，可新建或导入本机与 CC Switch 配置" : "没有符合筛选条件的 MCP 服务"
                    color: Theme.inkMuted; font.pixelSize: Theme.body; Layout.fillWidth: true; wrapMode: Text.WordWrap
                }
                ActionButton { visible: root.visibleMcpRows.length === 0; text: "导入配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions([]) }
                ActionButton { visible: root.visibleMcpRows.length === 0; text: "添加 MCP"; symbol: "add"; primary: true; enabled: !root.busyWrite; onClicked: root.openCreateMcp() }
            }
        }

        // Left Matrix Well
        Item {
            visible: root.filteredMcpRows.length > 0
            Layout.fillWidth: true; Layout.preferredWidth: 1; Layout.minimumWidth: 420; Layout.alignment: Qt.AlignTop
            implicitHeight: mcpListCol.implicitHeight + 16
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
            ColumnLayout {
                id: mcpListCol
                x: 8; y: 8; width: parent.width - 16; spacing: 4
                RowLayout {
                    Layout.fillWidth: true; Layout.leftMargin: 10; Layout.rightMargin: 8; Layout.topMargin: 2; Layout.bottomMargin: 4
                    Label { text: "MCP 服务"; color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                    Label { text: "目标 Agent（单击启停）"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                }
                Repeater {
                    model: root.visible && root.sectionIndex === 0 ? root.filteredMcpRows : []
                    delegate: Item {
                        id: mcpRow
                        required property var modelData
                        readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                        readonly property bool isSelected: root.activeMcpItem !== null && root.activeMcpItem.id === modelData.id
                        objectName: "mcpCard-" + modelData.id
                        Layout.fillWidth: true
                        implicitHeight: mcpRowContent.implicitHeight + 14

                        Rectangle {
                            anchors.fill: parent; radius: Theme.radiusSm
                            color: mcpRow.isSelected ? Theme.surfaceTop : (mcpRowHover.hovered ? Theme.surfaceLift : "transparent")
                        }
                        Rectangle {
                            visible: mcpRow.isSelected
                            x: 0; y: 10; width: 3; height: parent.height - 20; radius: 1.5
                            color: Theme.accent
                        }
                        HoverHandler { id: mcpRowHover }
                        TapHandler { onTapped: root.selectedMcpId = mcpRow.modelData.id }

                        RowLayout {
                            id: mcpRowContent
                            x: 10; y: 7; width: parent.width - 18; spacing: 10
                            ColumnLayout {
                                Layout.fillWidth: true; Layout.preferredWidth: 1; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    Label {
                                        text: mcpRow.modelData.name || mcpRow.modelData.id
                                        font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink
                                        elide: Text.ElideRight; Layout.fillWidth: true; Layout.minimumWidth: 60
                                    }
                                    Rectangle {
                                        implicitHeight: 22; implicitWidth: Theme.capsuleWidth(22, transBadgeLbl.implicitWidth, false, false, 0, 0)
                                        radius: 11; color: mcpRow.isSelected ? Theme.surfaceBase : Theme.surfaceTop
                                        Label { id: transBadgeLbl; anchors.centerIn: parent; text: String(mcpRow.modelData.transport || "stdio").toUpperCase(); color: Theme.accent; font.pixelSize: Theme.caption; font.weight: Font.DemiBold }
                                    }
                                    OriginBadge { visible: mcpRow.isBuiltin; builtin: mcpRow.isBuiltin; onTopSurface: mcpRow.isBuiltin && mcpRow.isSelected }
                                }
                                Label {
                                    text: (mcpRow.modelData.description && mcpRow.modelData.description.length) ? mcpRow.modelData.description : (mcpRow.modelData.endpointSummary || "")
                                    color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideRight; Layout.fillWidth: true
                                }
                            }
                            RowLayout {
                                spacing: 3
                                Repeater {
                                    model: root.managedTargets
                                    delegate: MatrixTargetCell {
                                        required property var modelData
                                        readonly property var binding: root.bindingFor(mcpRow.modelData, modelData.id)
                                        readonly property var tInfo: root.targetInfoFor(modelData.id)
                                        visible: !mcpRow.isBuiltin || binding.enabled === true
                                        objectName: "mcpCell-" + mcpRow.modelData.id + "-" + modelData.id
                                        targetMark: modelData.mark; labelText: modelData.label
                                        activeState: binding.enabled === true; syncState: binding.state || "disabled"
                                        detailText: mcpRow.isBuiltin ? "Agent 自带受保护，不跨 Agent 覆盖" : (binding.detail || "")
                                        reloadHint: tInfo ? root.reloadText(tInfo.mcpReloadEffect) : ""
                                        pending: root.pendingToggleKey === ("mcp:" + mcpRow.modelData.id + ":" + modelData.id)
                                        enabled: !root.busyWrite && !mcpRow.isBuiltin
                                        onClicked: {
                                            root.selectedMcpId = mcpRow.modelData.id
                                            root.requestToggleMcp(mcpRow.modelData.id, modelData.id, !binding.enabled)
                                        }
                                    }
                                }
                            }
                            FilterPill {
                                visible: mcpRow.isBuiltin
                                objectName: "deleteMcpBtn-" + mcpRow.modelData.id
                                text: "移出台账"
                                enabled: !root.busyWrite
                                onClicked: {
                                    root.deleteMcpId = mcpRow.modelData.id
                                    root.deleteMcpIsBuiltin = true
                                    deleteMcpDialog.open()
                                }
                            }
                        }
                    }
                }
            }
        }

        // Right MCP Inspector Panel
        Card {
            id: mcpInspector
            objectName: "mcpInspector"
            visible: root.activeMcpItem !== null
            Layout.preferredWidth: 276; Layout.minimumWidth: 248; Layout.maximumWidth: 296; Layout.alignment: Qt.AlignTop
            readonly property var item: root.activeMcpItem || ({})
            readonly property bool isBuiltin: root.isBuiltinItem(item)
            ColumnLayout {
                width: parent.width; spacing: 12
                ColumnLayout {
                    Layout.fillWidth: true; spacing: 6
                    Label {
                        text: mcpInspector.item.name || mcpInspector.item.id || ""
                        font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
                        wrapMode: Text.WordWrap; Layout.fillWidth: true
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 6
                        OriginBadge { builtin: mcpInspector.isBuiltin }
                        Label {
                            visible: !mcpInspector.isBuiltin
                            text: root.sourceLabel(mcpInspector.item.source || "")
                            color: Theme.inkFaint; font.pixelSize: Theme.caption
                        }
                        Item { Layout.fillWidth: true }
                    }
                }
                Item {
                    visible: !!(mcpInspector.item.endpointSummary && mcpInspector.item.endpointSummary.length)
                    Layout.fillWidth: true; implicitHeight: mcpEndpointLbl.implicitHeight + 14
                    Surface { anchors.fill: parent; anchors.margins: -6; margin: 6; cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.3 }
                    Label {
                        id: mcpEndpointLbl
                        x: 10; y: 7; width: parent.width - 20
                        text: mcpInspector.item.endpointSummary || ""
                        color: Theme.inkMuted; font.pixelSize: Theme.caption; wrapMode: Text.WrapAnywhere
                    }
                }
                Label {
                    visible: !!(mcpInspector.item.description && mcpInspector.item.description.length)
                    text: mcpInspector.item.description || ""
                    color: Theme.inkMuted; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true
                }
                Label {
                    readonly property int envLen: (mcpInspector.item.envKeys || []).length
                    readonly property int hdrLen: (mcpInspector.item.headerKeys || []).length
                    visible: envLen > 0 || hdrLen > 0
                    text: (envLen > 0 ? "环境变量：" + (mcpInspector.item.envKeys || []).join(", ") : "")
                        + (envLen > 0 && hdrLen > 0 ? "\n" : "")
                        + (hdrLen > 0 ? "请求头：" + (mcpInspector.item.headerKeys || []).join(", ") : "")
                    color: Theme.inkFaint; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                Label { text: "目标同步状态"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                ColumnLayout {
                    Layout.fillWidth: true; spacing: 4
                    Repeater {
                        model: root.managedTargets
                        delegate: Item {
                            id: inspMcpTarget
                            required property var modelData
                            readonly property var binding: root.bindingFor(mcpInspector.item, modelData.id)
                            readonly property var tInfo: root.targetInfoFor(modelData.id)
                            Layout.fillWidth: true; implicitHeight: inspMcpRow.implicitHeight + 6
                            Rectangle {
                                anchors.fill: parent; radius: Theme.radiusXs
                                color: inspMcpHover.hovered && !mcpInspector.isBuiltin ? Theme.surfaceLift : "transparent"
                            }
                            HoverHandler { id: inspMcpHover }
                            TapHandler {
                                enabled: !root.busyWrite && !mcpInspector.isBuiltin
                                onTapped: root.requestToggleMcp(mcpInspector.item.id, inspMcpTarget.modelData.id, !inspMcpTarget.binding.enabled)
                            }
                            ColumnLayout {
                                id: inspMcpRow
                                x: 6; y: 3; width: parent.width - 12; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    AgentMark { kind: inspMcpTarget.modelData.mark; Layout.preferredWidth: 14; Layout.preferredHeight: 14; opacity: inspMcpTarget.binding.enabled ? 1 : 0.35 }
                                    Label { text: inspMcpTarget.modelData.label; color: inspMcpTarget.binding.enabled ? Theme.ink : Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                                    StatusDot { diameter: 6; color: root.stateColor(inspMcpTarget.binding.state || "disabled"); idle: !inspMcpTarget.binding.enabled }
                                    Label { text: root.stateText(inspMcpTarget.binding.state || "disabled"); color: root.stateColor(inspMcpTarget.binding.state || "disabled"); font.pixelSize: Theme.caption }
                                }
                                Label {
                                    visible: !!(inspMcpTarget.binding.detail && inspMcpTarget.binding.detail.length)
                                    text: inspMcpTarget.binding.detail || ""
                                    color: Theme.warning; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true
                                }
                            }
                        }
                    }
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    ActionButton {
                        visible: !mcpInspector.isBuiltin
                        Layout.fillWidth: true
                        text: "编辑"; symbol: "edit"
                        enabled: !root.busyWrite
                        onClicked: root.controller.loadExtensionMcp(mcpInspector.item.id)
                    }
                    ActionButton {
                        objectName: mcpInspector.isBuiltin ? ("inspectorDeleteMcpBtn-" + (mcpInspector.item.id || "")) : ("deleteMcpBtn-" + (mcpInspector.item.id || ""))
                        Layout.fillWidth: true
                        text: mcpInspector.isBuiltin ? "移出台账" : "删除"
                        symbol: "delete"
                        danger: !mcpInspector.isBuiltin
                        enabled: !root.busyWrite
                        onClicked: {
                            root.deleteMcpId = mcpInspector.item.id
                            root.deleteMcpIsBuiltin = mcpInspector.isBuiltin
                            deleteMcpDialog.open()
                        }
                    }
                }
            }
        }
    }

    // Section 1: Skill Split View (Left Compact Matrix + Right Inspector)
    RowLayout {
        visible: root.sectionIndex === 1
        Layout.fillWidth: true; spacing: 16

        Card {
            visible: root.filteredSkillRows.length === 0
            Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label {
                    text: root.visibleSkillRows.length === 0 ? "中央目录 ~/.agents/skills 尚无第三方受管技能，可安装本地目录或导入已有技能" : "没有符合筛选条件的 Skill"
                    color: Theme.inkMuted; font.pixelSize: Theme.body; Layout.fillWidth: true; wrapMode: Text.WordWrap
                }
                ActionButton { visible: root.visibleSkillRows.length === 0; text: "导入配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions([]) }
                ActionButton { visible: root.visibleSkillRows.length === 0; text: "安装 Skill"; symbol: "add"; primary: true; enabled: !root.busyWrite; onClicked: root.openInstallSkill() }
            }
        }

        // Left Matrix Well
        Item {
            visible: root.filteredSkillRows.length > 0
            Layout.fillWidth: true; Layout.preferredWidth: 1; Layout.minimumWidth: 420; Layout.alignment: Qt.AlignTop
            implicitHeight: skillListCol.implicitHeight + 16
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
            ColumnLayout {
                id: skillListCol
                x: 8; y: 8; width: parent.width - 16; spacing: 4
                RowLayout {
                    Layout.fillWidth: true; Layout.leftMargin: 10; Layout.rightMargin: 8; Layout.topMargin: 2; Layout.bottomMargin: 4
                    Label { text: "Skill 名称"; color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                    Label { text: "部署模式：" + root.deployModeLabel(root.deployMode); color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.rightMargin: 8 }
                    Label { text: "目标 Agent（单击启停）"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                }
                Repeater {
                    model: root.visible && root.sectionIndex === 1 ? root.filteredSkillRows : []
                    delegate: Item {
                        id: skillRow
                        required property var modelData
                        readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                        readonly property bool isSelected: root.activeSkillItem !== null && root.activeSkillItem.id === modelData.id
                        objectName: "skillCard-" + modelData.id
                        Layout.fillWidth: true
                        implicitHeight: skillRowContent.implicitHeight + 14

                        Rectangle {
                            anchors.fill: parent; radius: Theme.radiusSm
                            color: skillRow.isSelected ? Theme.surfaceTop : (skillRowHover.hovered ? Theme.surfaceLift : "transparent")
                        }
                        Rectangle {
                            visible: skillRow.isSelected
                            x: 0; y: 10; width: 3; height: parent.height - 20; radius: 1.5
                            color: Theme.accent
                        }
                        HoverHandler { id: skillRowHover }
                        TapHandler { onTapped: root.selectedSkillId = skillRow.modelData.id }

                        RowLayout {
                            id: skillRowContent
                            x: 10; y: 7; width: parent.width - 18; spacing: 10
                            ColumnLayout {
                                Layout.fillWidth: true; Layout.preferredWidth: 1; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    Label {
                                        text: skillRow.modelData.name || skillRow.modelData.directory
                                        font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink
                                        elide: Text.ElideRight; Layout.fillWidth: true; Layout.minimumWidth: 60
                                    }
                                    OriginBadge { visible: skillRow.isBuiltin; builtin: skillRow.isBuiltin; onTopSurface: skillRow.isBuiltin && skillRow.isSelected }
                                }
                                Label {
                                    text: (skillRow.modelData.description && skillRow.modelData.description.length)
                                        ? skillRow.modelData.description
                                        : ("~/.agents/skills/" + skillRow.modelData.directory)
                                    color: Theme.inkMuted; font.pixelSize: Theme.caption
                                    elide: (skillRow.modelData.description && skillRow.modelData.description.length) ? Text.ElideRight : Text.ElideMiddle
                                    Layout.fillWidth: true
                                }
                            }
                            RowLayout {
                                spacing: 3
                                Repeater {
                                    model: root.managedTargets
                                    delegate: MatrixTargetCell {
                                        required property var modelData
                                        readonly property var binding: root.bindingFor(skillRow.modelData, modelData.id)
                                        readonly property var tInfo: root.targetInfoFor(modelData.id)
                                        visible: !skillRow.isBuiltin || binding.enabled === true
                                        objectName: "skillCell-" + skillRow.modelData.id + "-" + modelData.id
                                        targetMark: modelData.mark; labelText: modelData.label
                                        activeState: binding.enabled === true; syncState: binding.state || "disabled"
                                        detailText: skillRow.isBuiltin ? "Agent 自带技能受保护，不跨 Agent 覆盖" : (binding.detail || "")
                                        reloadHint: tInfo ? root.reloadText(tInfo.skillReloadEffect) : ""
                                        pending: root.pendingToggleKey === ("skill:" + skillRow.modelData.id + ":" + modelData.id)
                                        enabled: !root.busyWrite && !skillRow.isBuiltin
                                        onClicked: {
                                            root.selectedSkillId = skillRow.modelData.id
                                            root.requestToggleSkill(skillRow.modelData.id, modelData.id, !binding.enabled)
                                        }
                                    }
                                }
                                Rectangle {
                                    visible: root.botTargets.length > 0 && (!skillRow.isBuiltin || root.enabledBotCountFor(skillRow.modelData) > 0)
                                    width: 1; height: 16; color: Theme.hairline
                                    Layout.leftMargin: 3; Layout.rightMargin: 3
                                }
                                BotMatrixCell {
                                    readonly property var singleBot: root.isBotTarget(root.targetFilter)
                                        ? root.botTargetFor(root.targetFilter)
                                        : (root.botTargets.length === 1 ? root.botTargets[0] : null)
                                    readonly property var singleBinding: singleBot ? root.bindingFor(skillRow.modelData, singleBot.target) : ({ enabled: false, state: "disabled", detail: "" })
                                    visible: singleBot !== null && (!skillRow.isBuiltin || singleBinding.enabled === true)
                                    objectName: singleBot ? ("skillCell-" + skillRow.modelData.id + "-" + singleBot.target) : ""
                                    botAvatarId: singleBot && singleBot.avatarId ? singleBot.avatarId : "mochi"
                                    useEntryIcon: false
                                    labelText: singleBot ? singleBot.name : "Orbis Bot"
                                    activeState: singleBinding.enabled === true
                                    syncState: singleBinding.state || "disabled"
                                    detailText: singleBot
                                        ? (singleBot.name + "，" + root.stateText(singleBinding.state || "disabled")
                                            + (singleBinding.detail && singleBinding.detail.length > 0 ? "：" + singleBinding.detail : "")
                                            + "（立即生效）")
                                        : ""
                                    pending: singleBot !== null && root.pendingToggleKey === ("skill:" + skillRow.modelData.id + ":" + singleBot.target)
                                    enabled: !root.busyWrite && !skillRow.isBuiltin && singleBot !== null
                                    onClicked: {
                                        if (!singleBot) return
                                        root.selectedSkillId = skillRow.modelData.id
                                        root.requestToggleSkill(skillRow.modelData.id, singleBot.target, !singleBinding.enabled)
                                    }
                                }
                                BotMatrixCell {
                                    id: multiBotCellBtn
                                    readonly property bool multiMode: root.botTargets.length > 1 && !root.isBotTarget(root.targetFilter)
                                    readonly property int botEnabledCount: root.enabledBotCountFor(skillRow.modelData)
                                    readonly property string aggState: root.botAggregateState(skillRow.modelData)
                                    visible: multiMode && (!skillRow.isBuiltin || botEnabledCount > 0)
                                    objectName: "skillBotCell-" + skillRow.modelData.id
                                    useEntryIcon: true
                                    labelText: "Orbis Bot"
                                    activeState: botEnabledCount > 0
                                    countValue: botEnabledCount
                                    syncState: aggState
                                    detailText: "Orbis Bot（已启用 " + botEnabledCount + "/" + root.botTargets.length + "），单击为各 Bot 独立启停"
                                    pending: root.botPendingForItem(skillRow.modelData.id)
                                    enabled: !root.busyWrite && !skillRow.isBuiltin
                                    onClicked: {
                                        root.selectedSkillId = skillRow.modelData.id
                                        root.openBotTargetPopup(multiBotCellBtn, skillRow.modelData.id)
                                    }
                                }
                            }
                            FilterPill {
                                visible: skillRow.isBuiltin
                                objectName: "deleteSkillBtn-" + skillRow.modelData.id
                                text: "移出台账"
                                enabled: !root.busyWrite
                                onClicked: {
                                    root.deleteSkillId = skillRow.modelData.id
                                    root.deleteSkillIsBuiltin = true
                                    keepSsotFilesCheck.checked = false
                                    deleteSkillDialog.open()
                                }
                            }
                        }
                    }
                }
            }
        }

        // Right Skill Inspector Panel
        Card {
            id: skillInspector
            objectName: "skillInspector"
            visible: root.activeSkillItem !== null
            Layout.preferredWidth: 276; Layout.minimumWidth: 248; Layout.maximumWidth: 296; Layout.alignment: Qt.AlignTop
            readonly property var item: root.activeSkillItem || ({})
            readonly property bool isBuiltin: root.isBuiltinItem(item)
            ColumnLayout {
                width: parent.width; spacing: 12
                ColumnLayout {
                    Layout.fillWidth: true; spacing: 6
                    Label {
                        text: skillInspector.item.name || skillInspector.item.directory || ""
                        font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
                        wrapMode: Text.WordWrap; Layout.fillWidth: true
                    }
                    RowLayout {
                        Layout.fillWidth: true; spacing: 6
                        OriginBadge { builtin: skillInspector.isBuiltin }
                        Label {
                            visible: !skillInspector.isBuiltin
                            text: root.sourceLabel(skillInspector.item.source || "")
                            color: Theme.inkFaint; font.pixelSize: Theme.caption
                        }
                        Item { Layout.fillWidth: true }
                    }
                }
                Item {
                    Layout.fillWidth: true; implicitHeight: skillPathLbl.implicitHeight + 14
                    Surface { anchors.fill: parent; anchors.margins: -6; margin: 6; cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.3 }
                    Label {
                        id: skillPathLbl
                        x: 10; y: 7; width: parent.width - 20
                        text: "~/.agents/skills/" + (skillInspector.item.directory || "")
                        color: Theme.inkMuted; font.pixelSize: Theme.caption; wrapMode: Text.WrapAnywhere
                    }
                }
                Label {
                    visible: !!(skillInspector.item.description && skillInspector.item.description.length)
                    text: skillInspector.item.description || ""
                    color: Theme.inkMuted; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                ColumnLayout {
                    visible: root.botTargets.length > 0
                    Layout.fillWidth: true; spacing: 4
                    Label {
                        text: root.botTargets.length > 1 ? "Orbis Bot（按实例独立）" : "Orbis Bot"
                        color: Theme.inkFaint; font.pixelSize: Theme.caption
                    }
                    Repeater {
                        model: root.botTargets
                        delegate: Item {
                            id: inspBotTarget
                            required property var modelData
                            readonly property var binding: root.bindingFor(skillInspector.item, modelData.target)
                            objectName: "inspBotSkill-" + modelData.target
                            Layout.fillWidth: true; implicitHeight: inspBotRow.implicitHeight + 6
                            Rectangle {
                                anchors.fill: parent; radius: Theme.radiusXs
                                color: inspBotHover.hovered && !skillInspector.isBuiltin ? Theme.surfaceLift : "transparent"
                            }
                            HoverHandler { id: inspBotHover }
                            TapHandler {
                                enabled: !root.busyWrite && !skillInspector.isBuiltin
                                onTapped: root.requestToggleSkill(skillInspector.item.id, inspBotTarget.modelData.target, !inspBotTarget.binding.enabled)
                            }
                            ColumnLayout {
                                id: inspBotRow
                                x: 6; y: 3; width: parent.width - 12; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    OrbisBotAvatar {
                                        avatarId: inspBotTarget.modelData.avatarId || "mochi"
                                        Layout.preferredWidth: 16; Layout.preferredHeight: 16
                                        opacity: inspBotTarget.binding.enabled ? 1 : 0.42
                                    }
                                    Label {
                                        text: inspBotTarget.modelData.name
                                        color: inspBotTarget.binding.enabled ? Theme.ink : Theme.inkMuted
                                        font.pixelSize: Theme.caption
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                    Label {
                                        visible: !!(inspBotTarget.modelData.specialty && inspBotTarget.modelData.specialty.length && inspBotTarget.modelData.specialty !== "全部工作区")
                                        text: inspBotTarget.modelData.specialty || ""
                                        color: Theme.inkFaint; font.pixelSize: Theme.caption
                                        elide: Text.ElideRight; Layout.maximumWidth: 72
                                    }
                                    StatusDot { diameter: 6; color: root.stateColor(inspBotTarget.binding.state || "disabled"); idle: !inspBotTarget.binding.enabled }
                                    Label { text: root.stateText(inspBotTarget.binding.state || "disabled"); color: root.stateColor(inspBotTarget.binding.state || "disabled"); font.pixelSize: Theme.caption }
                                }
                                Label {
                                    visible: !!(inspBotTarget.binding.detail && inspBotTarget.binding.detail.length)
                                    text: inspBotTarget.binding.detail || ""
                                    color: Theme.warning; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true
                                }
                            }
                        }
                    }
                    Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline; Layout.topMargin: 4; Layout.bottomMargin: 2 }
                }
                Label { text: root.botTargets.length > 0 ? "编码 Agent" : "目标部署状态"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                ColumnLayout {
                    Layout.fillWidth: true; spacing: 4
                    Repeater {
                        model: root.managedTargets
                        delegate: Item {
                            id: inspSkillTarget
                            required property var modelData
                            readonly property var binding: root.bindingFor(skillInspector.item, modelData.id)
                            Layout.fillWidth: true; implicitHeight: inspSkillRow.implicitHeight + 6
                            Rectangle {
                                anchors.fill: parent; radius: Theme.radiusXs
                                color: inspSkillHover.hovered && !skillInspector.isBuiltin ? Theme.surfaceLift : "transparent"
                            }
                            HoverHandler { id: inspSkillHover }
                            TapHandler {
                                enabled: !root.busyWrite && !skillInspector.isBuiltin
                                onTapped: root.requestToggleSkill(skillInspector.item.id, inspSkillTarget.modelData.id, !inspSkillTarget.binding.enabled)
                            }
                            ColumnLayout {
                                id: inspSkillRow
                                x: 6; y: 3; width: parent.width - 12; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    AgentMark { kind: inspSkillTarget.modelData.mark; Layout.preferredWidth: 14; Layout.preferredHeight: 14; opacity: inspSkillTarget.binding.enabled ? 1 : 0.35 }
                                    Label { text: inspSkillTarget.modelData.label; color: inspSkillTarget.binding.enabled ? Theme.ink : Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                                    StatusDot { diameter: 6; color: root.stateColor(inspSkillTarget.binding.state || "disabled"); idle: !inspSkillTarget.binding.enabled }
                                    Label { text: root.stateText(inspSkillTarget.binding.state || "disabled"); color: root.stateColor(inspSkillTarget.binding.state || "disabled"); font.pixelSize: Theme.caption }
                                }
                                Label {
                                    visible: !!(inspSkillTarget.binding.detail && inspSkillTarget.binding.detail.length)
                                    text: inspSkillTarget.binding.detail || ""
                                    color: Theme.warning; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true
                                }
                            }
                        }
                    }
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                ActionButton {
                    objectName: skillInspector.isBuiltin ? ("inspectorDeleteSkillBtn-" + (skillInspector.item.id || "")) : ("deleteSkillBtn-" + (skillInspector.item.id || ""))
                    Layout.fillWidth: true
                    text: skillInspector.isBuiltin ? "移出台账" : "移除 Skill"
                    symbol: "delete"
                    danger: !skillInspector.isBuiltin
                    enabled: !root.busyWrite
                    onClicked: {
                        root.deleteSkillId = skillInspector.item.id
                        root.deleteSkillIsBuiltin = skillInspector.isBuiltin
                        keepSsotFilesCheck.checked = false
                        deleteSkillDialog.open()
                    }
                }
            }
        }
    }

    // Section 2: Unmanaged Discovery View (Grouped: Importable vs Read-Only)
    ColumnLayout {
        visible: root.sectionIndex === 2
        Layout.fillWidth: true; spacing: 14

        Card {
            visible: root.filteredUnmanagedRows.length === 0
            Layout.fillWidth: true
            Label { text: "没有发现未纳管的第三方原生配置条目"; color: Theme.inkMuted; font.pixelSize: Theme.body }
        }

        Card {
            visible: root.importableUnmanagedRows.length > 0
            Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label {
                    text: "发现 " + root.importableUnmanagedRows.length + " 项本机原生配置可收编至统一台账"
                    color: Theme.ink; font.pixelSize: Theme.body; font.weight: Font.DemiBold; Layout.fillWidth: true
                }
                ActionButton {
                    text: "一键导入全部本机配置"; symbol: "download"; primary: true
                    enabled: !root.busyWrite
                    onClicked: root.controller.importExtensions(["native"])
                }
            }
        }

        Item {
            visible: root.importableUnmanagedRows.length > 0
            Layout.fillWidth: true; implicitHeight: importableCol.implicitHeight + 16
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
            ColumnLayout {
                id: importableCol
                x: 10; y: 8; width: parent.width - 20; spacing: 6
                Label { text: "可收编配置"; color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.leftMargin: 4 }
                Repeater {
                    model: root.visible && root.sectionIndex === 2 ? root.importableUnmanagedRows : []
                    delegate: RowLayout {
                        required property var modelData
                        readonly property var botMeta: root.isBotTarget(modelData.target) ? root.botTargetFor(modelData.target) : null
                        Layout.fillWidth: true; spacing: 10
                        OrbisBotAvatar {
                            visible: botMeta !== null || root.isBotTarget(modelData.target)
                            avatarId: botMeta && botMeta.avatarId ? botMeta.avatarId : "mochi"
                            Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                        }
                        AgentMark {
                            visible: !root.isBotTarget(modelData.target)
                            kind: modelData.target; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                        }
                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 2
                            RowLayout {
                                spacing: 8
                                Label { text: modelData.name || modelData.id; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                                Label { text: (modelData.kind === "mcp" ? "MCP" : "Skill") + " / " + root.targetLabel(modelData.target); color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            }
                            Label { visible: !!(modelData.description && modelData.description.length); text: modelData.description || ""; color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideRight; Layout.fillWidth: true }
                        }
                    }
                }
            }
        }

        Item {
            visible: root.readonlyUnmanagedRows.length > 0
            Layout.fillWidth: true; implicitHeight: readonlyCol.implicitHeight + 16
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
            ColumnLayout {
                id: readonlyCol
                x: 10; y: 8; width: parent.width - 20; spacing: 6
                Label { text: "只读发现"; color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.leftMargin: 4 }
                Repeater {
                    model: root.visible && root.sectionIndex === 2 ? root.readonlyUnmanagedRows : []
                    delegate: RowLayout {
                        id: roItem
                        required property var modelData
                        readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                        readonly property var botMeta: root.isBotTarget(modelData.target) ? root.botTargetFor(modelData.target) : null
                        Layout.fillWidth: true; spacing: 10
                        OrbisBotAvatar {
                            visible: roItem.botMeta !== null || root.isBotTarget(roItem.modelData.target)
                            avatarId: roItem.botMeta && roItem.botMeta.avatarId ? roItem.botMeta.avatarId : "mochi"
                            Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                        }
                        AgentMark {
                            visible: !root.isBotTarget(roItem.modelData.target)
                            kind: roItem.modelData.target; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm
                        }
                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 2
                            RowLayout {
                                spacing: 8
                                Label { text: roItem.modelData.name || roItem.modelData.id; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                                OriginBadge { visible: roItem.isBuiltin; builtin: roItem.isBuiltin }
                                Label { text: (roItem.modelData.kind === "mcp" ? "MCP" : "Skill") + " / " + root.targetLabel(roItem.modelData.target); color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            }
                            Label { visible: !!(roItem.modelData.description && roItem.modelData.description.length); text: roItem.modelData.description || ""; color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideRight; Layout.fillWidth: true }
                        }
                        Label { text: roItem.isBuiltin ? "内置只读" : "只读发现"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                    }
                }
            }
        }
    }

    // Section 3: Custom Agent Extensions Split View (ACP WS / ACP STDIO / Loopback SDK)
    RowLayout {
        visible: root.sectionIndex === 3
        Layout.fillWidth: true; spacing: 16

        Card {
            visible: root.filteredCustomAgentRows.length === 0
            Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label {
                    text: root.customAgentRows.length === 0 ? "尚未添加第三方接入 Agent（支持 ACP WebSocket、ACP STDIO 与 Loopback SDK）" : "没有符合筛选条件的接入 Agent"
                    color: Theme.inkMuted; font.pixelSize: Theme.body; Layout.fillWidth: true; wrapMode: Text.WordWrap
                }
                ActionButton { visible: root.customAgentRows.length === 0; text: "导入配置"; symbol: "download"; enabled: !root.busyCustomAgents; onClicked: root.openImportCustomAgentDialog() }
                ActionButton { visible: root.customAgentRows.length === 0; text: "添加 Agent"; symbol: "add"; primary: true; enabled: !root.busyCustomAgents; onClicked: root.openCreateCustomAgent() }
            }
        }

        Item {
            visible: root.filteredCustomAgentRows.length > 0
            Layout.fillWidth: true; Layout.preferredWidth: 1; Layout.minimumWidth: 420; Layout.alignment: Qt.AlignTop
            implicitHeight: customAgentListCol.implicitHeight + 16
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true; shadowScale: 0.35 }
            ColumnLayout {
                id: customAgentListCol
                x: 8; y: 8; width: parent.width - 16; spacing: 4
                RowLayout {
                    Layout.fillWidth: true; Layout.leftMargin: 10; Layout.rightMargin: 8; Layout.topMargin: 2; Layout.bottomMargin: 4
                    Label { text: "接入 Agent"; color: Theme.inkFaint; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                    Label { text: "状态与启停"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                }
                Repeater {
                    model: root.visible && root.sectionIndex === 3 ? root.filteredCustomAgentRows : []
                    delegate: Item {
                        id: customRow
                        required property var modelData
                        readonly property bool isSelected: root.activeCustomAgentItem !== null && root.activeCustomAgentItem.slug === modelData.slug
                        objectName: "customAgentCard-" + modelData.slug
                        Layout.fillWidth: true
                        implicitHeight: customRowContent.implicitHeight + 14

                        Rectangle {
                            anchors.fill: parent; radius: Theme.radiusSm
                            color: customRow.isSelected ? Theme.surfaceTop : (customRowHover.hovered ? Theme.surfaceLift : "transparent")
                        }
                        Rectangle {
                            visible: customRow.isSelected
                            x: 0; y: 10; width: 3; height: parent.height - 20; radius: 1.5
                            color: Theme.accent
                        }
                        HoverHandler { id: customRowHover }
                        TapHandler { onTapped: root.selectedCustomSlug = customRow.modelData.slug }

                        RowLayout {
                            id: customRowContent
                            x: 10; y: 7; width: parent.width - 18; spacing: 10
                            AgentMark {
                                kind: customRow.modelData.kind || ""
                                Layout.preferredWidth: Theme.iconMd; Layout.preferredHeight: Theme.iconMd
                                opacity: customRow.modelData.enabled !== false ? 1 : 0.45
                            }
                            ColumnLayout {
                                Layout.fillWidth: true; Layout.preferredWidth: 1; spacing: 2
                                RowLayout {
                                    Layout.fillWidth: true; spacing: 6
                                    Label {
                                        text: customRow.modelData.title || customRow.modelData.slug
                                        font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink
                                        elide: Text.ElideRight; Layout.fillWidth: true; Layout.minimumWidth: 60
                                    }
                                    Rectangle {
                                        implicitHeight: 22; implicitWidth: Theme.capsuleWidth(22, customTransLbl.implicitWidth, false, false, 0, 0)
                                        radius: 11; color: customRow.isSelected ? Theme.surfaceBase : Theme.surfaceTop
                                        Label {
                                            id: customTransLbl; anchors.centerIn: parent
                                            text: root.customTransportLabel(customRow.modelData.transport)
                                            color: Theme.accent; font.pixelSize: Theme.caption; font.weight: Font.DemiBold
                                        }
                                    }
                                }
                                Label {
                                    text: (customRow.modelData.kind || "") + " · " + (customRow.modelData.endpointSummary || "")
                                    color: Theme.inkMuted; font.pixelSize: Theme.caption; elide: Text.ElideMiddle; Layout.fillWidth: true
                                }
                            }
                            RowLayout {
                                spacing: 8
                                StatusDot {
                                    diameter: 6
                                    color: root.customStatusColor(customRow.modelData)
                                    idle: customRow.modelData.enabled === false || (!customRow.modelData.ready && Number(customRow.modelData.onlineSessions || 0) === 0)
                                }
                                Label {
                                    text: root.customStatusText(customRow.modelData)
                                    color: root.customStatusColor(customRow.modelData)
                                    font.pixelSize: Theme.caption
                                }
                                FilterPill {
                                    objectName: "toggleCustomAgentBtn-" + customRow.modelData.slug
                                    text: customRow.modelData.enabled !== false ? "已启用" : "已停用"
                                    active: customRow.modelData.enabled !== false
                                    enabled: !root.busyCustomAgents
                                    onClicked: {
                                        root.selectedCustomSlug = customRow.modelData.slug
                                        root.controller.setCustomAgentEnabled(customRow.modelData.slug, customRow.modelData.enabled === false)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Card {
            id: customInspector
            objectName: "customAgentInspector"
            visible: root.activeCustomAgentItem !== null
            Layout.preferredWidth: 276; Layout.minimumWidth: 248; Layout.maximumWidth: 296; Layout.alignment: Qt.AlignTop
            readonly property var item: root.activeCustomAgentItem || ({})
            ColumnLayout {
                width: parent.width; spacing: 12
                RowLayout {
                    Layout.fillWidth: true; spacing: 10
                    AgentMark {
                        kind: customInspector.item.kind || ""
                        Layout.preferredWidth: 28; Layout.preferredHeight: 28
                    }
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 2
                        Label {
                            text: customInspector.item.title || customInspector.item.slug || ""
                            font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
                            elide: Text.ElideRight; Layout.fillWidth: true
                        }
                        Label {
                            text: customInspector.item.kind || ""
                            color: Theme.inkFaint; font.pixelSize: Theme.caption
                        }
                    }
                }
                Item {
                    visible: !!(customInspector.item.endpointSummary && customInspector.item.endpointSummary.length)
                    Layout.fillWidth: true; implicitHeight: customEndpointLbl.implicitHeight + 14
                    Surface { anchors.fill: parent; anchors.margins: -6; margin: 6; cornerRadius: Theme.radiusSm; inset: true; shadowScale: 0.3 }
                    Label {
                        id: customEndpointLbl
                        x: 10; y: 7; width: parent.width - 20
                        text: customInspector.item.endpointSummary || ""
                        color: Theme.inkMuted; font.pixelSize: Theme.caption; wrapMode: Text.WrapAnywhere
                    }
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                ColumnLayout {
                    Layout.fillWidth: true; spacing: 6
                    RowLayout {
                        Layout.fillWidth: true
                        Label { text: "接入拓扑"; color: Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                        Label { text: root.customTransportLabel(customInspector.item.transport); color: Theme.ink; font.pixelSize: Theme.caption; font.weight: Font.DemiBold }
                    }
                    RowLayout {
                        Layout.fillWidth: true
                        Label { text: "运行状态"; color: Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                        Label { text: root.customStatusText(customInspector.item); color: root.customStatusColor(customInspector.item); font.pixelSize: Theme.caption; font.weight: Font.DemiBold }
                    }
                    RowLayout {
                        Layout.fillWidth: true
                        Label { text: "手机新建会话"; color: Theme.inkMuted; font.pixelSize: Theme.caption; Layout.fillWidth: true }
                        Label { text: customInspector.item.launchable === true ? "支持" : "仅附着实时会话"; color: Theme.ink; font.pixelSize: Theme.caption }
                    }
                }
                Rectangle { Layout.fillWidth: true; height: 1; color: Theme.hairline }
                ActionButton {
                    visible: customInspector.item.transport === "acp-ws" && customInspector.item.enabled !== false
                    Layout.fillWidth: true
                    text: "重新连接"; symbol: "sync"
                    enabled: !root.busyCustomAgents
                    onClicked: root.controller.reconnectCustomAgent(customInspector.item.slug)
                }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    ActionButton {
                        Layout.fillWidth: true
                        text: "编辑"; symbol: "edit"
                        enabled: !root.busyCustomAgents
                        onClicked: root.openEditCustomAgent(customInspector.item)
                    }
                    ActionButton {
                        objectName: "deleteCustomAgentBtn-" + (customInspector.item.slug || "")
                        Layout.fillWidth: true
                        text: "移除"; symbol: "delete"; danger: true
                        enabled: !root.busyCustomAgents
                        onClicked: {
                            root.deleteCustomSlug = customInspector.item.slug || ""
                            deleteCustomAgentDialog.open()
                        }
                    }
                }
            }
        }
    }

    ExtDialog {
        id: customAgentEditorDialog; objectName: "customAgentEditorDialog"
        title: root.customCreateMode ? "添加接入 Agent" : "编辑接入 Agent"
        width: 620
        contentItem: ScrollView {
            implicitHeight: Math.min(540, customFormCol.implicitHeight)
            clip: true; ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ColumnLayout {
                id: customFormCol; width: parent.width; spacing: 12
                RowLayout {
                    Layout.fillWidth: true; spacing: 12
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "显示名称"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: customTitleField; Layout.fillWidth: true; placeholderText: "如 Cursor Agent 或 Aider" }
                    }
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "唯一标识（ext.<slug>）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField {
                            id: customSlugField; Layout.fillWidth: true
                            readOnly: !root.customCreateMode; enabled: root.customCreateMode
                            placeholderText: root.customCreateMode && customTitleField.text.trim().length > 0 ? root.slugifyDraft(customTitleField.text) : "如 cursor-agent"
                        }
                    }
                }
                RowLayout {
                    Layout.fillWidth: true; spacing: 12
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "简称（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: customShortTitleField; Layout.fillWidth: true; placeholderText: "移动端筛选条短名" }
                    }
                    ColumnLayout {
                        Layout.preferredWidth: 160; spacing: 6
                        Label { text: "角标（1-3 字符）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: customMonogramField; Layout.fillWidth: true; placeholderText: "留空自动提取" }
                    }
                }
                Label { text: "接入拓扑"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                RowLayout {
                    spacing: 8
                    Repeater {
                        model: [
                            { label: "ACP WebSocket", idx: 0 },
                            { label: "ACP STDIO", idx: 1 },
                            { label: "Loopback SDK", idx: 2 }
                        ]
                        delegate: ActionButton {
                            required property var modelData
                            text: modelData.label; primary: root.customTransportIdx === modelData.idx
                            onClicked: root.customTransportIdx = modelData.idx
                        }
                    }
                }
                ColumnLayout {
                    visible: root.customTransportIdx === 0; Layout.fillWidth: true; spacing: 10
                    Label { text: "ACP WebSocket 地址"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtField { id: customWsUrlField; Layout.fillWidth: true; placeholderText: "本机 ws://127.0.0.1:端口/acp 或远程 wss://..." }
                    Label { text: "请求头 JSON（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: customWsHeadersArea; Layout.fillWidth: true; implicitHeight: 76; placeholderText: "{}" }
                }
                ColumnLayout {
                    visible: root.customTransportIdx !== 0; Layout.fillWidth: true; spacing: 10
                    Label {
                        text: root.customTransportIdx === 1 ? "启动命令" : "启动命令（可选，填写后支持手机端直接新建会话）"
                        color: Theme.inkMuted; font.pixelSize: Theme.label
                    }
                    ExtField { id: customStdioCmdField; Layout.fillWidth: true; placeholderText: "可执行文件或命令名" }
                    Label { text: "命令参数（每行一项）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: customStdioArgsArea; Layout.fillWidth: true; implicitHeight: 76; placeholderText: "--acp" }
                    Label { text: "环境变量 JSON（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: customEnvArea; Layout.fillWidth: true; implicitHeight: 76; placeholderText: "{}" }
                    ExtCheck {
                        visible: root.customTransportIdx === 2
                        id: customLoopbackViewOnlyCheck
                        text: "手机关闭会话时仅断开视图（保持本机进程运行）"
                    }
                }
                Label { visible: root.customFormError.length > 0; text: root.customFormError; color: Theme.danger; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
            }
        }
        footer: RowLayout {
            spacing: 10
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: customAgentEditorDialog.close() }
            ActionButton { text: "保存"; primary: true; enabled: !root.busyCustomAgents; onClicked: root.submitCustomAgentEditor() }
        }
    }

    ExtDialog {
        id: importAgentServersDialog; objectName: "importAgentServersDialog"
        title: "导入 agent_servers 配置"
        width: 580
        contentItem: ColumnLayout {
            spacing: 10
            Label {
                text: "粘贴标准 ACP agent_servers JSON（兼容 Zed / JetBrains 格式）"
                color: Theme.inkMuted; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true
            }
            ExtArea {
                id: importAgentServersArea
                Layout.fillWidth: true; implicitHeight: 200
                placeholderText: "{\n  \"agent_servers\": {\n    \"my-agent\": { \"command\": \"my-agent\", \"args\": [\"--acp\"] }\n  }\n}"
            }
            Label { visible: root.importAgentServersError.length > 0; text: root.importAgentServersError; color: Theme.danger; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
        }
        footer: RowLayout {
            spacing: 10
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: importAgentServersDialog.close() }
            ActionButton { text: "导入"; primary: true; enabled: !root.busyCustomAgents; onClicked: root.submitImportAgentServers() }
        }
    }

    ExtDialog {
        id: deleteCustomAgentDialog
        title: "移除接入 Agent？"
        width: 440
        contentItem: Label {
            text: "将从 Host 移除 ext." + root.deleteCustomSlug + " 并断开其当前桥接连接。"
            color: Theme.inkMuted; font.pixelSize: Theme.body; wrapMode: Text.WordWrap
        }
        footer: RowLayout {
            spacing: 10; Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: deleteCustomAgentDialog.close() }
            ActionButton { text: "移除"; danger: true; onClicked: { root.controller.removeCustomAgent(root.deleteCustomSlug); deleteCustomAgentDialog.close() } }
        }
    }

    ExtDialog {
        id: mcpEditorDialog; objectName: "mcpEditorDialog"
        title: root.mcpCreateMode ? "添加 MCP 服务" : "编辑 MCP 服务"
        width: 620
        contentItem: ScrollView {
            implicitHeight: Math.min(540, mcpFormCol.implicitHeight)
            clip: true; ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ColumnLayout {
                id: mcpFormCol; width: parent.width; spacing: 12
                RowLayout {
                    Layout.fillWidth: true; spacing: 12
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "服务标识"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: mcpIdField; Layout.fillWidth: true; readOnly: !root.mcpCreateMode; enabled: root.mcpCreateMode; placeholderText: "如 context7 或 github" }
                    }
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "显示名称"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: mcpNameField; Layout.fillWidth: true; placeholderText: "可选，留空同标识" }
                    }
                }
                Label { text: "说明"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                ExtField { id: mcpDescField; Layout.fillWidth: true; placeholderText: "简短说明用途（可选）" }
                Label { text: "传输类型"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                RowLayout {
                    spacing: 8
                    Repeater {
                        model: [{ label: "STDIO", idx: 0 }, { label: "HTTP", idx: 1 }, { label: "SSE", idx: 2 }]
                        delegate: ActionButton {
                            required property var modelData
                            text: modelData.label; primary: root.mcpTransportIdx === modelData.idx
                            onClicked: root.mcpTransportIdx = modelData.idx
                        }
                    }
                }
                ColumnLayout {
                    visible: root.mcpTransportIdx === 0; Layout.fillWidth: true; spacing: 10
                    Label { text: "启动命令"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtField { id: mcpCommandField; Layout.fillWidth: true; placeholderText: "如 npx 或 uvx" }
                    Label { text: "命令参数（每行一项）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: mcpArgsArea; Layout.fillWidth: true; implicitHeight: 84; placeholderText: "-y\n@upstash/context7-mcp" }
                    Label { text: "工作目录（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtField { id: mcpCwdField; Layout.fillWidth: true; placeholderText: "留空使用默认工作目录" }
                    Label { text: "环境变量 JSON"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: mcpEnvArea; Layout.fillWidth: true; implicitHeight: 84; placeholderText: "{}" }
                }
                ColumnLayout {
                    visible: root.mcpTransportIdx !== 0; Layout.fillWidth: true; spacing: 10
                    Label { text: "远程服务地址"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtField { id: mcpAddrField; Layout.fillWidth: true; placeholderText: "输入远程端点完整地址" }
                    Label { text: "请求头 JSON"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: mcpHdrArea; Layout.fillWidth: true; implicitHeight: 84; placeholderText: "{}" }
                }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    Label { text: "启用并同步至目标 Agent"; color: Theme.inkMuted; font.pixelSize: Theme.label; Layout.fillWidth: true }
                    FilterPill { text: "全选"; onClicked: root.setAllDraftTargets("mcp", true) }
                    FilterPill { text: "清空"; onClicked: root.setAllDraftTargets("mcp", false) }
                }
                Flow {
                    Layout.fillWidth: true; spacing: 8
                    Repeater {
                        model: root.managedTargets
                        delegate: ExtCheck {
                            required property var modelData
                            text: modelData.label
                            checked: root.mcpTargetDraft[modelData.id] === true
                            onToggled: root.toggleMcpDraftTarget(modelData.id, checked)
                        }
                    }
                }
                Label { visible: root.mcpFormError.length > 0; text: root.mcpFormError; color: Theme.danger; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
            }
        }
        footer: RowLayout {
            spacing: 10
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: mcpEditorDialog.close() }
            ActionButton { text: "保存"; primary: true; enabled: !root.busyWrite; onClicked: root.submitMcpEditor() }
        }
    }

    ExtDialog {
        id: skillInstallDialog; objectName: "skillInstallDialog"
        title: "安装 Skill"
        width: 620
        contentItem: ScrollView {
            implicitHeight: Math.min(520, skillFormCol.implicitHeight)
            clip: true; ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
            ColumnLayout {
                id: skillFormCol; width: parent.width; spacing: 12
                RowLayout {
                    spacing: 8
                    ActionButton { text: "本地目录"; primary: root.skillSourceMode === 0; onClicked: root.skillSourceMode = 0 }
                    ActionButton { text: "直接编写"; primary: root.skillSourceMode === 1; onClicked: root.skillSourceMode = 1 }
                }
                RowLayout {
                    Layout.fillWidth: true; spacing: 12
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "目录标识"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: skillDirIdField; Layout.fillWidth: true; placeholderText: "存于 ~/.agents/skills 下的目录名" }
                    }
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 6
                        Label { text: "显示名称（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                        ExtField { id: skillNameField; Layout.fillWidth: true; placeholderText: "留空自动解析" }
                    }
                }
                Label { text: "说明（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                ExtField { id: skillDescField; Layout.fillWidth: true; placeholderText: "简短说明该技能作用" }
                RowLayout {
                    visible: root.skillSourceMode === 0; Layout.fillWidth: true; spacing: 10
                    ExtField { id: skillSourcePathField; Layout.fillWidth: true; placeholderText: "包含技能说明文档的本地目录路径" }
                    ActionButton {
                        text: "选择目录"; symbol: "folder"
                        onClicked: {
                            const picked = root.controller.pickSkillDirectory()
                            if (picked && picked.length > 0) {
                                skillSourcePathField.text = picked
                                if (!skillDirIdField.text.trim().length) {
                                    const segs = picked.split(/[\\/]/).filter(Boolean)
                                    if (segs.length > 0) skillDirIdField.text = segs[segs.length - 1]
                                }
                            }
                        }
                    }
                }
                ColumnLayout {
                    visible: root.skillSourceMode === 1; Layout.fillWidth: true; spacing: 6
                    Label { text: "技能说明文档内容"; color: Theme.inkMuted; font.pixelSize: Theme.label }
                    ExtArea { id: skillMarkdownArea; Layout.fillWidth: true; implicitHeight: 140; placeholderText: "输入 Markdown 格式的技能定义与说明" }
                }
                ExtCheck { id: skillOverwriteCheck; text: "覆盖中央目录中已存在的同名技能" }
                RowLayout {
                    Layout.fillWidth: true; spacing: 8
                    Label { text: "部署至编码 Agent"; color: Theme.inkMuted; font.pixelSize: Theme.label; Layout.fillWidth: true }
                    FilterPill { text: "全选"; onClicked: root.setAllDraftTargets("skill", true) }
                    FilterPill { text: "清空"; onClicked: root.setAllDraftTargets("skill", false) }
                }
                Flow {
                    Layout.fillWidth: true; spacing: 8
                    Repeater {
                        model: root.managedTargets
                        delegate: ExtCheck {
                            required property var modelData
                            text: modelData.label
                            checked: root.skillTargetDraft[modelData.id] === true
                            onToggled: root.toggleSkillDraftTarget(modelData.id, checked)
                        }
                    }
                }
                ColumnLayout {
                    visible: root.botTargets.length > 0
                    Layout.fillWidth: true; spacing: 8
                    RowLayout {
                        Layout.fillWidth: true; spacing: 8
                        Label {
                            text: root.botTargets.length > 1 ? "部署至 Orbis Bot（按实例独立）" : "部署至 Orbis Bot"
                            color: Theme.inkMuted; font.pixelSize: Theme.label; Layout.fillWidth: true
                        }
                        FilterPill { visible: root.botTargets.length > 1; text: "全选"; onClicked: root.setAllDraftTargets("skillBot", true) }
                        FilterPill { visible: root.botTargets.length > 1; text: "清空"; onClicked: root.setAllDraftTargets("skillBot", false) }
                    }
                    Flow {
                        Layout.fillWidth: true; spacing: 8
                        Repeater {
                            model: root.botTargets
                            delegate: ExtCheck {
                                required property var modelData
                                objectName: "installSkillBotCheck-" + modelData.target
                                text: modelData.name
                                checked: root.skillTargetDraft[modelData.target] === true
                                onToggled: root.toggleSkillDraftTarget(modelData.target, checked)
                            }
                        }
                    }
                }
                Label { visible: root.skillFormError.length > 0; text: root.skillFormError; color: Theme.danger; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
            }
        }
        footer: RowLayout {
            spacing: 10
            Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: skillInstallDialog.close() }
            ActionButton { text: "安装"; primary: true; enabled: !root.busyWrite; onClicked: root.submitSkillInstall() }
        }
    }

    ExtDialog {
        id: deleteMcpDialog
        title: root.deleteMcpIsBuiltin ? "从台账移除自带 MCP？" : "删除 MCP 服务？"
        width: 440
        contentItem: Label {
            text: root.deleteMcpIsBuiltin
                ? ("将仅从 Orbis 统一台账清理 " + root.deleteMcpId + " 记录，不会修改或删除原 Agent 的自带配置文件。")
                : ("将从统一台账及所有受管 Agent 原生配置文件中移除 " + root.deleteMcpId + "。")
            color: Theme.inkMuted; font.pixelSize: Theme.body; wrapMode: Text.WordWrap
        }
        footer: RowLayout {
            spacing: 10; Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: deleteMcpDialog.close() }
            ActionButton { text: root.deleteMcpIsBuiltin ? "移出台账" : "删除"; danger: !root.deleteMcpIsBuiltin; primary: root.deleteMcpIsBuiltin; onClicked: { root.controller.deleteExtensionMcp(root.deleteMcpId); deleteMcpDialog.close() } }
        }
    }

    ExtDialog {
        id: deleteSkillDialog
        title: root.deleteSkillIsBuiltin ? "从台账移除自带 Skill？" : "移除 Skill？"
        width: 460
        contentItem: ColumnLayout {
            spacing: 10
            Label {
                text: root.deleteSkillIsBuiltin
                    ? ("将仅从 Orbis 统一台账清理 " + root.deleteSkillId + " 记录，不会修改或删除原 Agent 的内置技能目录。")
                    : ("将取消所有已部署 Agent 目录中的受管链接或副本：" + root.deleteSkillId + "。未受管的手动目录不会被删除。")
                color: Theme.inkMuted; font.pixelSize: Theme.body; wrapMode: Text.WordWrap; Layout.fillWidth: true
            }
            ExtCheck { visible: !root.deleteSkillIsBuiltin; id: keepSsotFilesCheck; text: "保留 ~/.agents/skills 中的中央源文件" }
        }
        footer: RowLayout {
            spacing: 10; Item { Layout.fillWidth: true }
            ActionButton { text: "取消"; onClicked: deleteSkillDialog.close() }
            ActionButton { text: root.deleteSkillIsBuiltin ? "移出台账" : "移除"; danger: !root.deleteSkillIsBuiltin; primary: root.deleteSkillIsBuiltin; onClicked: { root.controller.deleteExtensionSkill(root.deleteSkillId, keepSsotFilesCheck.checked); deleteSkillDialog.close() } }
        }
    }

    Popup {
        id: botTargetPopup
        objectName: "botTargetPopup"
        width: 256
        padding: 10
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        readonly property var skillItem: root.skillRows.find(s => s.id === root.popupSkillId) || null
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusMd; surface: Theme.surfaceBase; shadowScale: 0.9
            frostedFloater: true
        }
        contentItem: ColumnLayout {
            spacing: 4
            Label {
                text: "独立启停 Bot Skill（立即生效）"
                color: Theme.inkFaint; font.pixelSize: Theme.caption
                Layout.leftMargin: 6; Layout.bottomMargin: 2
            }
            Repeater {
                model: root.botTargets
                delegate: AbstractButton {
                    id: popRow
                    required property var modelData
                    readonly property var binding: root.bindingFor(botTargetPopup.skillItem, modelData.target)
                    readonly property bool isPending: root.pendingToggleKey === ("skill:" + root.popupSkillId + ":" + modelData.target)
                    objectName: "botPopupToggle-" + root.popupSkillId + "-" + modelData.target
                    Layout.fillWidth: true
                    implicitHeight: 38
                    hoverEnabled: true
                    enabled: !root.busyWrite && botTargetPopup.skillItem !== null
                    onClicked: {
                        if (!botTargetPopup.skillItem) return
                        root.requestToggleSkill(botTargetPopup.skillItem.id, modelData.target, !binding.enabled)
                    }
                    background: Rectangle {
                        radius: Theme.radiusXs
                        color: popRow.hovered && popRow.enabled ? Theme.surfaceTop : (popRow.binding.enabled ? Theme.surfaceLift : "transparent")
                    }
                    contentItem: RowLayout {
                        anchors.fill: parent
                        anchors.leftMargin: 8; anchors.rightMargin: 8
                        spacing: 8
                        OrbisBotAvatar {
                            avatarId: popRow.modelData.avatarId || "mochi"
                            Layout.preferredWidth: 18; Layout.preferredHeight: 18
                            opacity: popRow.binding.enabled ? 1 : 0.45
                        }
                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 0
                            Label {
                                text: popRow.modelData.name
                                color: popRow.binding.enabled ? Theme.ink : Theme.inkMuted
                                font.pixelSize: Theme.label
                                font.weight: popRow.binding.enabled ? Font.DemiBold : Font.Normal
                                elide: Text.ElideRight; Layout.fillWidth: true
                            }
                            Label {
                                visible: !!(popRow.modelData.specialty && popRow.modelData.specialty.length && popRow.modelData.specialty !== "全部工作区")
                                text: popRow.modelData.specialty || ""
                                color: Theme.inkFaint; font.pixelSize: Theme.caption
                                elide: Text.ElideRight; Layout.fillWidth: true
                            }
                        }
                        StatusDot {
                            diameter: 6
                            color: root.stateColor(popRow.binding.state || "disabled")
                            idle: !popRow.binding.enabled
                        }
                        SymbolIcon {
                            visible: popRow.binding.enabled === true
                            name: "check"
                            Layout.preferredWidth: 15; Layout.preferredHeight: 15
                            color: Theme.accent
                        }
                    }
                }
            }
        }
    }
}
