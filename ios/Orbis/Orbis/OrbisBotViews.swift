import SwiftUI

func orbisBotAccent(_ palette: OrbisPalette) -> Color {
    palette.accent
}

private func normalizeBotPersona(_ agentKind: String?) -> String {
    switch (agentKind ?? "").trimmingCharacters(in: .whitespacesAndNewlines) {
    case "claude": return "claude"
    case "codex", "codexDesktop": return "codex"
    case "pi": return "pi"
    case "dsh", "dshDesktop": return "dsh"
    case "opencode": return "opencode"
    case "hermes": return "hermes"
    case "agy": return "agy"
    default: return "default"
    }
}

private func personaEyeColor(_ persona: String, scheme: ColorScheme, sage: Bool) -> Color {
    switch persona {
    case "claude": return Color(red: 0xF6 / 255.0, green: 0xC4 / 255.0, blue: 0x9E / 255.0)
    case "codex": return Color(red: 0x8B / 255.0, green: 0xE4 / 255.0, blue: 0xD4 / 255.0)
    case "pi": return Color(red: 0xF2 / 255.0, green: 0xB6 / 255.0, blue: 0xDC / 255.0)
    case "dsh": return Color(red: 0xA0 / 255.0, green: 0xC4 / 255.0, blue: 0xFF / 255.0)
    case "opencode": return Color(red: 0xC6 / 255.0, green: 0xBE / 255.0, blue: 0xFF / 255.0)
    case "hermes": return Color(red: 0xF4 / 255.0, green: 0xDE / 255.0, blue: 0x98 / 255.0)
    case "agy": return Color(red: 0xA4 / 255.0, green: 0xCC / 255.0, blue: 0xFF / 255.0)
    default:
        if sage {
            return scheme == .dark
                ? Color(red: 0xC2 / 255.0, green: 0xF0 / 255.0, blue: 0xD5 / 255.0)
                : Color(red: 0xA8 / 255.0, green: 0xE6 / 255.0, blue: 0xB8 / 255.0)
        }
        return scheme == .dark
            ? Color(red: 0xC4 / 255.0, green: 0xDC / 255.0, blue: 0xF5 / 255.0)
            : Color(red: 0x9A / 255.0, green: 0xD2 / 255.0, blue: 0xFF / 255.0)
    }
}

struct OrbisBotGlyph: View {
    var filled: Bool = false
    var size: CGFloat = 22

