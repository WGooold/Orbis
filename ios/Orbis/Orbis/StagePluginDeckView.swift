#if canImport(UIKit)
import SwiftUI
import UIKit
#if canImport(CoreMotion)
import CoreMotion
#endif

// MARK: - Zero-Idle Hold-Only CoreMotion IMU Streamer (ADR-0158)

@MainActor
private final class StageImuMotionTracker: ObservableObject {
    @Published private(set) var liveSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
    @Published private(set) var engaged = false

    #if canImport(CoreMotion) && os(iOS)
    private let motionManager = CMMotionManager()
    #endif
    private var anchorQuat: (w: Double, x: Double, y: Double, z: Double)? = nil
    private var gyroSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
    private var touchOffset = (pitch: 0.0, yaw: 0.0)
    private var onEmitSample: ((StagePluginImuSample) -> Void)? = nil

    func beginHold(onSample: @escaping (StagePluginImuSample) -> Void) {
        stopHold()
        engaged = true
        anchorQuat = nil
        gyroSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
        touchOffset = (0, 0)
        liveSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
        onEmitSample = onSample

        #if canImport(CoreMotion) && os(iOS)
        if motionManager.isDeviceMotionAvailable {
            motionManager.deviceMotionUpdateInterval = 1.0 / 60.0
            motionManager.startDeviceMotionUpdates(using: .xArbitraryZVertical, to: .main) { [weak self] motion, _ in
                guard let self, self.engaged, let q = motion?.attitude.quaternion else { return }
                let cur = (w: q.w, x: q.x, y: q.y, z: q.z)
                if self.anchorQuat == nil {
                    self.anchorQuat = cur
                }
                if let anchor = self.anchorQuat {
                    self.gyroSample = computeStageRelativeImuDegrees(anchorQuat: anchor, currentQuat: cur)
                    self.publishCombined()
                }
            }
        }
        #endif
    }

    func updateTouchDrag(translation: CGSize) {
        guard engaged else { return }
        touchOffset = (
            pitch: max(-75.0, min(75.0, Double(-translation.height) * 0.36)),
            yaw: max(-120.0, min(120.0, Double(translation.width) * 0.42))
        )
        publishCombined()
    }

    func stopHold() {
        #if canImport(CoreMotion) && os(iOS)
        if motionManager.isDeviceMotionActive {
            motionManager.stopDeviceMotionUpdates()
        }
        #endif
        engaged = false
        anchorQuat = nil
        onEmitSample = nil
        gyroSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
        touchOffset = (0, 0)
        liveSample = StagePluginImuSample(pitch: 0, yaw: 0, roll: 0)
    }

    private func publishCombined() {
        let combined = StagePluginImuSample(
            pitch: max(-180.0, min(180.0, gyroSample.pitch + touchOffset.pitch)),
            yaw: max(-180.0, min(180.0, gyroSample.yaw + touchOffset.yaw)),
            roll: gyroSample.roll
        )
        liveSample = combined
        onEmitSample?(combined)
    }
}

// MARK: - Stage Bidirectional Porcelain Plugin Console & Floating Mini Pod (ADR-0158)

