import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

ColumnLayout {
    id: root
    objectName: "extensionsPane"
    required property var controller
    readonly property var snapshot: controller ? (controller.agentExtensions || ({})) : ({})
    readonly property var mcpRows: snapshot.mcpServers || []
    readonly property var skillRows: snapshot.skills || []
    readonly property var unmanagedRows: snapshot.unmanaged || []
    readonly property var targetInfos: snapshot.targets || []
    readonly property string deployMode: snapshot.skillDeployMode || "auto"
    readonly property var activityKinds: controller ? (controller.activityKinds || []) : []
    readonly property bool busyWrite: !controller || !controller.bridgeReady || activityKinds.indexOf("extensions") >= 0
    readonly property bool reading: activityKinds.indexOf("extensionsRead") >= 0

    property int sectionIndex: 0
    property string searchQuery: ""
    property string targetFilter: ""
    property bool showBuiltin: false
    property string deleteMcpId: ""
    property bool deleteMcpIsBuiltin: false
    property string deleteSkillId: ""
    property bool deleteSkillIsBuiltin: false

    readonly property var managedTargets: [
        { id: "claude", label: "Claude Code", mark: "claude" },
        { id: "codex", label: "Codex", mark: "codex" },
        { id: "dsh", label: "DeepSeek", mark: "dsh" },
        { id: "pi", label: "Pi", mark: "pi" },
        { id: "opencode", label: "OpenCode", mark: "opencode" },
        { id: "kimiCode", label: "Kimi Code", mark: "kimiCode" },
        { id: "hermes", label: "Hermes", mark: "hermes" },
        { id: "agy", label: "Antigravity", mark: "agy" }
    ]

    function isBuiltinItem(item) {
        return !!(item && item.origin === "builtin")
    }
    function targetLabel(target) {
        if (target === "openclaw") return "OpenClaw"
        const hit = managedTargets.find(t => t.id === target)
        return hit ? hit.label : target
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

    component OriginBadge: Rectangle {
        id: badge
        property bool builtin: false
        implicitHeight: 24
        implicitWidth: badgeLabel.implicitWidth + 16
        radius: Theme.radiusXs
        color: builtin ? Qt.alpha(Theme.warning, 0.16) : Theme.surfaceLift
        Label {
            id: badgeLabel
            anchors.centerIn: parent
            text: badge.builtin ? "Agent 自带" : "第三方导入"
            color: badge.builtin ? Theme.warning : Theme.inkMuted
            font.pixelSize: Theme.caption
            font.weight: Font.DemiBold
        }
    }

    component ExtField: TextField {
        implicitHeight: Theme.fieldHeight; leftPadding: 16; rightPadding: 16
        selectByMouse: true; color: Theme.ink; placeholderTextColor: Theme.inkMuted; font.pixelSize: Theme.body
        background: Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; inset: true; focused: parent.activeFocus; disabled: !parent.enabled }
    }
    component ExtArea: TextArea {
        implicitHeight: 96; leftPadding: 16; rightPadding: 16; topPadding: 12; bottomPadding: 12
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
    component TargetChip: AbstractButton {
        id: chip
        property string targetMark: ""
        property string labelText: ""
        property bool activeState: false
        property string syncState: "disabled"
        property string detailText: ""
        property string reloadHint: ""
        implicitHeight: Theme.controlHeight; implicitWidth: chipRow.implicitWidth + 24
        hoverEnabled: true
        Accessible.role: Accessible.CheckBox
        Accessible.name: labelText + "，" + root.stateText(syncState)
        Accessible.checked: activeState
        ToolTip.visible: hovered && (detailText.length > 0 || reloadHint.length > 0)
        ToolTip.delay: 300
        ToolTip.text: detailText.length > 0 ? (detailText + (reloadHint.length > 0 ? "（" + reloadHint + "）" : "")) : (root.stateText(syncState) + (reloadHint.length > 0 ? "，" + reloadHint : ""))
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd
            inset: chip.activeState || chip.down; hovered: chip.hovered; focused: chip.activeFocus; disabled: !chip.enabled
        }
        contentItem: RowLayout {
            id: chipRow; anchors.centerIn: parent; spacing: 8
            AgentMark { kind: chip.targetMark; Layout.preferredWidth: Theme.iconSm; Layout.preferredHeight: Theme.iconSm; opacity: chip.activeState ? 1 : 0.45 }
            Label { text: chip.labelText; color: chip.activeState ? Theme.ink : Theme.inkMuted; font.pixelSize: Theme.label; font.weight: chip.activeState ? Font.DemiBold : Font.Normal }
            StatusDot { diameter: 6; color: root.stateColor(chip.syncState); idle: chip.syncState === "disabled" }
        }
    }
    property bool mcpCreateMode: true
    property int mcpTransportIdx: 0
    property string mcpFormError: ""
    property var mcpTargetDraft: ({})
    property string skillFormError: ""
    property int skillSourceMode: 0
    property var skillTargetDraft: ({})

    function toggleMcpDraftTarget(id, checked) {
        const next = Object.assign({}, mcpTargetDraft); next[id] = checked; mcpTargetDraft = next
    }
    function toggleSkillDraftTarget(id, checked) {
        const next = Object.assign({}, skillTargetDraft); next[id] = checked; skillTargetDraft = next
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
    spacing: 16
    RowLayout {
        Layout.fillWidth: true; spacing: 10
        Item {
            implicitHeight: Theme.controlHeight; implicitWidth: tabRow.implicitWidth + 12
            Surface { anchors.fill: parent; anchors.margins: -8; margin: 8; cornerRadius: Theme.radiusMd; inset: true }
            RowLayout {
                id: tabRow; anchors.centerIn: parent; spacing: 4
                Repeater {
                    model: [
                        { label: "MCP（" + root.visibleMcpRows.length + "）", idx: 0 },
                        { label: "Skill（" + root.visibleSkillRows.length + "）", idx: 1 },
                        { label: "未纳管（" + root.visibleUnmanagedRows.length + "）", idx: 2 }
                    ]
                    delegate: AbstractButton {
                        required property var modelData
                        objectName: "extensionsTab-" + modelData.idx
                        implicitHeight: 40; implicitWidth: tabText.implicitWidth + 28
                        hoverEnabled: true; onClicked: root.sectionIndex = modelData.idx
                        background: Rectangle { radius: Theme.radiusSm; color: root.sectionIndex === modelData.idx ? Theme.accentSoft : parent.hovered ? Theme.surfaceLift : "transparent" }
                        contentItem: Label { id: tabText; text: modelData.label; horizontalAlignment: Text.AlignHCenter; verticalAlignment: Text.AlignVCenter; color: root.sectionIndex === modelData.idx ? Theme.accent : Theme.inkMuted; font.pixelSize: Theme.body; font.weight: root.sectionIndex === modelData.idx ? Font.DemiBold : Font.Normal }
                    }
                }
            }
        }
        Item { Layout.fillWidth: true }
        ActionButton { objectName: "refreshExtensionsBtn"; text: "刷新"; symbol: "refresh"; enabled: root.controller && root.controller.bridgeReady && !root.reading; loading: root.reading; onClicked: root.controller.loadExtensions() }
        ActionButton { objectName: "importExtensionsBtn"; text: "导入配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions([]) }
        ActionButton { objectName: "resyncExtensionsBtn"; text: root.driftedCount > 0 ? "重新同步（" + root.driftedCount + "）" : "重新同步"; symbol: "sync"; primary: root.driftedCount > 0; enabled: !root.busyWrite; onClicked: root.controller.resyncExtensions("") }
        ActionButton { objectName: "addMcpBtn"; visible: root.sectionIndex === 0; text: "添加 MCP"; symbol: "add"; primary: root.driftedCount === 0; enabled: !root.busyWrite; onClicked: root.openCreateMcp() }
        ActionButton { objectName: "installSkillBtn"; visible: root.sectionIndex === 1; text: "安装 Skill"; symbol: "add"; primary: root.driftedCount === 0; enabled: !root.busyWrite; onClicked: root.openInstallSkill() }
    }
    RowLayout {
        Layout.fillWidth: true; spacing: 12
        ExtField {
            id: searchInput; objectName: "extensionsSearch"
            Layout.fillWidth: true; implicitHeight: Theme.controlHeight
            placeholderText: "搜索名称、标识或说明"
            onTextChanged: root.searchQuery = text
        }
        RowLayout {
            visible: root.sectionIndex === 1; spacing: 8
            Label { text: "部署模式"; color: Theme.inkMuted; font.pixelSize: Theme.label }
            Repeater {
                model: [
                    { mode: "auto", label: "自动" },
                    { mode: "symlink", label: "符号链接" },
                    { mode: "copy", label: "复制目录" }
                ]
                delegate: ActionButton {
                    required property var modelData
                    objectName: "deployMode-" + modelData.mode
                    text: modelData.label; primary: root.deployMode === modelData.mode
                    enabled: !root.busyWrite && root.deployMode !== modelData.mode
                    onClicked: root.controller.setExtensionDeployMode(modelData.mode)
                }
            }
        }
    }
    Flow {
        Layout.fillWidth: true; spacing: 8
        ActionButton { text: "全部目标"; primary: root.targetFilter === ""; onClicked: root.targetFilter = "" }
        ActionButton {
            objectName: "toggleBuiltinBtn"
            visible: root.builtinTotalCount > 0 || root.showBuiltin
            text: root.builtinTotalCount > 0 ? ("显示自带（" + root.builtinTotalCount + "）") : "显示自带"
            primary: root.showBuiltin
            onClicked: root.showBuiltin = !root.showBuiltin
        }
        Repeater {
            model: root.managedTargets
            delegate: ActionButton {
                required property var modelData
                text: modelData.label; mark: modelData.mark; primary: root.targetFilter === modelData.id
                onClicked: root.targetFilter = root.targetFilter === modelData.id ? "" : modelData.id
            }
        }
    }
    ColumnLayout {
        visible: root.sectionIndex === 0; Layout.fillWidth: true; spacing: 14
        Card {
            visible: root.filteredMcpRows.length === 0; Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label { text: root.visibleMcpRows.length === 0 ? "尚未添加第三方 MCP 服务，可新建或导入本机与 CC Switch 配置" : "没有符合筛选条件的 MCP 服务"; color: Theme.inkMuted; font.pixelSize: Theme.body; Layout.fillWidth: true; wrapMode: Text.WordWrap }
                ActionButton { visible: root.visibleMcpRows.length === 0; text: "导入配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions([]) }
                ActionButton { visible: root.visibleMcpRows.length === 0; text: "添加 MCP"; symbol: "add"; primary: true; enabled: !root.busyWrite; onClicked: root.openCreateMcp() }
            }
        }
        Repeater {
            model: root.filteredMcpRows
            delegate: Card {
                id: mcpCard
                required property var modelData
                readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                objectName: "mcpCard-" + modelData.id
                Layout.fillWidth: true
                ColumnLayout {
                    width: parent.width; spacing: 12
                    RowLayout {
                        Layout.fillWidth: true; spacing: 10
                        Label { text: mcpCard.modelData.name || mcpCard.modelData.id; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink; elide: Text.ElideRight }
                        Rectangle {
                            implicitHeight: 24; implicitWidth: transLabel.implicitWidth + 16; radius: Theme.radiusXs; color: Theme.accentSoft
                            Label { id: transLabel; anchors.centerIn: parent; text: String(mcpCard.modelData.transport || "stdio").toUpperCase(); color: Theme.accent; font.pixelSize: Theme.caption; font.weight: Font.DemiBold }
                        }
                        OriginBadge { builtin: mcpCard.isBuiltin }
                        Label { visible: !mcpCard.isBuiltin; text: root.sourceLabel(mcpCard.modelData.source); color: Theme.inkMuted; font.pixelSize: Theme.caption }
                        Item { Layout.fillWidth: true }
                        ActionButton { visible: !mcpCard.isBuiltin; text: "编辑"; symbol: "edit"; enabled: !root.busyWrite; onClicked: root.controller.loadExtensionMcp(mcpCard.modelData.id) }
                        ActionButton {
                            objectName: "deleteMcpBtn-" + mcpCard.modelData.id
                            text: mcpCard.isBuiltin ? "移出台账" : "删除"
                            symbol: "delete"
                            danger: !mcpCard.isBuiltin
                            enabled: !root.busyWrite
                            onClicked: {
                                root.deleteMcpId = mcpCard.modelData.id
                                root.deleteMcpIsBuiltin = mcpCard.isBuiltin
                                deleteMcpDialog.open()
                            }
                        }
                    }
                    Label { text: mcpCard.modelData.endpointSummary || ""; color: Theme.inkMuted; font.pixelSize: Theme.label; elide: Text.ElideRight; Layout.fillWidth: true }
                    Label { visible: !!(mcpCard.modelData.description && mcpCard.modelData.description.length); text: mcpCard.modelData.description || ""; color: Theme.inkMuted; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                    Label {
                        readonly property int envLen: (mcpCard.modelData.envKeys || []).length
                        readonly property int hdrLen: (mcpCard.modelData.headerKeys || []).length
                        visible: envLen > 0 || hdrLen > 0
                        text: (envLen > 0 ? "环境变量键：" + (mcpCard.modelData.envKeys || []).join(", ") : "") + (envLen > 0 && hdrLen > 0 ? "    " : "") + (hdrLen > 0 ? "请求头键：" + (mcpCard.modelData.headerKeys || []).join(", ") : "")
                        color: Theme.inkFaint; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true
                    }
                    Flow {
                        Layout.fillWidth: true; spacing: 8
                        Repeater {
                            model: root.managedTargets
                            delegate: TargetChip {
                                required property var modelData
                                readonly property var binding: (mcpCard.modelData.targets || []).find(b => b.target === modelData.id) || ({ enabled: false, state: "disabled", detail: "" })
                                readonly property var tInfo: root.targetInfoFor(modelData.id)
                                targetMark: modelData.mark; labelText: modelData.label
                                activeState: binding.enabled === true; syncState: binding.state || "disabled"
                                detailText: mcpCard.isBuiltin ? "Agent 自带扩展受保护，不跨 Agent 覆盖" : (binding.detail || "")
                                reloadHint: tInfo ? root.reloadText(tInfo.mcpReloadEffect) : ""
                                enabled: !root.busyWrite && !mcpCard.isBuiltin
                                onClicked: root.controller.toggleExtensionMcp(mcpCard.modelData.id, modelData.id, !binding.enabled)
                            }
                        }
                    }
                }
            }
        }
    }
    ColumnLayout {
        visible: root.sectionIndex === 1; Layout.fillWidth: true; spacing: 14
        Card {
            visible: root.filteredSkillRows.length === 0; Layout.fillWidth: true
            RowLayout {
                anchors.fill: parent; spacing: 14
                Label { text: root.visibleSkillRows.length === 0 ? "中央目录 ~/.agents/skills 尚无第三方受管技能，可安装本地目录或导入已有技能" : "没有符合筛选条件的 Skill"; color: Theme.inkMuted; font.pixelSize: Theme.body; Layout.fillWidth: true; wrapMode: Text.WordWrap }
                ActionButton { visible: root.visibleSkillRows.length === 0; text: "导入配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions([]) }
                ActionButton { visible: root.visibleSkillRows.length === 0; text: "安装 Skill"; symbol: "add"; primary: true; enabled: !root.busyWrite; onClicked: root.openInstallSkill() }
            }
        }
        Repeater {
            model: root.filteredSkillRows
            delegate: Card {
                id: skillCard
                required property var modelData
                readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                objectName: "skillCard-" + modelData.id
                Layout.fillWidth: true
                ColumnLayout {
                    width: parent.width; spacing: 12
                    RowLayout {
                        Layout.fillWidth: true; spacing: 10
                        Label { text: skillCard.modelData.name || skillCard.modelData.directory; font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink; elide: Text.ElideRight }
                        Label { text: "~/.agents/skills/" + skillCard.modelData.directory; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                        OriginBadge { builtin: skillCard.isBuiltin }
                        Label { visible: !skillCard.isBuiltin; text: root.sourceLabel(skillCard.modelData.source); color: Theme.inkFaint; font.pixelSize: Theme.caption }
                        Item { Layout.fillWidth: true }
                        ActionButton {
                            text: skillCard.isBuiltin ? "移出台账" : "删除"
                            symbol: "delete"
                            danger: !skillCard.isBuiltin
                            enabled: !root.busyWrite
                            onClicked: {
                                root.deleteSkillId = skillCard.modelData.id
                                root.deleteSkillIsBuiltin = skillCard.isBuiltin
                                keepSsotFilesCheck.checked = false
                                deleteSkillDialog.open()
                            }
                        }
                    }
                    Label { visible: !!(skillCard.modelData.description && skillCard.modelData.description.length); text: skillCard.modelData.description || ""; color: Theme.inkMuted; font.pixelSize: Theme.label; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                    Flow {
                        Layout.fillWidth: true; spacing: 8
                        Repeater {
                            model: root.managedTargets
                            delegate: TargetChip {
                                required property var modelData
                                readonly property var binding: (skillCard.modelData.targets || []).find(b => b.target === modelData.id) || ({ enabled: false, state: "disabled", detail: "" })
                                readonly property var tInfo: root.targetInfoFor(modelData.id)
                                targetMark: modelData.mark; labelText: modelData.label
                                activeState: binding.enabled === true; syncState: binding.state || "disabled"
                                detailText: skillCard.isBuiltin ? "Agent 自带技能受保护，不跨 Agent 覆盖" : (binding.detail || "")
                                reloadHint: tInfo ? root.reloadText(tInfo.skillReloadEffect) : ""
                                enabled: !root.busyWrite && !skillCard.isBuiltin
                                onClicked: root.controller.toggleExtensionSkill(skillCard.modelData.id, modelData.id, !binding.enabled)
                            }
                        }
                    }
                }
            }
        }
    }
    ColumnLayout {
        visible: root.sectionIndex === 2; Layout.fillWidth: true; spacing: 12
        Card {
            visible: root.filteredUnmanagedRows.length === 0; Layout.fillWidth: true
            Label { text: "没有发现未纳管的第三方原生配置条目"; color: Theme.inkMuted; font.pixelSize: Theme.body }
        }
        Repeater {
            model: root.filteredUnmanagedRows
            delegate: Card {
                id: unmanagedCard
                required property var modelData
                readonly property bool isBuiltin: root.isBuiltinItem(modelData)
                Layout.fillWidth: true
                RowLayout {
                    width: parent.width; spacing: 14
                    AgentMark { kind: unmanagedCard.modelData.target; Layout.preferredWidth: Theme.iconMd; Layout.preferredHeight: Theme.iconMd }
                    ColumnLayout {
                        Layout.fillWidth: true; spacing: 4
                        RowLayout {
                            spacing: 8
                            Label { text: unmanagedCard.modelData.name || unmanagedCard.modelData.id; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                            OriginBadge { builtin: unmanagedCard.isBuiltin }
                            Label { text: (unmanagedCard.modelData.kind === "mcp" ? "MCP" : "Skill") + "  " + root.targetLabel(unmanagedCard.modelData.target); color: Theme.inkMuted; font.pixelSize: Theme.caption }
                        }
                        Label { visible: !!(unmanagedCard.modelData.description && unmanagedCard.modelData.description.length); text: unmanagedCard.modelData.description || ""; color: Theme.inkMuted; font.pixelSize: Theme.caption; wrapMode: Text.WordWrap; Layout.fillWidth: true }
                    }
                    Label { visible: unmanagedCard.isBuiltin || unmanagedCard.modelData.target === "openclaw"; text: unmanagedCard.isBuiltin ? "内置只读" : "只读发现"; color: Theme.inkFaint; font.pixelSize: Theme.caption }
                    ActionButton { visible: !unmanagedCard.isBuiltin && unmanagedCard.modelData.target !== "openclaw"; text: "导入本机配置"; symbol: "download"; enabled: !root.busyWrite; onClicked: root.controller.importExtensions(["native"]) }
                }
            }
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
                Label { text: "启用并同步至目标 Agent"; color: Theme.inkMuted; font.pixelSize: Theme.label }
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
                Label { text: "部署至目标 Agent"; color: Theme.inkMuted; font.pixelSize: Theme.label }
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
}
