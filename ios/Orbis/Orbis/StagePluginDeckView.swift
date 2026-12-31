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

    var body: some View {
        let p = palette
        let panelShape = RoundedRectangle(cornerRadius: 20, style: .continuous)

        VStack(spacing: 0) {
            Button(action: {
                OrbisHaptics.selectionChanged()
                onCollapse()
            }) {
                HStack(spacing: 8) {
                    Image(systemName: surface.icon ?? "cube.transparent")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(p.accent)
                    Text(surface.displayTitle)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    StageRecessedGrip(palette: p, width: 34, height: 4)
                    Spacer(minLength: 8)
                    HStack(spacing: 4) {
                        Text(L10n.tr("收起控制台"))
                            .font(.orbisCaption(.medium))
                        Image(systemName: "chevron.down")
                            .font(.system(size: 10.5, weight: .bold))
                    }
                    .foregroundStyle(p.secondary)
                }
                .padding(.horizontal, 13)
                .frame(height: 34)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("stage-plugin-console-collapse")

            Rectangle()
                .fill(p.outline.opacity(0.45))
                .frame(height: 0.55)
                .padding(.horizontal, 12)

            StagePluginDeckView(
                palette: p,
                desktop: desktop,
                surface: surface
            )
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        }
        .frame(maxWidth: .infinity)
        .frame(maxHeight: maxHeight)
        .stagePorcelainSurface(panelShape, palette: p, inset: false, intensity: 0.58, fillColor: p.lift)
        .accessibilityIdentifier("stage-plugin-split-console")
    }
}

struct StagePluginDeckView: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let surface: StagePluginSurface

    var body: some View {
        let p = palette

        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 9) {
                if let statusSpec = surface.status {
                    StagePluginStatusCapsuleView(
                        palette: p,
                        spec: statusSpec,
                        statusValue: desktop.stagePluginState[statusSpec.id]?.statusValue,
                        controlEnabled: desktop.controlEnabled,
                        onTriggerAction: { actionId in
                            OrbisHaptics.commit()
                            desktop.sendStagePluginAction(controlId: actionId, event: .tap)
                        }
                    )
                }

                ForEach(surface.sections) { section in
                    StagePluginSectionCard(
                        palette: p,
                        desktop: desktop,
                        section: section
                    )
                }
            }
            .padding(.vertical, 2)
        }
        .accessibilityIdentifier("stage-plugin-deck-scroll")
    }
}

private struct StagePluginStatusCapsuleView: View {
    let palette: OrbisPalette
    let spec: StagePluginStatusBar
    let statusValue: StagePluginStatusValue?
    let controlEnabled: Bool
    let onTriggerAction: (String) -> Void

    private var dotColor: Color {
        switch statusValue?.tone ?? .neutral {
        case .live: return palette.success
        case .accent: return palette.accent
        case .warning: return Color.orange
        case .neutral: return palette.secondary
        }
    }