struct StagePluginSplitConsolePanel: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let surface: StagePluginSurface
    let maxHeight: CGFloat
    let onCollapse: () -> Void

    @State private var selectedSectionId: String = ""
    @State private var collapseSwipeTriggered = false

    private var resolvedSectionId: String {
        if surface.sections.contains(where: { $0.id == selectedSectionId }) {
            return selectedSectionId
        }
        return surface.sections.first?.id ?? ""
    }

    var body: some View {
        let p = palette
        let panelShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        let statusSpec = surface.status
        let statusVal = statusSpec.flatMap { desktop.stagePluginState[$0.id]?.statusValue }

        VStack(spacing: 0) {
            HStack(spacing: 7) {
                if surface.sections.count >= 2 {
                    let tabOptions = surface.sections.map { sec in
                        StageSlidingSegmentedOption(
                            id: sec.id,
                            title: (sec.displayTitle?.isEmpty == false ? sec.displayTitle! : sec.id)
                        )
                    }
                    StageSlidingSegmentedControl(
                        palette: p,
                        options: tabOptions,
                        selection: resolvedSectionId,
                        trackCorner: 10,
                        slotCorner: 8,
                        minHeight: 24,
                        trackPadding: 2.5,
                        onSelect: { nextId in
                            selectedSectionId = nextId
                        }
                    )
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("stage-plugin-section-tabs")
                } else {
                    HStack(spacing: 6) {
                        Image(systemName: surface.icon ?? "cube.transparent")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.accent)
                        Text(surface.displayShortTitle)
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(p.text)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    StageRecessedGrip(palette: p, width: 32, height: 4)
                    Spacer(minLength: 6)
                }

                if let statusSpec,
                   let actionId = statusSpec.actionId {
                    let actionIcon = statusVal?.actionIcon ?? statusSpec.actionIcon ?? "arrow.uturn.backward"
                    let actionLabel = statusVal?.displayActionLabel ?? statusSpec.displayActionLabel ?? L10n.tr("撤销")
                    Button {
                        OrbisHaptics.commit()
                        desktop.sendStagePluginAction(controlId: actionId, event: .tap)
                    } label: {
                        Image(systemName: actionIcon)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(desktop.controlEnabled ? p.accent : p.faint)
                            .frame(width: 28, height: 26)
                    }
                    .buttonStyle(
                        StagePorcelainButtonStyle(
                            shape: RoundedRectangle(cornerRadius: 9, style: .continuous),
                            palette: p,
                            selected: false,
                            intensity: 0.45
                        )
                    )
                    .disabled(!desktop.controlEnabled)
                    .accessibilityLabel(actionLabel)
                    .accessibilityIdentifier("stage-plugin-status-action")
                }

                Button {
                    OrbisHaptics.selectionChanged()
                    onCollapse()
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 28, height: 26)
                }
                .buttonStyle(
                    StagePorcelainButtonStyle(
                        shape: RoundedRectangle(cornerRadius: 9, style: .continuous),
                        palette: p,
                        selected: false,
                        intensity: 0.42
                    )
                )
                .accessibilityLabel(L10n.tr("收起"))
                .accessibilityIdentifier("stage-plugin-console-collapse")
            }
            .padding(.horizontal, 10)
            .frame(height: 34)
            .contentShape(Rectangle())
            .simultaneousGesture(
                DragGesture(minimumDistance: 10)
                    .onChanged { drag in
                        guard !collapseSwipeTriggered else { return }
                        if drag.translation.height > 18 && abs(drag.translation.height) > abs(drag.translation.width) * 1.15 {
                            collapseSwipeTriggered = true
                            OrbisHaptics.selectionChanged()
                            onCollapse()
                        }
                    }
                    .onEnded { _ in
                        collapseSwipeTriggered = false
                    }
            )

            if let progress = statusVal?.progress {
                GeometryReader { geo in
                    let clamped = CGFloat(min(1, max(0, progress)))
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(p.outline.opacity(0.3))
                        Capsule()
                            .fill(p.accent)
                            .frame(width: max(6, geo.size.width * clamped))
                    }
                }
                .frame(height: 2.5)
                .padding(.horizontal, 12)
            } else {
                Rectangle()
                    .fill(p.outline.opacity(0.42))
                    .frame(height: 0.55)
                    .padding(.horizontal, 12)
            }

            StagePluginDeckView(
                palette: p,
                desktop: desktop,
                surface: surface,
                externalSelectedSectionId: resolvedSectionId,
                showSectionTabs: false
            )
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
        }
        .frame(maxWidth: .infinity)
        .frame(maxHeight: maxHeight)
        .stagePorcelainSurface(panelShape, palette: p, inset: false, intensity: 0.58, fillColor: p.lift)
        .onChange(of: surface.pluginId) { _, _ in
            selectedSectionId = surface.sections.first?.id ?? ""
        }
        .accessibilityIdentifier("stage-plugin-split-console")
    }
}

struct StagePluginDeckView: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let surface: StagePluginSurface
    var externalSelectedSectionId: String? = nil
    var showSectionTabs: Bool = true

    @State private var internalSelectedSectionId: String = ""

    private var activeSection: StagePluginSection? {
        let wanted = externalSelectedSectionId ?? internalSelectedSectionId
        if let matched = surface.sections.first(where: { $0.id == wanted }) {
            return matched
        }
        return surface.sections.first
    }

    var body: some View {
        let p = palette
        let currentId = activeSection?.id ?? ""

        VStack(alignment: .leading, spacing: 7) {
            if showSectionTabs && surface.sections.count >= 2 {
                HStack(spacing: 7) {
                    let tabOptions = surface.sections.map { sec in
                        StageSlidingSegmentedOption(
                            id: sec.id,
                            title: (sec.displayTitle?.isEmpty == false ? sec.displayTitle! : sec.id)
                        )
                    }
                    StageSlidingSegmentedControl(
                        palette: p,
                        options: tabOptions,
                        selection: currentId,
                        trackCorner: 10,
                        slotCorner: 8,
                        minHeight: 24,
                        trackPadding: 2.5,
                        onSelect: { nextId in
                            internalSelectedSectionId = nextId
                        }
                    )
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("stage-plugin-section-tabs")

                    if let statusSpec = surface.status,
                       let actionId = statusSpec.actionId {
                        let statusVal = desktop.stagePluginState[statusSpec.id]?.statusValue
                        let actionIcon = statusVal?.actionIcon ?? statusSpec.actionIcon ?? "arrow.uturn.backward"
                        let actionLabel = statusVal?.displayActionLabel ?? statusSpec.displayActionLabel ?? L10n.tr("撤销")
                        Button {
                            OrbisHaptics.commit()
                            desktop.sendStagePluginAction(controlId: actionId, event: .tap)
                        } label: {
                            Image(systemName: actionIcon)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(desktop.controlEnabled ? p.accent : p.faint)
                                .frame(width: 28, height: 26)
                        }
                        .buttonStyle(
                            StagePorcelainButtonStyle(
                                shape: RoundedRectangle(cornerRadius: 9, style: .continuous),
                                palette: p,
                                selected: false,
                                intensity: 0.45
                            )
                        )
                        .disabled(!desktop.controlEnabled)
                        .accessibilityLabel(actionLabel)
                        .accessibilityIdentifier("stage-plugin-status-action")
                    }
                }
            }

            if let section = activeSection {
                ViewThatFits(in: .vertical) {
                    StagePluginSectionCard(
                        palette: p,
                        desktop: desktop,
                        section: section
                    )

                    ScrollView(.vertical, showsIndicators: false) {
                        StagePluginSectionCard(
                            palette: p,
                            desktop: desktop,
                            section: section
                        )
                    }
                }
                .accessibilityIdentifier("stage-plugin-deck-scroll")
            }
        }
        .onChange(of: surface.pluginId) { _, _ in
            internalSelectedSectionId = surface.sections.first?.id ?? ""
        }
    }
}

