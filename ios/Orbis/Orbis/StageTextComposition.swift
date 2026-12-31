import Foundation
#if canImport(UIKit)
import SwiftUI
import UIKit
#endif

struct StageTextCommitDelta: Equatable, Sendable {
    let backspacesBefore: Int
    let text: String
}

enum StageTextSpecialKey: String, Sendable {
    case returnKey = "\n"
    case tabKey = "\t"

    var wireKey: String { self == .returnKey ? "Enter" : "Tab" }

    init?(wireKey: String) {
        switch wireKey.lowercased() {
        case "enter", "return": self = .returnKey
        case "tab": self = .tabKey
        default: return nil
        }
    }
}

/// Local text composition mirror with a sealed `fence` watermark that advances on
/// Return/Tab so iOS IME/dictation revisions never backspace past already submitted lines.
struct StageTextComposition: Equatable, Sendable {
    static let documentLimit = 4096
    private(set) var committedBuffer = ""
    private(set) var markedText = ""
    private(set) var fenceIndex = 0
    private(set) var hasPendingUnconfirmedEdits = false
    private var fenceUTF16 = 0

    var previewText: String { committedBuffer + markedText }

    mutating func reset() {
        self = Self()
    }

    mutating func setMarkedText(_ marked: String) {
        markedText = String(marked.prefix(1024))
    }

    mutating func markPendingUnconfirmedEdit() {
        hasPendingUnconfirmedEdits = true
    }

    static func replacementRange(from old: String, to new: String) -> (range: NSRange, text: String) {
        var prefix = 0
        for (a, b) in zip(old, new) {
            guard String(a).utf16.elementsEqual(String(b).utf16) else { break }
            prefix += 1
        }
        var suffix = 0
        for (a, b) in zip(old.dropFirst(prefix).reversed(), new.dropFirst(prefix).reversed()) {
            guard String(a).utf16.elementsEqual(String(b).utf16) else { break }
            suffix += 1
        }
        let start = old.index(old.startIndex, offsetBy: prefix)
        let end = old.index(old.endIndex, offsetBy: -suffix)
        return (NSRange(start..<end, in: old), String(new.dropFirst(prefix).dropLast(suffix)))
    }

    @discardableResult
    mutating func applyExternalTextEdit(newFullText: String) -> StageTextCommitDelta? {
        let edit = Self.replacementRange(from: committedBuffer, to: newFullText)
        return replace(range: edit.range, with: edit.text)
    }

    @discardableResult
    mutating func replace(range: NSRange, with replacement: String) -> StageTextCommitDelta? {
        markedText = ""
        guard range.length >= 0,
              range.location >= fenceUTF16,
              range.location <= committedBuffer.utf16.count,
              range.length <= committedBuffer.utf16.count - range.location,
              let bounds = Range(range, in: committedBuffer),
              committedBuffer.indices.contains(bounds.lowerBound) || bounds.lowerBound == committedBuffer.endIndex,
              committedBuffer.indices.contains(bounds.upperBound) || bounds.upperBound == committedBuffer.endIndex else {
            return nil
        }
        let insertion = replacement
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let oldSuffix = committedBuffer[bounds.lowerBound...]
        let replay = insertion + committedBuffer[bounds.upperBound...]
        guard !oldSuffix.utf16.elementsEqual(replay.utf16), replay.utf16.count <= 8192 else {
            return nil
        }
        let backspaces = oldSuffix.count
        committedBuffer = String(committedBuffer[..<bounds.lowerBound]) + replay
        if insertion.contains("\n") || insertion.contains("\t") {
            advanceFence()
        }
        if committedBuffer.utf16.count > Self.documentLimit {
            self = Self()
        }
        return StageTextCommitDelta(backspacesBefore: backspaces, text: replay)
    }

    /// Deletes one character within the editable region after `fence`.
    /// Returns `nil` when the cursor is already at the fence boundary so callers can
    /// emit a raw remote `"Backspace"` key press directly.
    @discardableResult
    mutating func deleteBackward() -> StageTextCommitDelta? {
        markedText = ""
        guard committedBuffer.utf16.count > fenceUTF16, !committedBuffer.isEmpty else {
            return nil
        }
        let lastStart = committedBuffer.index(before: committedBuffer.endIndex)
        let range = NSRange(lastStart..<committedBuffer.endIndex, in: committedBuffer)
        return replace(range: range, with: "")
    }

    @discardableResult
    mutating func commitSpecialKey(_ key: StageTextSpecialKey) -> StageTextCommitDelta {
        markedText = ""
        committedBuffer += key.rawValue
        advanceFence()
        if committedBuffer.utf16.count > Self.documentLimit {
            self = Self()
        }
        return StageTextCommitDelta(backspacesBefore: 0, text: key.rawValue)
    }