    var body: some View {
        Canvas { ctx, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 24.0
            let ox = (canvasSize.width - 24.0 * s) / 2.0
            let oy = (canvasSize.height - 24.0 * s) / 2.0
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
                Path(roundedRect: CGRect(x: ox + x * s, y: oy + y * s, width: w * s, height: h * s), cornerRadius: r * s)
            }
            ctx.fill(rect(11.25, 4.25, 1.5, 3.0, 0.75), with: .foreground)
            ctx.fill(Path(ellipseIn: CGRect(x: ox + 10.65 * s, y: oy + 2.0 * s, width: 2.7 * s, height: 2.7 * s)), with: .foreground)
            ctx.fill(rect(2.4, 11.5, 1.8, 3.5, 0.8), with: .foreground)
            ctx.fill(rect(19.8, 11.5, 1.8, 3.5, 0.8), with: .foreground)
            let head = rect(4.0, 7.0, 16.0, 12.5, 3.75)
            let leftEye = rect(8.3, 11.6, 1.7, 3.1, 0.85)
            let rightEye = rect(14.0, 11.6, 1.7, 3.1, 0.85)
            if filled {
                var mask = head
                mask.addPath(leftEye)
                mask.addPath(rightEye)
                ctx.fill(mask, with: .foreground, style: FillStyle(eoFill: true))
            } else {
                var frame = head
                frame.addPath(rect(5.5, 8.5, 13.0, 9.5, 2.35))
                ctx.fill(frame, with: .foreground, style: FillStyle(eoFill: true))
                ctx.fill(leftEye, with: .foreground)
                ctx.fill(rightEye, with: .foreground)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct OrbisBotAvatarBadge: View {
    let status: String
    let palette: OrbisPalette
    let scheme: ColorScheme
    var agentKind: String? = nil
    var size: CGFloat = 40
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let sage = (OrbisAppearance(rawValue: appearance) ?? .mist) == .sage
        let dark = scheme == .dark
        let persona = normalizeBotPersona(agentKind)
        let isOffline = status == "offline"
        let isNeedsYou = status == "needs_you"
        let isFailed = status == "failed"

        let accentCol: Color = isNeedsYou
            ? palette.warning
            : isFailed
                ? palette.error
                : isOffline
                    ? palette.faint
                    : (persona == "default" ? palette.accent : palette.agent(agentKind))

        let eyeCol: Color = isNeedsYou
            ? (dark ? Color(red: 0xF5 / 255.0, green: 0xCC / 255.0, blue: 0x7D / 255.0) : Color(red: 0xF5 / 255.0, green: 0xB8 / 255.0, blue: 0x41 / 255.0))
            : isFailed
                ? palette.error
                : isOffline
                    ? palette.faint
                    : personaEyeColor(persona, scheme: scheme, sage: sage)

        let bodyTop = sage
            ? (dark ? Color(red: 0x45 / 255.0, green: 0x50 / 255.0, blue: 0x54 / 255.0) : Color(red: 0xF4 / 255.0, green: 0xF8 / 255.0, blue: 0xF2 / 255.0))
            : (dark ? Color(red: 0x3C / 255.0, green: 0x43 / 255.0, blue: 0x52 / 255.0) : Color(red: 0xF7 / 255.0, green: 0xF9 / 255.0, blue: 0xFD / 255.0))
        let bodyBottom = sage
            ? (dark ? Color(red: 0x32 / 255.0, green: 0x3B / 255.0, blue: 0x3E / 255.0) : Color(red: 0xD5 / 255.0, green: 0xE0 / 255.0, blue: 0xD4 / 255.0))
            : (dark ? Color(red: 0x29 / 255.0, green: 0x2E / 255.0, blue: 0x39 / 255.0) : Color(red: 0xDC / 255.0, green: 0xE3 / 255.0, blue: 0xEF / 255.0))
        let bodyBorder = sage
            ? (dark ? Color(red: 0x58 / 255.0, green: 0x66 / 255.0, blue: 0x69 / 255.0) : Color(red: 0xB8 / 255.0, green: 0xC7 / 255.0, blue: 0xB6 / 255.0))
            : (dark ? Color(red: 0x4F / 255.0, green: 0x58 / 255.0, blue: 0x6B / 255.0) : Color(red: 0xBC / 255.0, green: 0xC7 / 255.0, blue: 0xD9 / 255.0))
        let armColor = sage
            ? (dark ? Color(red: 0x3F / 255.0, green: 0x4A / 255.0, blue: 0x4E / 255.0) : Color(red: 0xC8 / 255.0, green: 0xD6 / 255.0, blue: 0xC7 / 255.0))
            : (dark ? Color(red: 0x35 / 255.0, green: 0x3C / 255.0, blue: 0x4A / 255.0) : Color(red: 0xCD / 255.0, green: 0xD7 / 255.0, blue: 0xE8 / 255.0))
        let screenBg = sage
            ? (dark ? Color(red: 0x15 / 255.0, green: 0x1C / 255.0, blue: 0x19 / 255.0) : Color(red: 0x1F / 255.0, green: 0x2E / 255.0, blue: 0x25 / 255.0))
            : (dark ? Color(red: 0x13 / 255.0, green: 0x17 / 255.0, blue: 0x20 / 255.0) : Color(red: 0x1E / 255.0, green: 0x27 / 255.0, blue: 0x36 / 255.0))
        let screenBorder = sage
            ? (dark ? Color(red: 0x2B / 255.0, green: 0x36 / 255.0, blue: 0x32 / 255.0) : Color(red: 0x33 / 255.0, green: 0x47 / 255.0, blue: 0x3A / 255.0))
            : (dark ? Color(red: 0x27 / 255.0, green: 0x2E / 255.0, blue: 0x3D / 255.0) : Color(red: 0x32 / 255.0, green: 0x3F / 255.0, blue: 0x54 / 255.0))

        Canvas { ctx, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 48.0
            ctx.scaleBy(x: s, y: s)

            // Shadow
            ctx.fill(
                Path(ellipseIn: CGRect(x: 13, y: 41.4, width: 22, height: 3.2)),
                with: .color(dark ? Color.black.opacity(0.34) : Color(red: 42 / 255, green: 51 / 255, blue: 68 / 255).opacity(0.14))
            )

            ctx.translateBy(x: 24, y: 27)
            if isOffline { ctx.rotate(by: .degrees(-3)) }

            func rrect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
                Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r)
            }

            // 1. Headgear
            switch persona {
            case "claude":
                var stem = Path()
                stem.move(to: CGPoint(x: 0, y: -13.5))
                stem.addLine(to: CGPoint(x: 0, y: -19.5))
                ctx.stroke(stem, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 1.9, lineCap: .round))
                if !isOffline {
                    ctx.fill(Path(ellipseIn: CGRect(x: -4.6, y: -24.1, width: 9.2, height: 9.2)), with: .color(accentCol.opacity(0.22)))
                }
                for i in 0..<4 {
                    let ang = Double(i) * .pi / 4.0
                    let r: CGFloat = (i % 2 == 0) ? 3.5 : 2.7
                    var ray = Path()
                    ray.move(to: CGPoint(x: -cos(ang) * r, y: -19.5 - sin(ang) * r))
                    ray.addLine(to: CGPoint(x: cos(ang) * r, y: -19.5 + sin(ang) * r))
                    ctx.stroke(ray, with: .color(accentCol), style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
                }
                ctx.fill(Path(ellipseIn: CGRect(x: -1.3, y: -20.8, width: 2.6, height: 2.6)), with: .color(accentCol))
            case "codex":
                for bx in [-6.2, 6.2] as [CGFloat] {
                    var stem = Path()
                    stem.move(to: CGPoint(x: bx, y: -13.5))
                    stem.addLine(to: CGPoint(x: bx, y: -18.8))
                    ctx.stroke(stem, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                    ctx.fill(rrect(bx - 1.8, -20.6, 3.6, 3.6, 1.0), with: .color(accentCol))
                }
            case "pi":
                var legs = Path()
                legs.move(to: CGPoint(x: -3.2, y: -13.6)); legs.addLine(to: CGPoint(x: -3.2, y: -18.2))
                legs.move(to: CGPoint(x: 3.2, y: -13.6)); legs.addLine(to: CGPoint(x: 3.2, y: -18.2))
                ctx.stroke(legs, with: .color(accentCol), style: StrokeStyle(lineWidth: 2.0, lineCap: .round))
                var bar = Path()
                bar.move(to: CGPoint(x: -6.8, y: -18.4)); bar.addLine(to: CGPoint(x: 6.8, y: -18.4))
                ctx.stroke(bar, with: .color(accentCol), style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
            case "dsh":
                var stem = Path()
                stem.move(to: CGPoint(x: 0, y: -13.5)); stem.addLine(to: CGPoint(x: 0, y: -18.2))
                ctx.stroke(stem, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 1.9, lineCap: .round))
                var fin = Path()
                fin.move(to: CGPoint(x: 0, y: -17.6))
                fin.addQuadCurve(to: CGPoint(x: -5.0, y: -21.4), control: CGPoint(x: -2.6, y: -18.6))
                fin.addQuadCurve(to: CGPoint(x: 0, y: -19.5), control: CGPoint(x: -2.0, y: -21.1))
                fin.addQuadCurve(to: CGPoint(x: 5.0, y: -21.4), control: CGPoint(x: 2.0, y: -21.1))
                fin.addQuadCurve(to: CGPoint(x: 0, y: -17.6), control: CGPoint(x: 2.6, y: -18.6))
                fin.closeSubpath()
                ctx.fill(fin, with: .color(accentCol))
            case "opencode":
                var frame = Path()
                frame.move(to: CGPoint(x: -5.6, y: -13.5)); frame.addLine(to: CGPoint(x: -5.6, y: -18.2)); frame.addLine(to: CGPoint(x: -2.6, y: -18.2))
                frame.move(to: CGPoint(x: 5.6, y: -13.5)); frame.addLine(to: CGPoint(x: 5.6, y: -18.2)); frame.addLine(to: CGPoint(x: 2.6, y: -18.2))
                ctx.stroke(frame, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
                ctx.fill(rrect(-1.9, -20.1, 3.8, 3.8, 1.0), with: .color(accentCol))
            case "hermes":
                var stem = Path()
                stem.move(to: CGPoint(x: 0, y: -13.5)); stem.addLine(to: CGPoint(x: 0, y: -18.8))
                ctx.stroke(stem, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                var diamond = Path()
                diamond.move(to: CGPoint(x: 0, y: -21.6))
                diamond.addLine(to: CGPoint(x: 2.4, y: -18.8))
                diamond.addLine(to: CGPoint(x: 0, y: -16.4))
                diamond.addLine(to: CGPoint(x: -2.4, y: -18.8))
                diamond.closeSubpath()
                ctx.fill(diamond, with: .color(accentCol))
                // Mini boxy wings
                ctx.fill(rrect(-20.0, -9.6, 6.8, 2.9, 1.1), with: .color(accentCol))
                ctx.fill(rrect(-18.5, -6.6, 5.3, 2.4, 1.0), with: .color(accentCol.opacity(0.85)))
                ctx.fill(rrect(13.2, -9.6, 6.8, 2.9, 1.1), with: .color(accentCol))
                ctx.fill(rrect(13.2, -6.6, 5.3, 2.4, 1.0), with: .color(accentCol.opacity(0.85)))
            case "agy":
                ctx.fill(rrect(-5.8, -19.8, 11.6, 2.4, 1.2), with: .color(accentCol))
            default:
                var stem = Path()
                stem.move(to: CGPoint(x: 0, y: -13.5)); stem.addLine(to: CGPoint(x: 0, y: -19.5))
                ctx.stroke(stem, with: .color(bodyBorder), style: StrokeStyle(lineWidth: 2.0, lineCap: .round))
                if !isOffline {
                    ctx.fill(Path(ellipseIn: CGRect(x: -4.2, y: -23.7, width: 8.4, height: 8.4)), with: .color(accentCol.opacity(0.22)))
                }
                ctx.fill(Path(ellipseIn: CGRect(x: -2.3, y: -21.8, width: 4.6, height: 4.6)), with: .color(accentCol))
            }

            // 2. Arms & Feet
            ctx.fill(rrect(-17.4, 0, 4.2, 8.6, 1.8), with: .color(armColor))
            ctx.fill(rrect(13.2, 0, 4.2, 8.6, 1.8), with: .color(armColor))
            ctx.fill(rrect(-9.5, 11.2, 6.2, 3.6, 1.2), with: .color(armColor))
            ctx.fill(rrect(3.3, 11.2, 6.2, 3.6, 1.2), with: .color(armColor))

            // 3. Chassis
            let body = rrect(-14, -14, 28, 26.5, 5.5)
            ctx.fill(body, with: .linearGradient(Gradient(colors: [bodyTop, bodyBottom]), startPoint: CGPoint(x: 0, y: -14), endPoint: CGPoint(x: 0, y: 13)))
            ctx.stroke(body, with: .color(bodyBorder), lineWidth: 1.25)

            // 4. Visor
            let visor = rrect(-10.6, -9.6, 21.2, 16.4, 3.2)
            ctx.fill(visor, with: .color(screenBg))
            ctx.stroke(visor, with: .color(screenBorder), lineWidth: 1.0)

            if persona == "codex" {
                ctx.fill(rrect(-6.5, -11.9, 13.0, 1.4, 0.7), with: .color(accentCol.opacity(isOffline ? 0.35 : 0.85)))
            }

            // 5. Eyes & Mouth
            if isOffline {
                ctx.fill(rrect(-6.8, -2.2, 4.2, 1.5, 0.7), with: .color(eyeCol))
                ctx.fill(rrect(2.6, -2.2, 4.2, 1.5, 0.7), with: .color(eyeCol))
            } else {
                ctx.fill(rrect(-6.4, -4.3, 3.6, 4.2, 1.0), with: .color(eyeCol))
                ctx.fill(rrect(2.8, -4.3, 3.6, 4.2, 1.0), with: .color(eyeCol))
            }

            if isNeedsYou {
                ctx.stroke(Path(ellipseIn: CGRect(x: -1.5, y: 1.5, width: 3.0, height: 3.0)), with: .color(eyeCol), lineWidth: 1.45)
            } else {
                var mouth = Path()
                mouth.move(to: CGPoint(x: -2.6, y: 3.1)); mouth.addLine(to: CGPoint(x: 2.6, y: 3.1))
                ctx.stroke(mouth, with: .color(eyeCol), style: StrokeStyle(lineWidth: 1.45, lineCap: .round))
            }

            // Chin LED
            ctx.fill(Path(ellipseIn: CGRect(x: 8.55, y: 8.35, width: 2.5, height: 2.5)), with: .color(accentCol))
        }
        .frame(width: size, height: size)
    }
}

struct OrbisBotStatusDot: View {
    let status: String
    let palette: OrbisPalette

    var body: some View {
        let color = status == "needs_you"
            ? palette.warning
            : (status == "running" || status == "completed")
                ? palette.success
                : status == "failed"
                    ? palette.error
                    : palette.faint
        ZStack {
            if status == "idle" || status == "offline" {
                Circle().stroke(color, lineWidth: 1.5).frame(width: 8, height: 8)
            } else {
                Circle().fill(color).frame(width: 8, height: 8)
            }
        }
        .frame(width: 16, height: 16)
    }
}

func orbisBotStatusSummary(_ snap: HostBotSnapshotUi?) -> String {
    guard let snap else { return L10n.tr("空闲") }
    if snap.needsYouCount > 0 { return L10n.tr("{0} 个等待审批", "\(snap.needsYouCount)") }
    if snap.runningCount > 0 { return L10n.tr("在途任务 {0} 项", "\(snap.runningCount)") }
    if snap.status == "running" { return L10n.tr("运行中") }
    if let kind = snap.agentKind, !kind.isEmpty { return AgentCatalog.botDisplayName(for: kind) }
    return L10n.tr("空闲")
}

struct OrbisBotTopBar: View {
    @ObservedObject var store: OrbisStore
    let runtime: RuntimeSummary?
    let onOpenSettings: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let kind = snap?.agentKind ?? runtime?.agentKind
        let effectiveStatus: String = {
            if snap?.enabled == false { return "offline" }
            if (snap?.needsYouCount ?? 0) > 0 || snap?.status == "needs_you" { return "needs_you" }
            if (snap?.runningCount ?? 0) > 0 || snap?.status == "running" || runtime?.status == "running" { return "running" }
            return runtime?.status ?? snap?.status ?? "idle"
        }()

        VStack(spacing: 0) {
            OrbisHeader {
                EmptyView()
            } title: {
                HStack(spacing: 10) {
                    OrbisBotAvatarBadge(status: effectiveStatus, palette: palette, scheme: scheme, agentKind: kind, size: 40)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(snap?.name ?? "Orbis Bot")
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            if let kind, !kind.isEmpty {
                                Text(AgentCatalog.botDisplayName(for: kind))
                                    .font(.orbisCaption(.medium))
                                    .foregroundStyle(palette.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(palette.accentSoft))
                                    .lineLimit(1)
                            }
                        }
                        if let runtime {
                            RuntimeStatusLabel(status: runtime.presentationStatus, title: runtime.presentationTitle)
                        } else {
                            Text(orbisBotStatusSummary(snap))
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle((snap?.needsYouCount ?? 0) > 0 || snap?.status == "needs_you" ? palette.warning : palette.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            } trailing: {
                OrbisIconButton(symbol: "slider.horizontal.3", label: L10n.tr("Bot 设置"), action: onOpenSettings)
                    .disabled(store.connection != .secured)
                    .accessibilityIdentifier("orbis-bot-settings")
            }

            Rectangle()
                .fill(palette.outline)
                .frame(height: 1)
        }
        .background(palette.base.ignoresSafeArea(edges: .top))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-topbar")
    }
}

struct OrbisBotTaskStrip: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var expanded = false
    @State private var lastNeedsYou = 0

    var body: some View {
        let snap = store.botSnapshot
        let items = snap?.items ?? []
        if items.isEmpty {
            EmptyView()
        } else {
            let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
            let needsYou = snap?.needsYouCount ?? 0
            let activeCount = items.filter { $0.status == "running" || $0.status == "needs_you" }.count
            let finishedCount = items.filter { $0.status == "completed" || $0.status == "failed" }.count
            let summaryText: String = {
                if needsYou > 0 { return L10n.tr("{0} 个等待审批", "\(needsYou)") }
                if activeCount > 0 { return L10n.tr("在途任务 {0} 项", "\(activeCount)") }
                return L10n.tr("已完成 {0} 项", "\(finishedCount)")
            }()
            let headerStatus: String = {
                if needsYou > 0 { return "needs_you" }
                if activeCount > 0 { return "running" }
                if items.contains(where: { $0.status == "failed" }) { return "failed" }
                return "completed"
            }()

            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded.toggle() }
                    } label: {
                        HStack(spacing: 8) {
                            OrbisBotStatusDot(status: headerStatus, palette: palette)
                            Text(summaryText)
                                .font(.orbisLabel(.medium))
                                .monospacedDigit()
                                .foregroundStyle(needsYou > 0 ? palette.warning : palette.text)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(expanded ? L10n.tr("收起任务列表") : L10n.tr("展开任务列表"))
                    .accessibilityIdentifier("orbis-bot-task-strip-header")

                    if finishedCount > 0 {
                        Button {
                            store.dismissHostBotItem(clearCompleted: true)
                        } label: {
                            Text(L10n.tr("清理已完成"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(palette.accent)
                                .padding(.horizontal, 8)
                                .frame(minHeight: 36)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connection != .secured)
                        .accessibilityIdentifier("orbis-bot-clear-completed")
                    }

                    Button {
                        withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded.toggle() }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                            .frame(width: 28, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHidden(true)
                }
                .padding(.horizontal, 12)

                OrbisCollapse(expanded: expanded) {
                    ScrollView {
                        VStack(spacing: 4) {
                            ForEach(items) { item in
                                let canOpen = (item.runtimeId != nil && store.runtimes.contains(where: { $0.runtimeId == item.runtimeId })) || (item.sessionId?.isEmpty == false)
                                let statusLine: String = {
                                    if item.status == "needs_you" { return item.pendingPrompt ?? L10n.tr("等待审批") }
                                    if item.status == "running" { return L10n.tr("运行中") }
                                    if let sum = item.summary, !sum.isEmpty { return sum }
                                    return AgentCatalog.botDisplayName(for: item.agentKind)
                                }()
                                HStack(spacing: 8) {
                                    Button {
                                        if canOpen { onOpenItem(item) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            OrbisBotStatusDot(status: item.status, palette: palette)
                                            VStack(alignment: .leading, spacing: 2) {
                                                HStack(spacing: 6) {
                                                    Text(item.title)
                                                        .font(.orbisLabel())
                                                        .foregroundStyle(palette.text)
                                                        .lineLimit(1)
                                                    Spacer(minLength: 4)
                                                    Text(AgentCatalog.botDisplayName(for: item.agentKind))
                                                        .font(.orbisCaption())
                                                        .foregroundStyle(palette.secondary)
                                                        .lineLimit(1)
                                                }
                                                Text(statusLine)
                                                    .font(.orbisCaption())
                                                    .foregroundStyle(item.status == "needs_you" ? palette.warning : item.status == "failed" ? palette.error : palette.secondary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!canOpen)

                                    OrbisIconButton(symbol: "xmark", label: L10n.tr("移除任务记录"), size: 28) {
                                        store.dismissHostBotItem(itemId: item.id)
                                    }
                                    .orbisNested()
                                    .disabled(store.connection != .secured)
                                    .accessibilityIdentifier("orbis-bot-dismiss-\(item.id)")
                                }
                                .padding(.leading, 10)
                                .padding(.trailing, 4)
                                .padding(.vertical, 4)
                                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.lift))
                                .accessibilityIdentifier("orbis-bot-item-\(item.id)")
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.bottom, 8)
                    }
                    .frame(maxHeight: 220)
                }
            }
            .neuSurface(inset: false, radius: 14, intensity: 0.45)
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(needsYou > 0 ? palette.warning.opacity(0.42) : palette.outline, lineWidth: 1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("orbis-bot-task-strip")
            .onAppear {
                if needsYou > 0 { expanded = true }
                lastNeedsYou = needsYou
            }
            .onChange(of: needsYou) { _, next in
                if next > lastNeedsYou && next > 0 {
                    withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded = true }
                }
                lastNeedsYou = next
            }
        }
    }
}

struct OrbisBotWorkspaceView: View {
    @ObservedObject var store: OrbisStore
    let onHistory: () -> Void
    let onDownloads: () -> Void
    let onOpenFilePreview: (UUID) -> Void
    let onOpenWorkerItem: (BotDispatchItemUi) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var settingsOpen = false
    @State private var autoWokenSessionId: String?
    @State private var coldInput = ""
    @FocusState private var coldFocused: Bool

    private var activeBotRuntime: RuntimeSummary? {
        store.runtimes.first { isBotMainRuntime($0, snapshot: store.botSnapshot) }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        Group {
            if let rt = activeBotRuntime,
               store.selectedRuntimeId == rt.runtimeId,
               let chat = ChatView(
                   model: store.chatScreens,
                   onBack: {},
                   onHistory: onHistory,
                   onDownloads: onDownloads,
                   onReturnToNewSession: {},
                   customTopBar: AnyView(
                       VStack(spacing: 0) {
                           OrbisBotTopBar(
                               store: store,
                               runtime: rt,
                               onOpenSettings: {
                                   store.refreshHostBot()
                                   settingsOpen = true
                               }
                           )
                           OrbisBotTaskStrip(store: store, onOpenItem: onOpenWorkerItem)
                       }
                   )
               ) {
                chat
                    .environment(\.orbisIsBotMainChat, true)
                    .environment(\.openChatFilePreview, onOpenFilePreview)
                    .id(store.chatScreens.navigation.target.pageIdentity)
            } else {
                coldShell(palette: palette, snap: snap)
            }
        }
        .sheet(isPresented: $settingsOpen) {
            OrbisBotSettingsSheet(store: store)
        }
        .task(id: "\(store.selectedHostId ?? "")|\(store.connection == .secured)|\(store.supportsHostBot)") {
            if store.connection == .secured && store.supportsHostBot && store.botSnapshot == nil {
                store.refreshHostBot()
            }
        }
        .onChange(of: snap?.sessionId, initial: true) { _, sid in
            guard let sid, !sid.isEmpty else {
                autoWokenSessionId = nil
                return
            }
            attemptAutoWake(sessionId: sid)
        }
        .onChange(of: store.connection) { _, conn in
            if conn != .secured {
                autoWokenSessionId = nil
                return
            }
            if let sid = snap?.sessionId, !sid.isEmpty {
                attemptAutoWake(sessionId: sid)
            }
        }
        .onChange(of: activeBotRuntime?.runtimeId, initial: true) { _, rid in
            if let rid, store.selectedRuntimeId != rid {
                store.selectRuntime(rid)
            }
        }
        .onChange(of: store.selectedRuntimeId) { _, selected in
            if selected == nil, let rid = activeBotRuntime?.runtimeId {
                store.selectRuntime(rid)
            }
        }
    }

    private func attemptAutoWake(sessionId: String) {
        guard store.connection == .secured,
              store.botSnapshot?.enabled != false,
              activeBotRuntime == nil,
              !store.botBusy,
              autoWokenSessionId != sessionId else { return }
        autoWokenSessionId = sessionId
        store.openHostBot(prompt: nil) { rid in
            if let rid { store.selectRuntime(rid) }
        }
    }

    private func sendColdPrompt(_ prompt: String) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, store.connection == .secured, !store.botBusy else { return }
        coldFocused = false
        store.openHostBot(prompt: trimmed) { rid in
            if let rid { store.selectRuntime(rid) }
        }
    }

    @ViewBuilder
    private func coldShell(palette: OrbisPalette, snap: HostBotSnapshotUi?) -> some View {
        let autoWakePending = store.connection == .secured && snap?.enabled == true &&
            (snap?.sessionId?.isEmpty == false) && activeBotRuntime == nil &&
            store.botError == nil && autoWokenSessionId != snap?.sessionId
        let waking = store.botBusy || autoWakePending
        let trimmed = coldInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = store.connection == .secured && !store.botBusy && !trimmed.isEmpty && snap?.enabled != false
        let quickPrompts = [
            L10n.tr("汇报当前所有项目进展"),
            L10n.tr("检查待我确认的事项"),
            L10n.tr("总结最近的工作改动"),
        ]

        VStack(spacing: 0) {
            OrbisBotTopBar(
                store: store,
                runtime: nil,
                onOpenSettings: {
                    store.refreshHostBot()
                    settingsOpen = true
                }
            )
            OrbisBotTaskStrip(store: store, onOpenItem: onOpenWorkerItem)

            Spacer(minLength: 24)
            VStack(spacing: 14) {
                if waking {
                    OrbisBotAvatarBadge(status: "running", palette: palette, scheme: scheme, agentKind: snap?.agentKind, size: 68)
                    ProgressView().tint(palette.accent)
                    Text(L10n.tr("正在唤醒 {0}…", snap?.name ?? "Bot"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                        .multilineTextAlignment(.center)
                } else if let err = store.botError, !err.isEmpty {
                    OrbisBotAvatarBadge(status: "failed", palette: palette, scheme: scheme, agentKind: snap?.agentKind, size: 68)
                    Text(err)
                        .font(.orbisBody())
                        .foregroundStyle(palette.error)
                        .multilineTextAlignment(.center)
                    Button {
                        store.openHostBot(prompt: nil) { rid in
                            if let rid { store.selectRuntime(rid) }
                        }
                    } label: {
                        Text(L10n.tr("重试"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 20)
                            .frame(minHeight: 44)
                            .neuSurface(inset: false, radius: OrbisRadius.control)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.connection != .secured || store.botBusy)
                    .accessibilityIdentifier("orbis-bot-wake-retry")
                } else {
                    OrbisBotAvatarBadge(status: "idle", palette: palette, scheme: scheme, agentKind: snap?.agentKind, size: 72)
                    VStack(spacing: 4) {
                        Text(snap?.name ?? "Orbis Bot")
                            .font(.orbisTitle())
                            .foregroundStyle(palette.text)
                            .multilineTextAlignment(.center)
                        Text(L10n.tr("常驻个人总管 · 跨项目记忆与任务调度"))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .multilineTextAlignment(.center)
                    }
                    if store.connection == .secured && snap?.enabled != false {
                        VStack(spacing: 8) {
                            ForEach(quickPrompts, id: \.self) { promptText in
                                Button { sendColdPrompt(promptText) } label: {
                                    Text(promptText)
                                        .font(.orbisLabel(.medium))
                                        .foregroundStyle(palette.text)
                                        .frame(maxWidth: .infinity)
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 12)
                                        .neuSurface(inset: false, radius: 14, intensity: 0.35)
                                        .overlay {
                                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                .strokeBorder(palette.outline, lineWidth: 1)
                                        }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.top, 6)
                    }
                }
            }
            .padding(.horizontal, 28)
            Spacer(minLength: 24)

            VStack(spacing: 0) {
                Rectangle().fill(palette.outline).frame(height: 1)
                HStack(alignment: .bottom, spacing: 8) {
                    TextField(L10n.tr("向 {0} 交代任务或提问…", snap?.name ?? "Bot"), text: $coldInput, axis: .vertical)
                        .lineLimit(1...5)
                        .font(.orbisBody())
                        .focused($coldFocused)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .frame(minHeight: 48)
                        .orbisField(focused: coldFocused)
                        .disabled(store.connection != .secured || store.botBusy)
                        .accessibilityIdentifier("orbis-bot-cold-input")

                    OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送消息"), tint: palette.accent) {
                        let prompt = trimmed
                        guard !prompt.isEmpty else { return }
                        coldInput = ""
                        sendColdPrompt(prompt)
                    }
                    .disabled(!canSend)
                    .accessibilityIdentifier("orbis-bot-cold-send")
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 12)
            }
            .background(palette.base.ignoresSafeArea(edges: .bottom))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-workspace")
    }
}

struct OrbisBotSettingsSheet: View {
    @ObservedObject var store: OrbisStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var selectedAgent: String = ""
    @State private var soulText: String = ""
    @State private var loadedRevision: Int = -1
    @State private var pendingSaveFromRevision: Int?
    @State private var confirmResetOpen = false

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        VStack(spacing: 16) {
            HStack {
                Text(L10n.tr("Bot 设置")).font(.orbisTitle()).foregroundStyle(palette.text)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismiss() }
                    .accessibilityIdentifier("orbis-bot-settings-close")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let agents = snap?.availableAgents, agents.count > 1 {
                        Text(L10n.tr("驱动引擎")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(agents, id: \.self) { kind in
                                    Button { selectedAgent = kind } label: {
                                        HStack(spacing: 6) {
                                            AgentEmblem(kind: kind, size: 16, recessed: false)
                                            Text(AgentCatalog.botDisplayName(for: kind))
                                                .font(.orbisLabel(selectedAgent == kind ? .semibold : .regular))
                                                .foregroundStyle(selectedAgent == kind ? palette.accent : palette.secondary)
                                        }
                                        .padding(.horizontal, 14)
                                        .frame(minHeight: 44)
                                        .neuSurface(inset: selectedAgent == kind, radius: OrbisRadius.control)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("orbis-bot-agent-\(kind)")
                                }
                            }
                        }
                    }
                    Text(L10n.tr("偏好与规则")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                    TextEditor(text: $soulText)
                        .font(.orbisBody())
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 108)
                        .neuSurface(inset: true, radius: OrbisRadius.control, padding: 12)
                        .accessibilityIdentifier("orbis-bot-soul-editor")

                    HStack(spacing: 12) {
                        Button { confirmResetOpen = true } label: {
                            Text(L10n.tr("开启新对话")).font(.orbisLabel(.semibold)).foregroundStyle(palette.secondary)
                                .padding(.horizontal, 16).frame(minHeight: 48).neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy || snap == nil)
                        .accessibilityIdentifier("orbis-bot-reset")

                        Button {
                            guard let rev = snap?.revision else { return }
                            pendingSaveFromRevision = rev
                            store.configureHostBot(expectedRevision: rev, agentKind: selectedAgent.isEmpty ? nil : selectedAgent, soul: soulText)
                        } label: {
                            Text(L10n.tr("保存")).font(.orbisLabel(.semibold)).foregroundStyle(palette.accent)
                                .padding(.horizontal, 20).frame(minHeight: 48).neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy || snap == nil)
                        .accessibilityIdentifier("orbis-bot-save")
                    }
                }
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-settings-sheet")
        .confirmationDialog(snap?.name ?? "Bot", isPresented: $confirmResetOpen, titleVisibility: .visible) {
            Button(L10n.tr("开启新对话")) {
                store.resetHostBotSession()
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("将创建一个新的 Bot 对话。"))
        }
        .onAppear { syncDraft(snap) }
        .onChange(of: snap?.revision) { _, newRev in
            if let savedFrom = pendingSaveFromRevision, let newRev, newRev > savedFrom {
                pendingSaveFromRevision = nil
                dismiss()
                return
            }
            syncDraft(store.botSnapshot)
        }
    }

    private func syncDraft(_ snap: HostBotSnapshotUi?) {
        guard let snap, snap.revision != loadedRevision else { return }
        loadedRevision = snap.revision
        selectedAgent = snap.agentKind ?? snap.availableAgents.first ?? ""
        soulText = snap.soul
    }
}