private struct StagePluginSectionCard: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let section: StagePluginSection

    var body: some View {
        let p = palette
        let gridButtons = section.controls.compactMap { ctrl -> StagePluginButtonControl? in
            if case .button(let b) = ctrl, !b.wide { return b }
            return nil
        }
        let flowControls = section.controls.filter { ctrl in
            if case .button(let b) = ctrl, !b.wide { return false }
            return true
        }

        let flowRows = StagePluginSectionCard.groupFlowControls(flowControls)

        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(flowRows.enumerated()), id: \.offset) { _, rowCtrls in
                if rowCtrls.count == 2,
                   case .segmented(let segA) = rowCtrls[0],
                   case .segmented(let segB) = rowCtrls[1] {
                    GeometryReader { geo in
                        let gap: CGFloat = 6
                        let avail = max(120, geo.size.width - gap)
                        let totalOpts = CGFloat(max(2, segA.options.count + segB.options.count))
                        let wA = avail * CGFloat(segA.options.count) / totalOpts
                        let wB = max(40, avail - wA)
                        HStack(spacing: gap) {
                            StagePluginSegmentedRow(
                                palette: p,
                                control: segA,
                                selectedId: desktop.stagePluginState[segA.id]?.stringValue ?? segA.options.first?.id ?? "",
                                enabled: desktop.controlEnabled,
                                onSelect: { nextId in
                                    desktop.sendStagePluginAction(
                                        controlId: segA.id,
                                        event: .change,
                                        value: .string(nextId)
                                    )
                                }
                            )
                            .frame(width: wA)

                            StagePluginSegmentedRow(
                                palette: p,
                                control: segB,
                                selectedId: desktop.stagePluginState[segB.id]?.stringValue ?? segB.options.first?.id ?? "",
                                enabled: desktop.controlEnabled,
                                onSelect: { nextId in
                                    desktop.sendStagePluginAction(
                                        controlId: segB.id,
                                        event: .change,
                                        value: .string(nextId)
                                    )
                                }
                            )
                            .frame(width: wB)
                        }
                    }
                    .frame(height: 29)
                } else if let ctrl = rowCtrls.first {
                    switch ctrl {
                    case .segmented(let seg):
                        StagePluginSegmentedRow(
                            palette: p,
                            control: seg,
                            selectedId: desktop.stagePluginState[seg.id]?.stringValue ?? seg.options.first?.id ?? "",
                            enabled: desktop.controlEnabled,
                            onSelect: { nextId in
                                desktop.sendStagePluginAction(
                                    controlId: seg.id,
                                    event: .change,
                                    value: .string(nextId)
                                )
                            }
                        )
                    case .slider(let slider):
                        StagePluginPorcelainSlider(
                            palette: p,
                            control: slider,
                            currentValue: desktop.stagePluginState[slider.id]?.numberValue ?? slider.min,
                            enabled: desktop.controlEnabled,
                            onValueChanged: { nextVal in
                                desktop.sendStagePluginAction(
                                    controlId: slider.id,
                                    event: .change,
                                    value: .number(nextVal)
                                )
                            }
                        )
                    case .scrub(let scrub):
                        StagePluginPorcelainScrubBar(
                            palette: p,
                            control: scrub,
                            currentVal: desktop.stagePluginState[scrub.id],
                            enabled: desktop.controlEnabled,
                            onScrubDelta: { delta in
                                desktop.sendStagePluginAction(
                                    controlId: scrub.id,
                                    event: .change,
                                    value: .number(Double(delta)),
                                    isScrubDelta: true
                                )
                            }
                        )
                    case .dial(let dial):
                        StagePluginPorcelainRotaryDial(
                            palette: p,
                            control: dial,
                            currentVal: desktop.stagePluginState[dial.id],
                            enabled: desktop.controlEnabled,
                            onJogTicks: { delta in
                                desktop.sendStagePluginAction(
                                    controlId: dial.id,
                                    event: .change,
                                    value: .number(Double(delta)),
                                    isScrubDelta: true
                                )
                            },
                            onShuttleSpeed: { speed in
                                desktop.sendStagePluginAction(
                                    controlId: dial.id,
                                    event: .shuttle,
                                    value: .number(Double(speed))
                                )
                            }
                        )
                    case .imu(let imuSpec):
                        StagePluginPorcelainImuPad(
                            palette: p,
                            control: imuSpec,
                            isActive: desktop.stagePluginState[imuSpec.id]?.boolValue ?? false,
                            enabled: desktop.controlEnabled,
                            onDown: {
                                desktop.sendStagePluginAction(controlId: imuSpec.id, event: .down)
                            },
                            onImuSample: { sample in
                                desktop.sendStagePluginAction(
                                    controlId: imuSpec.id,
                                    event: .imu,
                                    imu: sample
                                )
                            },
                            onUp: {
                                desktop.sendStagePluginAction(controlId: imuSpec.id, event: .up)
                            }
                        )
                    case .button(let btn):
                        StagePluginPorcelainButtonTile(
                            palette: p,
                            control: btn,
                            isActive: desktop.stagePluginState[btn.id]?.boolValue ?? false,
                            enabled: desktop.controlEnabled,
                            compactStrip: false,
                            onEvent: { ev in
                                desktop.sendStagePluginAction(controlId: btn.id, event: ev)
                            }
                        )
                    }
                }
            }

            if !gridButtons.isEmpty {
                let rowGroups = stride(from: 0, to: gridButtons.count, by: 4).map { start in
                    Array(gridButtons[start..<min(start + 4, gridButtons.count)])
                }
                ForEach(Array(rowGroups.enumerated()), id: \.offset) { _, rowBtns in
                    HStack(spacing: 6) {
                        ForEach(rowBtns) { btn in
                            StagePluginPorcelainButtonTile(
                                palette: p,
                                control: btn,
                                isActive: desktop.stagePluginState[btn.id]?.boolValue ?? false,
                                enabled: desktop.controlEnabled,
                                compactStrip: rowBtns.count >= 3,
                                onEvent: { ev in
                                    desktop.sendStagePluginAction(controlId: btn.id, event: ev)
                                }
                            )
                            .frame(maxWidth: .infinity)
                        }
                    }
                }
            }
        }
    }

    private static func canPairSegmented(_ a: StagePluginSegmentedControl, _ b: StagePluginSegmentedControl) -> Bool {
        guard a.options.count <= 3, b.options.count <= 4, (a.options.count + b.options.count) <= 7 else {
            return false
        }
        let maxLenA = a.options.map { $0.displayLabel.count }.max() ?? 99
        let maxLenB = b.options.map { $0.displayLabel.count }.max() ?? 99
        return maxLenA <= 5 && maxLenB <= 5
    }

    private static func groupFlowControls(_ controls: [StagePluginControl]) -> [[StagePluginControl]] {
        var rows: [[StagePluginControl]] = []
        var i = 0
        while i < controls.count {
            if i + 1 < controls.count,
               case .segmented(let segA) = controls[i],
               case .segmented(let segB) = controls[i + 1],
               canPairSegmented(segA, segB) {
                rows.append([controls[i], controls[i + 1]])
                i += 2
            } else {
                rows.append([controls[i]])
                i += 1
            }
        }
        return rows
    }
}

