import SwiftUI
import UIKit

struct ToolDetailView: View {
    @OrbisDismiss private var dismiss
    @OrbisRetire private var retire
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var reader: ToolContentReader
    let presentation: ToolContentReader.PresentationToken
    let context: ChatReadContext
    let title: String
    var summary: ToolSummary? = nil
    var onSelectPart: ((String) -> Void)? = nil
    private var admitsRead: Bool { reader.isCurrent(presentation) && context.admitsRead }
    private var selectableParts: [ToolPart] {
        summary?.contents.filter { $0.availability != "absent" } ?? []
    }
    var body: some View {
        let p = OrbisPalette(scheme)
        let activePart = reader.locator?.part ?? "output"
        VStack(spacing: 16) {
            OrbisPageHeader(title: title, closes: true, back: {
                if reader.isCurrent(presentation) { dismiss() } else { retire() }
            }) {
                OrbisCopyButton(label: L10n.tr("复制已读取内容"), size: 40) {
                    reader.isCurrent(presentation) ? reader.text : ""
                }.disabled(reader.text.isEmpty)
            }
            if let onSelectPart, selectableParts.count > 1 {
                HStack(spacing: 8) {
                    ForEach(selectableParts, id: \.part) { part in
                        let selected = part.part == activePart
                        let enabled = admitsRead && part.readCapability != "none" && ["readable", "pending"].contains(part.availability)
                        Button {
                            if !selected && enabled { onSelectPart(part.part) }
                        } label: {
                            Text(toolPartTitle(part.part))
                                .font(.orbisCaption(selected ? .semibold : .medium))
                                .foregroundStyle(selected ? p.accent : p.secondary)
                                .padding(.horizontal, 12).padding(.vertical, 6)
                                .background(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .fill(selected ? p.accentSoft : Color.clear)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!enabled)
                    }
                    Spacer(minLength: 0)
                }.padding(.horizontal, 24)
            }
            HStack {
                Text(toolPartTitle(activePart)).font(.orbisLabel(.semibold))
                if let summary {
                    if let duration = summary.durationMs {
                        Text(String(format: "%.1fs", Double(duration) / 1000))
                            .font(.orbisCaption(mono: true)).foregroundStyle(p.secondary)
                    }
                    if let code = summary.exitCode {
                        Text(L10n.tr("退出码 {0}", code))
                            .font(.orbisCaption(mono: true))
                            .foregroundStyle(code == 0 ? p.secondary : p.error)
                    }
                }
                Spacer()
                Text(L10n.tr("已读取至 {0}", byteCount(reader.throughOffset))).font(.orbisCaption()).foregroundStyle(p.secondary)
            }.padding(.horizontal, 24)
            if reader.discardedPrefix { OrbisStatusWithInfo(title: L10n.tr("较早内容已清空"), message: L10n.tr("已清空较早内容，当前只保留最近读取的 2 MiB。")).padding(.horizontal, 24) }
            if !reader.gaps.isEmpty { OrbisStatusWithInfo(title: L10n.tr("内容不完整"), message: L10n.tr("来源存在不可恢复的内容缺口，当前读取范围不代表完整输出。"), error: true).padding(.horizontal, 24) }
            ScrollView([.horizontal, .vertical]) {
                Text(reader.text.isEmpty ? (reader.loading ? L10n.tr("读取中…") : L10n.tr("当前范围没有文本内容。")) : reader.text)
                    .font(.orbisCaption(mono: true)).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .topLeading).padding(18)
            }.neuSurface(inset: true, radius: 16, intensity: 0.4).padding(.horizontal, 20)
            // One footer slot of fixed height: loading, paging and the end state replace each other in place.
            Group {
                if let error = reader.error {
                    VStack(spacing: 12) {
                        OrbisNotice(text: error, error: true)
                        OrbisActionButton(title: L10n.tr("重新读取"), symbol: "arrow.clockwise") {
                            if admitsRead { reader.retry(expected: presentation) }
                        }.disabled(!admitsRead)
                    }
                } else if reader.nextCursor != nil {
                    OrbisActionButton(title: reader.loading ? L10n.tr("正在读取…") : L10n.tr("读取下一页"), symbol: "arrow.down") {
                        if admitsRead { reader.loadNext(expected: presentation) }
                    }.disabled(!admitsRead || reader.loading || reader.exporting)
                } else if reader.loading {
                    ProgressView().controlSize(.small)
                } else {
                    Text(reader.final ? L10n.tr("已到当前读取范围末尾") : L10n.tr("等待更多输出")).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                }
            }.frame(maxWidth: .infinity, minHeight: 52).padding(.horizontal, 24)
            if reader.exporting {
                ProgressView(L10n.tr("正在导出，{0}", byteCount(reader.exportedBytes))).font(.orbisCaption()).accessibilityIdentifier("tool-export-progress")
                OrbisActionButton(title: L10n.tr("取消导出"), symbol: "xmark") { reader.cancelExport(expected: presentation) }.padding(.horizontal, 24)
            } else {
                HStack(spacing: 12) {
                    OrbisActionButton(title: L10n.tr("导出当前部分"), symbol: "square.and.arrow.down", action: export).disabled(!admitsRead || reader.loading).accessibilityIdentifier("tool-export")
                    if reader.exportComplete, let path = reader.exportedPath {
                        ShareLink(item: URL(fileURLWithPath: path)) { Label(L10n.tr("分享导出文件"), systemImage: "square.and.arrow.up").font(.orbisCaption()).frame(minHeight: 48) }
                            .buttonStyle(NeuButtonStyle()).accessibilityIdentifier("tool-export-share")
                    }
                }.padding(.horizontal, 24)
                if reader.exportComplete { Text(L10n.tr("已导出 {0}", byteCount(reader.exportedBytes))).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary) }
            }
            Toggle(L10n.tr("跟随输出"), isOn: Binding(get: { reader.following }, set: { enabled in
                if !enabled || admitsRead { reader.follow(enabled, expected: presentation) }
            }))
                .toggleStyle(NeuToggleStyle())
                .font(.orbisBody()).padding(.horizontal, 24).padding(.bottom, 24).disabled(!admitsRead || reader.exporting || (reader.final && reader.nextCursor == nil))
        }.background(OrbisPalette(scheme).base.ignoresSafeArea())
            .opacity(reader.isCurrent(presentation) ? 1 : 0).disabled(!reader.isCurrent(presentation))
            .onDisappear { reader.close(expected: presentation) }
            .onChange(of: scenePhase) { _, phase in if phase != .active { reader.close(expected: presentation); retire() } }
            .onChange(of: reader.currentPresentation) { _, _ in if !reader.isCurrent(presentation) { retire() } }
    }
    private func export() {
        guard admitsRead, let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        reader.export(to: documents.appendingPathComponent("Tool Exports", isDirectory: true).appendingPathComponent("tool-" + UUID().uuidString + ".txt"), expected: presentation)
    }
}

struct LiveToolsView: View {
    @ObservedObject var inventory: ToolInventories
    let runtimeId: String
    let context: ChatReadContext
    var body: some View {
        let loading = inventory.loading.contains(runtimeId), error = inventory.errors[runtimeId]
        // Nothing at all when idle: an empty stack would still take a row of list spacing above the composer.
        if loading || error != nil {
            VStack(alignment: .leading, spacing: 12) {
                if loading { ProgressView(L10n.tr("正在同步工具活动…")).font(.orbisCaption()) }
                if let error {
                    OrbisNotice(text: error, error: true)
                    OrbisActionButton(title: L10n.tr("重试工具清单"), symbol: "arrow.clockwise") {
                        if context.admitsRead { inventory.retry(runtimeId) }
                    }.disabled(!context.admitsRead)
                }
            }
        }
    }
}

func toolPartTitle(_ part: String) -> String {
    switch part { case "arguments": return L10n.tr("参数"); case "result": return L10n.tr("结果"); default: return L10n.tr("输出") }
}
