import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs

ColumnLayout {
    id: root
    Layout.fillWidth: true
    spacing: 16

    FolderDialog {
        id: sharedFolderDialog
        title: "选择要共享给手机端浏览的文件夹"
        onAccepted: {
            host.addSharedWorkspace(selectedFolder.toString())
        }
    }

    Card {
        Layout.fillWidth: true
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 12

            RowLayout {
                Layout.fillWidth: true
                spacing: 12

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4
                    Label {
                        text: "共享文件夹"
                        font.pixelSize: Theme.bodyStrong
                        font.weight: Font.DemiBold
                        color: Theme.ink
                    }
                    Label {
                        text: "手机端只能浏览和预览已授权的目录，未选中的本地路径不会对外暴露。"
                        font.pixelSize: Theme.label
                        color: Theme.inkMuted
                        wrapMode: Text.WordWrap
                        Layout.fillWidth: true
                    }
                }

                ActionButton {
                    text: "刷新"
                    symbol: "refresh"
                    enabled: host.bridgeReady && !host.sharedWorkspacesLoading
                    onClicked: host.refreshSharedWorkspaces()
                }

                ActionButton {
                    text: "添加文件夹"
                    symbol: "add"
                    primary: true
                    enabled: host.bridgeReady && !host.sharedWorkspacesLoading
                    onClicked: sharedFolderDialog.open()
                }
            }

            Label {
                visible: host.sharedWorkspaceError.length > 0
                text: host.sharedWorkspaceError
                color: Theme.danger
                font.pixelSize: Theme.label
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
        }
    }

    Card {
        Layout.fillWidth: true
        visible: host.sharedWorkspaces.length === 0
        ColumnLayout {
            Layout.fillWidth: true
            spacing: 8
            Label {
                text: "尚未添加共享文件夹"
                font.pixelSize: Theme.bodyStrong
                font.weight: Font.DemiBold
                color: Theme.ink
            }
            Label {
                text: "点击右上角「添加文件夹」选择一个目录，手机端连接这台电脑后即可像本地文件夹一样浏览和预览图片与文档。"
                font.pixelSize: Theme.label
                color: Theme.inkMuted
                wrapMode: Text.WordWrap
                Layout.fillWidth: true
            }
        }
    }

    Repeater {
        model: host.sharedWorkspaces
        delegate: Card {
            required property var modelData
            Layout.fillWidth: true

            RowLayout {
                Layout.fillWidth: true
                spacing: 14

                SymbolIcon {
                    name: "folder"
                    color: modelData.available ? Theme.accent : Theme.danger
                    Layout.preferredWidth: Theme.iconMd
                    Layout.preferredHeight: Theme.iconMd
                }

                ColumnLayout {
                    Layout.fillWidth: true
                    spacing: 4

                    RowLayout {
                        spacing: 8
                        Label {
                            text: modelData.name || ""
                            font.pixelSize: Theme.bodyStrong
                            font.weight: Font.DemiBold
                            color: Theme.ink
                            elide: Text.ElideRight
                        }
                        Label {
                            text: modelData.readOnly ? "仅查看" : "可读写"
                            font.pixelSize: Theme.caption
                            color: Theme.inkMuted
                        }
                        Label {
                            visible: !modelData.available
                            text: "目录不可用"
                            font.pixelSize: Theme.caption
                            color: Theme.danger
                        }
                    }

                    Label {
                        text: modelData.path || ""
                        font.family: Theme.monoFont
                        font.pixelSize: Theme.caption
                        color: Theme.inkMuted
                        elide: Text.ElideMiddle
                        Layout.fillWidth: true
                    }
                }

                ActionButton {
                    text: "移除"
                    symbol: "delete"
                    danger: true
                    enabled: host.bridgeReady && !host.sharedWorkspacesLoading
                    onClicked: host.removeSharedWorkspace(modelData.id)
                }
            }
        }
    }
}