private struct StagePluginSegmentedRow: View {
    let palette: OrbisPalette
    let control: StagePluginSegmentedControl
    let selectedId: String
    let enabled: Bool
    let onSelect: (String) -> Void

    var body: some View {
        let options = control.options.map {
            StageSlidingSegmentedOption(id: $0.id, title: $0.displayLabel)
        }
        let resolvedSelection = control.options.contains(where: { $0.id == selectedId })
            ? selectedId
            : (control.options.first?.id ?? selectedId)

        StageSlidingSegmentedControl(
            palette: palette,
            options: options,
            selection: resolvedSelection,
            trackCorner: 10,
            slotCorner: 8,
            minHeight: 24,
            trackPadding: 2.5,
            onSelect: { next in
                guard enabled else { return }
                onSelect(next)
            }
        )
        .opacity(enabled ? 1.0 : 0.55)
        .allowsHitTesting(enabled)
        .accessibilityIdentifier("stage-plugin-seg-\(control.id)")
    }
}

private struct StagePluginPorcelainSlider: View {
    let palette: OrbisPalette
    let control: StagePluginSliderControl
    let currentValue: Double
    let enabled: Bool
    let onValueChanged: (Double) -> Void

    @State private var lastHapticStepIndex: Int? = nil
    @State private var dragAxisHorizontal: Bool? = nil

    private func snapToStep(_ raw: Double) -> Double {
        let clamped = min(control.max, max(control.min, raw))
        let steps = ((clamped - control.min) / control.step).rounded()
        return min(control.max, max(control.min, control.min + steps * control.step))
    }

    private func emitAtX(_ locX: CGFloat, width: CGFloat, span: Double, isTap: Bool) {
        let frac = Double(min(1, max(0, locX / width)))
        let snapped = snapToStep(control.min + frac * span)
        if isTap {
            OrbisHaptics.selectionChanged()
            onValueChanged(snapped)
            return
        }
        let stepIdx = Int(((snapped - control.min) / control.step).rounded())
        if lastHapticStepIndex != stepIdx {
            if lastHapticStepIndex != nil && stepIdx % 4 == 0 {
                OrbisHaptics.selectionChanged()
            }
            lastHapticStepIndex = stepIdx
        }
        onValueChanged(snapped)
    }

