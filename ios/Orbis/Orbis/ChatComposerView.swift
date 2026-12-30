import SwiftUI
import Observation
import PhotosUI
import UniformTypeIdentifiers

@MainActor @Observable
final class ChatComposerFocus {
    var focused = false
}

/// The composer's own copy of a draft, valid while it targets the same session and the store has not
/// written that draft since. Updating `text` in place during normal prose typing keeps the latest
/// value available to submission and programmatic updates without invalidating `ChatComposerView.body`
/// on every character.
@MainActor
private final class ComposerDraftStorage {
    var key = ""
    var revision = -1
    var programmaticRevision = 0
    var programmaticSelectionUTF16: Int?
    var lastUserSelectionUTF16: Int?
    var measuredHeight = 0
    var text = ""

    func resolve(identity: String, draftRevision: Int, fallback: @autoclosure () -> String) -> String {
        if key == identity && revision == draftRevision { return text }
        let loaded = fallback()
        key = identity
        revision = draftRevision
        programmaticSelectionUTF16 = nil
        lastUserSelectionUTF16 = nil
        text = loaded
        return loaded
    }

    func updateFromUser(identity: String, draftRevision: Int, text: String, height: Int, selectionUTF16: Int? = nil) {
        key = identity
        revision = draftRevision
        programmaticSelectionUTF16 = nil
        lastUserSelectionUTF16 = selectionUTF16
        self.text = text
        measuredHeight = height
    }

    func updateProgrammatically(identity: String, draftRevision: Int, text: String, selectionUTF16: Int? = nil) {
        key = identity
        revision = draftRevision
        programmaticRevision &+= 1
        programmaticSelectionUTF16 = selectionUTF16
        if let selectionUTF16 {
            lastUserSelectionUTF16 = selectionUTF16
        }
        self.text = text
    }
}

private struct ComposerDraftPresentation: Equatable {
    let key: String
    let revision: Int
    let programmaticRevision: Int
    let measuredHeight: Int
    let isEmpty: Bool
    let hasText: Bool
    /// Non-nil only when the trimmed draft starts with "/". Normal prose keystrokes
    /// keep this nil so characters after the first do not re-render the composer subtree.
    let slashText: String?

    init(key: String, revision: Int, programmaticRevision: Int, measuredHeight: Int, text: String) {
        self.key = key
        self.revision = revision
        self.programmaticRevision = programmaticRevision
        self.measuredHeight = measuredHeight
        self.isEmpty = text.isEmpty
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hasText = !trimmed.isEmpty
        self.slashText = trimmed.hasPrefix("/") ? text : nil
    }
}

/// IOS-CHAT-01: editor state and its local presentation belong to this subtree. A keystroke
/// persists through HostConnection without invalidating ChatView's transcript/navigation state.
private struct ChatFileSelection {
    let actions: ChatSessionActions
    let capacity: Int
}

private struct ChatPhotoFile: Transferable {
    let directory: URL
    let fileURL: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            try Self.copy(received.file)
        }
        FileRepresentation(importedContentType: .movie) { received in
            try Self.copy(received.file)
        }
    }

    private static func copy(_ source: URL) throws -> ChatPhotoFile {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("orbis-photo-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let fileName = source.lastPathComponent.isEmpty ? "photo.dat" : source.lastPathComponent
        let destination = directory.appendingPathComponent(fileName)
        do {
            try FileManager.default.copyItem(at: source, to: destination)
            return ChatPhotoFile(directory: directory, fileURL: destination)
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }
}

/// IOS-CHAT-03: every finite row width reaches the same native editor with a
/// definite remaining width and an unspecified height.
private struct ChatComposerRowLayout: Layout {
    struct Measurement {
        let geometry: ChatComposerRowGeometry
        let editorProposal: ProposedViewSize
    }
    typealias Cache = ChatComposerRowCache<Measurement>

    func makeCache(subviews: Subviews) -> Cache { Cache() }

    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        // Text, marked text, intrinsic metrics and environment changes can all
        // invalidate a LayoutSubview. A draft token cannot stand in for this lifecycle.
        cache.invalidate()
        ChatDebugProbes.composerInvalidated()
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        ChatDebugProbes.composerRequested(proposal)
        return measurement(width: proposal.width, subviews: subviews, cache: &cache)?.geometry.size ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        guard let measured = measurement(width: bounds.width, subviews: subviews, cache: &cache) else { return }
        let geometry = measured.geometry
        let origin = CGPoint(x: bounds.minX, y: bounds.maxY - geometry.size.height)
        subviews[0].place(at: CGPoint(x: origin.x + geometry.leading.minX, y: origin.y + geometry.leading.minY),
                          anchor: .topLeading, proposal: ProposedViewSize(geometry.leading.size))
        // Preserve the measuring proposal. Pinning the measured height here would
        // send a second, different proposal through the multiline TextField.
        subviews[1].place(at: CGPoint(x: origin.x + geometry.editor.minX, y: origin.y + geometry.editor.minY),
                          anchor: .topLeading, proposal: measured.editorProposal)
        subviews[2].place(at: CGPoint(x: origin.x + geometry.trailing.minX, y: origin.y + geometry.trailing.minY),
                          anchor: .topLeading, proposal: ProposedViewSize(geometry.trailing.size))
        ChatDebugProbes.composerPlaced(geometry, in: bounds, editorProposal: measured.editorProposal)
    }

    private func measurement(width proposedWidth: CGFloat?, subviews: Subviews, cache: inout Cache) -> Measurement? {
        guard subviews.count == 3 else { return nil }
        let width = ChatComposerRowGeometry.finiteWidth(proposedWidth)
        if let measured = cache.value(for: width) {
            ChatDebugProbes.composerCacheHit()
            return measured
        }
        let leading = subviews[0].sizeThatFits(.unspecified)
        let trailing = subviews[2].sizeThatFits(.unspecified)
        // Unspecified/infinite parent-width probes legitimately ask for the native
        // ideal width. Final placement always uses its finite allocated width.
        let editorProposal = ProposedViewSize(width: ChatComposerRowGeometry.editorWidth(in: width, leading: leading, trailing: trailing), height: nil)
        let editor = subviews[1].sizeThatFits(editorProposal)
        ChatDebugProbes.composerMeasured(editorProposal, size: editor)
        let measured = Measurement(geometry: ChatComposerRowGeometry(proposedWidth: width, leading: leading, editor: editor, trailing: trailing),
                                   editorProposal: editorProposal)
        cache.store(measured, for: width)
        return measured
    }
}

