import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

Item {
    id: section
    property var controller: null
    property var snapshot: ({})
    property bool busyWrite: false
    property int loadedRevision: -1

    // QJsonArray reaches QML as a QVariantList sequence, not necessarily a JS Array.
    function list(value) {
        return value && typeof value.length === "number" ? Array.prototype.slice.call(value) : []
    }
    readonly property var connectors: list(snapshot && snapshot.connectors)
    readonly property int enabledCount: {
        var n = 0
        for (var i = 0; i < connectors.length; ++i) {
            if (connectors[i] && connectors[i].enabled) n++
        }
        return n
    }
    readonly property bool controlsEnabled: !busyWrite && loadedRevision >= 0 && controller !== null
        && controller.selectedBotId === botId && snapshot.connectors !== undefined

    implicitHeight: sectionCard.implicitHeight

    function kindTitle(kind) {
        switch (kind) {
        case "feishu": return "飞书 / Lark"
        case "wecom": return "企业微信"
        case "dingtalk": return "钉钉"
        case "email": return "邮箱"
        case "slack": return "Slack"
        case "webhook": return "Webhook"
        default: return kind || "渠道"
        }
    }

    function connectorIconSource(kind) {
        var svg = ""
        switch (kind) {
        case "feishu":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<path fill="#00D6B9" d="M4.2 3.4c-.5-.2-.9.3-.7.8l3.7 8.4 6.2-3.3L4.2 3.4z"/>'
                + '<path fill="#3370FF" d="M7.2 12.6L4 19.8c-.2.5.3 1 .8.8l14.9-6.6c.6-.3.6-1.1 0-1.4l-6.3-3.3-6.2 3.3z"/>'
                + '<path fill="#1456F0" d="M7.2 12.6l6.2-3.3 2.5 1.3-6.8 3.6-1.9-1.6z"/>'
                + '</svg>'
            break
        case "wecom":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<path fill="#2B7FF6" d="M10.2 3.5C5.9 3.5 2.5 6.4 2.5 10c0 2 1.1 3.8 2.8 5l-.8 2.7c-.1.4.3.7.7.5l3-1.4c.6.1 1.3.2 2 .2 4.3 0 7.7-2.9 7.7-6.5S14.5 3.5 10.2 3.5z"/>'
                + '<path fill="#19C37D" d="M16 9.8c-3.1 0-5.6 2.1-5.6 4.7 0 2.6 2.5 4.7 5.6 4.7.6 0 1.2-.1 1.7-.2l2.3 1.1c.3.1.6-.1.5-.4l-.6-2c1.1-.9 1.7-2 1.7-3.2 0-2.6-2.5-4.7-5.6-4.7z"/>'
                + '<circle cx="8.1" cy="9.6" r="1.15" fill="#FFFFFF"/>'
                + '<circle cx="12.2" cy="9.6" r="1.15" fill="#FFFFFF"/>'
                + '<circle cx="14.3" cy="14.5" r="0.95" fill="#FFFFFF"/>'
                + '<circle cx="17.7" cy="14.5" r="0.95" fill="#FFFFFF"/>'
                + '</svg>'
            break
        case "dingtalk":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<circle cx="12" cy="12" r="10.2" fill="#0089FF"/>'
                + '<path fill="#FFFFFF" d="M16.9 9.5c-.4-.1-3.3-.6-4.6-.8.3-.5.9-1.6 1.2-2.2.2-.5-.1-.9-.7-.8-1.5.4-4.7 1.8-6.4 2.6-.5.2-.6.8-.2 1.1.7.6 1.9 1.4 2.8 1.9l-2.3.5c-.5.1-.6.7-.2 1l2.7 1.6-1.4 2.7c-.2.4.2.9.7.6l4.6-2.5 1.8.4c.5.1.9-.3.7-.8l-.6-1.7 2.4-2.4c.4-.4.2-1-.5-1.2z"/>'
                + '</svg>'
            break
        case "email":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<rect x="2.5" y="4.8" width="19" height="14.4" rx="3.2" fill="#4F6DF5"/>'
                + '<path fill="#93B4FF" d="M3.6 6.2l7.6 5.9c.5.4 1.1.4 1.6 0l7.6-5.9c-.4-.8-1.2-1.4-2.2-1.4H5.8c-1 0-1.8.6-2.2 1.4z"/>'
                + '<path fill="none" stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M4.8 7.5l7.2 5.4 7.2-5.4"/>'
                + '</svg>'
            break
        case "slack":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<path fill="#E01E5A" d="M6.4 14.8a1.9 1.9 0 1 1-1.9-1.9h1.9v1.9zm1 0a1.9 1.9 0 1 1 3.8 0v4.7a1.9 1.9 0 1 1-3.8 0v-4.7z"/>'
                + '<path fill="#36C5F0" d="M9.3 6.4a1.9 1.9 0 1 1 1.9-1.9v1.9H9.3zm0 1a1.9 1.9 0 1 1 0 3.8H4.6a1.9 1.9 0 1 1 0-3.8h4.7z"/>'
                + '<path fill="#2EB67D" d="M17.6 9.3a1.9 1.9 0 1 1 1.9 1.9h-1.9V9.3zm-1 0a1.9 1.9 0 1 1-3.8 0V4.6a1.9 1.9 0 1 1 3.8 0v4.7z"/>'
                + '<path fill="#ECB22E" d="M14.7 17.6a1.9 1.9 0 1 1-1.9 1.9v-1.9h1.9zm0-1a1.9 1.9 0 1 1 0-3.8h4.7a1.9 1.9 0 1 1 0 3.8h-4.7z"/>'
                + '</svg>'
            break
        case "webhook":
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
                + '<circle cx="12" cy="6.2" r="2.7" fill="#8B5CF6"/>'
                + '<circle cx="6.5" cy="16.8" r="2.7" fill="#A78BFA"/>'
                + '<circle cx="17.5" cy="16.8" r="2.7" fill="#6366F1"/>'
                + '<path fill="none" stroke="#8B5CF6" stroke-width="2" stroke-linecap="round" d="M10.7 8.5L7.8 14.3M13.3 8.5l2.9 5.8M9.2 16.8h5.6"/>'
                + '</svg>'
            break
        default:
            return ""
        }
        return "data:image/svg+xml," + encodeURIComponent(svg)
    }

    function statusTitle(status) {
        switch (status) {
        case "connected": return "已连接"
        case "connecting": return "连接中"
        case "idle": return "待命"
        case "error": return "连接异常"
        default: return "已暂停"
        }
    }

    function statusColor(status) {
        switch (status) {
        case "connected": return Theme.success
        case "connecting": return Theme.warning
        case "idle": return Theme.accent
        case "error": return Theme.danger
        default: return Theme.inkFaint
        }
    }

    function safetyBadgeText(item) {
        if (!item) return ""
        if (item.kind === "email") {
            return (item.config && item.config.allowDirectSend === true) ? "允许直发" : "仅草稿"
        }
        var who = list(item.access && item.access.whoCanAsk)
        if (who.indexOf("*") >= 0) return "全员可问"
        if (who.length > 0) return "指定成员"
        return "仅限本人"
    }

    function isWarningBadge(item) {
        if (!item) return false
        if (item.kind === "email") return item.config && item.config.allowDirectSend === true
        var who = list(item.access && item.access.whoCanAsk)
        return who.indexOf("*") >= 0
    }

    function parseCsvList(text) {
        if (!text) return []
        var parts = String(text).split(/[,，\n]/)
        var out = []
        for (var i = 0; i < parts.length; ++i) {
            var s = parts[i].trim()
            if (s.length > 0 && out.indexOf(s) < 0) out.push(s)
        }
        return out
    }

    function formatCsvList(arr) {
        return list(arr).join(", ")
    }

    function hasSecretKey(item, key) {
        return item && list(item.configuredSecretKeys).indexOf(key) >= 0
    }

    function isDomesticEmailPreset(preset) {
        return preset === "qq" || preset === "163" || preset === "126"
            || preset === "tencent_exmail" || preset === "aliyun_qiye" || preset === "feishu_mail"
    }

    function openAddDialog(initialKind) {
        editorPopup.loadDraft(null, initialKind)
        editorPopup.open()
    }

    function openEditDialog(item) {
        editorPopup.loadDraft(item)
        editorPopup.open()
    }

    Connections {
        target: section.controller
        function onBotConnectorSaveFinished(error) {
            if (!editorPopup.saving) return
            editorPopup.saving = false
            if (error) editorPopup.validationError = error
            else editorPopup.close()
        }
        function onBotConnectorSecretGenerated() {
            if (section.controller && section.controller.lastGeneratedWebhookSecret && section.controller.lastGeneratedWebhookSecret.length > 0) {
                webhookSecretPopup.copied = false
                webhookSecretPopup.open()
            }
        }
    }

    readonly property string botId: snapshot.botId || "default"
    readonly property bool testing: controller && controller.botConnectorTestBusy
    property string testTarget: ""
    property string testedId: ""
    onBotIdChanged: {
        testTarget = ""
        testedId = ""
        if (editorPopup && editorPopup.visible) editorPopup.close()
    }

    component Caption: Label {
        font.pixelSize: Theme.label
        font.features: ({ "tnum": 1 })
        color: Theme.inkMuted
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
    }
    component Brand: Image {
        required property string kind
        Layout.preferredWidth: 24
        Layout.preferredHeight: 24
        sourceSize.width: Math.ceil(24 * Screen.devicePixelRatio)
        sourceSize.height: Math.ceil(24 * Screen.devicePixelRatio)
        source: section.connectorIconSource(kind)
        fillMode: Image.PreserveAspectFit
    }
    component IconAction: AbstractButton {
        id: action
        required property string glyph
        implicitWidth: 48; implicitHeight: 48
        Accessible.name: text
        hoverEnabled: true
        ToolTip.visible: hovered
        ToolTip.text: text
        ToolTip.delay: 300
        background: Surface {
            anchors.fill: parent; anchors.margins: -8; margin: 12
            cornerRadius: 20; inset: action.down; hovered: action.hovered
            focused: action.activeFocus; outerShadowEnabled: false
        }
        contentItem: Item {
            SymbolIcon {
                anchors.centerIn: parent; width: 20; height: 20
                name: action.glyph; color: action.enabled ? Theme.accent : Theme.inkFaint
            }
        }
    }
    // Inset only the face. The native button owns the full 48 px hit area and focus.
    component SmallButton: ActionButton {
        id: small
        compact: true; implicitHeight: 48; Layout.minimumWidth: 48; font.pixelSize: Theme.label
        background: Surface {
            anchors.fill: parent; anchors.margins: -12; anchors.topMargin: -8; anchors.bottomMargin: -8; margin: 12
            cornerRadius: small.pill ? 20 : Theme.radiusMd
            inset: small.down; focused: small.activeFocus; hovered: small.hovered; disabled: !small.enabled
        }
    }
    component ConnectorLatch: AgentLatch {
        id: latch
        implicitHeight: 48
        background: Surface {
            anchors.fill: parent; anchors.topMargin: 9; anchors.bottomMargin: 9
            margin: 3; cornerRadius: 15; inset: true; shadowScale: 0.4
            focused: latch.activeFocus; hovered: latch.hovered && latch.enabled; disabled: !latch.enabled
        }
    }
    component FlatPanel: Pane {
        readonly property int orbisSurfaceLevel: 1
        Layout.fillWidth: true
        Layout.minimumWidth: 0
        padding: 12
        background: Rectangle { radius: Theme.radiusMd; color: Theme.surfaceLift }
    }
    component Feedback: FlatPanel {
        id: feedback
        readonly property var result: section.controller ? section.controller.botConnectorTestResult : ({})
        readonly property bool hasResult: section.testTarget !== "" && (section.testing || result.ok !== undefined)
        visible: hasResult
        RowLayout {
            width: parent.width; spacing: 8
            StatusDot {
                color: message.color; syncing: section.testing
            }
            Flickable {
                Layout.fillWidth: true; Layout.minimumWidth: 0
                implicitHeight: Math.min(96, message.implicitHeight)
                contentHeight: message.implicitHeight; clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar {}
                Caption {
                    id: message
                    width: parent.width - 12
                    color: section.testing ? Theme.inkMuted : feedback.result.ok ? Theme.success : Theme.danger
                    text: {
                        const r = feedback.result
                        if (section.testing) return section.testTarget + "  测试中…"
                        return section.testTarget + "  " + (r.ok ? "测试通过" : "测试失败") + (r.latencyMs ? "  " + r.latencyMs + " ms" : "")
                            + (r.detail ? "\n" + r.detail : "")
                    }
                }
            }
            IconAction {
                glyph: "close"; text: "关闭"; visible: !section.testing
                onClicked: { section.testTarget = ""; section.controller.clearBotConnectorTestResult() }
            }
        }
    }

    Card {
        id: sectionCard
        width: parent.width
        ColumnLayout {
            width: parent.width
            spacing: 12
            RowLayout {
                Layout.fillWidth: true; spacing: 8
                Caption { text: "工作渠道"; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink }
                Caption { objectName: "connectorCount"; text: section.enabledCount + "/" + section.connectors.length }
                Item { Layout.fillWidth: true }
                IconAction {
                    objectName: "addConnector"; glyph: "add"; text: "添加渠道"
                    enabled: section.controlsEnabled
                    onClicked: section.openAddDialog("feishu")
                }
            }
            GridLayout {
                Layout.fillWidth: true
                visible: section.connectors.length === 0
                columns: width >= 720 ? 6 : width >= 360 ? 3 : 2
                uniformCellWidths: true; columnSpacing: 8; rowSpacing: 8
                Repeater {
                    model: editorPopup.kindOptions
                    AbstractButton {
                        id: quick
                        required property var modelData
                        objectName: "quickAddConnector_" + modelData.id
                        Layout.fillWidth: true; Layout.minimumWidth: 0
                        padding: 0
                        implicitHeight: 48
                        hoverEnabled: true
                        enabled: section.controlsEnabled
                        Accessible.name: "接入 " + modelData.label
                        onClicked: section.openAddDialog(modelData.id)
                        background: Surface { anchors.fill: parent; anchors.margins: -12; margin: 12; inset: quick.down; cornerRadius: Theme.radiusSm; focused: quick.activeFocus; hovered: quick.hovered }
                        contentItem: RowLayout {
                            spacing: 6
                            Item { Layout.fillWidth: true }
                            Brand { kind: quick.modelData.id }
                            Caption { text: quick.modelData.label; color: Theme.ink; maximumLineCount: 1; elide: Text.ElideRight }
                            Item { Layout.fillWidth: true }
                        }
                    }
                }
            }
            Repeater {
                model: section.connectors
                FlatPanel {
                    id: entry
                    required property var modelData
                    readonly property var cfg: modelData.config || ({})
                    readonly property string status: modelData.enabled ? modelData.status : "disabled"
                    readonly property bool narrow: width < 540
                    objectName: "connectorRow_" + modelData.id
                    ColumnLayout {
                        width: parent.width; spacing: 8
                        GridLayout {
                            Layout.fillWidth: true; columns: entry.narrow ? 1 : 2
                            columnSpacing: 12; rowSpacing: 8
                            RowLayout {
                                Layout.fillWidth: true; spacing: 12
                                Brand { kind: entry.modelData.kind }
                                ColumnLayout {
                                    Layout.fillWidth: true; Layout.minimumWidth: 0; spacing: 4
                                    Caption {
                                        objectName: "connectorName_" + entry.modelData.id
                                        Layout.fillWidth: true; Layout.minimumWidth: 0; maximumLineCount: 1; elide: Text.ElideRight
                                        text: entry.modelData.label; font.pixelSize: Theme.body; font.weight: Font.DemiBold; color: Theme.ink
                                    }
                                    Caption {
                                        objectName: "connectorAccount_" + entry.modelData.id
                                        Layout.fillWidth: true; Layout.minimumWidth: 0; maximumLineCount: 1; elide: Text.ElideMiddle
                                        text: entry.cfg.address || entry.cfg.appId || entry.cfg.botId || entry.cfg.clientId
                                            || entry.cfg.botUserId || entry.cfg.hookTokenId || section.kindTitle(entry.modelData.kind)
                                        ToolTip.visible: accountHover.hovered; ToolTip.text: text
                                        HoverHandler { id: accountHover }
                                    }
                                }
                            }
                            RowLayout {
                                Layout.fillWidth: entry.narrow; spacing: 12
                                ColumnLayout {
                                    spacing: 4
                                    RowLayout {
                                        spacing: 4
                                        StatusDot {
                                            color: section.statusColor(entry.status)
                                            syncing: entry.status === "connecting"
                                            idle: entry.status === "idle" || entry.status === "disabled"
                                        }
                                        Caption { text: section.statusTitle(entry.status); color: section.statusColor(entry.status) }
                                    }
                                    Caption {
                                        text: section.safetyBadgeText(entry.modelData)
                                        color: section.isWarningBadge(entry.modelData) ? Theme.warning : Theme.inkMuted
                                    }
                                }
                                Item { visible: entry.narrow; Layout.fillWidth: true }
                                ConnectorLatch {
                                    objectName: "toggleConnector_" + entry.modelData.id
                                    powered: entry.modelData.enabled; enabled: section.controlsEnabled
                                    Accessible.name: entry.modelData.label
                                    onClicked: section.controller.upsertBotConnector({connectorId: entry.modelData.id,
                                        config: entry.cfg, access: entry.modelData.access, enabled: !powered})
                                }
                                SmallButton {
                                    objectName: "testConnector_" + entry.modelData.id
                                    text: "测试"; enabled: section.controlsEnabled && !section.testing
                                    onClicked: {
                                        section.testedId = entry.modelData.id
                                        section.testTarget = entry.modelData.label
                                        section.controller.testBotConnector({connectorId: entry.modelData.id})
                                    }
                                }
                                IconAction {
                                    objectName: "editConnector_" + entry.modelData.id
                                    glyph: "edit"; text: "编辑"; enabled: section.controlsEnabled
                                    onClicked: section.openEditDialog(entry.modelData)
                                }
                            }
                        }
                        Caption {
                            visible: entry.status === "error" && text !== ""; Layout.fillWidth: true
                            text: entry.modelData.statusMessage || ""; color: Theme.danger
                        }
                    }
                }
            }
            Feedback {
                objectName: "connectorListFeedback"
                visible: !editorPopup.visible && hasResult && section.connectors.some(c => c.id === section.testedId)
            }
        }
    }

    component Field: ColumnLayout {
        id: field
        required property string title
        required property string key
        property string secret: ""
        Layout.fillWidth: true; spacing: 4
        Caption { text: field.title }
        TextField {
            id: input
            objectName: "connectorField_" + field.key
            Layout.fillWidth: true; Layout.minimumWidth: 0; implicitHeight: 56
            leftPadding: 16; rightPadding: 16; selectByMouse: true
            color: Theme.ink; font.pixelSize: Theme.body; font.features: ({ "tnum": 1 })
            Accessible.name: field.title
            echoMode: field.secret ? TextInput.Password : TextInput.Normal
            placeholderText: field.secret && section.hasSecretKey(editorPopup.editingItem, field.secret) ? "已保存，留空不变" : ""
            placeholderTextColor: Theme.inkMuted
            text: editorPopup[field.key] || ""
            onTextEdited: editorPopup[field.key] = text
            background: Surface { anchors.fill: parent; anchors.margins: -12; margin: 12; inset: true; focused: input.activeFocus; cornerRadius: Theme.radiusMd }
        }
    }
    component Choice: GridLayout {
        id: choice
        required property var options
        required property string key
        columns: Math.min(options.length, 3); uniformCellWidths: true
        Layout.fillWidth: true; columnSpacing: 8; rowSpacing: 8
        Repeater {
            model: choice.options
            AbstractButton {
                id: option
                required property var modelData
                readonly property bool selected: editorPopup[choice.key] === modelData.id
                objectName: "connectorChoice_" + choice.key + "_" + modelData.id
                Layout.fillWidth: true; Layout.minimumWidth: 48; implicitHeight: 48
                text: modelData.label; Accessible.checked: selected; Accessible.checkable: true
                onClicked: {
                    editorPopup[choice.key] = modelData.id
                    editorPopup.validationError = ""
                    section.testTarget = ""
                    if (choice.key === "emailPreset" && modelData.id === "custom") editorPopup.showAdvanced = true
                }
                background: Surface { anchors.fill: parent; anchors.margins: -12; anchors.topMargin: -8; anchors.bottomMargin: -8; margin: 12; inset: option.selected || option.down; cornerRadius: Theme.radiusSm; focused: option.activeFocus }
                contentItem: Caption {
                    text: option.text; horizontalAlignment: Text.AlignHCenter; verticalAlignment: Text.AlignVCenter
                    color: option.selected ? Theme.accent : Theme.ink; font.weight: option.selected ? Font.DemiBold : Font.Normal
                }
            }
        }
    }
    component Setting: ColumnLayout {
        id: setting
        required property string title
        property string key: ""
        property string hint: ""
        property bool expanded: false
        Layout.fillWidth: true; spacing: 4
        RowLayout {
            spacing: 8; Layout.fillWidth: true
            Caption { text: setting.title; color: Theme.ink; Layout.fillWidth: true }
            IconAction { visible: !!setting.hint; glyph: "info"; text: "说明"; onClicked: setting.expanded = !setting.expanded }
            ConnectorLatch {
                objectName: "connectorSetting_" + setting.key
                visible: !!setting.key; powered: !!editorPopup[setting.key]; Accessible.name: setting.title
                onClicked: editorPopup[setting.key] = !powered
            }
        }
        Caption { visible: setting.expanded && !!setting.hint; text: setting.hint; Layout.fillWidth: true }
        Connections { target: editorPopup; function onClosed() { setting.expanded = false } }
    }
    Popup {
        id: editorPopup
        objectName: "botConnectorEditorPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 32, 560) : 560
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.36) }

        readonly property bool oauth: kind === "email" && editingItem?.config?.authMethod === "xoauth2"
        property bool saving: false
        property int draftRevision: -1
        property bool isEditing: false
        property string connectorId: ""
        property string kind: "feishu"
        property var editingItem: null
        property bool showAdvanced: false
        property bool showAccessPolicy: false
        property bool confirmDelete: false
        property string validationError: ""

        property string labelText: ""
        property bool enabledVal: true

        property string feishuDomain: "feishu"
        property string feishuAppId: ""
        property string feishuAppSecret: ""
        property bool feishuMention: true

        property string wecomBotId: ""
        property string wecomBotSecret: ""
        property string wecomWsUrl: ""
        property string wecomWelcomeText: ""
        property bool wecomMention: true

        property string dingtalkClientId: ""
        property string dingtalkClientSecret: ""
        property string dingtalkRobotCode: ""
        property bool dingtalkMention: true

        property string emailPreset: "qq"
        property string emailAddress: ""
        property string emailPassword: ""
        property string emailUsername: ""
        property string emailImapHost: ""
        property string emailImapPort: ""
        property string emailSmtpHost: ""
        property string emailSmtpPort: ""
        property string emailMailbox: ""
        property string emailDraftsMailbox: ""
        property string emailPollMinutes: ""
        property bool emailTriggerUnread: false
        property bool emailAllowDirectSend: false
        property string emailAllowedSenders: ""

        property string slackAppToken: ""
        property string slackBotToken: ""
        property bool slackMention: true

        property string webhookTokenId: ""
        property bool webhookRequireSig: true
        property string webhookSigHeader: "X-Orbis-Signature-256"
        property string webhookSummaryHint: ""
        property bool rotateSecretFlag: false

        property string accessOwnerIds: ""
        property string accessWhoCanAsk: ""
        property string accessAllowedChats: ""
        property string accessDecisionMode: "manual"

        readonly property var kindOptions: [
            { id: "feishu", label: "飞书 / Lark" },
            { id: "wecom", label: "企业微信" },
            { id: "dingtalk", label: "钉钉" },
            { id: "email", label: "邮箱" },
            { id: "slack", label: "Slack" },
            { id: "webhook", label: "Webhook" }
        ]

        readonly property var emailPresets: [
            { id: "qq", label: "QQ 邮箱" },
            { id: "163", label: "163 邮箱" },
            { id: "126", label: "126 邮箱" },
            { id: "tencent_exmail", label: "腾讯企业邮" },
            { id: "aliyun_qiye", label: "阿里企业邮" },
            { id: "feishu_mail", label: "飞书邮箱" },
            { id: "gmail", label: "Gmail" },
            { id: "outlook", label: "Outlook" },
            { id: "custom", label: "自定义 IMAP/SMTP" }
        ]

        function loadDraft(item, initialKind) {
            draftRevision = section.loadedRevision
            validationError = ""
            showAdvanced = false
            showAccessPolicy = false
            confirmDelete = false
            rotateSecretFlag = false
            section.testTarget = ""
            editorFlick.contentY = 0

            feishuAppSecret = ""; wecomBotSecret = ""; dingtalkClientSecret = ""
            emailPassword = ""; slackAppToken = ""; slackBotToken = ""

            if (!item) {
                isEditing = false
                editingItem = null
                connectorId = ""
                kind = initialKind || "feishu"
                labelText = ""
                enabledVal = true
                feishuDomain = "feishu"; feishuAppId = ""; feishuMention = true
                wecomBotId = ""; wecomWsUrl = ""; wecomWelcomeText = ""; wecomMention = true
                dingtalkClientId = ""; dingtalkRobotCode = ""; dingtalkMention = true
                emailPreset = "qq"; emailAddress = ""; emailUsername = ""
                emailImapHost = ""; emailImapPort = ""; emailSmtpHost = ""; emailSmtpPort = ""
                emailMailbox = ""; emailDraftsMailbox = ""; emailPollMinutes = ""
                emailTriggerUnread = false; emailAllowDirectSend = false; emailAllowedSenders = ""
                slackMention = true
                webhookTokenId = ""; webhookRequireSig = true
                webhookSigHeader = "X-Orbis-Signature-256"; webhookSummaryHint = ""
                accessOwnerIds = ""; accessWhoCanAsk = ""; accessAllowedChats = ""; accessDecisionMode = "manual"
                return
            }

            isEditing = true
            editingItem = item
            connectorId = item.id || ""
            kind = item.kind || "feishu"
            labelText = item.label || ""
            enabledVal = item.enabled !== false

            var cfg = item.config || ({})
            if (kind === "feishu") {
                feishuDomain = cfg.domain || "feishu"
                feishuAppId = cfg.appId || ""
                feishuMention = cfg.requireGroupMention !== false
            } else if (kind === "wecom") {
                wecomBotId = cfg.botId || ""
                wecomWsUrl = cfg.wsUrl || ""
                wecomWelcomeText = cfg.welcomeText || ""
                wecomMention = cfg.requireGroupMention !== false
            } else if (kind === "dingtalk") {
                dingtalkClientId = cfg.clientId || ""
                dingtalkRobotCode = cfg.robotCode || ""
                dingtalkMention = cfg.requireGroupMention !== false
            } else if (kind === "email") {
                emailPreset = cfg.preset || "qq"
                emailAddress = cfg.address || ""
                emailUsername = cfg.username || ""
                emailImapHost = cfg.imapHost || ""
                emailImapPort = cfg.imapPort ? String(cfg.imapPort) : ""
                emailSmtpHost = cfg.smtpHost || ""
                emailSmtpPort = cfg.smtpPort ? String(cfg.smtpPort) : ""
                emailMailbox = cfg.mailbox || ""
                emailDraftsMailbox = cfg.draftsMailbox || ""
                emailPollMinutes = cfg.pollIntervalMinutes ? String(cfg.pollIntervalMinutes) : ""
                emailTriggerUnread = cfg.triggerOnUnread === true
                emailAllowDirectSend = cfg.allowDirectSend === true
                emailAllowedSenders = section.formatCsvList(cfg.allowedSenders)
                if (emailPreset === "custom") showAdvanced = true
            } else if (kind === "slack") {
                slackMention = cfg.requireChannelMention !== false
            } else if (kind === "webhook") {
                webhookTokenId = cfg.hookTokenId || ""
                webhookRequireSig = cfg.requireSignature !== false
                webhookSigHeader = cfg.signatureHeader || "X-Orbis-Signature-256"
                webhookSummaryHint = cfg.eventSummaryHint || ""
            }

            var acc = item.access || ({})
            accessOwnerIds = section.formatCsvList(acc.ownerIds)
            accessWhoCanAsk = section.formatCsvList(acc.whoCanAsk)
            accessAllowedChats = section.formatCsvList(acc.allowedChatIds)
            accessDecisionMode = acc.nonOwnerDecisionMode || "manual"
        }

        function buildPayload(forTest) {
            validationError = ""
            var cfg = { kind: kind }
            // Preserve public options not surfaced by the editor, e.g. TLS and OAuth settings.
            if (editingItem) {
                for (const key of ["apiBaseUrl", "botOpenId", "botUserId", "replayWindowSeconds", "displayName",
                                    "imapTls", "smtpTls", "authMethod", "useIdle"]) {
                    if (editingItem.config[key] !== undefined) cfg[key] = editingItem.config[key]
                }
            }
            var secrets = {}

            if (kind === "feishu") {
                if (!feishuAppId.trim()) { validationError = "请填写 App ID"; return null }
                cfg.domain = feishuDomain
                cfg.appId = feishuAppId.trim()
                cfg.requireGroupMention = feishuMention
                if (feishuAppSecret.trim()) secrets.appSecret = feishuAppSecret.trim()
                else if (!isEditing) { validationError = "请填写 App Secret"; return null }
            } else if (kind === "wecom") {
                if (!wecomBotId.trim()) { validationError = "请填写 Bot ID"; return null }
                cfg.botId = wecomBotId.trim()
                cfg.requireGroupMention = wecomMention
                if (wecomWsUrl.trim()) cfg.wsUrl = wecomWsUrl.trim()
                if (wecomWelcomeText.trim()) cfg.welcomeText = wecomWelcomeText.trim()
                if (wecomBotSecret.trim()) secrets.botSecret = wecomBotSecret.trim()
                else if (!isEditing) { validationError = "请填写 Bot Secret"; return null }
            } else if (kind === "dingtalk") {
                if (!dingtalkClientId.trim()) { validationError = "请填写 Client ID (AppKey)"; return null }
                cfg.clientId = dingtalkClientId.trim()
                cfg.requireGroupMention = dingtalkMention
                if (dingtalkRobotCode.trim()) cfg.robotCode = dingtalkRobotCode.trim()
                if (dingtalkClientSecret.trim()) secrets.clientSecret = dingtalkClientSecret.trim()
                else if (!isEditing) { validationError = "请填写 Client Secret"; return null }
            } else if (kind === "email") {
                if (emailAddress.trim().length > 256 || !/^[^@\s]+@[^@\s]+$/.test(emailAddress.trim())) { validationError = "请填写有效的邮箱地址"; return null }
                cfg.preset = emailPreset
                cfg.address = emailAddress.trim()
                cfg.triggerOnUnread = emailTriggerUnread
                cfg.allowDirectSend = emailAllowDirectSend
                if (emailUsername.trim()) cfg.username = emailUsername.trim()
                if (emailImapHost.trim()) cfg.imapHost = emailImapHost.trim()
                if (parseInt(emailImapPort, 10) > 0) cfg.imapPort = parseInt(emailImapPort, 10)
                if (emailSmtpHost.trim()) cfg.smtpHost = emailSmtpHost.trim()
                if (parseInt(emailSmtpPort, 10) > 0) cfg.smtpPort = parseInt(emailSmtpPort, 10)
                if (emailMailbox.trim()) cfg.mailbox = emailMailbox.trim()
                if (emailDraftsMailbox.trim()) cfg.draftsMailbox = emailDraftsMailbox.trim()
                if (parseInt(emailPollMinutes, 10) > 0) cfg.pollIntervalMinutes = parseInt(emailPollMinutes, 10)
                var senders = section.parseCsvList(emailAllowedSenders)
                if (senders.length > 0) cfg.allowedSenders = senders
                if (emailPassword.trim()) secrets[oauth ? "oauthAccessToken" : "password"] = emailPassword.trim()
                else if (!isEditing) { validationError = "请填写授权码或密码"; return null }
            } else if (kind === "slack") {
                cfg.requireChannelMention = slackMention
                if (slackAppToken.trim()) secrets.appToken = slackAppToken.trim()
                if (slackBotToken.trim()) secrets.botToken = slackBotToken.trim()
                if (!isEditing && (!secrets.appToken || !secrets.botToken)) {
                    validationError = "请填写 App Token (xapp-) 和 Bot Token (xoxb-)"
                    return null
                }
            } else if (kind === "webhook") {
                cfg.requireSignature = webhookRequireSig
                if (webhookTokenId.trim()) cfg.hookTokenId = webhookTokenId.trim()
                if (webhookSigHeader.trim()) cfg.signatureHeader = webhookSigHeader.trim()
                if (webhookSummaryHint.trim()) cfg.eventSummaryHint = webhookSummaryHint.trim()
            }

            if (kind === "email" && [[emailImapPort, 65535], [emailSmtpPort, 65535], [emailPollMinutes, 1440]].some(
                    pair => pair[0] && (!/^\d+$/.test(pair[0]) || Number(pair[0]) < 1 || Number(pair[0]) > pair[1]))) {
                validationError = "请检查端口与轮询间隔"; return null
            }
            var access = { nonOwnerDecisionMode: accessDecisionMode }
            var owners = section.parseCsvList(accessOwnerIds)
            var askers = section.parseCsvList(accessWhoCanAsk)
            var chats = section.parseCsvList(accessAllowedChats)
            if (labelText.trim().length > 128) { validationError = "渠道名称最多 128 个字符"; return null }
            if (owners.length > 32 || askers.length > 256 || chats.length > 128 ||
                    owners.concat(askers, chats).some(id => id.length > 160)) {
                validationError = "权限列表超限，请检查数量与 ID 长度"; return null
            }
            if (cfg.allowedSenders && (cfg.allowedSenders.length > 128 || cfg.allowedSenders.some(id => id.length > 256))) {
                validationError = "发件人白名单超限"; return null
            }
            const limits = { appId: 128, botId: 128, clientId: 128, botOpenId: 128, robotCode: 128,
                hookTokenId: 128, signatureHeader: 128, displayName: 128, mailbox: 128, draftsMailbox: 128,
                username: 256, imapHost: 256, smtpHost: 256, botUserId: 64, apiBaseUrl: 512,
                wsUrl: 512, eventSummaryHint: 512, welcomeText: 1024 }
            if (Object.keys(limits).some(key => cfg[key] && cfg[key].length > limits[key]) ||
                    (cfg.replayWindowSeconds !== undefined && (!Number.isInteger(cfg.replayWindowSeconds) ||
                    cfg.replayWindowSeconds < 10 || cfg.replayWindowSeconds > 86400))) {
                validationError = "渠道配置超出限制"; return null
            }
            if (Object.keys(secrets).some(key => secrets[key].length > (key === "oauthAccessToken" ? 4096 : 512))) {
                validationError = "凭证过长"; return null
            }
            if (forTest) {
                var testPayload = { config: cfg }
                if (isEditing && connectorId) testPayload.connectorId = connectorId
                if (Object.keys(secrets).length > 0) testPayload.secrets = secrets
                return testPayload
            }

            if (owners.length > 0) access.ownerIds = owners
            if (askers.length > 0) access.whoCanAsk = askers
            if (chats.length > 0) access.allowedChatIds = chats

            var payload = {
                expectedRevision: draftRevision,
                enabled: enabledVal,
                config: cfg,
                access: access
            }
            if (isEditing && connectorId) payload.connectorId = connectorId
            if (labelText.trim()) payload.label = labelText.trim()
            if (Object.keys(secrets).length > 0) payload.secrets = secrets
            if (isEditing && kind === "webhook" && rotateSecretFlag) payload.rotateSigningSecret = true
            return payload
        }

        onClosed: {
            saving = false
            feishuAppSecret = ""; wecomBotSecret = ""; dingtalkClientSecret = ""
            emailPassword = ""; slackAppToken = ""; slackBotToken = ""
            section.testTarget = ""
        }
        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true; outlined: false
        }
        contentItem: ColumnLayout {
            enabled: !editorPopup.saving
            readonly property int orbisSurfaceLevel: 0
            spacing: 12
            RowLayout {
                spacing: 8
                Brand { kind: editorPopup.kind }
                Caption {
                    Layout.fillWidth: true
                    text: editorPopup.isEditing ? "编辑渠道" : "添加渠道"
                    font.pixelSize: Theme.title; font.weight: Font.DemiBold; color: Theme.ink
                }
                Caption { text: "启用" }
                ConnectorLatch { objectName: "connectorEnabled"; powered: editorPopup.enabledVal; Accessible.name: "启用"; onClicked: editorPopup.enabledVal = !powered }
            }
            Flickable {
                id: editorFlick
                Layout.bottomMargin: 8
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(contentHeight, Math.max(160, editorPopup.parent.height - 352))
                contentWidth: width; contentHeight: editorCol.implicitHeight + 12
                clip: true; boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar {}
                ColumnLayout {
                    id: editorCol
                    width: editorFlick.width - 12; spacing: 12
                    Choice { visible: !editorPopup.isEditing; key: "kind"; options: editorPopup.kindOptions }
                    Field { title: "显示名称（可选）"; key: "labelText" }
                    ColumnLayout {
                        visible: editorPopup.kind === "feishu"; spacing: 12; Layout.fillWidth: true
                        Choice { key: "feishuDomain"; options: [{id: "feishu", label: "飞书"}, {id: "lark", label: "Lark"}] }
                        Field { title: "App ID"; key: "feishuAppId" }
                        Field { title: "App Secret"; key: "feishuAppSecret"; secret: "appSecret" }
                        Setting { title: "群聊仅 @Bot 触发"; key: "feishuMention" }
                    }
                    ColumnLayout {
                        visible: editorPopup.kind === "wecom"; spacing: 12; Layout.fillWidth: true
                        Setting { title: "企微智能机器人"; hint: "使用官方微信插件可在个人微信中互通。" }
                        Field { title: "Bot ID"; key: "wecomBotId" }
                        Field { title: "Bot Secret"; key: "wecomBotSecret"; secret: "botSecret" }
                        Setting { title: "群聊仅 @Bot 触发"; key: "wecomMention" }
                    }
                    ColumnLayout {
                        visible: editorPopup.kind === "dingtalk"; spacing: 12; Layout.fillWidth: true
                        Field { title: "Client ID (AppKey)"; key: "dingtalkClientId" }
                        Field { title: "Client Secret"; key: "dingtalkClientSecret"; secret: "clientSecret" }
                        Field { title: "Robot Code"; key: "dingtalkRobotCode" }
                        Setting { title: "群聊仅 @Bot 触发"; key: "dingtalkMention" }
                    }
                    ColumnLayout {
                        visible: editorPopup.kind === "email"; spacing: 12; Layout.fillWidth: true
                        Choice { key: "emailPreset"; options: editorPopup.emailPresets }
                        Field { title: "邮箱地址"; key: "emailAddress" }
                        Setting { visible: !editorPopup.oauth && section.isDomesticEmailPreset(editorPopup.emailPreset); title: "如何获取授权码"; hint: "在邮箱网页端开启 IMAP/SMTP 并生成授权码，不要使用登录密码。" }
                        Field {
                            title: editorPopup.oauth ? "OAuth 访问令牌" : "授权码或应用专用密码"
                            key: "emailPassword"; secret: editorPopup.oauth ? "oauthAccessToken" : "password"
                        }
                        Setting { title: "未读邮件触发"; key: "emailTriggerUnread" }
                        Setting { title: "允许直发"; key: "emailAllowDirectSend"; hint: "开启后 Bot 可直接发信，关闭时只创建草稿。" }
                    }
                    ColumnLayout {
                        visible: editorPopup.kind === "slack"; spacing: 12; Layout.fillWidth: true
                        Field { title: "App Token (xapp-)"; key: "slackAppToken"; secret: "appToken" }
                        Field { title: "Bot Token (xoxb-)"; key: "slackBotToken"; secret: "botToken" }
                        Setting { title: "频道仅 @Bot 触发"; key: "slackMention" }
                    }
                    ColumnLayout {
                        visible: editorPopup.kind === "webhook"; spacing: 12; Layout.fillWidth: true
                        Field { title: "Hook Token ID"; key: "webhookTokenId" }
                        Field { title: "签名请求头"; key: "webhookSigHeader" }
                        Field { title: "事件摘要提示"; key: "webhookSummaryHint" }
                        Setting { title: "要求签名"; key: "webhookRequireSig" }
                        Setting { visible: editorPopup.isEditing; title: "轮换签名密钥"; key: "rotateSecretFlag"; hint: "保存后旧密钥失效。" }
                    }
                    SmallButton {
                        visible: editorPopup.kind === "email" || editorPopup.kind === "wecom"
                        text: "高级参数"; symbol: editorPopup.showAdvanced ? "keyboard_arrow_down" : "chevron_right"
                        onClicked: editorPopup.showAdvanced = !editorPopup.showAdvanced
                    }
                    ColumnLayout {
                        visible: editorPopup.showAdvanced && editorPopup.kind === "email"; spacing: 12; Layout.fillWidth: true
                        RowLayout {
                            spacing: 8
                            Field { title: "IMAP 主机"; key: "emailImapHost" }
                            Field { title: "端口"; key: "emailImapPort"; Layout.maximumWidth: 100 }
                        }
                        RowLayout {
                            spacing: 8
                            Field { title: "SMTP 主机"; key: "emailSmtpHost" }
                            Field { title: "端口"; key: "emailSmtpPort"; Layout.maximumWidth: 100 }
                        }
                        Field { title: "登录用户名"; key: "emailUsername" }
                        Field { title: "轮询间隔（分钟）"; key: "emailPollMinutes" }
                        Field { title: "收件箱"; key: "emailMailbox" }
                        Field { title: "草稿箱"; key: "emailDraftsMailbox" }
                        Field { title: "允许触发的发件人（逗号分隔）"; key: "emailAllowedSenders" }
                    }
                    ColumnLayout {
                        visible: editorPopup.showAdvanced && editorPopup.kind === "wecom"; spacing: 12; Layout.fillWidth: true
                        Field { title: "WebSocket 地址"; key: "wecomWsUrl" }
                        Field { title: "进群欢迎语"; key: "wecomWelcomeText" }
                    }
                    SmallButton {
                        text: "访问权限"; symbol: editorPopup.showAccessPolicy ? "keyboard_arrow_down" : "chevron_right"
                        onClicked: editorPopup.showAccessPolicy = !editorPopup.showAccessPolicy
                    }
                    ColumnLayout {
                        visible: editorPopup.showAccessPolicy; spacing: 12; Layout.fillWidth: true
                        Field { title: "主人 ID"; key: "accessOwnerIds" }
                        Field { title: "允许提问的成员 ID"; key: "accessWhoCanAsk" }
                        Field { title: "群聊或频道 ID"; key: "accessAllowedChats" }
                        Setting { title: "非主人审批策略"; hint: "多个 ID 用逗号分隔。成员留空仅限主人，填 * 允许全员提问。" }
                        Choice { key: "accessDecisionMode"; options: [{id: "manual", label: "手动"}, {id: "smart", label: "智能"}] }
                    }
                }
            }
            Caption { visible: !!text; Layout.fillWidth: true; text: editorPopup.validationError; color: Theme.danger }
            Feedback { visible: editorPopup.visible && hasResult }
            RowLayout {
                visible: !editorPopup.confirmDelete; spacing: 8
                SmallButton {
                    objectName: "testConnectorDraft"
                    text: section.testing ? "测试中…" : "测试连接"; enabled: section.controlsEnabled && !section.testing
                    onClicked: {
                        const p = editorPopup.buildPayload(true)
                        if (p) {
                            section.testTarget = editorPopup.labelText || section.kindTitle(editorPopup.kind)
                            section.controller.testBotConnector(p)
                        }
                    }
                }
                SmallButton {
                    objectName: "deleteConnector"; visible: editorPopup.isEditing; text: "删除"; danger: true
                    onClicked: editorPopup.confirmDelete = true
                }
                Item { Layout.fillWidth: true }
                SmallButton { text: "取消"; onClicked: editorPopup.close() }
                SmallButton {
                    objectName: "saveConnector"; text: "保存"; primary: true; enabled: section.controlsEnabled
                    onClicked: {
                        const p = editorPopup.buildPayload(false)
                        if (p) { editorPopup.saving = true; section.controller.upsertBotConnector(p) }
                    }
                }
            }
            FlatPanel {
                visible: editorPopup.confirmDelete
                RowLayout {
                    width: parent.width; spacing: 8
                    Caption { text: "删除“" + (editorPopup.editingItem?.label || "") + "”？"; Layout.fillWidth: true; maximumLineCount: 2; elide: Text.ElideRight }
                    SmallButton { text: "取消"; onClicked: editorPopup.confirmDelete = false }
                    SmallButton {
                        objectName: "confirmDeleteConnector"; text: "确认删除"; danger: true; enabled: section.controlsEnabled
                        onClicked: { section.controller.removeBotConnector(editorPopup.connectorId); editorPopup.close() }
                    }
                }
            }
        }
    }
    Popup {
        id: webhookSecretPopup
        objectName: "botWebhookSecretPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 80, 460) : 460
        padding: 24
        modal: true
        closePolicy: Popup.CloseOnEscape
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.42) }

        property bool copied: false

        onClosed: {
            if (section.controller) section.controller.clearGeneratedWebhookSecret()
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true; outlined: false
        }

        contentItem: ColumnLayout {
            readonly property int orbisSurfaceLevel: 0
            spacing: 12

            Label {
                text: "Webhook 签名密钥（仅展示一次）"
                color: Theme.ink
                font.pixelSize: Theme.title
                font.weight: Font.DemiBold
            }

            Label {
                Layout.fillWidth: true
                wrapMode: Text.WordWrap
                text: "关闭后无法再次查看。"
                color: Theme.warning
                font.pixelSize: Theme.caption
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: secretText.implicitHeight + 24
                radius: Theme.radiusSm
                color: Theme.surfaceLift

                TextEdit {
                    id: secretText
                    anchors.fill: parent
                    anchors.margins: 12
                    readOnly: true
                    selectByMouse: true
                    wrapMode: TextEdit.WrapAnywhere
                    text: section.controller ? section.controller.lastGeneratedWebhookSecret : ""
                    color: Theme.ink
                    font.family: Theme.monoFont
                    font.pixelSize: Theme.label
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 8

                SmallButton {
                    objectName: "copyConnectorSecret"
                    text: webhookSecretPopup.copied ? "已复制" : "复制密钥"
                    primary: true
                    pill: true
                    onClicked: {
                        if (section.controller) {
                            section.controller.copyText(section.controller.lastGeneratedWebhookSecret)
                            webhookSecretPopup.copied = true
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                SmallButton {
                    objectName: "closeConnectorSecret"
                    text: "我已保存，关闭"
                    pill: true
                    onClicked: webhookSecretPopup.close()
                }
            }
        }
    }
}