    var body: some View {
        let p = palette
        let trackShape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        let span = max(0.0001, control.max - control.min)
        let clamped = min(control.max, max(control.min, currentValue))
        let progress = CGFloat((clamped - control.min) / span)

        GeometryReader { geo in
            let w = max(1, geo.size.width)
            ZStack(alignment: .leading) {
                trackShape
                    .fill(p.accent.opacity(p.dark ? 0.22 : 0.14))
                    .frame(width: max(12, w * progress))

                HStack(spacing: 6) {
                    if let icon = control.icon, !icon.isEmpty {
                        Image(systemName: icon)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.accent)
                            .frame(width: 15)
                    }
                    Text(control.displayLabel)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Text(control.formattedValue(clamped))
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.accent)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(trackShape)
            .onTapGesture { loc in
                guard enabled else { return }
                emitAtX(loc.x, width: w, span: span, isTap: true)
            }
            .simultaneousGesture(
                DragGesture(minimumDistance: 8)
                    .onChanged { drag in
                        guard enabled else { return }
                        if dragAxisHorizontal == nil {
                            dragAxisHorizontal = abs(drag.translation.width) >= abs(drag.translation.height)
                        }
                        guard dragAxisHorizontal == true else { return }
                        emitAtX(drag.location.x, width: w, span: span, isTap: false)
                    }
                    .onEnded { _ in
                        lastHapticStepIndex = nil
                        dragAxisHorizontal = nil
                    }
            )
        }
        .frame(height: 30)
        .stagePorcelainSurface(trackShape, palette: p, inset: true, intensity: 0.56)
        .opacity(enabled ? 1.0 : 0.55)
        .accessibilityIdentifier("stage-plugin-slider-\(control.id)")
    }
}

private struct StagePluginPorcelainScrubBar: View {
    let palette: OrbisPalette
    let control: StagePluginScrubControl
    let currentVal: StagePluginValue?
    let enabled: Bool
    let onScrubDelta: (Int) -> Void

    @State private var dragAnchorX: CGFloat = 0
    @State private var visualShiftX: CGFloat = 0

    private var readingBadgeText: String? {
        if let s = currentVal?.stringValue, !s.isEmpty { return s }
        if let n = currentVal?.numberValue {
            return "\(Int(n.rounded()))\(control.unit ?? "")"
        }
        return nil
    }

    var body: some View {
        let p = palette
        let grooveShape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        let stepPt: CGFloat = 13.0

        ZStack {
            HStack(spacing: 9) {
                ForEach(0..<15, id: \.self) { idx in
                    Capsule()
                        .fill(p.outline.opacity(idx == 7 ? 0.65 : 0.28))
                        .frame(width: 1.5, height: idx % 3 == 0 ? 12 : 7.5)
                }
            }
            .offset(x: visualShiftX)

            HStack(spacing: 6) {
                if let icon = control.icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.accent)
                }
                Text(control.displayLabel)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(p.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let badge = readingBadgeText {
                    Text(badge)
                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(p.base.opacity(0.85), in: Capsule())
                }
            }
            .padding(.horizontal, 10)
        }
        .frame(height: 30)
        .stagePorcelainSurface(grooveShape, palette: p, inset: true, intensity: 0.6)
        .contentShape(grooveShape)
        .gesture(
            DragGesture(minimumDistance: 2)
                .onChanged { drag in
                    guard enabled else { return }
                    let dx = drag.translation.width - dragAnchorX
                    visualShiftX = max(-18, min(18, drag.translation.width * 0.18))
                    let ticks = Int((dx / stepPt).rounded(.towardZero))
                    if ticks != 0 {
                        dragAnchorX += CGFloat(ticks) * stepPt
                        OrbisHaptics.selectionChanged()
                        onScrubDelta(ticks)
                    }
                }
                .onEnded { _ in
                    dragAnchorX = 0
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.82)) {
                        visualShiftX = 0
                    }
                }
        )
        .opacity(enabled ? 1.0 : 0.55)
        .accessibilityIdentifier("stage-plugin-scrub-\(control.id)")
    }
}

// MARK: - Tactile Porcelain Rotary Jog / Shuttle Wheel (`dial` Primitive)

private struct StagePluginPorcelainRotaryDial: View {
    let palette: OrbisPalette
    let control: StagePluginDialControl
    let currentVal: StagePluginValue?
    let enabled: Bool
    let onJogTicks: (Int) -> Void
    let onShuttleSpeed: (Int) -> Void

    @State private var visualWheelRadians: Double = 0
    @State private var prevTouchAngleRad: Double? = nil
    @State private var remAngleRad: Double = 0
    @State private var shuttleStep: Int = 0
    @State private var shuttleDragX: CGFloat = 0
    @GestureState private var shuttleGesturePressing = false

    private func finishShuttleIfNeeded() {
        if shuttleStep != 0 {
            shuttleStep = 0
            OrbisHaptics.commit()
            onShuttleSpeed(0)
        }
        if shuttleDragX != 0 {
            withAnimation(.spring(response: 0.24, dampingFraction: 0.80)) {
                shuttleDragX = 0
            }
        }
    }

    private var readoutText: String {
        if shuttleStep != 0 {
            return shuttleStep > 0 ? "+\(shuttleStep)x" : "\(shuttleStep)x"
        }
        if let s = currentVal?.stringValue, !s.isEmpty { return s }
        if let n = currentVal?.numberValue {
            return "\(Int(n.rounded()))\(control.unit ?? "")"
        }
        return "0\(control.unit ?? "")"
    }

