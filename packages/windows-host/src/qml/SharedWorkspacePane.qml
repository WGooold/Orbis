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
                        text: "共享文件工作区"
                        font.pixelSize: Theme.bodyStrong
                        font.weight: Font.DemiBold
                        color: Theme.ink
                    }
                    Label {
                        text: "开启共享的文件夹可在手机端像电脑资源管理器一样浏览、预览并引用提问；更改设置后手机端实时同步。"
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
                text: "点击右上角「添加文件夹」选择一个目录，手机端连接这台电脑后即可像本地文件夹一样浏览图片、代码与文档，并直接围绕文件提问。"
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
            readonly property bool isEnabled: modelData.enabled !== false
            readonly property bool isWritable: modelData.readOnly === false
            Layout.fillWidth: true

            ColumnLayout {
                Layout.fillWidth: true
                spacing: 12

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 14

                    SymbolIcon {
                        name: "folder"
                        color: !modelData.available ? Theme.danger : (isEnabled ? Theme.accent : Theme.inkFaint)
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
                                color: isEnabled ? Theme.ink : Theme.inkMuted
                                elide: Text.ElideRight
                            }
                            Label {
                                text: !isEnabled ? "已暂停共享" : (isWritable ? "可读写" : "仅查看")
                                font.pixelSize: Theme.caption
                                color: !isEnabled ? Theme.inkFaint : (isWritable ? Theme.accent : Theme.inkMuted)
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

                    RowLayout {
                        spacing: 8
                        Label {
                            text: "开放给手机"
                            font.pixelSize: Theme.caption
                            color: Theme.inkMuted
                        }
                        AgentLatch {
                            powered: isEnabled
                            enabled: host.bridgeReady && !host.sharedWorkspacesLoading
                            onClicked: host.updateSharedWorkspace(modelData.id, { "enabled": !isEnabled })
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

                RowLayout {
                    Layout.fillWidth: true
                    spacing: 12
                    visible: isEnabled

                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 2
                        Label {
                            text: "允许手机端上传与重命名"
                            font.pixelSize: Theme.label
                            font.weight: Font.Medium
                            color: Theme.ink
                        }
                        Label {
                            text: isWritable ? "手机端可将照片与文件上传到此目录，或重命名现有文件" : "关闭时手机端仅可浏览、预览、保存与引用提问"
                            font.pixelSize: Theme.caption
                            color: Theme.inkMuted
                            wrapMode: Text.WordWrap
                            Layout.fillWidth: true
                        }
                    }

                    AgentLatch {
                        powered: isWritable
                        enabled: host.bridgeReady && !host.sharedWorkspacesLoading
                        onClicked: host.updateSharedWorkspace(modelData.id, { "readOnly": isWritable })
                    }
                }
            }
        }
    }
}