struct ChatComposerView: View, Equatable {
    @EnvironmentObject private var overlay: OrbisOverlay
    let model: ChatScreenModel
    let actions: ChatSessionActions
    let fallbackRuntime: RuntimeSummary
    private var target: ChatActionContext { actions.target }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.orbisFoldReading) private var foldReading
    @Environment(\.orbisShowPromptSuggestions) private var showPromptSuggestions
    @Environment(\.orbisIsBotMainChat) private var isBotMainChat
    @Environment(\.orbisBotFormationCoordinator) private var botFormationCoordinator
    @Environment(\.sharedWorkspacePresentation) private var sharedWorkspaceState
    let composerFocus: ChatComposerFocus
    let sendFlight: MessageSendFlight
    let onHistory: () -> Void
    let onAcceptedSend: (Set<String>) -> Void
    @State private var selectedCommand: String?
    @State private var deliveryChoices = false
    @State private var permissionsOpen = false
    @State private var computerPathPickerOpen = false
    @State private var pathPickerOwner: HostConnection?
    @State private var pendingPathTriggerRange: NSRange?
    @State private var mcpPickerOpen = false
    @State private var pendingMcpTriggerRange: NSRange?
    @State private var filePickerOpen = false
    @State private var photoPickerOpen = false
    @State private var photoPickerItems: [PhotosPickerItem] = []
    @State private var draftStorage = ComposerDraftStorage()
    @State private var draftPresentation: ComposerDraftPresentation?
    @State private var fileSelection: ChatFileSelection?
    @State private var photoSelection: ChatFileSelection?
    @State private var photoLoadTask: Task<Void, Never>?
    @State private var voiceInput = VoiceInputController()
    @State private var voiceBarMode = false
    @State private var voiceHoldFromFullBar = true
    @State private var voiceDirectSendPending = false
    @State private var voiceSavedDraft: String?
    @State private var voicePreStartDraft: String?
    @State private var voiceTappedWhileHandsFree = false
    @State private var voiceCleanupStatus: String?
    @State private var voiceCleanupRawDraft: String?
    @State private var voiceCleanupCleanedDraft: String?
    @State private var stopConfirmArmed = false
    @State private var stopConfirmTask: Task<Void, Never>?
    @State private var dismissedSuggestionTurnId: String?

    private var facts: ChatComposerState { model.composer }
    private var runtime: ChatComposerRuntimeFacts { facts.runtime ?? ChatComposerRuntimeFacts(fallbackRuntime) }
    private var transfers: FileTransfers { target.owner.transfers }
    private var kind: String? { facts.kind }
    private var claudeComposer: Bool { kind == "claude" }
    private var kimiComposer: Bool { isKimiCode(kind: kind, id: runtime.runtimeId) }
    private var geminiWebComposer: Bool { kind == "geminiWeb" || runtime.runtimeId.hasPrefix("gemini-web:") }
    private var textOnly: Bool { kimiComposer || kind == "openclaw" }
    private var accent: Color { isBotMainChat ? OrbisPalette(scheme).accent : OrbisPalette(scheme).agent(kind) }
    /// PERF-12 / IOS-CHAT-01: typed text belongs to the editor subtree and persists without
    /// invalidating the transcript owner. A store-originated draft (command result, restored copy,
    /// launch) advances `draftRevision` and replaces it.
    private var currentDraft: String {
        let _ = draftPresentation
        return draftStorage.resolve(identity: facts.identity, draftRevision: facts.draftRevision, fallback: actions.draft)
    }
    private var activePresentation: ComposerDraftPresentation {
        let text = currentDraft
        if let draftPresentation, draftPresentation.key == facts.identity,
           draftPresentation.revision == facts.draftRevision {
            return draftPresentation
        }
        return ComposerDraftPresentation(key: facts.identity, revision: facts.draftRevision,
                                         programmaticRevision: draftStorage.programmaticRevision,
                                         measuredHeight: draftStorage.measuredHeight, text: text)
    }
    private var draft: Binding<String> {
        Binding(get: { currentDraft }, set: { setProgrammaticDraft($0) })
    }
    private var editorDraft: Binding<String> {
        Binding(get: { voiceInput.draft?.text ?? currentDraft }, set: { setProgrammaticDraft($0) })
    }
    private var hasText: Bool { !currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var slash: Bool { currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/") }
    private var command: SlashCommand? { facts.commands.first { $0.name == selectedCommand } }
    private var attachments: [FileTransfer] {
        kimiComposer ? [] : facts.attached
    }
    private var activePromptSuggestion: PromptSuggestion? {
        visiblePromptSuggestion(
            runtimeStatus: runtime.status,
            suggestion: runtime.promptSuggestion,
            showPromptSuggestions: showPromptSuggestions && actions.isCurrent && facts.canSend && !facts.preparing,
            currentDraft: activePresentation.isEmpty ? currentDraft : "non-empty",
            hasAttachments: !attachments.isEmpty,
            hasPendingActions: !facts.pendingActions.isEmpty,
            hasQueuedMessages: false,
            isVoiceActive: voiceInput.isActive || voiceBarMode,
            dismissedTurnId: dismissedSuggestionTurnId
        )
    }
    private var canSubmit: Bool {
        // ADR-0049 §6.2：附件还在上传也可以发送，消息先等上传完成；失败或取消的附件需要先处理。
        guard facts.canSend, !voiceInput.isActive, !facts.preparing, !kimiComposer || runtime.status != "running",
              attachments.allSatisfy({ !["failed", "cancelled"].contains($0.status) }),
              hasText || !attachments.isEmpty else { return false }
        if textOnly { return hasText && !slash && runtime.status != "running" }
        if slash {
            guard let command, currentDraft.hasPrefix("/" + command.name), facts.pendingActions.isEmpty else { return false }
            return command.argument?.required != true || !commandArguments(command).isEmpty
        }
        return true
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.actions == rhs.actions &&
            lhs.composerFocus === rhs.composerFocus && lhs.sendFlight === rhs.sendFlight
    }
    var body: some View {
        let _ = ChatSchedulingTrace.regionBody(.composer)
        let _ = ChatDebugProbes.rendered(.composer)
        return Group {
            if facts.cached { cachedComposer } else { editor }
        }
    }

    private var editor: some View {
        let p = OrbisPalette(scheme)
        let focused = composerFocus.focused
        return VStack(spacing: 0) {
            if let tasks = runtime.backgroundTasks, tasks.visible {
                BackgroundTasksView(tasks: tasks).id("\(runtime.runtimeId):\(runtime.sessionId ?? "")")
            }
            if let percent = contextUsagePercent(runtime.contextUsage), facts.contextReady {
                GeometryReader { geometry in
                    Rectangle().fill(accent.opacity(0.15))
                        .overlay(alignment: .leading) { Rectangle().fill(percent >= 90 ? p.error : accent).frame(width: geometry.size.width * min(100, max(0, percent)) / 100) }
                }.frame(height: 2).accessibilityLabel(L10n.tr("上下文已使用 {0}%", Int(percent)))
            } else { Color.clear.frame(height: 2) }
            QueuedMessagesView(model: model, actions: actions, runtimeId: runtime.runtimeId).equatable()
            OrbisCollapse(expanded: deliveryChoices && !textOnly && !geminiWebComposer) {
                HStack(spacing: 12) {
                    OrbisActionButton(title: deliveryTitle("followUp"), tint: accent) { submit(delivery: "followUp") }
                    OrbisActionButton(title: deliveryTitle("steer"), tint: accent) { submit(delivery: "steer") }
                }.padding(.horizontal, 16).padding(.top, 10)
            }
            if stopConfirmArmed && !voiceInput.isActive && runtime.status == "running" && (textOnly || (!hasText && attachments.isEmpty)) {
                HStack {
                    Spacer(minLength: 0)
                    Text(L10n.tr("再点一次确认停止"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.error)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(p.error.opacity(0.12), in: Capsule())
                        .accessibilityIdentifier("stop-confirm-banner")
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
            }
            if !slash {
                if isBotMainChat {
                    if let permissions = runtime.permissionManagement {
                        HStack(spacing: 12) {
                            Spacer(minLength: 0)
                            OrbisMotionButton { composerFocus.focused = false; permissionsOpen = true } label: {
                                HStack(spacing: 5) {
                                    OrbisActionSymbol(systemName: "shield.lefthalf.filled")
                                    Text(L10n.hostSummary(permissions.summary)).lineLimit(1)
                                    OrbisActionSymbol(systemName: "chevron.right").imageScale(.small)
                                }.font(.orbisCaption()).frame(minHeight: 32)
                                    .foregroundStyle(permissions.tone == "problem" ? p.error : accent)
                                    .contentShape(Rectangle().inset(by: -6))
                            }.buttonStyle(.plain)
                                .accessibilityIdentifier("chat-permissions-button")
                                .accessibilityLabel(L10n.tr("会话权限：{0}", L10n.hostSummary(permissions.summary)))
                        }
                        .padding(.horizontal, 20).padding(.top, 4)
                    }
                } else {
                    // One line of session context between the transcript and the field: directory,
                    // branch, permissions. The path gives way first; the branch keeps its name.
                    HStack(spacing: 12) {
                        HStack(spacing: 12) {
                            Label(runtime.cwd, systemImage: "folder").lineLimit(1).truncationMode(.middle)
                            OrbisMotionButton {
                                guard actions.isCurrent else { return }
                                ChatDebugProbes.advanceViewport()
                                actions.refreshWorkingBranch()
                            } label: {
                                Label { Text(branchTitle) } icon: { OrbisActionSymbol(systemName: "point.3.connected.trianglepath.dotted") }.lineLimit(1)
                            }.buttonStyle(.plain).layoutPriority(1).accessibilityLabel(L10n.tr("刷新 Git 工作分支，") + branchTitle)
                        }.font(.orbisCaption(mono: true)).foregroundStyle(p.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if let permissions = runtime.permissionManagement {
                            OrbisMotionButton { composerFocus.focused = false; permissionsOpen = true } label: {
                                HStack(spacing: 5) {
                                    OrbisActionSymbol(systemName: "shield.lefthalf.filled")
                                    Text(L10n.hostSummary(permissions.summary)).lineLimit(1)
                                    OrbisActionSymbol(systemName: "chevron.right").imageScale(.small)
                                }.font(.orbisCaption()).frame(minHeight: 32)
                                    .foregroundStyle(permissions.tone == "problem" ? p.error : accent)
                                    .contentShape(Rectangle().inset(by: -6))
                            }.buttonStyle(.plain)
                                .accessibilityIdentifier("chat-permissions-button")
                                .accessibilityLabel(L10n.tr("会话权限：{0}", L10n.hostSummary(permissions.summary)))
                        }
                    }.frame(minHeight: 32).padding(.horizontal, 20).padding(.top, 6)
                }
            }
            if let error = facts.inputError {
                Label(error, systemImage: "exclamationmark.circle").font(.orbisCaption()).foregroundStyle(p.error)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 20).padding(.top, 6)
                    .accessibilityIdentifier("composer-error")
            }
            if let selectedCommand, let error = facts.menuErrors[selectedCommand] {
                HStack(alignment: .center, spacing: 8) {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.orbisCaption()).foregroundStyle(p.error)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    OrbisTextButton(title: L10n.tr("重试")) { actions.loadMenuOptions(selectedCommand) }
                        .fixedSize(horizontal: true, vertical: false)
                }.padding(.horizontal, 20).padding(.top, 6)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("composer-menu-error")
            }
            if voiceInput.isListening || voiceInput.isFinishing || voiceInput.errorMessage != nil || voiceCleanupStatus != nil {
                chatVoiceStatusCapsule(palette: p)
                    .padding(.horizontal, 14)
                    .padding(.top, 4)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("voice-input-status")
            }
            if !textOnly { AttachmentStrip(actions: actions, tasks: facts.attached, preparing: facts.preparing) }
            if slash && !textOnly && !voiceInput.isActive { SlashPickerView(commands: facts.commands, selected: $selectedCommand, input: draft, onHistory: onHistory).padding(.top, 10) }
            if isBotMainChat {
                OrbisBotChatDecisionDock(connection: actions.connection)
                VStack(spacing: 0) {
                    if voiceBarMode {
                        if hasText && !voiceInput.isActive {
                            Text(currentDraft)
                                .font(.orbisBody())
                                .foregroundStyle(p.text)
                                .lineLimit(2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 2)
                                .contentShape(Rectangle())
                                .onTapGesture {
                                    OrbisHaptics.selectionChanged()
                                    voiceBarMode = false
                                    composerFocus.focused = true
                                }
                        }
                        holdToTalkBar
                            .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 6)
                    } else {
                        draftField
                            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 4)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(minHeight: 40)
                    }

                    HStack(alignment: .center, spacing: 4) {
                        if foldReading && focused && !voiceBarMode {
                            OrbisIconButton(symbol: "keyboard.chevron.compact.down",
                                            label: L10n.tr("收起键盘"), tint: accent, compact: true) {
                                composerFocus.focused = false
                            }
                        } else if !textOnly {
                            attachmentMenu
                        }
                        if let coord = botFormationCoordinator {
                            OrbisBotCoordinatorFormationSelector(
                                coordinator: coord,
                                enabled: facts.canSend && !voiceInput.isActive
                            )
                        }
                        if voiceBarMode && !voiceInput.isActive {
                            Button {
                                OrbisHaptics.selectionChanged()
                                _ = voiceInput.cycleLanguage()
                            } label: {
                                Text(voiceInput.language.badge)
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(accent)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(p.lift, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        Spacer(minLength: 0)
                        if let suggestion = activePromptSuggestion {
                            promptSuggestionAcceptButton(suggestion)
                        }
                        if voiceBarMode {
                            keyboardModeButton(compact: true)
                        } else {
                            voiceButton
                        }
                        submitButton
                    }
                    .padding(.horizontal, 4).padding(.bottom, 4)
                }
                .neuSurface(inset: true, radius: 24, intensity: 0.45, concentric: false, press: false)
                .orbisAgentAuraWell(
                    active: !voiceInput.isListening && model.visualActivity.ink == .waiting,
                    tint: accent,
                    focused: focused,
                    radius: 24
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .strokeBorder(focused ? accent.opacity(0.65) : .clear, lineWidth: 1.5)
                )
                .orbisAnchor(sendFlight.composer)
                .padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 12)
            } else if voiceBarMode {
                VStack(spacing: 4) {
                    if hasText && !voiceInput.isActive {
                        HStack(spacing: 8) {
                            Text(currentDraft)
                                .font(.orbisCaption())
                                .foregroundStyle(p.text)
                                .lineLimit(2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(L10n.tr("编辑"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(accent)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(p.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .padding(.horizontal, 14)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            OrbisHaptics.selectionChanged()
                            voiceBarMode = false
                            composerFocus.focused = true
                        }
                    }
                    HStack(alignment: .bottom, spacing: 8) {
                        if !textOnly {
                            attachmentMenu
                        }
                        keyboardModeButton(compact: false)
                        holdToTalkBar
                            .frame(maxWidth: .infinity)
                            .orbisAnchor(sendFlight.composer)
                        submitButton
                    }
                    .padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 12)
                }
            } else {
                ChatComposerRowLayout {
                    if foldReading && focused {
                        OrbisIconButton(symbol: "keyboard.chevron.compact.down",
                                        label: L10n.tr("收起键盘"), tint: accent) {
                            composerFocus.focused = false
                        }
                    } else if textOnly {
                        Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
                    } else {
                        attachmentMenu
                    }
                    draftField
                        .padding(.horizontal, 16)
                        .padding(.vertical, 16)
                        .padding(.trailing, activePromptSuggestion != nil ? 76 : 40)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(minHeight: 56)
                        .orbisField(focused: focused)
                        .orbisAgentAuraWell(
                            active: !voiceInput.isListening && model.visualActivity.ink == .waiting,
                            tint: accent,
                            focused: focused,
                            radius: OrbisRadius.control
                        )
                        .orbisAnchor(sendFlight.composer)
                        .overlay(alignment: .trailing) {
                            HStack(spacing: 0) {
                                if let suggestion = activePromptSuggestion {
                                    promptSuggestionAcceptButton(suggestion)
                                }
                                voiceButton
                            }
                            .padding(.trailing, 2)
                        }
                    submitButton
                }.padding(.horizontal, 12).padding(.top, 6).padding(.bottom, 12)
            }
        }.padding(.top, 4).background(p.base)
            .fileImporter(isPresented: $filePickerOpen, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                guard !textOnly, let selection = fileSelection else { fileSelection = nil; return }
                fileSelection = nil
                switch result {
                case .success(let urls): _ = selection.actions.upload(urls, capacity: selection.capacity)
                case .failure(let error): selection.actions.uploadFailed(error.localizedDescription)
                }
            }
            .fileDialogDefaultDirectory(.documentsDirectory)
            .photosPicker(
                isPresented: $photoPickerOpen,
                selection: $photoPickerItems,
                maxSelectionCount: max(1, 10 - attachments.count),
                matching: .any(of: [.images, .videos])
            )
            .onChange(of: photoPickerItems) { _, items in
                handlePhotoSelection(items)
            }
            .orbisBottomSheet(isPresented: $permissionsOpen) {
                PermissionsView(target: target, runtime: actions.runtime ?? fallbackRuntime).orbisSheet([.large])
            }
            .orbisBottomSheet(isPresented: $computerPathPickerOpen, onDismiss: {
                pathPickerOwner?.dismissDownloadBrowser()
                pathPickerOwner = nil
                pendingPathTriggerRange = nil
                if actions.isCurrent { composerFocus.focused = true }
            }) {
                if let owner = pathPickerOwner {
                    DownloadBrowserView(owner: owner, initialPath: runtime.cwd.isEmpty ? nil : runtime.cwd,
                                       onDismiss: { computerPathPickerOpen = false },
                                       onSelectPath: selectComputerPath).orbisSheet([.large])
                }
            }
            .orbisBottomSheet(isPresented: $mcpPickerOpen, onDismiss: {
                pendingMcpTriggerRange = nil
                if actions.isCurrent { composerFocus.focused = true }
            }) {
                GeminiWebMcpPickerSheet(
                    candidates: geminiWebMcpCandidates,
                    accent: accent,
                    onSelect: { handle in
                        selectGeminiWebMcp(handle)
                        mcpPickerOpen = false
                    },
                    onDismiss: { mcpPickerOpen = false }
                ).orbisSheet([.medium, .large])
            }
            .task(id: command?.argument?.optionCatalog?.id) {
                guard actions.isCurrent, let command, target.runtimeId != nil else { return }
                actions.loadMenuOptions(command.name)
            }
            .onChange(of: selectedCommand) { old, _ in
                if actions.ownsRuntime, let old, target.runtimeId != nil { actions.cancelMenuOptions(old) }
            }
            .onDisappear {
                pathPickerOwner?.dismissDownloadBrowser()
                pathPickerOwner = nil
                pendingPathTriggerRange = nil
                computerPathPickerOpen = false
                pendingMcpTriggerRange = nil
                mcpPickerOpen = false
                voiceInput.cancel()
                voiceSavedDraft = nil
                cancelVoiceCleanup()
                photoLoadTask?.cancel()
                photoLoadTask = nil
                if actions.ownsRuntime, let selectedCommand, target.runtimeId != nil { actions.cancelMenuOptions(selectedCommand) }
            }
            .onChange(of: facts.identity) { _, _ in
                dismissedSuggestionTurnId = nil
                voiceInput.cancel()
                voiceSavedDraft = nil
                cancelVoiceCleanup()
            }
            .onChange(of: facts.draftRevision) { _, _ in
                voiceInput.cancel()
                voiceSavedDraft = nil
                cancelVoiceCleanup()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active && voiceInput.isListening { finishVoiceInput() }
            }
            .onChange(of: voiceInput.isListening, initial: true) { _, recording in model.visualActivity.recording = recording }
            .onDisappear { model.visualActivity.recording = false }
            .onChange(of: runtime.status) { _, status in if status != "running" { deliveryChoices = false } }
    }

    // The Bot toolbar has a different layout, not a different editor/IME, voice,
    // send or interrupt state machine.
    private var draftField: some View {
        let p = OrbisPalette(scheme)
        let presentation = activePresentation
        let focused = composerFocus.focused
        let suggestion = activePromptSuggestion
        let placeholder = isBotMainChat
            ? L10n.tr("向 {0} 发送指令或提问…", actions.connection.botSnapshot?.name ?? "Orbis Bot")
            : L10n.tr(textOnly ? "发给 {0}" : "发给 {0}，/ 命令", agentTitle(kind))
        return OrbisDraftEditor(text: editorDraft,
                                focused: Binding(get: { focused }, set: { if composerFocus.focused != $0 { composerFocus.focused = $0 } }),
                                placeholder: placeholder,
                                ghostSuggestionText: suggestion?.text,
                                ink: UIColor(p.text), placeholderInk: UIColor(p.secondary), tint: UIColor(accent),
                                font: .monospacedDigitSystemFont(ofSize: OrbisTextSize.body, weight: .regular),
                                lineFragmentPadding: 0, submitsOnSoftwareReturn: false, identifier: "chat-composer",
                                programmaticRevision: facts.draftRevision &+ presentation.programmaticRevision &+ voiceInput.draftRevision,
                                programmaticSelectionUTF16: draftStorage.programmaticSelectionUTF16,
                                measuredHeight: presentation.measuredHeight,
                                onEdit: { text, marked, height, selectionUTF16 in
                                    handleUserDraftEdit(text, marked: marked, height: height, selectionUTF16: selectionUTF16)
                                },
                                onAcceptSuggestion: suggestion.map { active in
                                    { acceptPromptSuggestion(active) }
                                },
                                onSubmit: handleReturnSubmit, onCancel: { composerFocus.focused = false })
    }

    private func promptSuggestionAcceptButton(_ suggestion: PromptSuggestion) -> some View {
        let p = OrbisPalette(scheme)
        return Button {
            acceptPromptSuggestion(suggestion)
        } label: {
            Image(systemName: "chevron.forward.2")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(accent.opacity(0.88))
                .frame(width: 30, height: 30)
                .background(p.lift.opacity(0.85), in: Circle())
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.tr("填入输入提示"))
        .accessibilityValue(suggestion.text)
        .accessibilityIdentifier("chat-accept-prompt-suggestion")
    }

    private func acceptPromptSuggestion(_ suggestion: PromptSuggestion) {
        guard actions.isCurrent else { return }
        OrbisHaptics.selectionChanged()
        dismissedSuggestionTurnId = suggestion.turnId
        setProgrammaticDraft(suggestion.text, selectionUTF16: suggestion.text.utf16.count)
        if !composerFocus.focused {
            composerFocus.focused = true
        }
    }

    @ViewBuilder
    private func chatVoiceStatusCapsule(palette p: OrbisPalette) -> some View {
        let isCancelling = voiceInput.isListening && voiceInput.captureMode == .hold && voiceInput.holdIntent == .cancel
        let activeTone = isCancelling ? p.error : accent
        let effectiveVoiceLevel = CGFloat(isCancelling ? voiceInput.audioLevel * 0.22 : voiceInput.audioLevel)

        HStack(spacing: 8) {
            if let err = voiceInput.errorMessage {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(p.error)
                Text(L10n.tr(err))
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(p.error)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if voiceInput.canRetryFailedCloud {
                    Button {
                        OrbisHaptics.selectionChanged()
                        voiceInput.retryFailedCloudUtterance()
                    } label: {
                        Text(L10n.tr("重转"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.onAccent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("chat-voice-retry")

                    Button {
                        OrbisHaptics.selectionChanged()
                        voiceInput.useLocalFallbackForFailedCloud()
                    } label: {
                        Text(L10n.tr("本机文本"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.text)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(p.base, in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    voiceInput.clearError()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("关闭"))
            } else if voiceInput.isListening || voiceInput.isFinishing {
                if voiceInput.isFinishing {
                    ProgressView()
                        .controlSize(.small)
                        .tint(accent)
                    Text(L10n.tr("正在整理语音"))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(p.secondary)
                    Spacer(minLength: 0)
                } else if voiceInput.captureMode == .hold {
                    let isSendingDirect = voiceInput.holdAction == .sendDirect
                    let fullLiveDraft = (voiceInput.draft?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(activeTone)
                                    .frame(width: 7, height: 7)
                                Text(L10n.tr("实时草稿"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(activeTone)
                            }
                            Spacer(minLength: 4)
                            Text(voiceInput.language.badge)
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(accent)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(p.base, in: Capsule())
                                .overlay(Capsule().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.8))
                            Text(formatVoiceElapsed(voiceInput.elapsedSeconds))
                                .font(.orbisCaption(.semibold).monospacedDigit())
                                .foregroundStyle(p.secondary)
                        }

                        VStack(alignment: .leading, spacing: 10) {
                            ScrollViewReader { proxy in
                                ScrollView(.vertical, showsIndicators: false) {
                                    Text(fullLiveDraft.isEmpty ? "\(L10n.tr("正在聆听，边说边出字…")) ▍" : "\(fullLiveDraft)▍")
                                        .font(.orbisBody(fullLiveDraft.isEmpty ? .regular : .medium))
                                        .foregroundStyle(fullLiveDraft.isEmpty ? p.secondary : p.text)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .id("live-draft-bottom")
                                }
                                .frame(minHeight: 38, maxHeight: 116)
                                .onChange(of: fullLiveDraft) { _, _ in
                                    proxy.scrollTo("live-draft-bottom", anchor: .bottom)
                                }
                            }

                            HStack(spacing: 0) {
                                Spacer(minLength: 0)
                                OrbisLiveVoiceWaveView(
                                    level: isCancelling ? voiceInput.audioLevel * 0.22 : voiceInput.audioLevel,
                                    tint: activeTone,
                                    barCount: 24,
                                    barWidth: 3.0,
                                    barSpacing: 2.6,
                                    height: 28
                                )
                                Spacer(minLength: 0)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .neuSurface(inset: true, radius: 16, intensity: 0.55)
                        .orbisAgentAuraWell(
                            active: voiceInput.isListening,
                            tint: activeTone,
                            voice: true,
                            voiceLevel: effectiveVoiceLevel,
                            radius: 16
                        )
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("chat-voice-live-draft")

                        HStack {
                            HStack(spacing: 4) {
                                Image(systemName: "xmark")
                                    .font(.system(size: 11, weight: .bold))
                                Text(L10n.tr(isCancelling ? "松开取消" : "左滑取消"))
                                    .font(.orbisCaption(.semibold))
                            }
                            .foregroundStyle(isCancelling ? Color.white : p.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(isCancelling ? p.error : p.base, in: Capsule())
                            .overlay(
                                Capsule()
                                    .strokeBorder(isCancelling ? p.error : p.outline.opacity(0.55), lineWidth: 0.8)
                            )

                            Spacer(minLength: 4)
                            Text(L10n.tr(isCancelling ? "松开手指即取消" : isSendingDirect ? "松手直接发送" : "松手转文字"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(activeTone)
                            Spacer(minLength: 4)

                            if facts.canSend && !facts.preparing {
                                HStack(spacing: 4) {
                                    Image(systemName: "arrow.up")
                                        .font(.system(size: 11, weight: .bold))
                                    Text(L10n.tr(isSendingDirect ? "松手发送" : voiceHoldFromFullBar ? "右滑发送" : "上滑发送"))
                                        .font(.orbisCaption(.semibold))
                                }
                                .foregroundStyle(isSendingDirect ? p.onAccent : p.secondary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(isSendingDirect ? accent : p.base, in: Capsule())
                                .overlay(
                                    Capsule()
                                        .strokeBorder(isSendingDirect ? accent : p.outline.opacity(0.55), lineWidth: 0.8)
                                )
                            }
                        }
                    }
                } else {
                    Button {
                        OrbisHaptics.selectionChanged()
                        cancelVoiceInputRestoringDraft()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 12, weight: .bold))
                            .foregroundStyle(p.error)
                            .frame(width: 30, height: 30)
                            .background(p.error.opacity(0.14), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("取消"))
                    .accessibilityIdentifier("chat-voice-cancel")

                    Button {
                        OrbisHaptics.selectionChanged()
                        _ = voiceInput.cycleLanguage()
                    } label: {
                        Text(voiceInput.language.badge)
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(p.base, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr(voiceInput.language.accessibilityKey))
                    .accessibilityIdentifier("chat-voice-lang")

                    Spacer(minLength: 4)
                    OrbisLiveVoiceWaveView(
                        level: voiceInput.audioLevel,
                        tint: accent,
                        barCount: 16,
                        height: 26
                    )
                    Text(formatVoiceElapsed(voiceInput.elapsedSeconds))
                        .font(.orbisCaption(.medium).monospacedDigit())
                        .foregroundStyle(p.secondary)
                    Spacer(minLength: 4)

                    Button {
                        OrbisHaptics.selectionChanged()
                        finishVoiceInput()
                    } label: {
                        Image(systemName: "checkmark")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(p.onAccent)
                            .frame(width: 30, height: 30)
                            .background(accent, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("完成"))
                    .accessibilityIdentifier("chat-voice-done")
                }
            } else if let status = voiceCleanupStatus {
                Image(systemName: "waveform.badge.magnifyingglass")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(accent)
                Text(L10n.tr(status))
                    .font(.orbisCaption())
                    .foregroundStyle(p.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if voiceCleanupCleanedDraft == currentDraft, let original = voiceCleanupRawDraft {
                    Button(L10n.tr("还原识别原文")) {
                        setProgrammaticDraft(original)
                        cancelVoiceCleanup()
                    }
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(accent)
                    .accessibilityIdentifier("voice-cleanup-restore")
                }
                Button {
                    cancelVoiceCleanup()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("关闭"))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, voiceInput.isListening ? 10 : 6)
        .frame(minHeight: voiceInput.isListening ? 50 : 32)
        .orbisFrostedFloater(radius: voiceInput.isListening ? 22 : 16)
    }

    private func formatVoiceElapsed(_ seconds: Int) -> String {
        let mins = max(0, seconds) / 60
        let secs = max(0, seconds) % 60
        return String(format: "%d:%02d", mins, secs)
    }

    private func keyboardModeButton(compact: Bool) -> some View {
        OrbisIconButton(symbol: "keyboard", label: L10n.tr("切换到键盘输入"), tint: accent, compact: compact) {
            if voiceInput.isListening { finishVoiceInput() }
            OrbisHaptics.selectionChanged()
            voiceBarMode = false
            composerFocus.focused = true
        }
        .accessibilityIdentifier("chat-keyboard-mode")
    }

    private var holdToTalkBar: some View {
        let p = OrbisPalette(scheme)
        let isHolding = voiceInput.isListening && voiceInput.captureMode == .hold
        let isCancelling = isHolding && voiceInput.holdAction == .cancel
        let isSendingDirect = isHolding && voiceInput.holdAction == .sendDirect
        let canTrigger = actions.isCurrent && !voiceInput.isFinishing
        let labelText = L10n.tr(
            voiceInput.isFinishing ? "正在整理语音" :
                isCancelling ? "松开 取消" :
                isSendingDirect ? "松手 发送" :
                isHolding ? "松开 结束" :
                hasText ? "按住 继续说话" : "按住 说话"
        )
        let labelColor: Color = !canTrigger ? p.faint : isCancelling ? p.error : isHolding ? accent : p.text
        let pedalWaveLevel: Float = isCancelling ? voiceInput.audioLevel * 0.2 : voiceInput.audioLevel
        return ZStack {
            HStack(spacing: 7) {
                if isHolding {
                    OrbisVoiceWaveformBars(level: pedalWaveLevel, tint: labelColor)
                } else {
                    Image(systemName: "mic.fill")
                        .font(.system(size: 16, weight: .semibold))
                }
                Text(labelText)
                    .font(.orbisBody(.semibold))
                    .lineLimit(1)
                if isHolding {
                    OrbisVoiceWaveformBars(level: pedalWaveLevel, tint: labelColor)
                }
            }
            .foregroundStyle(labelColor)
            .frame(maxWidth: .infinity)
            .frame(height: isBotMainChat ? 44 : 48)
            .neuSurface(inset: isHolding, radius: 24, intensity: 0.6, concentric: false, press: isHolding)

            if canTrigger {
                RemoteDesktopVoiceTouchOverlay(
                    accessibilityLabel: labelText,
                    accessibilityIdentifier: "chat-voice-hold-bar",
                    isSelected: isHolding,
                    onPressStart: { handleHoldBarPressStart() },
                    onPressDrag: { dx, dy in handleHoldBarPressDrag(dx: dx, dy: dy) },
                    onPressRelease: { _, _, _, _ in handleHoldBarPressRelease() },
                    onPressCancel: { handleChatVoicePressCancel() },
                    onAccessibilityActivate: { handleChatVoiceAccessibilityToggle() }
                )
                .frame(maxWidth: .infinity)
                .frame(height: isBotMainChat ? 44 : 48)
            }
        }
        .allowsHitTesting(canTrigger)
    }

    private var voiceButton: some View {
        let p = OrbisPalette(scheme)
        let active = voiceInput.isListening || voiceInput.isFinishing
        let symbol = active ? "stop.fill" : "mic.fill"
        let tintColor = voiceInput.isListening ? p.error : (isBotMainChat ? p.secondary : accent)
        let canTrigger = actions.isCurrent && !voiceInput.isFinishing
        return ZStack {
            OrbisMotionGlyph(symbol: symbol, size: 18, activation: 0)
                .foregroundStyle(canTrigger ? tintColor : p.faint)
                .frame(width: 36, height: 36)
                .background(
                    voiceInput.isListening ? p.error.opacity(0.13) : .clear,
                    in: Circle()
                )
                .frame(width: 40, height: 40)

            if canTrigger {
                RemoteDesktopVoiceTouchOverlay(
                    accessibilityLabel: L10n.tr(voiceInput.isListening ? "结束语音输入" : voiceInput.isFinishing ? "正在整理语音" : "切换到按住说话"),
                    accessibilityIdentifier: "chat-voice-input",
                    isSelected: voiceInput.isListening,
                    onPressStart: { handleChatVoicePressStart() },
                    onPressDrag: { dx, dy in handleChatVoicePressDrag(dx: dx, dy: dy) },
                    onPressRelease: { ms, dist, dx, dy in handleChatVoicePressRelease(elapsedMs: ms, maxDistPt: dist, dx: dx, dy: dy) },
                    onPressCancel: { handleChatVoicePressCancel() },
                    onAccessibilityActivate: { handleChatVoiceAccessibilityToggle() }
                )
                .frame(width: 40, height: 40)
            }
        }
        .allowsHitTesting(canTrigger)
    }

    private func resetStopConfirmation() {
        stopConfirmTask?.cancel()
        stopConfirmTask = nil
        if stopConfirmArmed { stopConfirmArmed = false }
    }

    private func armStopConfirmation() {
        stopConfirmTask?.cancel()
        stopConfirmArmed = true
        OrbisHaptics.selectionChanged()
        stopConfirmTask = Task { @MainActor in
            do { try await Task.sleep(nanoseconds: 3_500_000_000) } catch { return }
            stopConfirmArmed = false
            stopConfirmTask = nil
        }
    }

    @ViewBuilder private var submitButton: some View {
        if !voiceInput.isActive && runtime.status == "running" && (textOnly || !hasText && attachments.isEmpty) {
            OrbisIconButton(
                symbol: "stop.fill",
                label: L10n.tr(stopConfirmArmed ? "再点一次确认停止" : "停止生成"),
                tint: OrbisPalette(scheme).error,
                selected: stopConfirmArmed,
                compact: isBotMainChat
            ) {
                if !stopConfirmArmed {
                    armStopConfirmation()
                } else {
                    resetStopConfirmation()
                    if actions.stopRuntime() { OrbisHaptics.commit() }
                }
            }
            .disabled(!facts.canSend)
            .onChange(of: runtime.status) { _, next in if next != "running" { resetStopConfirmation() } }
            .onChange(of: facts.identity) { _, _ in resetStopConfirmation() }
        } else {
            OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送消息"), tint: accent, compact: isBotMainChat) {
                resetStopConfirmation()
                handleReturnSubmit()
            }
            .disabled(!canSubmit)
            .onAppear { resetStopConfirmation() }
        }
    }

    private var attachmentMenu: some View {
        let p = OrbisPalette(scheme)
        let canAttach = facts.canSend && !facts.preparing && attachments.count < 10
        return Menu {
            if geminiWebComposer && !geminiWebMcpCandidates.isEmpty {
                Button {
                    guard actions.isCurrent else { return }
                    pendingMcpTriggerRange = nil
                    composerFocus.focused = false
                    mcpPickerOpen = true
                } label: {
                    Label(L10n.tr("提及 @MCP"), systemImage: "at")
                }
            }
            Button {
                guard actions.isCurrent else { return }
                photoSelection = ChatFileSelection(actions: actions, capacity: max(0, 10 - attachments.count))
                composerFocus.focused = false
                photoPickerOpen = true
            } label: {
                Label(L10n.tr("照片"), systemImage: "photo.on.rectangle")
            }
            Button {
                guard actions.isCurrent else { return }
                fileSelection = ChatFileSelection(actions: actions, capacity: max(0, 10 - attachments.count))
                composerFocus.focused = false
                filePickerOpen = true
            } label: {
                Label(L10n.tr("文件"), systemImage: "folder")
            }
        } label: {
            if isBotMainChat {
                OrbisMotionGlyph(symbol: "paperclip", size: 20, activation: 0)
                    .foregroundStyle(canAttach ? p.secondary : p.faint)
                    .frame(width: 48, height: 48).contentShape(Rectangle())
            } else {
                OrbisMotionGlyph(symbol: "paperclip", size: 22, activation: 0)
                    .foregroundStyle(canAttach ? accent : p.faint)
                    .frame(width: 40, height: 40)
                    .neuSurface(inset: false, radius: 20, intensity: canAttach ? 0.65 : 0, concentric: false, press: false)
                    .overlay { if !canAttach { Circle().strokeBorder(p.outline, lineWidth: 1) } }
                    .frame(width: 48, height: 48)
                    .contentShape(Rectangle())
            }
        }
        .disabled(!canAttach)
        .accessibilityLabel(L10n.tr("添加附件"))
    }

    private func handleHoldBarPressStart() {
        guard actions.isCurrent, !voiceInput.isActive else { return }
        voiceHoldFromFullBar = true
        voiceDirectSendPending = false
        OrbisHaptics.selectionChanged()
        startVoiceInput(mode: .hold)
    }

    private func handleHoldBarPressDrag(dx: CGFloat, dy: CGFloat) {
        let allowSend = facts.canSend && !facts.preparing && (!kimiComposer || runtime.status != "running")
        if voiceInput.updateHoldDrag(dx: dx, dy: dy, fromFullWidthBar: true, allowDirectSend: allowSend) {
            OrbisHaptics.selectionChanged()
        }
    }

    private func handleHoldBarPressRelease() {
        guard voiceInput.isActive, voiceInput.captureMode == .hold else { return }
        switch voiceInput.holdAction {
        case .cancel:
            OrbisHaptics.selectionChanged()
            cancelVoiceInputRestoringDraft()
        case .sendDirect:
            OrbisHaptics.commit()
            voiceDirectSendPending = true
            finishVoiceInput()
            handleReturnSubmit()
        case .dropToDraft:
            voiceDirectSendPending = false
            finishVoiceInput()
        }
    }

    private func handleChatVoicePressStart() {
        guard actions.isCurrent else { return }
        if voiceInput.isListening && voiceInput.captureMode == .handsFree {
            voiceTappedWhileHandsFree = true
            return
        }
        voiceTappedWhileHandsFree = false
        guard !voiceInput.isActive else { return }
        voiceHoldFromFullBar = false
        voiceDirectSendPending = false
        OrbisHaptics.selectionChanged()
        if VoiceInputController.hasImmediatePermissions {
            startVoiceInput(mode: .hold)
        } else {
            composerFocus.focused = false
            voiceBarMode = true
            VoiceInputController.prewarmPermissionsIfNeeded()
        }
    }

    private func handleChatVoicePressDrag(dx: CGFloat, dy: CGFloat) {
        guard !voiceTappedWhileHandsFree else { return }
        let allowSend = facts.canSend && !facts.preparing && (!kimiComposer || runtime.status != "running")
        if voiceInput.updateHoldDrag(dx: dx, dy: dy, fromFullWidthBar: false, allowDirectSend: allowSend) {
            OrbisHaptics.selectionChanged()
        }
    }

    private func handleChatVoicePressRelease(elapsedMs: Int, maxDistPt: CGFloat, dx: CGFloat, dy: CGFloat) {
        if voiceTappedWhileHandsFree {
            voiceTappedWhileHandsFree = false
            if maxDistPt < 24 {
                OrbisHaptics.selectionChanged()
                finishVoiceInput()
            }
            return
        }
        guard voiceInput.isActive, voiceInput.captureMode == .hold else { return }
        let currentSpoken = (voiceInput.draft?.transcript ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: elapsedMs, maxDistPt: Double(maxDistPt)) && currentSpoken.isEmpty {
            // Authentic WeChat interaction: tapping the mic button switches to the "按住 说话" bar!
            cancelVoiceInputRestoringDraft()
            composerFocus.focused = false
            voiceBarMode = true
        } else {
            let _ = dx
            let _ = dy
            switch voiceInput.holdAction {
            case .cancel:
                OrbisHaptics.selectionChanged()
                cancelVoiceInputRestoringDraft()
            case .sendDirect:
                OrbisHaptics.commit()
                voiceDirectSendPending = true
                finishVoiceInput()
                handleReturnSubmit()
            case .dropToDraft:
                voiceDirectSendPending = false
                finishVoiceInput()
            }
        }
    }

    private func handleChatVoicePressCancel() {
        voiceTappedWhileHandsFree = false
        if voiceInput.isActive && voiceInput.captureMode == .hold {
            cancelVoiceInputRestoringDraft()
        }
    }

    private func handleChatVoiceAccessibilityToggle() {
        guard actions.isCurrent else { return }
        OrbisHaptics.selectionChanged()
        if voiceInput.isListening {
            finishVoiceInput()
        } else if !voiceInput.isActive {
            composerFocus.focused = false
            voiceBarMode.toggle()
        }
    }

    private func cancelVoiceInputRestoringDraft() {
        let restore = voicePreStartDraft
        voicePreStartDraft = nil
        voiceSavedDraft = nil
        voiceInput.cancel()
        if let restore, restore != currentDraft {
            setProgrammaticDraft(restore)
        }
    }

    private func startVoiceInput(mode: RemoteDesktopVoiceCaptureMode = .handsFree) {
        cancelVoiceCleanup()
        voiceSavedDraft = nil
        let preDraft = currentDraft
        voicePreStartDraft = preDraft
        let cursorAnchor = draftStorage.lastUserSelectionUTF16 ?? preDraft.utf16.count
        let revision = facts.draftRevision
        actions.connection.refreshVoiceWorkspaceContext(runtimeId: target.runtimeId)
        let wsCtx = actions.connection.voiceWorkspaceContext(runtimeId: target.runtimeId)
        let hints = ([runtime.cwd] + facts.commands.map(\.name) + attachments.map(\.name)).filter { !$0.isEmpty }
        voiceInput.start(
            draft: preDraft,
            cursorUTF16: cursorAnchor,
            mode: mode,
            contextualHints: hints,
            workspaceContext: wsCtx
        ) { spoken, outcome in
            let directSend = voiceDirectSendPending
            voiceDirectSendPending = false
            let expected = voiceSavedDraft ?? spoken.original
            voiceSavedDraft = nil
            voicePreStartDraft = nil
            guard actions.isCurrent, facts.draftRevision == revision, currentDraft == expected,
                  actions.draft == expected else { return }
            let rawDraft = spoken.replacingTranscript(with: outcome.rawTranscript)
            let alignedDraft = spoken.replacingTranscript(with: outcome.text)
            let changed = outcome.changed && alignedDraft != rawDraft
            let finalDraft = changed ? alignedDraft : rawDraft
            let nextCursor = spoken.cursorAfterTranscript(for: changed ? outcome.text : outcome.rawTranscript)
            if finalDraft != expected {
                setProgrammaticDraft(finalDraft, selectionUTF16: nextCursor)
            }
            if changed {
                voiceCleanupRawDraft = rawDraft
                voiceCleanupCleanedDraft = alignedDraft
                voiceCleanupStatus = "已对齐代码符号与口癖"
            } else {
                cancelVoiceCleanup()
            }
            if !outcome.text.isEmpty && !directSend {
                voiceBarMode = false
            }
            if directSend && !outcome.text.isEmpty {
                handleReturnSubmit()
            }
        }
    }

    private func finishVoiceInput() {
        voicePreStartDraft = nil
        guard let spoken = voiceInput.stop(), !spoken.transcript.isEmpty,
              actions.isCurrent, actions.draft == spoken.original else { return }
        voiceSavedDraft = spoken.text
        setProgrammaticDraft(spoken.text, selectionUTF16: spoken.cursorAfterTranscript)
        if !voiceDirectSendPending {
            voiceBarMode = false
        }
    }

    private func cancelVoiceCleanup() {
        voiceCleanupStatus = nil
        voiceCleanupRawDraft = nil
        voiceCleanupCleanedDraft = nil
    }

    private func handleUserDraftEdit(_ text: String, marked: Bool, height: Int, selectionUTF16: Int) {
        guard actions.isCurrent else { return }
        let previous = currentDraft
        if text != previous { cancelVoiceCleanup() }
        draftStorage.updateFromUser(identity: target.identity, draftRevision: facts.draftRevision, text: text, height: height, selectionUTF16: selectionUTF16)
        actions.editDraft(text, persist: !marked)
        reconcileDraftSideEffects(text)
        let next = ComposerDraftPresentation(key: target.identity, revision: facts.draftRevision,
                                             programmaticRevision: draftStorage.programmaticRevision,
                                             measuredHeight: height, text: text)
        if draftPresentation != next { draftPresentation = next }
        let isSlashDraft = text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
        if !isSlashDraft,
           actions.connection.connection == .secured,
           let range = ComputerPathMention.triggerRange(previous: previous, current: text,
                                                        caretUTF16: selectionUTF16, markedText: marked) {
            if geminiWebComposer {
                if !geminiWebMcpCandidates.isEmpty {
                    pendingMcpTriggerRange = range
                    composerFocus.focused = false
                    mcpPickerOpen = true
                }
            } else {
                pendingPathTriggerRange = range
                pathPickerOwner = actions.connection
                composerFocus.focused = false
                computerPathPickerOpen = true
            }
        }
    }

    private var geminiWebMcpCandidates: [GeminiWebMcpMention.Candidate] {
        let currentHost = actions.connection.selectedHost?.hostName
        let pairedNames = actions.store.pairings.map(\.hostName)
        return GeminiWebMcpMention.candidates(
            currentHostName: currentHost,
            pairedHostNames: pairedNames,
            commands: facts.commands,
            permissionManagement: runtime.permissionManagement
        )
    }

    private func selectGeminiWebMcp(_ handle: String) {
        guard actions.isCurrent else { return }
        if let range = pendingMcpTriggerRange,
           let insertion = GeminiWebMcpMention.insertion(handle: handle, into: currentDraft, replacing: range) {
            setProgrammaticDraft(insertion.text, selectionUTF16: insertion.caretUTF16)
        } else {
            let insertion = GeminiWebMcpMention.appendingMention(handle, to: currentDraft)
            setProgrammaticDraft(insertion.text, selectionUTF16: insertion.caretUTF16)
        }
        pendingMcpTriggerRange = nil
    }

    private func selectComputerPath(_ path: String) {
        guard actions.isCurrent, let range = pendingPathTriggerRange,
              let insertion = ComputerPathMention.insertion(path: path, into: currentDraft, replacing: range) else { return }
        setProgrammaticDraft(insertion.text, selectionUTF16: insertion.caretUTF16)
    }

    private func setProgrammaticDraft(_ text: String, selectionUTF16: Int? = nil) {
        guard actions.isCurrent else { return }
        draftStorage.updateProgrammatically(identity: target.identity, draftRevision: facts.draftRevision,
                                            text: text, selectionUTF16: selectionUTF16)
        actions.editDraft(text, persist: true)
        reconcileDraftSideEffects(text)
        draftPresentation = ComposerDraftPresentation(key: target.identity, revision: facts.draftRevision,
                                                      programmaticRevision: draftStorage.programmaticRevision,
                                                      measuredHeight: draftStorage.measuredHeight, text: text)
    }

    private func reconcileDraftSideEffects(_ next: String) {
        if let selectedCommand, !(next == "/" + selectedCommand || next.hasPrefix("/" + selectedCommand + " ")) {
            self.selectedCommand = nil
        }
        if selectedCommand == nil, next.hasPrefix("/") {
            let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
            if let matched = facts.commands.first(where: {
                $0.name != "tree" && (next.hasPrefix("/" + $0.name + " ") || (trimmed == "/" + $0.name && $0.argument == nil))
            }) {
                self.selectedCommand = matched.name
            }
        }
        if deliveryChoices && next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            deliveryChoices = false
        }
    }

    private func handleReturnSubmit() {
        guard canSubmit else { return }
        if runtime.status == "running" && !slash && geminiWebComposer {
            submit(delivery: "steer")
        }
        else if runtime.status == "running" && !slash && claudeComposer && runtime.steerSupported != true {
            submit(delivery: "followUp")
        }
        else if runtime.status == "running" && !slash { deliveryChoices.toggle() }
        else { submit() }
    }

    private func handlePhotoSelection(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        photoPickerItems = []
        guard !textOnly, let selection = photoSelection else {
            photoSelection = nil
            return
        }
        photoSelection = nil
        let selectedItems = Array(items.prefix(selection.capacity))
        guard !selectedItems.isEmpty else { return }
        photoLoadTask?.cancel()
        photoLoadTask = Task.detached(priority: .userInitiated) {
            var urls: [URL] = []
            var directories: [URL] = []
            var failed = false
            for item in selectedItems {
                if Task.isCancelled { break }
                do {
                    if let copied = try await item.loadTransferable(type: ChatPhotoFile.self) {
                        urls.append(copied.fileURL)
                        directories.append(copied.directory)
                    } else {
                        failed = true
                    }
                } catch {
                    failed = true
                }
            }
            if Task.isCancelled {
                for directory in directories { try? FileManager.default.removeItem(at: directory) }
                return
            }
            await MainActor.run {
                if !urls.isEmpty {
                    let started = selection.actions.upload(
                        urls,
                        capacity: selection.capacity,
                        temporarySourceDirectories: directories
                    )
                    if !started || failed {
                        selection.actions.uploadFailed(L10n.tr("无法读取所选照片"))
                    }
                } else if failed {
                    selection.actions.uploadFailed(L10n.tr("无法读取所选照片"))
                }
            }
        }
    }

    private var cachedComposer: some View {
        VStack(spacing: 10) {
            OrbisStatusWithInfo(title: L10n.tr("本机缓存"), message: L10n.tr("本机缓存，可离线浏览，发送消息前需在电脑继续此会话"))
            if let session = facts.cachedSession {
                OrbisActionButton(title: L10n.tr("在电脑继续会话"), symbol: "play") {
                    guard actions.isCurrent else { return }
                    LiveActivityCoordinator.shared.cancelQueuedOpen()
                    let modes = actions.codexResumeModes(session)
                    if modes.count > 1 {
                        overlay.showDialog(L10n.tr("启动方式"), actions: modes.map { mode in
                            OrbisDialogAction(title: mode.title) { actions.activate(session, codexLaunchMode: mode) }
                        } + [OrbisDialogAction(title: L10n.tr("返回"), role: .cancel)])
                    } else { actions.activate(session, codexLaunchMode: modes.first) }
                }
                    .disabled(facts.connection != .secured || facts.activatingSessionId != nil ||
                              session.sessionId.hasPrefix("codex-history:") && facts.cachedCodexResumeModes.isEmpty)
            }
        }.padding(16)
    }

    private var branchTitle: String {
        guard let branch = facts.workingBranch, branch.cwd == runtime.cwd, branch.sessionId == runtime.sessionId else { return L10n.tr("分支信息待同步") }
        return branch.branch ?? branch.commit.map { L10n.tr("{0}（分离 HEAD）", String($0.prefix(8))) } ?? (branch.loaded ? L10n.tr("未获取到 Git 分支") : L10n.tr("分支信息待同步"))
    }

    private func commandArguments(_ command: SlashCommand) -> String {
        String(currentDraft.dropFirst(command.name.count + 1)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private func submit(delivery: String? = nil) {
        guard actions.isCurrent, canSubmit else { return }
        if slash, let command, command.name == "quit", commandArguments(command).isEmpty {
            let id = actions.runtimeId
            let plan = actions.connection.closePlan([id])
            let close: (Bool) -> Void = { confirmed in
                guard actions.isCurrent else { return }
                if actions.connection.closeRuntimes([id], plan: plan, confirmed: confirmed, cardOnly: false).contains(id) {
                    OrbisHaptics.commit()
                }
            }
            if plan.requiresConfirmation { overlay.confirmRuntimeClose(plan) { close(true) } }
            else { close(false) }
            return
        }
        let text = currentDraft
        let body = hasText ? text : L10n.tr("请查看附件。")
        let outgoingText = isBotMainChat && !slash
            ? applyBotFormationPrefix(botFormationCoordinator?.selected ?? .auto, rawInput: body) : body
        let existing = Set(actions.pendingSends.items.map(\.messageId))
        let accepted: Bool
        // ADR-0049 §6.1：产生对话的 Slash 与消息一样，气泡立即出现、输入框清空。
        let messageSlash = slash && command.map(actions.producesMessage) == true
        if slash, let command { accepted = actions.executeSlash(command.name, args: commandArguments(command), composerDraft: messageSlash ? nil : text) }
        else { accepted = actions.sendMessage(outgoingText, delivery: delivery, attachmentIds: Set(attachments.map(\.id))) }
        if accepted {
            if isBotMainChat && !slash {
                botFormationCoordinator?.selected = .auto
                composerFocus.focused = false
            }
            cancelVoiceCleanup()
            onAcceptedSend(existing)
            OrbisHaptics.commit()
            if !slash || messageSlash {
                // 交给消息的附件离开输入框，仍在上传的继续上传（不取消）。
                // Slash commands do not carry upload IDs. Never detach unsent files.
                if !slash { actions.releaseUploads(Set(attachments.map(\.id))) }
                setProgrammaticDraft(""); selectedCommand = nil
            }
            deliveryChoices = false
        }
    }
}

private struct GeminiWebMcpPickerSheet: View {
    @Environment(\.colorScheme) private var scheme
    let candidates: [GeminiWebMcpMention.Candidate]
    let accent: Color
    let onSelect: (String) -> Void
    let onDismiss: () -> Void

    var body: some View {
        let p = OrbisPalette(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(L10n.tr("点选要挂载到本条 Gemini Web 消息的电脑 MCP 工具"))
                        .font(.orbisCaption())
                        .foregroundStyle(p.secondary)
                        .padding(.horizontal, 4)
                    ForEach(candidates) { item in
                        OrbisMotionButton {
                            OrbisHaptics.selectionChanged()
                            onSelect(item.handle)
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "desktopcomputer")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(accent)
                                    .frame(width: 34, height: 34)
                                    .background(accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("@" + item.handle)
                                        .font(.orbisBody(.semibold))
                                        .foregroundStyle(p.text)
                                    if let subtitle = item.subtitle, !subtitle.isEmpty {
                                        Text(subtitle)
                                            .font(.orbisCaption())
                                            .foregroundStyle(p.secondary)
                                    }
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "plus.circle.fill")
                                    .font(.system(size: 18))
                                    .foregroundStyle(accent)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .neuSurface(inset: false, radius: 16, intensity: 0.55)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("gemini-web-mcp-option-\(item.handle)")
                    }
                }
                .padding(16)
            }
            .background(p.base.ignoresSafeArea())
            .navigationTitle(L10n.tr("选择 @MCP"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("取消")) { onDismiss() }
                }
            }
        }
    }
}

private struct SlashPickerView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    let commands: [SlashCommand]
    @Binding var selected: String?
    @Binding var input: String
    let onHistory: () -> Void
    @State private var contentHeight: CGFloat = 0
    var body: some View {
        let p = OrbisPalette(scheme)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if let selected, let command = commands.first(where: { $0.name == selected }), let argument = command.argument {
                    if let hint = argument.hint {
                        HStack { Text("/" + command.name).font(.orbisLabel(mono: true)); Spacer()
                            OrbisInfoButton(title: "/" + command.name, message: command.source == "builtin" ? L10n.hostText(hint) : hint)
                        }
                    }
                    ForEach(argument.options ?? []) { option in
                        HStack(spacing: 0) {
                            OrbisMotionButton { input = "/\(command.name) \(option.value)" } label: {
                                Text(option.label).font(.orbisLabel(.medium))
                                    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).padding(.horizontal, 12)
                            }.buttonStyle(NeuButtonStyle(radius: 12))
                            if let description = option.description, !description.isEmpty {
                                OrbisInfoButton(title: option.label, message: command.source == "builtin" ? L10n.hostText(description) : description)
                            }
                        }
                    }
                } else {
                    let query = String(input.trimmingCharacters(in: .whitespacesAndNewlines).dropFirst()).lowercased()
                    let filtered = commands.filter { query.isEmpty || $0.name.lowercased().contains(query) }
                        .sorted { ($0.source == "builtin" ? 0 : 1, $0.name) < ($1.source == "builtin" ? 0 : 1, $1.name) }
                    if filtered.isEmpty { Text(commands.isEmpty ? L10n.tr("当前会话尚未提供可用命令") : L10n.tr("没有匹配的命令")).font(.orbisCaption()).foregroundStyle(p.secondary).padding(12) }
                    ForEach(filtered) { command in
                        HStack(spacing: 0) {
                            OrbisMotionButton {
                                if command.name == "tree" { input = ""; selected = nil; onHistory() }
                                else { selected = command.name; input = "/" + command.name + (command.argument == nil ? "" : " ") }
                            } label: {
                                HStack(spacing: 10) {
                                    Text("/" + command.name).font(.orbisLabel(.semibold, mono: true))
                                    Spacer(minLength: 0)
                                    if let source = slashSourceTitle(command.source) { Text(source).font(.orbisCaption()).foregroundStyle(.tint) }
                                }.frame(minHeight: 48).padding(.horizontal, 12)
                            }.buttonStyle(NeuButtonStyle(radius: 12))
                            if let description = command.description, !description.isEmpty {
                                OrbisInfoButton(title: "/" + command.name, message: command.source == "builtin" ? L10n.hostText(description) : description)
                            }
                        }
                    }
                }
            }.padding(8)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }.frame(height: min(contentHeight, 180)).scrollBounceBehavior(.basedOnSize).padding(.horizontal, 12)
    }
}

struct QueuedMessagesView: View, Equatable {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    private var target: ChatActionContext { actions.target }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    let runtimeId: String
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.actions == rhs.actions && lhs.runtimeId == rhs.runtimeId
    }
    var body: some View {
        let items = model.workspace.queue
        if items.count == 1, let item = items.first {
            card(item).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.top, 10)
                .accessibilityElement(children: .contain).accessibilityIdentifier("queued-messages")
        } else if !items.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(items) { item in card(item).frame(width: 260, alignment: .leading) }
                }.padding(.horizontal, 16).padding(.top, 10)
            }.frame(maxHeight: 140).accessibilityIdentifier("queued-messages")
        }
    }
    private func card(_ item: QueuedMessage) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(deliveryTitle(item.delivery) + L10n.tr("，") + queueStateTitle(item.state)).font(.orbisCaption(.semibold))
                Spacer(minLength: 8)
                if !isKimiCode(kind: actions.runtime?.agentKind, id: runtimeId), item.state == "accepted" {
                    // ADR-0049 §6.3：撤回结果不明时回到原位并标“撤回未确认”，核对前不能再撤回。
                    let unconfirmed = model.workspace.queueCancellations.contains(item.queueId)
                    OrbisTextButton(title: unconfirmed ? L10n.tr("撤回未确认") : L10n.tr("撤回"), symbol: "xmark") { if actions.isCurrent { _ = actions.cancelQueuedMessage(item.queueId) } }
                        .disabled(!model.workspace.canSend || unconfirmed).accessibilityIdentifier("queue-cancel-" + item.queueId)
                }
            }
            Text(item.text).font(.orbisCaption()).lineLimit(3).textSelection(.enabled)
            if let error = item.error { Text(error).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error) }
        }.padding(12).neuSurface(inset: true, radius: 12, intensity: 0.4)
    }
}

/// ADR-0062: read-only native task inventory, independent of the main composer state.
struct BackgroundTasksView: View {
    let tasks: BackgroundTaskInventory
    @State private var expanded = false
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            OrbisMotionButton { expanded.toggle() } label: {
                HStack(spacing: 8) {
                    OrbisActionSymbol(systemName: expanded ? "chevron.down" : "chevron.right")
                    Text(tasks.panelTitle).font(.orbisCaption(.medium)).lineLimit(2)
                    Spacer(minLength: 0)
                }.frame(minHeight: 48).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("background-tasks-toggle")
                .accessibilityValue(expanded ? L10n.tr("已展开") : L10n.tr("已收起"))
            OrbisCollapse(expanded: expanded) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if let notice = tasks.inventoryNotice {
                            Text(notice).font(.orbisCaption())
                        }
                        // S60 / SC108: section names only when both kinds are present; the title already names a single kind.
                        let groups = tasks.groups
                        let labelled = !groups.agents.isEmpty && !groups.commands.isEmpty
                        if labelled { sectionLabel(L10n.tr("子代理")) }
                        ForEach(groups.agents) { row(for: $0) }
                        if labelled { sectionLabel(L10n.tr("后台命令")) }
                        ForEach(groups.commands) { row(for: $0) }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
                }.frame(maxHeight: 160)
            }
        }.padding(.horizontal, 16).foregroundStyle(OrbisPalette(scheme).secondary)
    }

    private func sectionLabel(_ title: String) -> some View {
        Text(title).font(.orbisCaption(.medium)).padding(.top, 2)
    }

    private func row(for row: BackgroundTaskGroups.Row) -> some View {
        let task = row.task
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .top, spacing: 8) {
                Text(task.displayTitle).font(.orbisLabel()).lineLimit(2)
                Spacer(minLength: 0)
                Text(task.statusTitle).font(.orbisCaption()).fixedSize(horizontal: true, vertical: false)
            }
            if task.showsKind {
                Text(task.kindTitle).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
            }
            // A command under its agent needs no source line; an agent's parent is still named.
            if !row.nested, let parentId = task.parentId, let parent = tasks.items.first(where: { $0.id == parentId }) {
                Text(L10n.tr("来自：{0}", parent.displayTitle)).font(.orbisCaption()).lineLimit(1)
            }
        }.padding(.leading, row.nested ? 16 : 0)
            .accessibilityElement(children: .combine).accessibilityIdentifier("background-task-\(task.id)")
    }
}