    var body: some View {
        let p = palette
        let cardShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        let wheelDiameter: CGFloat = 52
        let outerDiameter: CGFloat = 58

        HStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(p.base)
                    .frame(width: outerDiameter, height: outerDiameter)
                    .stagePorcelainSurface(Circle(), palette: p, inset: true, intensity: 0.60)

                Circle()
                    .fill(p.lift)
                    .frame(width: wheelDiameter, height: wheelDiameter)
                    .stagePorcelainSurface(Circle(), palette: p, inset: false, intensity: 0.54, fillColor: p.lift)

                ForEach(0..<24, id: \.self) { idx in
                    let angleDeg = Double(idx) * 15.0 + visualWheelRadians * 180.0 / .pi
                    Capsule()
                        .fill(idx % 6 == 0 ? p.accent.opacity(0.68) : p.outline.opacity(0.46))
                        .frame(width: idx % 6 == 0 ? 1.8 : 1.15, height: idx % 6 == 0 ? 5.5 : 3.5)
                        .offset(y: -(wheelDiameter * 0.5 - 6))
                        .rotationEffect(.degrees(angleDeg))
                }

                Circle()
                    .fill(p.accent.opacity(p.dark ? 0.34 : 0.22))
                    .frame(width: 10, height: 10)
                    .overlay(Circle().strokeBorder(p.accent.opacity(0.65), lineWidth: 0.75))
                    .offset(y: -(wheelDiameter * 0.5 - 15))
                    .rotationEffect(.radians(visualWheelRadians))

                Text(readoutText)
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(shuttleStep != 0 ? p.accent : p.text)
                    .lineLimit(1)
            }
            .frame(width: outerDiameter, height: outerDiameter)
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 1)
                    .onChanged { drag in
                        guard enabled else { return }
                        let center = CGPoint(x: outerDiameter * 0.5, y: outerDiameter * 0.5)
                        let dx = Double(drag.location.x - center.x)
                        let dy = Double(drag.location.y - center.y)
                        guard hypot(dx, dy) >= 8 else { return }
                        let angle = atan2(dy, dx)
                        if let prev = prevTouchAngleRad {
                            let step = computeStageDialAngleDeltaTicks(
                                prevAngleRad: prev,
                                nextAngleRad: angle,
                                accumulatedRad: remAngleRad
                            )
                            var rawDelta = angle - prev
                            while rawDelta > .pi { rawDelta -= 2.0 * .pi }
                            while rawDelta < -.pi { rawDelta += 2.0 * .pi }
                            visualWheelRadians += rawDelta
                            remAngleRad = step.remainingRad
                            if step.ticks != 0 {
                                OrbisHaptics.selectionChanged()
                                onJogTicks(step.ticks)
                            }
                        }
                        prevTouchAngleRad = angle
                    }
                    .onEnded { _ in
                        prevTouchAngleRad = nil
                        remAngleRad = 0
                    }
            )

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 5) {
                    Image(systemName: control.icon ?? "dial.medium.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(p.accent)
                    Text(control.displayLabel)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    if let stepText = control.displayStepLabel, !stepText.isEmpty {
                        Spacer(minLength: 4)
                        Text(stepText)
                            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(p.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(p.base.opacity(0.75), in: Capsule())
                    }
                }

                if control.shuttle {
                    GeometryReader { geo in
                        let w = max(60, geo.size.width)
                        let maxTravel = max(18, w * 0.5 - 24)
                        let trackShape = Capsule()

                        ZStack {
                            HStack {
                                Text("-3x")
                                Spacer()
                                Text("+3x")
                            }
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(p.secondary.opacity(0.8))
                            .padding(.horizontal, 10)

                            Capsule()
                                .fill(shuttleStep == 0 ? p.lift : p.accent)
                                .frame(width: 42, height: 24)
                                .overlay(
                                    Text(shuttleStep == 0 ? "0×" : (shuttleStep > 0 ? "+\(shuttleStep)x" : "\(shuttleStep)x"))
                                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                                        .foregroundStyle(shuttleStep == 0 ? p.text : Color.white)
                                )
                                .shadow(color: p.shadow.opacity(0.22), radius: 3, x: 0, y: 1.5)
                                .offset(x: shuttleDragX)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .stagePorcelainSurface(trackShape, palette: p, inset: true, intensity: 0.58)
                        .contentShape(trackShape)
                        .gesture(
                            DragGesture(minimumDistance: 2)
                                .updating($shuttleGesturePressing) { _, state, _ in
                                    state = true
                                }
                                .onChanged { drag in
                                    guard enabled else { return }
                                    let clamped = max(-maxTravel, min(maxTravel, drag.translation.width))
                                    shuttleDragX = clamped
                                    let norm = Double(clamped / maxTravel)
                                    let nextSpeed = max(-3, min(3, Int((norm * 3.2).rounded())))
                                    if nextSpeed != shuttleStep {
                                        shuttleStep = nextSpeed
                                        OrbisHaptics.selectionChanged()
                                        onShuttleSpeed(nextSpeed)
                                    }
                                }
                                .onEnded { _ in
                                    finishShuttleIfNeeded()
                                }
                        )
                        .onChange(of: shuttleGesturePressing) { _, active in
                            if !active {
                                finishShuttleIfNeeded()
                            }
                        }
                    }
                    .frame(height: 30)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .stagePorcelainSurface(cardShape, palette: p, inset: false, intensity: 0.46)
        .onDisappear {
            finishShuttleIfNeeded()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            finishShuttleIfNeeded()
        }
        .opacity(enabled ? 1.0 : 0.55)
        .accessibilityIdentifier("stage-plugin-dial-\(control.id)")
    }
}

// MARK: - Zero-Drift Hold-to-Stream 60Hz Phone IMU / Touch Pad (`imu` Primitive)

private struct StagePluginPorcelainImuPad: View {
    let palette: OrbisPalette
    let control: StagePluginImuControl
    let isActive: Bool
    let enabled: Bool
    let onDown: () -> Void
    let onImuSample: (StagePluginImuSample) -> Void
    let onUp: () -> Void

    @StateObject private var tracker = StageImuMotionTracker()
    @GestureState private var imuGesturePressing = false

    private func finishImuHoldIfNeeded() {
        guard tracker.engaged else { return }
        tracker.stopHold()
        OrbisHaptics.selectionChanged()
        onUp()
    }

    var body: some View {
        let p = palette
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        let active = tracker.engaged || isActive
        let sample = tracker.liveSample

        ZStack {
            HStack(spacing: 8) {
                if let icon = control.icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(active ? p.accent : p.secondary)
                }
                Text(control.displayLabel)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(active ? p.accent : p.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if active {
                    Text(String(format: "%+.0f° %+.0f°", sample.yaw, sample.pitch))
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(p.base.opacity(0.9), in: Capsule())
                }
            }
            .padding(.horizontal, 12)

            ZStack {
                Circle()
                    .strokeBorder(active ? p.accent.opacity(0.65) : p.outline.opacity(0.5), lineWidth: 1.0)
                    .frame(width: 28, height: 28)
                Circle()
                    .fill(active ? p.accent : p.secondary.opacity(0.45))
                    .frame(width: 7.5, height: 7.5)
                    .offset(
                        x: CGFloat(max(-8.5, min(8.5, sample.yaw * 0.22))),
                        y: CGFloat(max(-8.5, min(8.5, -sample.pitch * 0.22)))
                    )
            }
        }
        .frame(height: 46)
        .stagePorcelainSurface(shape, palette: p, inset: true, intensity: active ? 0.64 : 0.52)
        .overlay {
            if active {
                shape.strokeBorder(p.accent.opacity(0.45), lineWidth: 1.1)
            }
        }
        .contentShape(shape)
        .gesture(
            DragGesture(minimumDistance: 0)
                .updating($imuGesturePressing) { _, state, _ in
                    state = true
                }
                .onChanged { drag in
                    guard enabled else { return }
                    if !tracker.engaged {
                        OrbisHaptics.commit()
                        onDown()
                        tracker.beginHold { nextSample in
                            onImuSample(nextSample)
                        }
                    } else {
                        tracker.updateTouchDrag(translation: drag.translation)
                    }
                }
                .onEnded { _ in
                    finishImuHoldIfNeeded()
                }
        )
        .onChange(of: imuGesturePressing) { _, active in
            if !active {
                finishImuHoldIfNeeded()
            }
        }
        .onDisappear {
            finishImuHoldIfNeeded()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            finishImuHoldIfNeeded()
        }
        .opacity(enabled ? 1.0 : 0.55)
        .accessibilityIdentifier("stage-plugin-imu-\(control.id)")
    }
}

private struct StagePluginPorcelainButtonTile: View {
    let palette: OrbisPalette
    let control: StagePluginButtonControl
    let isActive: Bool
    let enabled: Bool
    let compactStrip: Bool
    let onEvent: (StagePluginActionEvent) -> Void

    @State private var holding = false
    @GestureState private var holdGesturePressing = false

    private func finishHoldIfNeeded() {
        guard holding else { return }
        holding = false
        onEvent(.up)
    }

    private var tintColor: Color {
        switch control.tone {
        case .danger: return palette.error
        case .accent: return palette.accent
        case .default: return isActive ? palette.accent : palette.text
        }
    }

    var body: some View {
        let p = palette
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)

        if control.behavior == .hold {
            HStack(spacing: compactStrip ? 4 : 6) {
                if compactStrip { Spacer(minLength: 0) }
                if let icon = control.icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: compactStrip ? 11.5 : 12.5, weight: .semibold))
                        .foregroundStyle(tintColor)
                }
                Text(control.displayLabel)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(tintColor)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, compactStrip ? 6 : 10)
            .frame(height: 31)
            .stagePorcelainSurface(shape, palette: p, inset: holding || isActive, intensity: 0.5)
            .contentShape(shape)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .updating($holdGesturePressing) { _, state, _ in
                        state = true
                    }
                    .onChanged { _ in
                        guard enabled, !holding else { return }
                        holding = true
                        OrbisHaptics.selectionChanged()
                        onEvent(.down)
                    }
                    .onEnded { _ in
                        finishHoldIfNeeded()
                    }
            )
            .onChange(of: holdGesturePressing) { _, active in
                if !active {
                    finishHoldIfNeeded()
                }
            }
            .onDisappear {
                finishHoldIfNeeded()
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                finishHoldIfNeeded()
            }
            .opacity(enabled ? 1.0 : 0.55)
            .accessibilityIdentifier("stage-plugin-btn-\(control.id)")
        } else {
            Button {
                if control.tone == .accent {
                    OrbisHaptics.commit()
                } else {
                    OrbisHaptics.selectionChanged()
                }
                onEvent(.tap)
            } label: {
                HStack(spacing: compactStrip ? 4 : 6) {
                    if compactStrip { Spacer(minLength: 0) }
                    if let icon = control.icon, !icon.isEmpty {
                        Image(systemName: icon)
                            .font(.system(size: compactStrip ? 11.5 : 12.5, weight: .semibold))
                            .foregroundStyle(tintColor)
                    }
                    Text(control.displayLabel)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(tintColor)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if control.behavior == .toggle {
                        Circle()
                            .fill(isActive ? p.accent : p.outline.opacity(0.45))
                            .frame(width: 5.5, height: 5.5)
                    }
                }
                .padding(.horizontal, compactStrip ? 6 : 10)
                .frame(height: 31)
            }
            .buttonStyle(
                StagePorcelainButtonStyle(
                    shape: shape,
                    palette: p,
                    selected: isActive,
                    intensity: 0.48
                )
            )
            .disabled(!enabled)
            .accessibilityIdentifier("stage-plugin-btn-\(control.id)")
        }
    }
}