    private mutating func advanceFence() {
        fenceIndex = committedBuffer.count
        fenceUTF16 = committedBuffer.utf16.count
    }
}

#if canImport(UIKit)

private final class StageDirectImeUITextField: UITextField {
    var onBoundaryBackspace: (() -> Void)?
    var onExplicitReturn: (() -> Void)?
    var onPasteMultiline: ((String) -> Void)?

    override var hasText: Bool { true }

    override func paste(_ sender: Any?) {
        if let clip = UIPasteboard.general.string, !clip.isEmpty {
            let normalized = clip
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            if normalized.contains("\n") {
                if normalized == "\n" {
                    onExplicitReturn?()
                } else {
                    onPasteMultiline?(normalized)
                }
                return
            }
        }
        super.paste(sender)
    }

    override func insertText(_ text: String) {
        if markedTextRange == nil {
            let normalized = text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            if normalized == "\n" {
                onExplicitReturn?()
                return
            }
            if normalized.count > 1, normalized.contains("\n") {
                onPasteMultiline?(normalized)
                return
            }
        }
        super.insertText(text)
    }

    override func deleteBackward() {
        if markedTextRange != nil {
            super.deleteBackward()
            return
        }
        if (text ?? "").isEmpty {
            onBoundaryBackspace?()
        } else {
            super.deleteBackward()
        }
    }
}

/// Hidden UIKit text proxy for Stage Core that keeps CJK/Pinyin/dictation composition
/// local via `StageTextComposition` and dispatches atomic `{ text, backspacesBefore }`
/// deltas over `host.desktop.stage.text.commit`.
struct StageDirectImeProxy: UIViewRepresentable {
    @Binding var isFocused: Bool
    let resetToken: Int
    var isSecureTextTarget: Bool = false
    let shouldInterceptCommandModifiers: () -> Bool
    var shouldInterceptCommittedScalar: ((UnicodeScalar) -> Bool)? = nil
    let onCommitDelta: (StageTextCommitDelta) -> Void
    let onPressCommandChar: (String) -> Void
    let onBackspace: () -> Void
    let onPressKey: (String) -> Void
    let onComposingChanged: (String) -> Void

    final class Coordinator: NSObject, UITextFieldDelegate {
        var parent: StageDirectImeProxy
        var composition = StageTextComposition()
        var appliedResetToken: Int
        var appliedSecureMode: Bool
        var suppressDidEnd = false
        var syncingFieldText = false

        init(parent: StageDirectImeProxy) {
            self.parent = parent
            self.appliedResetToken = parent.resetToken
            self.appliedSecureMode = parent.isSecureTextTarget
        }

        func applySecureKeyboardMode(_ secure: Bool, on field: UITextField, force: Bool = false) {
            guard force || appliedSecureMode != secure else { return }
            appliedSecureMode = secure
            resetBuffer(on: field)
            field.keyboardType = secure ? .asciiCapable : .default
            field.autocorrectionType = secure ? .no : .default
            if !force && field.isFirstResponder {
                field.reloadInputViews()
            }
        }

        func resetBuffer(on field: UITextField) {
            composition.reset()
            syncingFieldText = true
            field.unmarkText()
            field.text = ""
            syncingFieldText = false
            parent.onComposingChanged("")
        }

        @objc fileprivate func editingChanged(_ field: StageDirectImeUITextField) {
            guard !syncingFieldText else { return }
            if let markedRange = field.markedTextRange {
                let marked = field.text(in: markedRange) ?? ""
                if marked.count == 1,
                   let scalar = marked.unicodeScalars.first,
                   scalar.value >= 0x21, scalar.value <= 0x7e,
                   parent.shouldInterceptCommandModifiers() {
                    resetBuffer(on: field)
                    parent.onPressCommandChar(marked.lowercased())
                    return
                }
                composition.setMarkedText(marked)
                parent.onComposingChanged(marked)
                return
            }

            let currentText = field.text ?? ""
            parent.onComposingChanged("")

            if currentText.count == composition.committedBuffer.count + 1,
               currentText.hasPrefix(composition.committedBuffer),
               let lastChar = currentText.last,
               let scalar = String(lastChar).unicodeScalars.first,
               scalar.value >= 0x20, scalar.value <= 0x7e,
               (parent.shouldInterceptCommittedScalar?(scalar) ?? parent.shouldInterceptCommandModifiers()) {
                syncingFieldText = true
                field.text = composition.committedBuffer
                syncingFieldText = false
                if scalar.value == 0x20 {
                    parent.onPressKey("Space")
                } else {
                    parent.onPressCommandChar(String(lastChar).lowercased())
                }
                return
            }

            if currentText.count < composition.committedBuffer.count,
               composition.committedBuffer.hasPrefix(currentText) {
                let removedCount = composition.committedBuffer.count - currentText.count
                if let delta = composition.applyExternalTextEdit(newFullText: currentText) {
                    parent.onCommitDelta(delta)
                    if field.text != composition.committedBuffer {
                        syncingFieldText = true
                        field.text = composition.committedBuffer
                        syncingFieldText = false
                    }
                } else {
                    // Attempted to backspace across the sealed fence: restore fence buffer
                    // and emit raw Backspace presses so the remote cursor still deletes.
                    syncingFieldText = true
                    field.text = composition.committedBuffer
                    syncingFieldText = false
                    for _ in 0..<min(8, removedCount) {
                        parent.onBackspace()
                    }
                }
                return
            }

            if let delta = composition.applyExternalTextEdit(newFullText: currentText) {
                if delta.backspacesBefore == 0 && delta.text == "\n" {
                    parent.onPressKey("Enter")
                } else {
                    parent.onCommitDelta(delta)
                }
                if field.text != composition.committedBuffer {
                    syncingFieldText = true
                    field.text = composition.committedBuffer
                    syncingFieldText = false
                }
            } else if currentText != composition.committedBuffer {
                // Edit attempted before fence; resync UIKit text to sealed mirror.
                syncingFieldText = true
                field.text = composition.committedBuffer
                syncingFieldText = false
            }
        }