    var body: some View {
        let p = palette
        let wellShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        let actionLabel = statusValue?.displayActionLabel ?? spec.displayActionLabel
        let actionIcon = statusValue?.actionIcon ?? spec.actionIcon ?? "sparkles"
        let statusText = statusValue?.displayText ?? ""

        VStack(spacing: 5) {
            HStack(spacing: 8) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6.5, height: 6.5)

                Text(statusText)
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(p.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let actionId = spec.actionId, let actionLabel, !actionLabel.isEmpty {
                    Button {
                        onTriggerAction(actionId)
                    } label: {
                        HStack(spacing: 4.5) {
                            Image(systemName: actionIcon)
                                .font(.system(size: 11.5, weight: .semibold))
                            Text(actionLabel)
                                .font(.orbisCaption(.semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(controlEnabled ? p.accent : p.faint)
                        .padding(.horizontal, 11)
                        .frame(height: 27)
                    }
                    .buttonStyle(
                        StagePorcelainButtonStyle(
                            shape: Capsule(),
                            palette: p,
                            selected: false,
                            intensity: 0.48
                        )
                    )
                    .disabled(!controlEnabled)
                    .accessibilityIdentifier("stage-plugin-status-action")
                }
            }

            if let progress = statusValue?.progress {
                GeometryReader { geo in
                    let clamped = CGFloat(min(1, max(0, progress)))
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(p.outline.opacity(0.35))
                        Capsule()
                            .fill(p.accent)
                            .frame(width: max(6, geo.size.width * clamped))
                    }
                }
                .frame(height: 3.5)
            }
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .stagePorcelainSurface(wellShape, palette: p, inset: true, intensity: 0.52)
    }
}

private struct StagePluginSectionCard: View {
    let palette: OrbisPalette
    @ObservedObject var desktop: RemoteDesktopController
    let section: StagePluginSection

    var body: some View {
        let p = palette
        let gridButtonControls = section.controls.compactMap { ctrl -> StagePluginButtonControl? in
            if case .button(let b) = ctrl, !b.wide { return b }
            return nil
        }
        let flowControls = section.controls.filter { ctrl in
            if case .button(let b) = ctrl, !b.wide { return false }
            return true
        }

        VStack(alignment: .leading, spacing: 7) {
            if let title = section.displayTitle, !title.isEmpty {
                Text(title)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(p.secondary)
                    .padding(.horizontal, 3)
            }

            ForEach(flowControls) { ctrl in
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
                case .button(let wideBtn):
                    StagePluginPorcelainButtonTile(
                        palette: p,
                        control: wideBtn,
                        isActive: desktop.stagePluginState[wideBtn.id]?.boolValue ?? false,
                        enabled: desktop.controlEnabled,
                        onEvent: { ev in
                            desktop.sendStagePluginAction(controlId: wideBtn.id, event: ev)
                        }
                    )
                }
            }

            if !gridButtonControls.isEmpty {
                let columns = [
                    GridItem(.flexible(minimum: 96), spacing: 8),
                    GridItem(.flexible(minimum: 96), spacing: 8),
                ]
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(gridButtonControls) { btn in
                        StagePluginPorcelainButtonTile(
                            palette: p,
                            control: btn,
                            isActive: desktop.stagePluginState[btn.id]?.boolValue ?? false,
                            enabled: desktop.controlEnabled,
                            onEvent: { ev in
                                desktop.sendStagePluginAction(controlId: btn.id, event: ev)
                            }
                        )
                    }
                }
            }
        }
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
            trackCorner: 12,
            slotCorner: 9,
            minHeight: 32,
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
        let trackShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let span = max(0.0001, control.max - control.min)
        let clamped = min(control.max, max(control.min, currentValue))
        let progress = CGFloat((clamped - control.min) / span)

        GeometryReader { geo in
            let w = max(1, geo.size.width)
            ZStack(alignment: .leading) {
                trackShape
                    .fill(p.accent.opacity(p.dark ? 0.22 : 0.14))
                    .frame(width: max(12, w * progress))

                HStack(spacing: 7) {
                    if let icon = control.icon, !icon.isEmpty {
                        Image(systemName: icon)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(p.accent)
                            .frame(width: 16)
                    }
                    Text(control.displayLabel)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Text(control.formattedValue(clamped))
                        .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.accent)
                        .lineLimit(1)
                }
                .padding(.horizontal, 11)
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
        .frame(height: 36)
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
        let grooveShape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let stepPt: CGFloat = 13.0

        ZStack {
            HStack(spacing: 9) {
                ForEach(0..<15, id: \.self) { idx in
                    Capsule()
                        .fill(p.outline.opacity(idx == 7 ? 0.65 : 0.28))
                        .frame(width: 1.5, height: idx % 3 == 0 ? 13 : 8)
                }
            }
            .offset(x: visualShiftX)

            HStack(spacing: 7) {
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

                Text(L10n.tr("左右滑动微调"))
                    .font(.orbisCaption())
                    .foregroundStyle(p.secondary)
                    .lineLimit(1)

                if let badge = readingBadgeText {
                    Text(badge)
                        .font(.system(size: 12, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(p.base.opacity(0.85), in: Capsule())
                }
            }
            .padding(.horizontal, 11)
        }
        .frame(height: 36)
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
        let cardShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let wheelDiameter: CGFloat = 104

        HStack(spacing: 12) {
            // 1. Sculpted 24-Detent Porcelain Rotary Jog Wheel
            ZStack {
                Circle()
                    .fill(p.base)
                    .frame(width: wheelDiameter + 10, height: wheelDiameter + 10)
                    .stagePorcelainSurface(Circle(), palette: p, inset: true, intensity: 0.62)

                Circle()
                    .fill(p.lift)
                    .frame(width: wheelDiameter, height: wheelDiameter)
                    .stagePorcelainSurface(Circle(), palette: p, inset: false, intensity: 0.56, fillColor: p.lift)

                // 24 precision machined rim ticks
                ForEach(0..<24, id: \.self) { idx in
                    let angleDeg = Double(idx) * 15.0 + visualWheelRadians * 180.0 / .pi
                    Capsule()
                        .fill(idx % 6 == 0 ? p.accent.opacity(0.68) : p.outline.opacity(0.46))
                        .frame(width: idx % 6 == 0 ? 2.0 : 1.3, height: idx % 6 == 0 ? 7.5 : 4.5)
                        .offset(y: -(wheelDiameter * 0.5 - 8))
                        .rotationEffect(.degrees(angleDeg))
                }

                // Machined finger dimple recess orbiting with finger angle
                Circle()
                    .fill(p.accent.opacity(p.dark ? 0.34 : 0.22))
                    .frame(width: 14, height: 14)
                    .overlay(Circle().strokeBorder(p.accent.opacity(0.65), lineWidth: 0.8))
                    .offset(y: -(wheelDiameter * 0.5 - 21))
                    .rotationEffect(.radians(visualWheelRadians))

                Text(readoutText)
                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(shuttleStep != 0 ? p.accent : p.text)
                    .lineLimit(1)
            }
            .frame(width: wheelDiameter + 10, height: wheelDiameter + 10)
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 1)
                    .onChanged { drag in
                        guard enabled else { return }
                        let center = CGPoint(x: (wheelDiameter + 10) * 0.5, y: (wheelDiameter + 10) * 0.5)
                        let dx = Double(drag.location.x - center.x)
                        let dy = Double(drag.location.y - center.y)
                        guard hypot(dx, dy) >= 10 else { return }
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

            // 2. Right Info & Optional Spring-Return J/K/L Shuttle Collar
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 6) {
                    Image(systemName: control.icon ?? "dial.medium.fill")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.accent)
                    Text(control.displayLabel)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                }

                Text(control.displayStepLabel ?? L10n.tr("旋转拨盘微调"))
                    .font(.orbisCaption())
                    .foregroundStyle(p.secondary)
                    .lineLimit(1)

                if control.shuttle {
                    GeometryReader { geo in
                        let w = max(60, geo.size.width)
                        let maxTravel = max(18, w * 0.5 - 24)
                        let trackShape = Capsule()

                        ZStack {
                            HStack {
                                Text("-3x")
                                Spacer()
                                Text(L10n.tr("变速穿梭"))
                                Spacer()
                                Text("+3x")
                            }
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(p.secondary.opacity(0.8))
                            .padding(.horizontal, 10)

                            Capsule()
                                .fill(shuttleStep == 0 ? p.lift : p.accent)
                                .frame(width: 40, height: 26)
                                .overlay(
                                    Text(shuttleStep == 0 ? "J·K·L" : (shuttleStep > 0 ? "+\(shuttleStep)x" : "\(shuttleStep)x"))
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
                    .frame(height: 32)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 8)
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

// MARK: - Zero-Drift Hold-to-Stream 60Hz Phone IMU / Gyro Pad (`imu` Primitive)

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

        HStack(spacing: 11) {
            // Live Artificial Horizon / Viewfinder Reticle
            ZStack {
                Circle()
                    .strokeBorder(active ? p.accent.opacity(0.65) : p.outline.opacity(0.55), lineWidth: 1.1)
                    .frame(width: 34, height: 34)
                Circle()
                    .fill(active ? p.accent : p.secondary.opacity(0.55))
                    .frame(width: 9, height: 9)
                    .offset(
                        x: CGFloat(max(-10.0, min(10.0, sample.yaw * 0.24))),
                        y: CGFloat(max(-10.0, min(10.0, -sample.pitch * 0.24)))
                    )
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    if let icon = control.icon, !icon.isEmpty {
                        Image(systemName: icon)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(active ? p.accent : p.text)
                    }
                    Text(control.displayLabel)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(active ? p.accent : p.text)
                        .lineLimit(1)
                }
                Text(control.displayHint ?? L10n.tr("按住倾斜手机或划动"))
                    .font(.system(size: 10.5, weight: .regular))
                    .foregroundStyle(p.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if active {
                Text(String(format: "%+.0f° %+.0f°", sample.yaw, sample.pitch))
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(p.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(p.base.opacity(0.9), in: Capsule())
            } else {
                Circle()
                    .fill(control.tone == .accent ? p.accent : p.outline)
                    .frame(width: 7, height: 7)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: 50)
        .stagePorcelainSurface(shape, palette: p, inset: active, intensity: 0.56)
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
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)

        if control.behavior == .hold {
            HStack(spacing: 6) {
                if let icon = control.icon, !icon.isEmpty {
                    Image(systemName: icon)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tintColor)
                }
                Text(control.displayLabel)
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(tintColor)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 11)
            .frame(height: 36)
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
                HStack(spacing: 6) {
                    if let icon = control.icon, !icon.isEmpty {
                        Image(systemName: icon)
                            .font(.system(size: 12.5, weight: .semibold))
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
                            .frame(width: 6, height: 6)
                    }
                }
                .padding(.horizontal, 11)
                .frame(height: 36)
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
            .accessibilityLabel(L10n.tr("展开控制台"))
            .accessibilityIdentifier("stage-plugin-pod-open")

            if !collapsed {
                if let statusSpec = surface.status,
                   let actionId = statusSpec.actionId,
                   let actionLabel = statusVal?.displayActionLabel ?? statusSpec.displayActionLabel {
                    Button {
                        OrbisHaptics.commit()
                        desktop.sendStagePluginAction(controlId: actionId, event: .tap)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: statusVal?.actionIcon ?? statusSpec.actionIcon ?? "sparkles")
                                .font(.system(size: 11, weight: .semibold))
                            Text(actionLabel)
                                .font(.orbisCaption(.semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 9)
                        .frame(height: 30)
                    }
                    .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.45))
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