struct StagePluginMiniPod: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let surface: StagePluginSurface
    @Binding var collapsed: Bool
    let onExpandConsole: () -> Void
    let onDragChanged: (CGSize) -> Void
    let onDragEnded: () -> Void

    var body: some View {
        let p = palette
        let statusVal = surface.status.flatMap { desktop.stagePluginState[$0.id]?.statusValue }

        HStack(spacing: 5) {
            Button {
                OrbisHaptics.selectionChanged()
                if collapsed {
                    collapsed = false
                } else {
                    onExpandConsole()
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: surface.icon ?? "cube.transparent")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.accent)
                    Text(surface.displayShortTitle)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    if !collapsed {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundStyle(p.secondary)
                    }
                }
                .padding(.horizontal, 10)
                .frame(height: 30)
            }
            .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.42))
            .accessibilityLabel(surface.displayShortTitle)
            .accessibilityIdentifier("stage-plugin-pod-open")

            if !collapsed {
                if let statusSpec = surface.status,
                   let actionId = statusSpec.actionId {
                    let actionIcon = statusVal?.actionIcon ?? statusSpec.actionIcon ?? "arrow.uturn.backward"
                    let actionLabel = statusVal?.displayActionLabel ?? statusSpec.displayActionLabel ?? L10n.tr("撤销")
                    Button {
                        OrbisHaptics.commit()
                        desktop.sendStagePluginAction(controlId: actionId, event: .tap)
                    } label: {
                        Image(systemName: actionIcon)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.accent)
                            .frame(width: 30, height: 30)
                    }
                    .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: false, intensity: 0.45))
                    .accessibilityLabel(actionLabel)
                    .disabled(!desktop.controlEnabled)
                }

                ForEach(surface.pinnedControls.prefix(3)) { ctrl in
                    if case .button(let btn) = ctrl {
                        StagePluginMiniPodPinnedButton(
                            palette: p,
                            btn: btn,
                            isActive: desktop.stagePluginState[btn.id]?.boolValue ?? false,
                            enabled: desktop.controlEnabled,
                            onEvent: { ev in
                                desktop.sendStagePluginAction(controlId: btn.id, event: ev)
                            }
                        )
                    }
                }

                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(.spring(response: 0.25, dampingFraction: 0.86)) {
                        collapsed = true
                    }
                } label: {
                    Image(systemName: "chevron.compact.left")
                        .font(.system(size: 11.5, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 24, height: 30)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 5)
        .padding(.vertical, 4)
        .stageFrostedCapsule(palette: p, shadowScale: 0.78)
        .simultaneousGesture(
            DragGesture(minimumDistance: 8)
                .onChanged { drag in onDragChanged(drag.translation) }
                .onEnded { _ in onDragEnded() }
        )
        .accessibilityIdentifier("stage-plugin-mini-pod")
    }
}

