import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

// MARK: - Stage Input Coordinator (Virtual Display Trust Boundary, Smooth ScrollPhase, ASCII Keyboard, Text Commit)

final class StageInput: @unchecked Sendable {
    static let shared = StageInput()

    private struct KeyboardSourceJournal: Codable {
        let sourceID: String
    }

    private let keyboardLock = NSLock()
    private var savedKeyboardSource: TISInputSource? = nil
    private let keyboardJournalUrl: URL = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".orbis", isDirectory: true)
            .appendingPathComponent("stage-keyboard-source.json")
    }()

    // Scroll phase state (accessed exclusively on `inputQueue` under InputInjector's lock).
    private var scrollResidualX: Double = 0.0
    private var scrollResidualY: Double = 0.0
    private var touchScrolling: Bool = false
    private var momentumScrolling: Bool = false
    private var scrollPid: pid_t? = nil
    private var scrollPoint: CGPoint? = nil

    // MARK: - Virtual Display Foreground Trust Boundary

    /// Fast non-blocking activation on discrete gesture start when target app is not frontmost.
    /// Never runs `CGWindowListCopyWindowInfo` occlusion scans or static `panelIDs` filtering.
    func ensureTargetActiveFastIfNeeded(target: StageCaptureTarget) {
        guard let pid = target.pid, pid > 0 else { return }
        let frontPid: pid_t = runOnMainSync {
            NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
        }
        guard frontPid != pid else { return }
        _ = runOnMainSync {
            NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
        }
        if let wid = target.windowID, AXIsProcessTrusted() {
            let identity = StageWindowIdentity(id: wid, pid: pid)
            if let win = identity.resolve() {
                _ = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
            }
        }
    }

    /// Maps normalized `[0..1000]` or relative pointer coordinates inside the active Stage virtual display `shownArea`.
    func resolveStageMousePoint(_ ev: [String: Any], target: StageCaptureTarget) -> CGPoint {
        let area = target.globalShownArea
        if let normX = (ev["normX"] as? NSNumber)?.doubleValue,
           let normY = (ev["normY"] as? NSNumber)?.doubleValue {
            let pt = target.mapNormalizedPoint(normX: normX, normY: normY)
            StageCursor.shared.recordGlobalPoint(pt, in: area)
            return pt
        }
        if let gx = (ev["x"] as? NSNumber)?.doubleValue,
           let gy = (ev["y"] as? NSNumber)?.doubleValue {
            let pt = CGPoint(x: gx, y: gy)
            if area.insetBy(dx: -1.0, dy: -1.0).contains(pt) {
                StageCursor.shared.recordGlobalPoint(pt, in: area)
            }
            return pt
        }
        let liveCur = CGEvent(source: nil)?.location
        let base: CGPoint = {
            if let liveCur, area.insetBy(dx: -1.0, dy: -1.0).contains(liveCur) {
                return liveCur
            }
            return StageCursor.shared.globalPoint(in: area)
        }()
        if ev["deltaX"] != nil || ev["deltaY"] != nil {
            let dx = (ev["deltaX"] as? NSNumber)?.doubleValue ?? 0.0
            let dy = (ev["deltaY"] as? NSNumber)?.doubleValue ?? 0.0
            let nx = max(Double(area.minX), min(Double(area.maxX - 1), Double(base.x) + dx))
            let ny = max(Double(area.minY), min(Double(area.maxY - 1), Double(base.y) + dy))
            let pt = CGPoint(x: nx, y: ny)
            StageCursor.shared.recordGlobalPoint(pt, in: area)
            return pt
        }
        StageCursor.shared.recordGlobalPoint(base, in: area)
        return base
    }

    // MARK: - Smooth Scroll with `scrollPhase` (`began` / `changed` / `ended` / `momentum` / `cancelled`)

    func endActiveScroll(source: CGEventSource?) {
        guard touchScrolling || momentumScrolling else { return }
        if let scrollEv = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: 0,
            wheel2: 0,
            wheel3: 0
        ) {
            scrollEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
            scrollEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            scrollEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: touchScrolling ? 4 : 0)
            scrollEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentumScrolling ? 3 : 0)
            if let pt = scrollPoint {
                scrollEv.location = pt
            }
            if let pid = scrollPid, pid > 0 {
                scrollEv.postToPid(pid)
            } else {
                scrollEv.post(tap: .cghidEventTap)
            }
        }
        touchScrolling = false
        momentumScrolling = false
        scrollResidualX = 0.0
        scrollResidualY = 0.0
        scrollPid = nil
        scrollPoint = nil
    }

    func postSmoothScroll(
        ev: [String: Any],
        point: CGPoint,
        flags: CGEventFlags,
        source: CGEventSource?,
        isStageActive: Bool,
        targetPid: pid_t?
    ) -> Bool {
        let phase = (ev["scrollPhase"] as? String)?.lowercased()
        let moveFirst = isStageActive
            ? (phase == nil || phase == "began")
            : (ev["normX"] != nil && ev["normY"] != nil)

        if targetPid == nil && moveFirst {
            if let moveEv = CGEvent(
                mouseEventSource: source,
                mouseType: .mouseMoved,
                mouseCursorPosition: point,
                mouseButton: .left
            ) {
                moveEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                if !flags.isEmpty { moveEv.flags = flags }
                moveEv.post(tap: .cghidEventTap)
            }
        }

        if phase == nil || phase == "began" || phase == "ended" || phase == "cancelled" {
            scrollResidualX = 0.0
            scrollResidualY = 0.0
        }

        let rawSy = (ev["scrollY"] as? NSNumber)?.doubleValue ?? 0.0
        let rawSx = (ev["scrollX"] as? NSNumber)?.doubleValue ?? 0.0
        let accY = rawSy + scrollResidualY
        let accX = rawSx + scrollResidualX
        let sy = Int32(accY.rounded())
        let sx = Int32(accX.rounded())
        scrollResidualY = accY - Double(sy)
        scrollResidualX = accX - Double(sx)

        guard let scrollEv = CGEvent(
            scrollWheelEvent2Source: source,
            units: .pixel,
            wheelCount: 2,
            wheel1: sy,
            wheel2: sx,
            wheel3: 0
        ) else {
            return false
        }

        scrollEv.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        scrollEv.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: rawSy)
        scrollEv.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: rawSx)
        scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(sy))
        scrollEv.setIntegerValueField(.scrollWheelEventPointDeltaAxis2, value: Int64(sx))

        if let phase {
            if (touchScrolling || momentumScrolling) && (scrollPid != targetPid || phase == "began") {
                endActiveScroll(source: source)
            }
            scrollPid = targetPid
            let touchVal: Int64
            let momentumVal: Int64
            switch phase {
            case "momentum":
                if touchScrolling { endActiveScroll(source: source) }
                touchVal = 0
                momentumVal = momentumScrolling ? 2 : 1
                momentumScrolling = true
            case "ended", "cancelled":
                touchVal = touchScrolling ? (phase == "ended" ? 4 : 8) : 0
                momentumVal = momentumScrolling ? 3 : 0
                touchScrolling = false
                momentumScrolling = false
                scrollResidualX = 0.0
                scrollResidualY = 0.0
            default: // "began" | "changed"
                if momentumScrolling { endActiveScroll(source: source) }
                touchVal = touchScrolling ? 2 : 1
                momentumVal = 0
                touchScrolling = true
            }
            scrollEv.setIntegerValueField(.scrollWheelEventScrollPhase, value: touchVal)
            scrollEv.setIntegerValueField(.scrollWheelEventMomentumPhase, value: momentumVal)
        } else if touchScrolling || momentumScrolling {
            endActiveScroll(source: source)
        }

        if isStageActive {
            scrollEv.location = point
            scrollPoint = point
        } else {
            scrollPoint = nil
        }

        if !flags.isEmpty {
            scrollEv.flags = flags
        }
        if let pid = targetPid, pid > 0 {
            scrollEv.postToPid(pid)
        } else {
            scrollEv.post(tap: .cghidEventTap)
        }
        return true
    }

    // MARK: - ASCII Keyboard Input Source Persistence & Recovery

    private func writeKeyboardJournal(sourceID: String) {
        let dir = keyboardJournalUrl.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(KeyboardSourceJournal(sourceID: sourceID)) {
            try? data.write(to: keyboardJournalUrl, options: .atomic)
        }
    }

    private func clearKeyboardJournal() {
        try? FileManager.default.removeItem(at: keyboardJournalUrl)
    }

    func recoverStaleKeyboardSource() {
        guard let data = try? Data(contentsOf: keyboardJournalUrl),
              let saved = try? JSONDecoder().decode(KeyboardSourceJournal.self, from: data),
              !saved.sourceID.isEmpty else {
            return
        }
        runOnMainSync {
            let props = [kTISPropertyInputSourceID as String: saved.sourceID] as CFDictionary
            if let list = TISCreateInputSourceList(props, true)?.takeRetainedValue(),
               CFArrayGetCount(list) > 0,
               let ptr = CFArrayGetValueAtIndex(list, 0) {
                let source = Unmanaged<TISInputSource>.fromOpaque(ptr).takeUnretainedValue()
                _ = TISSelectInputSource(source)
            }
            self.clearKeyboardJournal()
        }
    }

    func setStageAsciiKeyboard(_ enabled: Bool) {
        runOnMainSync {
            self.keyboardLock.lock()
            defer { self.keyboardLock.unlock() }

            if enabled {
                guard self.savedKeyboardSource == nil else { return }
                guard let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                      let ascii = TISCopyCurrentASCIICapableKeyboardInputSource()?.takeRetainedValue(),
                      !CFEqual(current, ascii),
                      let rawID = TISGetInputSourceProperty(current, kTISPropertyInputSourceID) else {
                    return
                }
                let sourceID = Unmanaged<CFString>.fromOpaque(rawID).takeUnretainedValue() as String
                self.writeKeyboardJournal(sourceID: sourceID)
                if TISSelectInputSource(ascii) == noErr {
                    self.savedKeyboardSource = current
                } else {
                    self.clearKeyboardJournal()
                }
            } else {
                guard let saved = self.savedKeyboardSource else { return }
                _ = TISSelectInputSource(saved)
                self.savedKeyboardSource = nil
                self.clearKeyboardJournal()
            }
        }
    }

    // MARK: - `stage.text.commit` (Atomic AX Replace or Fast HID Backspace + Unicode Injection)

    private func sendHidKey(_ code: CGKeyCode, source: CGEventSource?) -> Bool {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            return false
        }
        down.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        up.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
        return true
    }

    private func sendUnicodeText(_ text: String, source: CGEventSource?) -> Bool {
        if text.isEmpty { return true }
        var events: [CGEvent] = []

        func appendPair(_ code: CGKeyCode, _ units: [UInt16] = []) -> Bool {
            for isDown in [true, false] {
                guard let ev = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: isDown) else {
                    return false
                }
                ev.setIntegerValueField(.eventSourceUserData, value: kOrbisEventUserData)
                if !units.isEmpty {
                    units.withUnsafeBufferPointer { buf in
                        ev.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    }
                }
                events.append(ev)
            }
            return true
        }

        var chunk: [UInt16] = []
        func flushChunk() -> Bool {
            guard !chunk.isEmpty else { return true }
            let ok = appendPair(0, chunk)
            chunk.removeAll(keepingCapacity: true)
            return ok
        }

        var prevCR = false
        for scalar in text.unicodeScalars {
            if scalar.value == 0x0D { // \r
                guard flushChunk(), appendPair(36) else { return false }
                prevCR = true
                continue
            }
            if scalar.value == 0x0A { // \n
                if prevCR {
                    prevCR = false
                    continue
                }
                guard flushChunk(), appendPair(36) else { return false }
                continue
            }
            prevCR = false
            if scalar.value == 0x09 { // \t
                guard flushChunk(), appendPair(48) else { return false }
                continue
            }
            let units = Array(String(scalar).utf16)
            if chunk.count + units.count > 16 {
                guard flushChunk() else { return false }
            }
            chunk.append(contentsOf: units)
        }
        guard flushChunk() else { return false }

        for ev in events {
            ev.post(tap: .cghidEventTap)
        }
        return true
    }

    /// Attempts atomic AX replacement for `backspacesBefore > 0` on standard editable non-secure fields.
    private func tryAxReplace(text: String, backspaces: Int, in element: AXUIElement) -> Bool {
        guard !isAxElementSecure(element) else { return false }
        let rangeAttr = kAXSelectedTextRangeAttribute as CFString
        let textAttr = kAXSelectedTextAttribute as CFString
        var rawRange: CFTypeRef?
        var original = CFRange()
        var rangeWritable = DarwinBoolean(false)
        var textWritable = DarwinBoolean(false)

        guard let value = axCopyString(element, kAXValueAttribute as String),
              AXUIElementCopyAttributeValue(element, rangeAttr, &rawRange) == .success,
              let rawRange,
              CFGetTypeID(rawRange) == AXValueGetTypeID(),
              AXValueGetValue(rawRange as! AXValue, .cfRange, &original),
              original.length == 0,
              original.location >= 0,
              let caret = value.utf16.index(value.utf16.startIndex, offsetBy: original.location, limitedBy: value.utf16.endIndex),
              let end = caret.samePosition(in: value),
              let start = value.index(end, offsetBy: -backspaces, limitedBy: value.startIndex),
              AXUIElementIsAttributeSettable(element, rangeAttr, &rangeWritable) == .success,
              rangeWritable.boolValue,
              AXUIElementIsAttributeSettable(element, textAttr, &textWritable) == .success,
              textWritable.boolValue else {
            return false
        }

        let utf16Len = value[start..<end].utf16.count
        var replacement = CFRange(location: original.location - utf16Len, length: utf16Len)
        guard let selected = AXValueCreate(.cfRange, &replacement),
              AXUIElementSetAttributeValue(element, rangeAttr, selected) == .success else {
            return false
        }
        if AXUIElementSetAttributeValue(element, textAttr, text as CFString) == .success {
            return true
        }
        _ = AXUIElementSetAttributeValue(element, rangeAttr, rawRange)
        return false
    }

    func handleTextCommit(params: [String: Any]) -> Result<[String: Any], HelperError> {
        guard AXIsProcessTrusted() else {
            return .failure(HelperError(code: "accessibility_denied"))
        }
        guard let text = params["text"] as? String, text.utf16.count <= 65_536 else {
            return .failure(HelperError(code: "text_commit_invalid"))
        }
        StageRuntime.shared.markRemoteInteraction()
        let backspacesRaw = (params["backspacesBefore"] as? NSNumber)?.intValue ?? 0
        guard (0...4096).contains(backspacesRaw) else {
            return .failure(HelperError(code: "text_commit_invalid"))
        }

        if let target = StageRuntime.shared.currentTarget(), target.mode == "stage" {
            ensureTargetActiveFastIfNeeded(target: target)
        }

        let source = CGEventSource(stateID: .hidSystemState)
        if backspacesRaw > 0 {
            let focusedElem: AXUIElement? = {
                if let pid = StageRuntime.shared.currentTarget()?.pid, pid > 0 {
                    return stageAXElement(stageAXApplication(pid), kAXFocusedUIElementAttribute as String)
                }
                return stageAXElement(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute as String)
            }()
            if let focusedElem, tryAxReplace(text: text, backspaces: backspacesRaw, in: focusedElem) {
                return .success([
                    "ok": true,
                    "insertedUtf16": text.utf16.count,
                    "backspaces": backspacesRaw,
                ])
            }
            // Fallback: fast HID backspace presses + Unicode text injection.
            for _ in 0..<backspacesRaw {
                guard sendHidKey(51, source: source) else {
                    return .failure(HelperError(code: "text_commit_failed"))
                }
            }
        }

        guard sendUnicodeText(text, source: source) else {
            return .failure(HelperError(code: "text_commit_failed"))
        }
        return .success([
            "ok": true,
            "insertedUtf16": text.utf16.count,
            "backspaces": backspacesRaw,
        ])
    }
}
