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

    readonly property var connectors: (snapshot && Array.isArray(snapshot.connectors)) ? snapshot.connectors : []
    readonly property int enabledCount: {
        var n = 0
        for (var i = 0; i < connectors.length; ++i) {
            if (connectors[i] && connectors[i].enabled) n++
        }
        return n
    }
    readonly property bool controlsEnabled: !busyWrite && loadedRevision >= 0 && controller !== null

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

    function connectorAccent(kind) {
        switch (kind) {
        case "feishu": return "#3370FF"
        case "wecom": return "#2B7FF6"
        case "dingtalk": return "#0089FF"
        case "email": return "#4F6DF5"
        case "slack": return "#E01E5A"
        case "webhook": return "#8B5CF6"
        default: return Theme.accent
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
        var who = (item.access && Array.isArray(item.access.whoCanAsk)) ? item.access.whoCanAsk : []
        if (who.indexOf("*") >= 0) return "全员可问"
        if (who.length > 0) return "指定成员"
        return "仅限本人"
    }

    function isWarningBadge(item) {
        if (!item) return false
        if (item.kind === "email") return item.config && item.config.allowDirectSend === true
        var who = (item.access && Array.isArray(item.access.whoCanAsk)) ? item.access.whoCanAsk : []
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
        return Array.isArray(arr) ? arr.join(", ") : ""
    }

    function hasSecretKey(item, key) {
        return item && Array.isArray(item.configuredSecretKeys) && item.configuredSecretKeys.indexOf(key) >= 0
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
        function onBotConnectorSecretGenerated() {
            if (section.controller && section.controller.lastGeneratedWebhookSecret && section.controller.lastGeneratedWebhookSecret.length > 0) {
                webhookSecretPopup.copied = false
                webhookSecretPopup.open()
            }
        }
    }

    Card {
        id: sectionCard
        anchors.left: parent.left
        anchors.right: parent.right
        topPadding: 12
        bottomPadding: 12
        leftPadding: 16
        rightPadding: 14

        ColumnLayout {
            id: sectionCol
            anchors.left: parent.left
            anchors.right: parent.right
            spacing: 10

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                Label {
                    text: "工作渠道"
                    color: Theme.ink
                    font.pixelSize: Theme.label
                    font.weight: Font.DemiBold
                }

                Rectangle {
                    visible: section.connectors.length > 0
                    radius: 9
                    color: Theme.accentSoft
                    implicitHeight: 18
                    implicitWidth: countBadgeLbl.implicitWidth + 12

                    Label {
                        id: countBadgeLbl
                        anchors.centerIn: parent
                        text: section.enabledCount + "/" + section.connectors.length
                        color: Theme.accent
                        font.pixelSize: 11
                        font.weight: Font.DemiBold
                        font.features: ({ "tnum": 1 })
                    }
                }

                // Compact icon dock when no connector is added yet
                Row {
                    visible: section.connectors.length === 0
                    spacing: 6

                    Repeater {
                        model: editorPopup.kindOptions

                        AbstractButton {
                            id: quickIconBtn
                            required property var modelData
                            objectName: "quickAddConnector_" + modelData.id
                            implicitWidth: 30
                            implicitHeight: 30
                            padding: 0
                            hoverEnabled: true
                            enabled: section.controlsEnabled
                            Accessible.role: Accessible.Button
                            Accessible.name: "接入 " + modelData.label
                            ToolTip.visible: hovered
                            ToolTip.delay: 250
                            ToolTip.text: "接入 " + modelData.label
                            HoverHandler { cursorShape: quickIconBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: section.openAddDialog(modelData.id)
                            background: Rectangle {
                                radius: 9
                                color: quickIconBtn.down
                                    ? Qt.alpha(section.connectorAccent(quickIconBtn.modelData.id), Theme.dark ? 0.26 : 0.16)
                                    : (quickIconBtn.hovered
                                        ? Qt.alpha(section.connectorAccent(quickIconBtn.modelData.id), Theme.dark ? 0.20 : 0.11)
                                        : Theme.surfaceLift)
                                border.width: 1
                                border.color: quickIconBtn.hovered
                                    ? Qt.alpha(section.connectorAccent(quickIconBtn.modelData.id), 0.42)
                                    : Theme.hairline
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                            }
                            contentItem: Item {
                                Image {
                                    anchors.centerIn: parent
                                    width: 17
                                    height: 17
                                    sourceSize.width: Math.max(1, Math.ceil(17 * Screen.devicePixelRatio))
                                    sourceSize.height: Math.max(1, Math.ceil(17 * Screen.devicePixelRatio))
                                    fillMode: Image.PreserveAspectFit
                                    smooth: true
                                    source: section.connectorIconSource(quickIconBtn.modelData.id)
                                    opacity: quickIconBtn.enabled ? 1.0 : 0.45
                                }
                            }
                        }
                    }
                }

                // Compact configured connector pills when 1+ connectors exist
                Flow {
                    visible: section.connectors.length > 0
                    Layout.fillWidth: true
                    spacing: 8

                    Repeater {
                        model: section.connectors

                        AbstractButton {
                            id: connChip
                            required property var modelData
                            objectName: "botConnectorChip_" + (modelData.id || "")
                            implicitHeight: 30
                            leftPadding: 9
                            rightPadding: 11
                            hoverEnabled: true
                            enabled: section.controlsEnabled
                            ToolTip.visible: hovered
                            ToolTip.delay: 300
                            ToolTip.text: {
                                var parts = [section.kindTitle(modelData.kind), section.statusTitle(modelData.status), section.safetyBadgeText(modelData)]
                                if (modelData.status === "error" && modelData.statusMessage) parts.push(modelData.statusMessage)
                                else if (modelData.howToAsk) parts.push(modelData.howToAsk)
                                return parts.join(" · ")
                            }
                            HoverHandler { cursorShape: connChip.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: section.openEditDialog(modelData)
                            background: Rectangle {
                                radius: 15
                                color: connChip.down ? Theme.surfaceBase
                                    : (connChip.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                border.width: 1
                                border.color: connChip.modelData.status === "error"
                                    ? Qt.alpha(Theme.danger, 0.55)
                                    : (connChip.hovered ? Qt.alpha(section.connectorAccent(connChip.modelData.kind), 0.42) : Theme.hairline)
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                            }
                            contentItem: Row {
                                spacing: 6

                                Image {
                                    anchors.verticalCenter: parent.verticalCenter
                                    width: 15
                                    height: 15
                                    sourceSize.width: Math.max(1, Math.ceil(15 * Screen.devicePixelRatio))
                                    sourceSize.height: Math.max(1, Math.ceil(15 * Screen.devicePixelRatio))
                                    fillMode: Image.PreserveAspectFit
                                    smooth: true
                                    source: section.connectorIconSource(connChip.modelData.kind)
                                    opacity: connChip.modelData.enabled === true ? 1.0 : 0.45
                                }

                                StatusDot {
                                    anchors.verticalCenter: parent.verticalCenter
                                    color: section.statusColor(connChip.modelData.status)
                                    idle: connChip.modelData.status === "idle" || connChip.modelData.status === "disabled"
                                    syncing: connChip.modelData.status === "connecting"
                                }

                                Label {
                                    anchors.verticalCenter: parent.verticalCenter
                                    text: connChip.modelData.label || section.kindTitle(connChip.modelData.kind)
                                    color: connChip.modelData.enabled === true ? Theme.ink : Theme.inkMuted
                                    font.pixelSize: Theme.caption
                                    font.weight: Font.Medium
                                    elide: Text.ElideRight
                                    width: Math.min(implicitWidth, 128)
                                }

                                Rectangle {
                                    visible: section.isWarningBadge(connChip.modelData)
                                    anchors.verticalCenter: parent.verticalCenter
                                    radius: 7
                                    color: Qt.alpha(Theme.warning, 0.16)
                                    implicitHeight: 16
                                    implicitWidth: warnMiniLbl.implicitWidth + 8
                                    Label {
                                        id: warnMiniLbl
                                        anchors.centerIn: parent
                                        text: section.safetyBadgeText(connChip.modelData)
                                        color: Theme.warning
                                        font.pixelSize: 10
                                        font.weight: Font.DemiBold
                                    }
                                }
                            }
                        }
                    }
                }

                Item {
                    visible: section.connectors.length === 0
                    Layout.fillWidth: true
                }

                ActionButton {
                    objectName: "addBotConnectorBtn"
                    text: section.connectors.length === 0 ? "接入" : "+"
                    compact: true
                    pill: true
                    implicitHeight: 30
                    font.pixelSize: Theme.caption
                    ToolTip.visible: hovered && section.connectors.length > 0
                    ToolTip.delay: 300
                    ToolTip.text: "添加工作渠道"
                    enabled: section.controlsEnabled
                    onClicked: section.openAddDialog()
                }
            }

            Rectangle {
                visible: section.controller !== null
                    && !editorPopup.visible
                    && (section.controller.botConnectorTestBusy || Object.keys(section.controller.botConnectorTestResult || {}).length > 0)
                Layout.fillWidth: true
                implicitHeight: inlineTestRow.implicitHeight + 12
                radius: Theme.radiusXs
                color: {
                    if (section.controller && section.controller.botConnectorTestBusy) return Theme.surfaceTop
                    var res = section.controller ? section.controller.botConnectorTestResult : ({})
                    return res.ok ? Qt.alpha(Theme.success, 0.14) : Qt.alpha(Theme.danger, 0.14)
                }

                RowLayout {
                    id: inlineTestRow
                    anchors.fill: parent
                    anchors.margins: 6
                    spacing: 8

                    Label {
                        Layout.fillWidth: true
                        wrapMode: Text.WordWrap
                        font.pixelSize: Theme.caption
                        color: {
                            if (section.controller && section.controller.botConnectorTestBusy) return Theme.inkMuted
                            var res = section.controller ? section.controller.botConnectorTestResult : ({})
                            return res.ok ? Theme.success : Theme.danger
                        }
                        text: {
                            if (section.controller && section.controller.botConnectorTestBusy) return "正在测试渠道连接..."
                            var res = section.controller ? section.controller.botConnectorTestResult : ({})
                            if (!res || Object.keys(res).length === 0) return ""
                            return (res.ok ? "连接正常" : "连接失败")
                                + (res.latencyMs !== undefined ? (" (" + res.latencyMs + " ms)") : "")
                                + (res.detail ? (" · " + res.detail) : "")
                        }
                    }

                    ActionButton {
                        visible: section.controller && !section.controller.botConnectorTestBusy
                        text: "关闭"
                        compact: true
                        pill: true
                        implicitHeight: 24
                        font.pixelSize: 11
                        onClicked: if (section.controller) section.controller.clearBotConnectorTestResult()
                    }
                }
            }
        }
    }

    Popup {
        id: editorPopup
        objectName: "botConnectorEditorPopup"
        parent: Overlay.overlay
        x: parent ? Math.round((parent.width - width) / 2) : 0
        y: parent ? Math.round((parent.height - height) / 2) : 0
        width: parent ? Math.min(parent.width - 72, 540) : 540
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape | Popup.CloseOnPressOutside
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.36) }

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
            validationError = ""
            showAdvanced = false
            showAccessPolicy = false
            confirmDelete = false
            rotateSecretFlag = false
            if (section.controller) section.controller.clearBotConnectorTestResult()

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
                if (!emailAddress.trim() || emailAddress.indexOf("@") < 1) { validationError = "请填写有效的邮箱地址"; return null }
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
                if (emailPassword.trim()) secrets.password = emailPassword.trim()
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

            if (forTest) {
                var testPayload = { config: cfg }
                if (isEditing && connectorId) testPayload.connectorId = connectorId
                if (Object.keys(secrets).length > 0) testPayload.secrets = secrets
                return testPayload
            }

            var access = { nonOwnerDecisionMode: accessDecisionMode }
            var owners = section.parseCsvList(accessOwnerIds)
            var askers = section.parseCsvList(accessWhoCanAsk)
            var chats = section.parseCsvList(accessAllowedChats)
            if (owners.length > 0) access.ownerIds = owners
            if (askers.length > 0) access.whoCanAsk = askers
            if (chats.length > 0) access.allowedChatIds = chats

            var payload = {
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

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        contentItem: ColumnLayout {
            spacing: 14

            RowLayout {
                Layout.fillWidth: true
                spacing: 10
                Image {
                    Layout.preferredWidth: 20
                    Layout.preferredHeight: 20
                    sourceSize.width: Math.max(1, Math.ceil(20 * Screen.devicePixelRatio))
                    sourceSize.height: Math.max(1, Math.ceil(20 * Screen.devicePixelRatio))
                    fillMode: Image.PreserveAspectFit
                    smooth: true
                    source: section.connectorIconSource(editorPopup.kind)
                }
                Label {
                    Layout.fillWidth: true
                    text: editorPopup.isEditing ? ("编辑渠道 · " + section.kindTitle(editorPopup.kind)) : "接入工作渠道"
                    color: Theme.ink
                    font.pixelSize: Theme.title
                    font.weight: Font.DemiBold
                }
                Switch {
                    text: "启用"
                    checked: editorPopup.enabledVal
                    onToggled: editorPopup.enabledVal = checked
                }
            }

            Flickable {
                id: editorFlick
                Layout.fillWidth: true
                Layout.preferredHeight: Math.min(
                    editorCol.implicitHeight,
                    editorPopup.parent ? Math.max(280, editorPopup.parent.height - 230) : 480
                )
                contentWidth: width
                contentHeight: editorCol.implicitHeight
                clip: true
                boundsBehavior: Flickable.StopAtBounds
                ScrollBar.vertical: ScrollBar { policy: ScrollBar.AsNeeded }

                ColumnLayout {
                    id: editorCol
                    width: editorFlick.width
                    spacing: 12

                    Flow {
                        visible: !editorPopup.isEditing
                        Layout.fillWidth: true
                        spacing: 8

                        Repeater {
                            model: editorPopup.kindOptions
                            AbstractButton {
                                id: editorKindChip
                                required property var modelData
                                readonly property bool selected: editorPopup.kind === modelData.id
                                implicitHeight: 32
                                leftPadding: 10
                                rightPadding: 12
                                hoverEnabled: true
                                HoverHandler { cursorShape: Qt.PointingHandCursor }
                                onClicked: {
                                    editorPopup.kind = modelData.id
                                    editorPopup.validationError = ""
                                    if (modelData.id === "email" && editorPopup.emailPreset === "custom") {
                                        editorPopup.showAdvanced = true
                                    }
                                }
                                background: Rectangle {
                                    radius: 16
                                    color: editorKindChip.selected
                                        ? Qt.alpha(section.connectorAccent(editorKindChip.modelData.id), Theme.dark ? 0.24 : 0.14)
                                        : (editorKindChip.hovered ? Theme.surfaceTop : Theme.surfaceLift)
                                    border.width: 1
                                    border.color: editorKindChip.selected
                                        ? Qt.alpha(section.connectorAccent(editorKindChip.modelData.id), 0.65)
                                        : Theme.hairline
                                }
                                contentItem: Row {
                                    spacing: 6
                                    Image {
                                        anchors.verticalCenter: parent.verticalCenter
                                        width: 15
                                        height: 15
                                        sourceSize.width: Math.max(1, Math.ceil(15 * Screen.devicePixelRatio))
                                        sourceSize.height: Math.max(1, Math.ceil(15 * Screen.devicePixelRatio))
                                        fillMode: Image.PreserveAspectFit
                                        smooth: true
                                        source: section.connectorIconSource(editorKindChip.modelData.id)
                                    }
                                    Label {
                                        anchors.verticalCenter: parent.verticalCenter
                                        text: editorKindChip.modelData.label
                                        color: Theme.ink
                                        font.pixelSize: Theme.caption
                                        font.weight: editorKindChip.selected ? Font.DemiBold : Font.Normal
                                    }
                                }
                            }
                        }
                    }

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 4
                        Label { text: "显示名称（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                        TextField {
                            Layout.fillWidth: true
                            placeholderText: "例如：研发群飞书 / 工作 QQ 邮箱"
                            text: editorPopup.labelText
                            onTextChanged: editorPopup.labelText = text
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "feishu"
                        Layout.fillWidth: true
                        spacing: 10

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Label { text: "服务区域"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            ComboBox {
                                Layout.fillWidth: true
                                model: ["飞书中国 (feishu)", "Lark 国际 (lark)"]
                                currentIndex: editorPopup.feishuDomain === "lark" ? 1 : 0
                                onActivated: editorPopup.feishuDomain = (currentIndex === 1 ? "lark" : "feishu")
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "App ID"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "cli_xxxxxxxxxxxxxxxx"
                                text: editorPopup.feishuAppId
                                onTextChanged: editorPopup.feishuAppId = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "App Secret"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "appSecret"))
                                    ? "已保存（留空保持不变）" : "填写飞书开放平台 App Secret"
                                text: editorPopup.feishuAppSecret
                                onTextChanged: editorPopup.feishuAppSecret = text
                            }
                        }

                        CheckBox {
                            text: "群聊中仅在 @Bot 时触发回复"
                            checked: editorPopup.feishuMention
                            onToggled: editorPopup.feishuMention = checked
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "wecom"
                        Layout.fillWidth: true
                        spacing: 10

                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: wecomHintLbl.implicitHeight + 14
                            radius: Theme.radiusXs
                            color: Theme.accentSoft
                            Label {
                                id: wecomHintLbl
                                anchors.fill: parent; anchors.margins: 7
                                wrapMode: Text.WordWrap
                                color: Theme.accent
                                font.pixelSize: Theme.caption
                                text: "基于企业微信官方智能机器人长连接（无需公网域名），支持通过官方「微信插件」在个人微信中与 Bot 对话。"
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Bot ID"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "企业微信智能机器人 Bot ID"
                                text: editorPopup.wecomBotId
                                onTextChanged: editorPopup.wecomBotId = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Bot Secret"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "botSecret"))
                                    ? "已保存（留空保持不变）" : "填写企业微信 Bot Secret"
                                text: editorPopup.wecomBotSecret
                                onTextChanged: editorPopup.wecomBotSecret = text
                            }
                        }

                        CheckBox {
                            text: "群聊中仅在 @Bot 时触发回复"
                            checked: editorPopup.wecomMention
                            onToggled: editorPopup.wecomMention = checked
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "dingtalk"
                        Layout.fillWidth: true
                        spacing: 10

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Client ID (AppKey)"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "dingxxxxxxxxxxxxxxxx"
                                text: editorPopup.dingtalkClientId
                                onTextChanged: editorPopup.dingtalkClientId = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Client Secret (AppSecret)"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "clientSecret"))
                                    ? "已保存（留空保持不变）" : "填写钉钉开放平台 Client Secret"
                                text: editorPopup.dingtalkClientSecret
                                onTextChanged: editorPopup.dingtalkClientSecret = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Robot Code（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "留空默认复用 Client ID"
                                text: editorPopup.dingtalkRobotCode
                                onTextChanged: editorPopup.dingtalkRobotCode = text
                            }
                        }

                        CheckBox {
                            text: "群聊中仅在 @Bot 时触发回复"
                            checked: editorPopup.dingtalkMention
                            onToggled: editorPopup.dingtalkMention = checked
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "email"
                        Layout.fillWidth: true
                        spacing: 10

                        RowLayout {
                            Layout.fillWidth: true
                            spacing: 8
                            Label { text: "邮箱服务商"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            ComboBox {
                                Layout.fillWidth: true
                                textRole: "label"
                                model: editorPopup.emailPresets
                                currentIndex: {
                                    for (var i = 0; i < editorPopup.emailPresets.length; ++i) {
                                        if (editorPopup.emailPresets[i].id === editorPopup.emailPreset) return i
                                    }
                                    return 0
                                }
                                onActivated: {
                                    editorPopup.emailPreset = editorPopup.emailPresets[currentIndex].id
                                    if (editorPopup.emailPreset === "custom") editorPopup.showAdvanced = true
                                }
                            }
                        }

                        Rectangle {
                            visible: section.isDomesticEmailPreset(editorPopup.emailPreset)
                            Layout.fillWidth: true
                            implicitHeight: domesticMailHint.implicitHeight + 14
                            radius: Theme.radiusXs
                            color: Theme.accentSoft
                            Label {
                                id: domesticMailHint
                                anchors.fill: parent; anchors.margins: 7
                                wrapMode: Text.WordWrap
                                color: Theme.accent
                                font.pixelSize: Theme.caption
                                text: "国内邮箱请在网页版邮箱设置中开启 IMAP/SMTP 服务，并填写生成的「授权码」（而非登录密码）。"
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "邮箱地址"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "name@example.com"
                                text: editorPopup.emailAddress
                                onTextChanged: editorPopup.emailAddress = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "授权码 / 密码"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "password"))
                                    ? "已保存（留空保持不变）" : "填写邮箱授权码或应用专用密码"
                                text: editorPopup.emailPassword
                                onTextChanged: editorPopup.emailPassword = text
                            }
                        }

                        CheckBox {
                            text: "自动检查未读邮件并汇报"
                            checked: editorPopup.emailTriggerUnread
                            onToggled: editorPopup.emailTriggerUnread = checked
                        }

                        Rectangle {
                            Layout.fillWidth: true
                            implicitHeight: directSendCol.implicitHeight + 16
                            radius: Theme.radiusXs
                            color: editorPopup.emailAllowDirectSend ? Qt.alpha(Theme.warning, 0.14) : Theme.surfaceLift
                            border.width: 1
                            border.color: editorPopup.emailAllowDirectSend ? Qt.alpha(Theme.warning, 0.45) : Theme.hairline

                            ColumnLayout {
                                id: directSendCol
                                anchors.fill: parent; anchors.margins: 8; spacing: 4
                                CheckBox {
                                    text: "允许直接发送邮件"
                                    checked: editorPopup.emailAllowDirectSend
                                    onToggled: editorPopup.emailAllowDirectSend = checked
                                }
                                Label {
                                    Layout.fillWidth: true
                                    wrapMode: Text.WordWrap
                                    font.pixelSize: Theme.caption
                                    color: editorPopup.emailAllowDirectSend ? Theme.warning : Theme.inkMuted
                                    text: editorPopup.emailAllowDirectSend
                                        ? "已开启直发：Bot 在你明确指令下可直接通过 SMTP 发送邮件（非主人回合仍被禁止）。"
                                        : "默认关闭（安全模式）：Bot 只能保存邮件到草稿箱，由你人工复核后发送。"
                                }
                            }
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "slack"
                        Layout.fillWidth: true
                        spacing: 10

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "App-Level Token (xapp-...)"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "appToken"))
                                    ? "已保存（留空保持不变）" : "xapp-1-..."
                                text: editorPopup.slackAppToken
                                onTextChanged: editorPopup.slackAppToken = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "Bot Token (xoxb-...)"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                echoMode: TextInput.Password
                                placeholderText: (editorPopup.isEditing && section.hasSecretKey(editorPopup.editingItem, "botToken"))
                                    ? "已保存（留空保持不变）" : "xoxb-..."
                                text: editorPopup.slackBotToken
                                onTextChanged: editorPopup.slackBotToken = text
                            }
                        }

                        CheckBox {
                            text: "频道中仅在 @Bot 时触发回复"
                            checked: editorPopup.slackMention
                            onToggled: editorPopup.slackMention = checked
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "webhook"
                        Layout.fillWidth: true
                        spacing: 10

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "路径 Token 标识（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "用于 /v1/bot/webhook/:botId/:connectorId/:hookTokenId"
                                text: editorPopup.webhookTokenId
                                onTextChanged: editorPopup.webhookTokenId = text
                            }
                        }

                        CheckBox {
                            text: "强制校验 HMAC-SHA256 签名（推荐开启）"
                            checked: editorPopup.webhookRequireSig
                            onToggled: editorPopup.webhookRequireSig = checked
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "签名请求头"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                text: editorPopup.webhookSigHeader
                                onTextChanged: editorPopup.webhookSigHeader = text
                            }
                        }

                        ColumnLayout {
                            Layout.fillWidth: true; spacing: 4
                            Label { text: "事件处理提示（可选）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "例如：CI 失败时自动排查并汇报根因"
                                text: editorPopup.webhookSummaryHint
                                onTextChanged: editorPopup.webhookSummaryHint = text
                            }
                        }

                        CheckBox {
                            visible: editorPopup.isEditing
                            text: "保存时轮换签名密钥（将生成新密钥并仅展示一次）"
                            checked: editorPopup.rotateSecretFlag
                            onToggled: editorPopup.rotateSecretFlag = checked
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind === "email" || editorPopup.kind === "wecom"
                        Layout.fillWidth: true
                        spacing: 8

                        ActionButton {
                            text: editorPopup.showAdvanced ? "收起高级参数 ▴" : "展开高级参数 ▾"
                            compact: true
                            pill: true
                            implicitHeight: 28
                            font.pixelSize: Theme.caption
                            onClicked: editorPopup.showAdvanced = !editorPopup.showAdvanced
                        }

                        ColumnLayout {
                            visible: editorPopup.showAdvanced && editorPopup.kind === "email"
                            Layout.fillWidth: true
                            spacing: 8

                            RowLayout {
                                Layout.fillWidth: true; spacing: 8
                                TextField { Layout.fillWidth: true; placeholderText: "IMAP 主机"; text: editorPopup.emailImapHost; onTextChanged: editorPopup.emailImapHost = text }
                                TextField { Layout.preferredWidth: 90; placeholderText: "IMAP 端口"; text: editorPopup.emailImapPort; onTextChanged: editorPopup.emailImapPort = text }
                            }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 8
                                TextField { Layout.fillWidth: true; placeholderText: "SMTP 主机"; text: editorPopup.emailSmtpHost; onTextChanged: editorPopup.emailSmtpHost = text }
                                TextField { Layout.preferredWidth: 90; placeholderText: "SMTP 端口"; text: editorPopup.emailSmtpPort; onTextChanged: editorPopup.emailSmtpPort = text }
                            }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 8
                                TextField { Layout.fillWidth: true; placeholderText: "登录用户名（留空同邮箱）"; text: editorPopup.emailUsername; onTextChanged: editorPopup.emailUsername = text }
                                TextField { Layout.preferredWidth: 110; placeholderText: "轮询分钟数"; text: editorPopup.emailPollMinutes; onTextChanged: editorPopup.emailPollMinutes = text }
                            }
                            RowLayout {
                                Layout.fillWidth: true; spacing: 8
                                TextField { Layout.fillWidth: true; placeholderText: "收件箱名 (INBOX)"; text: editorPopup.emailMailbox; onTextChanged: editorPopup.emailMailbox = text }
                                TextField { Layout.fillWidth: true; placeholderText: "草稿箱名 (Drafts)"; text: editorPopup.emailDraftsMailbox; onTextChanged: editorPopup.emailDraftsMailbox = text }
                            }
                            TextField {
                                Layout.fillWidth: true
                                placeholderText: "允许触发的发件人白名单（逗号分隔，留空不限）"
                                text: editorPopup.emailAllowedSenders
                                onTextChanged: editorPopup.emailAllowedSenders = text
                            }
                        }

                        ColumnLayout {
                            visible: editorPopup.showAdvanced && editorPopup.kind === "wecom"
                            Layout.fillWidth: true
                            spacing: 8
                            TextField { Layout.fillWidth: true; placeholderText: "自定义 WebSocket 地址（可选）"; text: editorPopup.wecomWsUrl; onTextChanged: editorPopup.wecomWsUrl = text }
                            TextField { Layout.fillWidth: true; placeholderText: "进群欢迎语（可选）"; text: editorPopup.wecomWelcomeText; onTextChanged: editorPopup.wecomWelcomeText = text }
                        }
                    }

                    ColumnLayout {
                        visible: editorPopup.kind !== "email"
                        Layout.fillWidth: true
                        spacing: 8

                        ActionButton {
                            text: editorPopup.showAccessPolicy ? "收起权限与访问控制 (Who can ask) ▴" : "权限与访问控制 (Who can ask) ▾"
                            compact: true
                            pill: true
                            implicitHeight: 28
                            font.pixelSize: Theme.caption
                            onClicked: editorPopup.showAccessPolicy = !editorPopup.showAccessPolicy
                        }

                        ColumnLayout {
                            visible: editorPopup.showAccessPolicy
                            Layout.fillWidth: true
                            spacing: 8

                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                Label { text: "Bot 主人 ID（逗号分隔，拥有高权限与审批权）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                                TextField { Layout.fillWidth: true; placeholderText: "例如：ou_xxx 或 user_id"; text: editorPopup.accessOwnerIds; onTextChanged: editorPopup.accessOwnerIds = text }
                            }

                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                Label { text: "允许提问成员 Who can ask（留空仅限主人；填 * 允许群内全员）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                                TextField { Layout.fillWidth: true; placeholderText: "留空仅限主人，或填 *"; text: editorPopup.accessWhoCanAsk; onTextChanged: editorPopup.accessWhoCanAsk = text }
                            }

                            ColumnLayout {
                                Layout.fillWidth: true; spacing: 4
                                Label { text: "允许的群聊/频道 ID（可选，逗号分隔）"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                                TextField { Layout.fillWidth: true; placeholderText: "留空允许所有已加入的会话"; text: editorPopup.accessAllowedChats; onTextChanged: editorPopup.accessAllowedChats = text }
                            }

                            RowLayout {
                                Layout.fillWidth: true; spacing: 8
                                Label { text: "非主人审批策略"; color: Theme.inkMuted; font.pixelSize: Theme.caption }
                                ComboBox {
                                    Layout.fillWidth: true
                                    model: ["全部操作需主人审批 (manual)", "仅高危操作需主人审批 (smart)"]
                                    currentIndex: editorPopup.accessDecisionMode === "smart" ? 1 : 0
                                    onActivated: editorPopup.accessDecisionMode = (currentIndex === 1 ? "smart" : "manual")
                                }
                            }
                        }
                    }

                    Label {
                        visible: editorPopup.validationError.length > 0
                        Layout.fillWidth: true
                        wrapMode: Text.WordWrap
                        text: editorPopup.validationError
                        color: Theme.danger
                        font.pixelSize: Theme.caption
                    }

                    Rectangle {
                        visible: section.controller !== null && (section.controller.botConnectorTestBusy || Object.keys(section.controller.botConnectorTestResult || {}).length > 0)
                        Layout.fillWidth: true
                        implicitHeight: editorTestLbl.implicitHeight + 14
                        radius: Theme.radiusXs
                        color: {
                            if (section.controller && section.controller.botConnectorTestBusy) return Theme.surfaceLift
                            var res = section.controller ? section.controller.botConnectorTestResult : ({})
                            return res.ok ? Qt.alpha(Theme.success, 0.14) : Qt.alpha(Theme.danger, 0.14)
                        }
                        Label {
                            id: editorTestLbl
                            anchors.fill: parent; anchors.margins: 7
                            wrapMode: Text.WordWrap
                            font.pixelSize: Theme.caption
                            color: {
                                if (section.controller && section.controller.botConnectorTestBusy) return Theme.inkMuted
                                var res = section.controller ? section.controller.botConnectorTestResult : ({})
                                return res.ok ? Theme.success : Theme.danger
                            }
                            text: {
                                if (section.controller && section.controller.botConnectorTestBusy) return "正在测试连接..."
                                var res = section.controller ? section.controller.botConnectorTestResult : ({})
                                if (!res || Object.keys(res).length === 0) return ""
                                return (res.ok ? "测试通过" : "测试失败")
                                    + (res.latencyMs !== undefined ? (" (" + res.latencyMs + " ms)") : "")
                                    + (res.detail ? (" · " + res.detail) : "")
                            }
                        }
                    }
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                ActionButton {
                    text: (section.controller && section.controller.botConnectorTestBusy) ? "测试中..." : "测试连接"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: section.controlsEnabled && !(section.controller && section.controller.botConnectorTestBusy)
                    onClicked: {
                        var p = editorPopup.buildPayload(true)
                        if (p && section.controller) section.controller.testBotConnector(p)
                    }
                }

                ActionButton {
                    visible: editorPopup.isEditing && !editorPopup.confirmDelete
                    text: "删除"
                    danger: true
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: section.controlsEnabled
                    onClicked: editorPopup.confirmDelete = true
                }

                ActionButton {
                    visible: editorPopup.isEditing && editorPopup.confirmDelete
                    text: "确认删除"
                    danger: true
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: section.controlsEnabled
                    onClicked: {
                        editorPopup.confirmDelete = false
                        if (section.controller && editorPopup.connectorId) {
                            section.controller.removeBotConnector(editorPopup.connectorId)
                        }
                        editorPopup.close()
                    }
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    text: "取消"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    onClicked: editorPopup.close()
                }

                ActionButton {
                    text: "保存"
                    primary: true
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    enabled: section.controlsEnabled
                    onClicked: {
                        var p = editorPopup.buildPayload(false)
                        if (p && section.controller) {
                            section.controller.upsertBotConnector(p)
                            editorPopup.close()
                        }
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
        padding: 22
        modal: true
        closePolicy: Popup.CloseOnEscape
        Overlay.modal: Rectangle { color: Qt.alpha(Theme.scrim, 0.42) }

        property bool copied: false

        onClosed: {
            if (section.controller) section.controller.clearGeneratedWebhookSecret()
        }

        background: Surface {
            anchors.fill: parent; anchors.margins: -16; margin: 16
            cornerRadius: Theme.radiusXl; shadowScale: 1; surface: Theme.surfaceBase; floatsOverModal: true
        }

        contentItem: ColumnLayout {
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
                text: "请立即复制并妥善保存以下 HMAC-SHA256 签名密钥。关闭弹窗后将无法再次查看，如需更换请在编辑中执行轮换。"
                color: Theme.warning
                font.pixelSize: Theme.caption
            }

            Rectangle {
                Layout.fillWidth: true
                implicitHeight: secretText.implicitHeight + 18
                radius: Theme.radiusSm
                color: Theme.surfaceLift
                border.width: 1
                border.color: Theme.hairline

                TextEdit {
                    id: secretText
                    anchors.fill: parent
                    anchors.margins: 9
                    readOnly: true
                    selectByMouse: true
                    wrapMode: TextEdit.WrapAnywhere
                    text: section.controller ? section.controller.lastGeneratedWebhookSecret : ""
                    color: Theme.ink
                    font.family: "monospace"
                    font.pixelSize: Theme.label
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: 10

                ActionButton {
                    text: webhookSecretPopup.copied ? "已复制" : "复制密钥"
                    primary: true
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    onClicked: {
                        if (section.controller) {
                            section.controller.copyText(section.controller.lastGeneratedWebhookSecret)
                            webhookSecretPopup.copied = true
                        }
                    }
                }

                Item { Layout.fillWidth: true }

                ActionButton {
                    text: "我已保存，关闭"
                    compact: true
                    pill: true
                    implicitHeight: 36
                    font.pixelSize: Theme.label
                    onClicked: webhookSecretPopup.close()
                }
            }
        }
    }
}