private struct StagePluginMiniPodPinnedButton: View {
    let palette: OrbisPalette
    let btn: StagePluginButtonControl
    let isActive: Bool
    let enabled: Bool
    let onEvent: (StagePluginActionEvent) -> Void

    @State private var holding = false
    @GestureState private var holdGesturePressing = false

    private func finishHoldIfNeeded() {
        guard holding else { return }
        holding = false
        onEvent(.up)
    }

    var body: some View {
        let p = palette
        let active = isActive || holding
        if btn.behavior == .hold {
            Image(systemName: btn.icon ?? "circle.grid.2x2")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(active || btn.tone == .accent ? p.accent : p.text)
                .frame(width: 30, height: 30)
                .stagePorcelainSurface(Circle(), palette: p, inset: active, intensity: 0.45)
                .contentShape(Circle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .updating($holdGesturePressing) { _, state, _ in
                            state = true
                        }
                        .onChanged { _ in
                            guard enabled, !holding else { return }
                            holding = true
                            OrbisHaptics.selectionChanged()
                            onEvent(.down)
                        }
                        .onEnded { _ in
                            finishHoldIfNeeded()
                        }
                )
                .onChange(of: holdGesturePressing) { _, pressing in
                    if !pressing {
                        finishHoldIfNeeded()
                    }
                }
                .onDisappear {
                    finishHoldIfNeeded()
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                    finishHoldIfNeeded()
                }
                .opacity(enabled ? 1.0 : 0.55)
        } else {
            Button {
                OrbisHaptics.selectionChanged()
                onEvent(.tap)
            } label: {
                Image(systemName: btn.icon ?? "circle.grid.2x2")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(active || btn.tone == .accent ? p.accent : p.text)
                    .frame(width: 30, height: 30)
            }
            .buttonStyle(
                StagePorcelainButtonStyle(
                    shape: Circle(),
                    palette: p,
                    selected: active,
                    intensity: 0.45
                )
            )
            .disabled(!enabled)
        }
    }
}
#endif
