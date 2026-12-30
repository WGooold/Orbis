import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import Orbis.Host

// MULTI-ACCOUNT-DOCK-01: inline visual-affordance multi-account switcher shared by
// Codex, Claude Code and Antigravity. Zero explanatory copy; the 2-column slot grid,
// stacked avatar roster, always-visible switch rings and dashed "+" ghost slot card
// make multi-account switching immediately self-evident.
ColumnLayout {
    id: root
    objectName: "accountSwitcherDock-" + kind

    property string kind: ""
    property string title: "账号"
    property color accentColor: Theme.agent(kind)
    property var accounts: []
    property var quotas: ({})
    property bool canAdd: true
    property bool canImportNative: false
    property bool busy: false
    property bool addExpanded: false
    property string addButtonLabel: "添加账号"
    property bool showRefresh: false
    property bool autoSwitchEnabled: false
    property string statusText: ""
    property color statusColor: Theme.inkMuted

    signal accountSelected(string accountId, bool isNative)
    signal addRequested()
    signal importNativeRequested()
    signal refreshRequested()
    signal autoSwitchToggled(bool enabled)
    signal pauseToggled(string accountId, bool paused)
    signal moveOrderRequested(string accountId, int delta, var currentIds)
    signal renameRequested(string accountId, string currentLabel)
    signal reauthRequested(string accountId)
    signal removeRequested(string accountId, string label)
    signal quotaRefreshRequested(string providerId)

    spacing: 10
    Layout.fillWidth: true

    function monogramFor(text) {
        var clean = String(text || "").trim()
        if (!clean) return "?"
        var ch = clean.charAt(0).toUpperCase()
        return ch
    }

    function avatarTintFor(seed, active) {
        if (active) return root.accentColor
        var palette = Theme.dark
            ? ["#8ecae6", "#b8b8ff", "#95d5b2", "#f4a261", "#e5989b", "#a9def9"]
            : ["#2f5287", "#5a4b8c", "#1f6f54", "#9a5422", "#8c3b5b", "#2a6f82"]
        var s = String(seed || "")
        var h = 0
        for (var i = 0; i < s.length; ++i) h = ((h << 5) - h + s.charCodeAt(i)) | 0
        return palette[Math.abs(h) % palette.length]
    }

    function quotaPoolsFor(quota) {
        var list = quota ? quota.pools : null
        if (!list || typeof list.length !== "number") return []
        var out = []
        var n = Math.min(6, list.length)
        for (var i = 0; i < n; ++i) out.push(list[i])
        return out
    }

    function currentAutoSwitchIds() {
        var list = root.accounts || []
        var ids = []
        for (var i = 0; i < list.length; ++i) {
            var item = list[i]
            ids.push(item.autoSwitchId || item.id)
        }
        return ids
    }

    // Header: title + overlapping mini-avatar roster stack + contextual micro-actions
    RowLayout {
        Layout.fillWidth: true
        spacing: 8

        Label {
            text: root.title
            font.pixelSize: Theme.body
            font.weight: Font.DemiBold
            color: Theme.ink
        }

        // Overlapping micro-avatar stack visually signals a multi-slot account collection even at 1 account.
        Item {
            id: avatarStackPill
            objectName: "accountRosterPill-" + root.kind
            readonly property var previewList: (root.accounts || []).slice(0, 3)
            readonly property int dotCount: previewList.length + (previewList.length <= 1 && root.canAdd ? 1 : 0)
            readonly property bool hasCount: (root.accounts || []).length >= 2
            visible: dotCount > 0
            implicitHeight: 24
            implicitWidth: stackRow.implicitWidth + (hasCount ? 14 : 8)

            Rectangle {
                anchors.fill: parent
                radius: 12
                color: Theme.surfaceLift
            }

            Row {
                id: stackRow
                x: 4
                anchors.verticalCenter: parent.verticalCenter
                spacing: 6

                Item {
                    width: avatarStackPill.dotCount > 0 ? 16 + (avatarStackPill.dotCount - 1) * 11 : 0
                    height: 16
                    anchors.verticalCenter: parent.verticalCenter

                    Repeater {
                        model: avatarStackPill.previewList
                        delegate: Rectangle {
                            required property var modelData
                            required property int index
                            x: index * 11
                            width: 16
                            height: 16
                            radius: 8
                            z: 10 - index
                            color: root.avatarTintFor(modelData.label || modelData.id, modelData.active === true)
                            border.width: 1.5
                            border.color: Theme.surfaceLift
                            Label {
                                anchors.centerIn: parent
                                text: root.monogramFor(modelData.label)
                                font.pixelSize: 9
                                font.weight: Font.Bold
                                color: Theme.dark ? "#16202a" : "#ffffff"
                            }
                        }
                    }

                    // Micro "+" circle beside the sole avatar visually invites a 2nd account without any copy.
                    Rectangle {
                        visible: avatarStackPill.previewList.length <= 1 && root.canAdd
                        x: avatarStackPill.previewList.length * 11
                        width: 16
                        height: 16
                        radius: 8
                        z: 2
                        color: Theme.surfaceTop
                        border.width: 1.2
                        border.color: Theme.hairline
                        SymbolIcon {
                            anchors.centerIn: parent
                            width: 10
                            height: 10
                            name: "add"
                            color: Theme.inkMuted
                        }
                    }
                }

                Row {
                    visible: avatarStackPill.hasCount
                    spacing: 3
                    anchors.verticalCenter: parent.verticalCenter
                    SymbolIcon {
                        width: 12
                        height: 12
                        anchors.verticalCenter: parent.verticalCenter
                        name: "swap_horiz"
                        color: root.accentColor
                    }
                    Label {
                        text: String((root.accounts || []).length)
                        font.pixelSize: Theme.caption
                        font.weight: Font.DemiBold
                        font.features: ({ "tnum": 1 })
                        color: Theme.inkMuted
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
            }
        }

        Item { Layout.fillWidth: true }

        Label {
            visible: root.statusText.length > 0
            text: root.statusText
            font.pixelSize: Theme.caption
            color: root.statusColor
        }

        AbstractButton {
            id: autoSwitchBtn
            objectName: "autoSwitchToggle-" + root.kind
            visible: (root.accounts || []).length >= 2 || root.autoSwitchEnabled
            padding: 0
            implicitHeight: 28
            implicitWidth: Theme.capsuleWidth(28, autoSwitchRow.implicitWidth, true, false, 6, 0)
            hoverEnabled: true
            enabled: !root.busy
            Accessible.role: Accessible.CheckBox
            Accessible.name: "自动切号"
            Accessible.checked: root.autoSwitchEnabled
            HoverHandler { cursorShape: autoSwitchBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
            onClicked: root.autoSwitchToggled(!root.autoSwitchEnabled)

            background: Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: 14
                shadowScale: 0.4
                inset: root.autoSwitchEnabled || autoSwitchBtn.down
                hovered: autoSwitchBtn.hovered && !root.autoSwitchEnabled
                focused: autoSwitchBtn.activeFocus
                disabled: !autoSwitchBtn.enabled
            }

            contentItem: Item {
                scale: autoSwitchBtn.down ? 0.95 : 1
                opacity: autoSwitchBtn.down ? 0.84 : 1
                Behavior on scale {
                    enabled: Theme.motionEnabled
                    NumberAnimation { duration: autoSwitchBtn.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic }
                }
                Row {
                    id: autoSwitchRow
                    anchors.centerIn: parent
                    anchors.horizontalCenterOffset: Theme.capsuleOpticalShift(28, true, false)
                    spacing: 6

                    Rectangle {
                        width: 6
                        height: 6
                        radius: 3
                        anchors.verticalCenter: parent.verticalCenter
                        color: root.autoSwitchEnabled ? root.accentColor : "transparent"
                        border.width: root.autoSwitchEnabled ? 0 : 1.5
                        border.color: Theme.inkFaint
                    }

                    Label {
                        text: "自动切号"
                        font.pixelSize: Theme.caption
                        font.weight: root.autoSwitchEnabled ? Font.DemiBold : Font.Medium
                        color: !autoSwitchBtn.enabled
                            ? Theme.inkFaint
                            : root.autoSwitchEnabled
                                ? root.accentColor
                                : autoSwitchBtn.hovered
                                    ? Theme.ink
                                    : Theme.inkMuted
                        anchors.verticalCenter: parent.verticalCenter
                    }
                }
            }
        }

        ActionButton {
            objectName: "importNativeAccount-" + root.kind
            visible: root.canImportNative
            compact: true
            pill: true
            implicitHeight: 32
            font.pixelSize: Theme.caption
            symbol: "download"
            text: "导入本机"
            enabled: !root.busy
            onClicked: root.importNativeRequested()
        }

        AbstractButton {
            id: refreshBtn
            objectName: "refreshAccounts-" + root.kind
            visible: root.showRefresh
            padding: 0
            implicitWidth: 32
            implicitHeight: 32
            hoverEnabled: true
            enabled: !root.busy
            Accessible.name: "刷新账号"
            ToolTip.visible: hovered
            ToolTip.text: "刷新"
            ToolTip.delay: 450
            HoverHandler { cursorShape: refreshBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
            onClicked: root.refreshRequested()
            background: Surface {
                anchors.fill: parent
                anchors.margins: -6
                margin: 6
                cornerRadius: 16
                shadowScale: 0.35
                inset: refreshBtn.down
                hovered: refreshBtn.hovered
                focused: refreshBtn.activeFocus
                disabled: !refreshBtn.enabled
            }
            contentItem: Item {
                SymbolIcon {
                    anchors.centerIn: parent
                    width: Theme.iconXs
                    height: Theme.iconXs
                    name: "refresh"
                    color: !refreshBtn.enabled ? Theme.inkFaint : refreshBtn.hovered ? Theme.ink : Theme.inkMuted
                    scale: refreshBtn.down ? 0.92 : 1
                    Behavior on scale {
                        enabled: Theme.motionEnabled
                        NumberAnimation { duration: refreshBtn.down ? Theme.durPress : Theme.durRelease; easing.type: Easing.OutCubic }
                    }
                }
            }
        }
    }

    // 2-Column Tactile Slot Grid: Account Cards + Persistent Dashed "+" Ghost Slot
    GridLayout {
        id: accountGrid
        objectName: "accountSlotGrid-" + root.kind
        Layout.fillWidth: true
        columns: root.width >= 440 ? 2 : 1
        columnSpacing: 10
        rowSpacing: 10

        Repeater {
            id: accountRepeater
            model: root.accounts || []

            delegate: Item {
                id: slotCard
                required property var modelData
                required property int index

                readonly property bool isActive: modelData.active === true
                readonly property bool isNative: modelData.isNative === true
                readonly property bool needsSignIn: modelData.needsSignIn === true
                readonly property bool isPaused: modelData.paused === true
                readonly property double coolingUntil: typeof modelData.coolingUntil === "number" ? modelData.coolingUntil : 0
                readonly property bool isCooling: coolingUntil > 0
                readonly property bool hovered: cardHover.hovered || moreBtn.hovered
                readonly property bool clickable: !root.busy && !isActive && !needsSignIn
                readonly property var quota: modelData.providerId ? (root.quotas[root.kind + ":" + modelData.providerId] || null) : null
                readonly property var quotaPools: root.quotaPoolsFor(quota)
                readonly property bool showQuotaRow: isActive && !!modelData.providerId && (root.kind === "codex" || root.kind === "claude" || root.kind === "agy")
                readonly property bool hasAutoSwitchActions: (root.accounts || []).length >= 2 || isPaused
                readonly property bool hasMenuActions: hasAutoSwitchActions || (!isNative && (modelData.canRename === true || modelData.canReauth === true || modelData.canRemove === true))

                objectName: "accountCard-" + root.kind + "-" + modelData.id
                Layout.fillWidth: true
                Layout.preferredWidth: 1
                Layout.minimumHeight: 74
                implicitHeight: Math.max(74, cardInner.implicitHeight + 22)
                activeFocusOnTab: true
                Accessible.role: Accessible.Button
                Accessible.name: modelData.label + (isActive ? "，使用中" : "，点击切换")
                Accessible.onPressAction: if (clickable) root.accountSelected(modelData.id, isNative)
                Keys.onReturnPressed: if (clickable) root.accountSelected(modelData.id, isNative)
                Keys.onSpacePressed: if (clickable) root.accountSelected(modelData.id, isNative)

                Surface {
                    anchors.fill: parent
                    anchors.margins: -6
                    margin: 6
                    cornerRadius: Theme.radiusMd
                    surface: !slotCard.isActive && slotCard.hovered ? Theme.surfaceLift : Theme.surfaceBase
                    inset: slotCard.isActive || (cardTap.pressed && slotCard.clickable)
                    hovered: slotCard.hovered && !slotCard.isActive
                    focused: slotCard.activeFocus
                    shadowScale: slotCard.isActive ? 0.42 : slotCard.hovered ? 0.42 : 0.3
                }

                Rectangle {
                    anchors.fill: parent
                    radius: Theme.radiusMd
                    color: "transparent"
                    border.width: slotCard.needsSignIn ? 1 : 0
                    border.color: Qt.alpha(Theme.warning, 0.55)
                }

                HoverHandler {
                    id: cardHover
                    cursorShape: slotCard.clickable ? Qt.PointingHandCursor : Qt.ArrowCursor
                }

                TapHandler {
                    id: cardTap
                    enabled: slotCard.clickable
                    onTapped: root.accountSelected(slotCard.modelData.id, slotCard.isNative)
                }

                TapHandler {
                    acceptedButtons: Qt.RightButton
                    enabled: slotCard.hasMenuActions
                    onTapped: accountMenu.openFor(slotCard.modelData, slotCard)
                }

                ColumnLayout {
                    id: cardInner
                    anchors.left: parent.left
                    anchors.right: parent.right
                    anchors.verticalCenter: parent.verticalCenter
                    anchors.leftMargin: 12
                    anchors.rightMargin: 10
                    spacing: 7

                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 10

                        // Monogram Avatar Disc
                        Item {
                            Layout.preferredWidth: 34
                            Layout.preferredHeight: 34

                            Rectangle {
                                anchors.fill: parent
                                radius: 17
                                readonly property color tint: root.avatarTintFor(slotCard.modelData.label || slotCard.modelData.id, slotCard.isActive)
                                color: slotCard.isActive ? tint : Qt.alpha(tint, Theme.dark ? 0.22 : 0.14)
                                border.width: slotCard.isActive ? 0 : 1
                                border.color: Qt.alpha(tint, 0.32)

                                Label {
                                    anchors.centerIn: parent
                                    text: root.monogramFor(slotCard.modelData.label)
                                    font.pixelSize: 14
                                    font.weight: Font.Bold
                                    color: slotCard.isActive ? (Theme.dark ? "#16202a" : "#ffffff") : parent.tint
                                }
                            }

                            // Active halo dot
                            Rectangle {
                                visible: slotCard.isActive
                                width: 10
                                height: 10
                                radius: 5
                                anchors.right: parent.right
                                anchors.bottom: parent.bottom
                                color: Theme.success
                                border.width: 2
                                border.color: Theme.surfaceBase
                            }
                        }

                        // Identity column: primary name + compact badge/detail
                        ColumnLayout {
                            Layout.fillWidth: true
                            Layout.preferredWidth: 1
                            spacing: 4

                            Label {
                                objectName: "accountLabel-" + root.kind + "-" + slotCard.modelData.id
                                text: slotCard.modelData.label || ""
                                font.pixelSize: 14
                                font.weight: slotCard.isActive ? Font.DemiBold : Font.Medium
                                color: Theme.ink
                                elide: Text.ElideRight
                                maximumLineCount: 1
                                Layout.fillWidth: true
                            }

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 6

                                Rectangle {
                                    visible: Boolean(slotCard.modelData.badge)
                                    radius: 10
                                    implicitHeight: 20
                                    implicitWidth: badgeText.implicitWidth + 14
                                    color: slotCard.isActive ? Theme.surfaceTop : Theme.surfaceLift

                                    Label {
                                        id: badgeText
                                        anchors.centerIn: parent
                                        text: slotCard.needsSignIn ? "需重新登录" : (slotCard.modelData.badge || "")
                                        font.pixelSize: Theme.caption
                                        font.weight: slotCard.isActive || slotCard.needsSignIn ? Font.DemiBold : Font.Medium
                                        color: slotCard.needsSignIn
                                            ? Theme.warning
                                            : slotCard.isActive
                                                ? root.accentColor
                                                : Theme.inkMuted
                                    }
                                }

                                Rectangle {
                                    visible: slotCard.isPaused || slotCard.isCooling
                                    objectName: "accountAutoSwitchBadge-" + root.kind + "-" + slotCard.modelData.id
                                    radius: 10
                                    implicitHeight: 20
                                    implicitWidth: autoBadgeLabel.implicitWidth + 14
                                    color: slotCard.isActive ? Theme.surfaceTop : Theme.surfaceLift

                                    Label {
                                        id: autoBadgeLabel
                                        anchors.centerIn: parent
                                        text: slotCard.isPaused ? "暂停切号" : "冷却中"
                                        font.pixelSize: Theme.caption
                                        font.weight: slotCard.isCooling ? Font.DemiBold : Font.Medium
                                        color: slotCard.isCooling ? Theme.warning : Theme.inkMuted
                                    }
                                }

                                Label {
                                    visible: Boolean(slotCard.modelData.subtitle)
                                    text: slotCard.modelData.subtitle || ""
                                    font.pixelSize: Theme.caption
                                    color: Theme.inkFaint
                                    elide: Text.ElideRight
                                    maximumLineCount: 1
                                    Layout.fillWidth: true
                                }
                            }
                        }

                        // Overflow actions trigger (appears cleanly on hover so switching stays primary)
                        AbstractButton {
                            id: moreBtn
                            objectName: "accountMore-" + root.kind + "-" + slotCard.modelData.id
                            visible: slotCard.hasMenuActions
                            opacity: slotCard.hovered || slotCard.activeFocus ? 1 : 0
                            padding: 0
                            implicitWidth: 26
                            implicitHeight: 26
                            hoverEnabled: true
                            Accessible.name: slotCard.modelData.label + " 操作"
                            HoverHandler { cursorShape: Qt.PointingHandCursor }
                            onClicked: accountMenu.openFor(slotCard.modelData, moreBtn)
                            Behavior on opacity { enabled: Theme.motionEnabled; NumberAnimation { duration: Theme.durState } }
                            background: Rectangle {
                                radius: 13
                                color: moreBtn.hovered ? Theme.surfaceTop : "transparent"
                            }
                            contentItem: Item {
                                SymbolIcon {
                                    anchors.centerIn: parent
                                    width: 15
                                    height: 15
                                    name: "more_horiz"
                                    color: moreBtn.hovered ? Theme.ink : Theme.inkMuted
                                }
                            }
                        }

                        // Always-visible tactile state indicator: active checkmark vs hollow ring -> hover swap glyph
                        Item {
                            Layout.preferredWidth: 24
                            Layout.preferredHeight: 24

                            SymbolIcon {
                                anchors.centerIn: parent
                                width: 20
                                height: 20
                                visible: slotCard.isActive
                                name: "check_circle.fill"
                                color: root.accentColor
                            }

                            Rectangle {
                                anchors.centerIn: parent
                                width: 20
                                height: 20
                                radius: 10
                                visible: !slotCard.isActive && !slotCard.needsSignIn
                                color: slotCard.hovered && slotCard.clickable ? Qt.alpha(root.accentColor, 0.16) : "transparent"
                                border.width: 1.5
                                border.color: slotCard.hovered && slotCard.clickable ? root.accentColor : Theme.hairline
                                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
                                Behavior on border.color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }

                                SymbolIcon {
                                    anchors.centerIn: parent
                                    width: 13
                                    height: 13
                                    visible: slotCard.hovered && slotCard.clickable
                                    name: "swap_horiz"
                                    color: root.accentColor
                                }
                            }

                            SymbolIcon {
                                anchors.centerIn: parent
                                width: 18
                                height: 18
                                visible: slotCard.needsSignIn
                                name: "warning"
                                color: Theme.warning
                            }
                        }
                    }

                    // Compact inline 5h / 7d quota bars for active Codex, Claude & Antigravity accounts
                    RowLayout {
                        visible: slotCard.showQuotaRow
                        Layout.fillWidth: true
                        Layout.leftMargin: 44
                        spacing: 8

                        Repeater {
                            model: [
                                { key: "fiveHour", label: "5h" },
                                { key: "sevenDay", label: "7d" }
                            ]
                            delegate: RowLayout {
                                required property var modelData
                                readonly property var pct: slotCard.quota ? slotCard.quota[modelData.key] : undefined
                                readonly property bool hasPct: typeof pct === "number" && isFinite(pct)
                                Layout.fillWidth: true
                                spacing: 5

                                Label {
                                    text: modelData.label
                                    font.pixelSize: Theme.caption
                                    color: Theme.inkFaint
                                }
                                Rectangle {
                                    Layout.fillWidth: true
                                    height: 5
                                    radius: 2.5
                                    color: Theme.hairline
                                    Rectangle {
                                        height: parent.height
                                        radius: parent.radius
                                        width: hasPct ? Math.max(4, parent.width * Math.max(0, Math.min(100, pct)) / 100) : 0
                                        color: !hasPct ? "transparent" : pct <= 15 ? Theme.danger : pct <= 35 ? Theme.warning : root.accentColor
                                    }
                                }
                                Label {
                                    text: hasPct ? (Math.round(pct) + "%") : "—"
                                    font.pixelSize: Theme.caption
                                    font.features: ({ "tnum": 1 })
                                    color: Theme.inkMuted
                                }
                            }
                        }

                        AbstractButton {
                            id: quotaBtn
                            objectName: "accountQuotaRefresh-" + root.kind + "-" + slotCard.modelData.id
                            padding: 0
                            implicitWidth: 22
                            implicitHeight: 22
                            hoverEnabled: true
                            enabled: !root.busy
                            Accessible.name: "刷新配额"
                            ToolTip.visible: hovered
                            ToolTip.text: "刷新配额"
                            ToolTip.delay: 400
                            HoverHandler { cursorShape: quotaBtn.enabled ? Qt.PointingHandCursor : Qt.ArrowCursor }
                            onClicked: root.quotaRefreshRequested(slotCard.modelData.providerId)
                            background: Rectangle {
                                radius: 11
                                color: quotaBtn.hovered ? Theme.surfaceTop : "transparent"
                            }
                            contentItem: Item {
                                SymbolIcon {
                                    anchors.centerIn: parent
                                    width: 13
                                    height: 13
                                    name: "refresh"
                                    color: quotaBtn.hovered ? Theme.ink : Theme.inkMuted
                                }
                            }
                        }
                    }

                    // Per-model quota pools (e.g. Antigravity Gemini / Claude & GPT shared)
                    ColumnLayout {
                        visible: slotCard.showQuotaRow && slotCard.quotaPools.length > 0
                        Layout.fillWidth: true
                        Layout.leftMargin: 44
                        spacing: 3

                        Repeater {
                            model: slotCard.quotaPools
                            delegate: Label {
                                required property var modelData
                                required property int index
                                objectName: "accountQuotaPool-" + root.kind + "-" + slotCard.modelData.id + "-" + (modelData.id || index)
                                readonly property string fiveText: typeof modelData.fiveHour === "number" && isFinite(modelData.fiveHour) ? (Math.round(modelData.fiveHour) + "%") : "—"
                                readonly property string sevenText: typeof modelData.sevenDay === "number" && isFinite(modelData.sevenDay) ? (Math.round(modelData.sevenDay) + "%") : "—"
                                text: (modelData.label || modelData.id || "") + " · 5h " + fiveText + " · 7d " + sevenText
                                font.pixelSize: Theme.caption
                                color: Theme.inkMuted
                                elide: Text.ElideRight
                                maximumLineCount: 1
                                Layout.fillWidth: true
                            }
                        }
                    }
                }
            }
        }

        // SIGNATURE VISUAL AFFORDANCE: Dashed Ghost "+ 添加账号" Slot Card right inside the same grid!
        Item {
            id: addSlotCard
            objectName: "addAccountSlot-" + root.kind
            visible: root.canAdd
            Layout.fillWidth: true
            Layout.preferredWidth: 1
            Layout.minimumHeight: 74
            implicitHeight: 74
            activeFocusOnTab: true
            Accessible.role: Accessible.Button
            Accessible.name: root.addButtonLabel
            Accessible.onPressAction: if (!root.busy) root.addRequested()
            Keys.onReturnPressed: if (!root.busy) root.addRequested()
            Keys.onSpacePressed: if (!root.busy) root.addRequested()

            readonly property bool engaged: addHover.hovered || activeFocus || root.addExpanded

            Rectangle {
                anchors.fill: parent
                radius: Theme.radiusMd
                color: addSlotCard.engaged
                    ? Qt.alpha(root.accentColor, Theme.dark ? 0.10 : 0.06)
                    : Qt.alpha(Theme.ink, Theme.dark ? 0.03 : 0.02)
                Behavior on color { enabled: Theme.motionEnabled; ColorAnimation { duration: Theme.durState } }
            }

            // Crisp dashed rounded border via Canvas (instant visual "empty slot" cue)
            Canvas {
                id: dashedBorder
                anchors.fill: parent
                property color strokeColor: addSlotCard.engaged ? root.accentColor : Theme.hairline
                onStrokeColorChanged: requestPaint()
                onWidthChanged: requestPaint()
                onHeightChanged: requestPaint()
                onPaint: {
                    var ctx = getContext("2d")
                    ctx.clearRect(0, 0, width, height)
                    var r = Theme.radiusMd
                    var pad = 1
                    var w = width - pad * 2
                    var h = height - pad * 2
                    if (w <= 4 || h <= 4) return
                    ctx.save()
                    ctx.strokeStyle = strokeColor
                    ctx.lineWidth = addSlotCard.engaged ? 1.5 : 1.25
                    ctx.setLineDash([5, 4])
                    ctx.beginPath()
                    ctx.moveTo(pad + r, pad)
                    ctx.lineTo(pad + w - r, pad)
                    ctx.arcTo(pad + w, pad, pad + w, pad + r, r)
                    ctx.lineTo(pad + w, pad + h - r)
                    ctx.arcTo(pad + w, pad + h, pad + w - r, pad + h, r)
                    ctx.lineTo(pad + r, pad + h)
                    ctx.arcTo(pad, pad + h, pad, pad + h - r, r)
                    ctx.lineTo(pad, pad + r)
                    ctx.arcTo(pad, pad, pad + r, pad, r)
                    ctx.closePath()
                    ctx.stroke()
                    ctx.restore()
                }
            }

            HoverHandler {
                id: addHover
                cursorShape: !root.busy ? Qt.PointingHandCursor : Qt.ArrowCursor
            }

            TapHandler {
                enabled: !root.busy
                onTapped: root.addRequested()
            }

            RowLayout {
                anchors.fill: parent
                anchors.leftMargin: 12
                anchors.rightMargin: 12
                spacing: 10

                // Dashed circular "+" avatar slot matching the account cards' 34px monogram disc
                Item {
                    Layout.preferredWidth: 34
                    Layout.preferredHeight: 34

                    Canvas {
                        anchors.fill: parent
                        property color circleColor: addSlotCard.engaged ? root.accentColor : Theme.hairline
                        onCircleColorChanged: requestPaint()
                        onPaint: {
                            var ctx = getContext("2d")
                            ctx.clearRect(0, 0, width, height)
                            ctx.save()
                            ctx.strokeStyle = circleColor
                            ctx.lineWidth = 1.3
                            ctx.setLineDash([3, 3])
                            ctx.beginPath()
                            ctx.arc(width / 2, height / 2, (width - 2) / 2, 0, Math.PI * 2)
                            ctx.stroke()
                            ctx.restore()
                        }
                    }

                    SymbolIcon {
                        anchors.centerIn: parent
                        width: 18
                        height: 18
                        name: root.addExpanded ? "close" : "add"
                        color: addSlotCard.engaged ? root.accentColor : Theme.inkMuted
                    }
                }

                Label {
                    text: root.addExpanded ? "收起" : root.addButtonLabel
                    font.pixelSize: 14
                    font.weight: Font.Medium
                    color: addSlotCard.engaged ? root.accentColor : Theme.inkMuted
                    Layout.fillWidth: true
                }
            }
        }
    }

    component AccountMenuItem: MenuItem {
        id: menuItem
        property bool danger: false
        implicitHeight: visible ? 38 : 0
        height: visible ? implicitHeight : 0
        leftPadding: 14
        rightPadding: 14
        contentItem: Label {
            text: menuItem.text
            verticalAlignment: Text.AlignVCenter
            font.pixelSize: Theme.label
            color: !menuItem.enabled
                ? Theme.inkFaint
                : menuItem.danger
                    ? Theme.danger
                    : Theme.ink
        }
        background: Rectangle {
            radius: Theme.radiusXs
            color: menuItem.highlighted && menuItem.enabled ? Theme.surfaceTop : "transparent"
        }
    }

    // Shared Overflow Menu for Account Cards
    Menu {
        id: accountMenu
        objectName: "accountCardMenu-" + root.kind
        property var target: ({})
        function openFor(data, anchor) {
            target = data || ({})
            if (anchor) popup(anchor, anchor.width - width, anchor.height + 4)
            else popup()
        }
        padding: 6
        background: Surface {
            implicitWidth: 168
            anchors.fill: parent
            anchors.margins: -14
            margin: 14
            cornerRadius: Theme.radiusMd
            surface: Theme.surfaceBase
            shadowScale: 0.8
            floatsOverModal: true
            frostedFloater: true
        }
        AccountMenuItem {
            objectName: "accountPauseItem-" + root.kind
            text: accountMenu.target.paused === true ? "恢复自动切号" : "暂停自动切号"
            visible: (root.accounts || []).length >= 2 || accountMenu.target.paused === true
            enabled: !root.busy
            onTriggered: root.pauseToggled(accountMenu.target.autoSwitchId || accountMenu.target.id, accountMenu.target.paused !== true)
        }
        AccountMenuItem {
            objectName: "accountMoveUpItem-" + root.kind
            text: "上移切号顺位"
            visible: (root.accounts || []).length >= 2
            enabled: !root.busy && (accountMenu.target.orderIndex || 0) > 0
            onTriggered: root.moveOrderRequested(accountMenu.target.autoSwitchId || accountMenu.target.id, -1, root.currentAutoSwitchIds())
        }
        AccountMenuItem {
            objectName: "accountMoveDownItem-" + root.kind
            text: "下移切号顺位"
            visible: (root.accounts || []).length >= 2
            enabled: !root.busy && (accountMenu.target.orderIndex || 0) < (root.accounts || []).length - 1
            onTriggered: root.moveOrderRequested(accountMenu.target.autoSwitchId || accountMenu.target.id, 1, root.currentAutoSwitchIds())
        }
        AccountMenuItem {
            text: "重命名"
            visible: accountMenu.target.canRename === true
            enabled: !root.busy
            onTriggered: root.renameRequested(accountMenu.target.id, accountMenu.target.label || "")
        }
        AccountMenuItem {
            text: "重新登录"
            visible: accountMenu.target.canReauth === true
            enabled: !root.busy
            onTriggered: root.reauthRequested(accountMenu.target.id)
        }
        AccountMenuItem {
            text: "移除账号"
            danger: true
            visible: accountMenu.target.canRemove === true
            enabled: !root.busy && (accountMenu.target.active !== true || (root.accounts || []).length <= 1)
            onTriggered: root.removeRequested(accountMenu.target.id, accountMenu.target.label || "")
        }
    }
}