        func handleExplicitReturn(on textField: UITextField) {
            guard textField.markedTextRange == nil else { return }
            let currentText = textField.text ?? ""
            if currentText != composition.committedBuffer,
               let delta = composition.applyExternalTextEdit(newFullText: currentText) {
                parent.onCommitDelta(delta)
            }
            _ = composition.commitSpecialKey(.returnKey)
            parent.onComposingChanged("")
            parent.onPressKey("Enter")
            syncingFieldText = true
            textField.text = composition.committedBuffer
            syncingFieldText = false
        }

        func handlePasteMultiline(_ normalized: String, on textField: UITextField) {
            if textField.markedTextRange == nil {
                let currentText = textField.text ?? ""
                if currentText != composition.committedBuffer,
                   let delta = composition.applyExternalTextEdit(newFullText: currentText) {
                    parent.onCommitDelta(delta)
                }
            }
            resetBuffer(on: textField)
            parent.onCommitDelta(StageTextCommitDelta(backspacesBefore: 0, text: normalized))
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            handleExplicitReturn(on: textField)
            return false
        }

        func textFieldDidBeginEditing(_ textField: UITextField) {
            if !parent.isFocused {
                DispatchQueue.main.async {
                    self.parent.isFocused = true
                }
            }
        }

        func textFieldDidEndEditing(_ textField: UITextField) {
            resetBuffer(on: textField)
            guard !suppressDidEnd else { return }
            if parent.isFocused {
                DispatchQueue.main.async {
                    self.parent.isFocused = false
                }
            }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> UIView {
        let field = StageDirectImeUITextField(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
        field.keyboardType = isSecureTextTarget ? .asciiCapable : .default
        field.autocorrectionType = isSecureTextTarget ? .no : .default
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.smartQuotesType = .no
        field.smartDashesType = .no
        field.smartInsertDeleteType = .no
        field.returnKeyType = .default
        field.tintColor = .clear
        field.textColor = .clear
        field.backgroundColor = .clear
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.editingChanged(_:)), for: .editingChanged)
        field.onBoundaryBackspace = { [weak coordinator = context.coordinator] in
            guard let coordinator else { return }
            if let delta = coordinator.composition.deleteBackward() {
                coordinator.parent.onCommitDelta(delta)
            } else {
                coordinator.parent.onBackspace()
            }
        }
        field.onExplicitReturn = { [weak coordinator = context.coordinator, weak field] in
            guard let coordinator, let field else { return }
            coordinator.handleExplicitReturn(on: field)
        }
        field.onPasteMultiline = { [weak coordinator = context.coordinator, weak field] normalized in
            guard let coordinator, let field else { return }
            coordinator.handlePasteMultiline(normalized, on: field)
        }
        return field
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        guard let field = uiView as? StageDirectImeUITextField else { return }
        context.coordinator.parent = self
        context.coordinator.applySecureKeyboardMode(isSecureTextTarget, on: field)
        if context.coordinator.appliedResetToken != resetToken {
            context.coordinator.appliedResetToken = resetToken
            context.coordinator.resetBuffer(on: field)
        }
        if isFocused && !field.isFirstResponder {
            DispatchQueue.main.async {
                if self.isFocused && field.window != nil && !field.isFirstResponder {
                    _ = field.becomeFirstResponder()
                }
            }
        } else if !isFocused && field.isFirstResponder {
            context.coordinator.suppressDidEnd = true
            field.resignFirstResponder()
            context.coordinator.suppressDidEnd = false
            context.coordinator.resetBuffer(on: field)
        }
    }
}
#endif
