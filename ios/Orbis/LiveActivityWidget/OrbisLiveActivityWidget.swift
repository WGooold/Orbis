import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

@main
struct OrbisLiveActivityBundle: WidgetBundle {
    var body: some Widget { OrbisLiveActivityWidget() }
}

/// LIVE-ACTIVITY-02 + ADR-0125/0138: Lock Screen / Notification Center renders an authentic
/// Tactile Porcelain & Cloud Rhythm panel honoring the user's Mist/Sage theme and Cloud Style;
/// Dynamic Island pairs its hardware-black cutout with Obsidian Glazed Porcelain & Gilt Cloud.
struct OrbisLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: OrbisLiveActivityAttributes.self) { context in
            OrbisLockScreenLiveActivityCard(presentation: context.presentation)
                .widgetURL(context.openURL)
        } dynamicIsland: { context in
            let presentation = context.presentation
            let style = presentation.surfaceStyle
            let islandKeyline = presentation.islandKeylineColor(style: style)
            let islandTint = presentation.islandStatusColor(style: style)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    OrbisIslandSource(presentation: presentation, style: style)
                        .padding(.leading, 1)
                }
                DynamicIslandExpandedRegion(.trailing, priority: 1) {
                    OrbisIslandStatusPill(presentation: presentation, tint: islandTint, style: style)
                        .padding(.trailing, 2)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    OrbisIslandBottomWell(presentation: presentation, style: style, tint: islandTint)
                        .padding(.horizontal, 2)
                        .padding(.top, 2)
                        .padding(.bottom, 2)
                }
            } compactLeading: {
                HStack(spacing: 4) {
                    OrbisIslandCompactMedallion(style: style) {
                        OrbisActivityMark(agent: presentation.compactAgent, dark: true, size: 12.5)
                    }
                    if let badge = presentation.badge {
                        OrbisActivityBadge(text: badge)
                            .foregroundStyle(Color.orbisSurfaceHex(OrbisSurfacePalette.islandTextHex))
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(presentation.source.name)
            } compactTrailing: {
                OrbisActivityCompactStatus(presentation: presentation, tint: islandTint)
                    .foregroundStyle(islandTint)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(presentation.compactStatusAccessibilityLabel)
            } minimal: {
                OrbisIslandCompactMedallion(style: style) {
                    if let badge = presentation.badge {
                        OrbisActivityBadge(text: badge)
                    } else {
                        OrbisActivityMark(agent: presentation.compactAgent, dark: true, size: 12.5)
                    }
                }
                .foregroundStyle(islandTint)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(presentation.sourceAccessibilityLabel)
            }
            .widgetURL(context.openURL)
            .keylineTint(islandKeyline)
        }
    }
}

private extension ActivityViewContext where Attributes == OrbisLiveActivityAttributes {
    var presentation: OrbisLiveActivityPresentation {
        (LiveActivityDisplayCache.read(from: LiveActivityDisplayCache.sharedURL()) ?? LiveActivityDisplayCache())
            .presentation(
                attributes: attributes,
                state: state,
                isStale: isStale,
                fallbackLanguage: Locale.preferredLanguages.first ?? "en"
            )
    }

    var openURL: URL? { attributes.url(focusKey: state.isValid ? state.focusKey : nil) }
}

private extension OrbisLiveActivityPresentation {
    func porcelainStatusColor(palette: OrbisSurfacePalette, style: OrbisSystemSurfaceStyle) -> Color {
        switch status {
        case .attention:
            return .orbisSurfaceHex(palette.warningHex)
        case .failed:
            return .orbisSurfaceHex(palette.errorHex)
        case .completed:
            return .orbisSurfaceHex(palette.successHex)
        case .stale, .cancelled, .ended:
            return .orbisSurfaceHex(palette.secondaryHex)
        case .running:
            return .orbisSurfaceHex(palette.accentHex)
        }
    }

    func porcelainStatusDotColor(palette: OrbisSurfacePalette, style: OrbisSystemSurfaceStyle) -> Color {
        if status == .running, style.cloudStyle.enabled, style.cloudStyle.finish != .relief {
            let inks = OrbisSurfacePalette.cloudColors(
                palette: style.cloudStyle.ink,
                finish: style.cloudStyle.finish,
                dark: palette.dark
            )
            return .orbisSurfaceHex(inks.gilt)
        }
        return porcelainStatusColor(palette: palette, style: style)
    }

    func islandStatusColor(style: OrbisSystemSurfaceStyle) -> Color {
        switch status {
        case .attention:
            return Color(red: 0.96, green: 0.77, blue: 0.46)
        case .failed:
            return Color(red: 1.0, green: 0.47, blue: 0.49)
        case .completed:
            return Color(red: 0.49, green: 0.84, blue: 0.67)
        case .stale, .cancelled, .ended:
            return Color(white: 0.66)
        case .running:
            guard style.cloudStyle.enabled else { return .orbisSurfaceHex(0xAFC6E6) }
            let inks = OrbisSurfacePalette.cloudColors(
                palette: style.cloudStyle.ink,
                finish: style.cloudStyle.finish,
                dark: true
            )
            return .orbisSurfaceHex(inks.keyline)
        }
    }

    func islandKeylineColor(style: OrbisSystemSurfaceStyle) -> Color {
        switch status {
        case .attention:
            return Color(red: 0.96, green: 0.77, blue: 0.46)
        case .failed:
            return Color(red: 1.0, green: 0.47, blue: 0.49)
        case .completed:
            return Color(red: 0.49, green: 0.84, blue: 0.67)
        case .stale, .cancelled, .ended:
            return Color(white: 0.50)
        case .running:
            guard style.cloudStyle.enabled else { return .orbisSurfaceHex(0x8FA9CC) }
            let inks = OrbisSurfacePalette.cloudColors(
                palette: style.cloudStyle.ink,
                finish: style.cloudStyle.finish,
                dark: true
            )
            return .orbisSurfaceHex(inks.keyline)
        }
    }
}

// MARK: - Lock Screen / Notification Center Tactile Porcelain & Cloud Rhythm Card

private struct OrbisLockScreenLiveActivityCard: View {
    let presentation: OrbisLiveActivityPresentation
    var body: some View {
        let style = presentation.surfaceStyle
        let dark = style.resolvedDark(environmentDark: nil)
        let palette = OrbisSurfacePalette(dark: dark, sage: style.isSage)
        let statusTint = presentation.porcelainStatusColor(palette: palette, style: style)
        let dotTint = presentation.porcelainStatusDotColor(palette: palette, style: style)

        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 8) {
                OrbisPorcelainSourceRow(presentation: presentation, palette: palette)
                Spacer(minLength: 4)
                OrbisPorcelainStatusCapsule(
                    presentation: presentation,
                    palette: palette,
                    statusTint: statusTint,
                    dotTint: dotTint
                )
            }
            if presentation.details != nil {
                OrbisPorcelainDetailWell(
                    presentation: presentation,
                    palette: palette,
                    style: style,
                    dark: dark
                )
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .background {
            OrbisPorcelainPlaqueBackground(
                style: style,
                dark: dark,
                obsidianIsland: false,
                cornerRadius: 22,
                kind: presentation.plaqueKind,
                includeCornerCloud: presentation.details == nil
            )
        }
        .foregroundStyle(Color.orbisSurfaceHex(palette.textHex))
        .activityBackgroundTint(Color.orbisSurfaceHex(palette.baseHex, opacity: dark ? 0.94 : 0.96))
        .activitySystemActionForegroundColor(Color.orbisSurfaceHex(palette.textHex))
    }
}

private struct OrbisPorcelainPlaqueBackground: View {
    let style: OrbisSystemSurfaceStyle
    let dark: Bool
    let obsidianIsland: Bool
    let cornerRadius: CGFloat
    let kind: PorcelainPlaqueKind
    var includeCornerCloud: Bool = true
    var calmTrailingText: Bool? = nil

    var body: some View {
        GeometryReader { proxy in
            let w = max(64, proxy.size.width)
            let h = max(32, proxy.size.height)
            if let image = PorcelainCloudPlaqueRenderer.renderLiveActivityCardUIImage(
                widthPt: w,
                heightPt: h,
                scale: 3.0,
                cornerRadius: cornerRadius,
                style: style,
                dark: dark,
                obsidianIsland: obsidianIsland,
                kind: kind,
                includeCornerCloud: includeCornerCloud,
                calmTrailingText: calmTrailingText
            ) {
                Image(uiImage: image)
                    .resizable()
                    .frame(width: proxy.size.width, height: proxy.size.height)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct OrbisPorcelainSourceRow: View {
    let presentation: OrbisLiveActivityPresentation
    let palette: OrbisSurfacePalette

    var body: some View {
        HStack(spacing: 7) {
            ZStack {
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [
                                .orbisSurfaceHex(palette.topHex),
                                .orbisSurfaceHex(palette.baseHex)
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
                    .overlay {
                        Circle().strokeBorder(
                            LinearGradient(
                                colors: [
                                    .orbisSurfaceHex(palette.lightHex, opacity: Double(0.82 * palette.highlightOpacity)),
                                    .orbisSurfaceHex(palette.shadowHex, opacity: Double(0.32 * palette.shadeOpacity))
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            lineWidth: 0.85
                        )
                    }
                    .shadow(
                        color: .orbisSurfaceHex(palette.shadowHex, opacity: Double(0.38 * palette.shadeOpacity)),
                        radius: 2.2,
                        x: 1.5,
                        y: 1.5
                    )
                    .shadow(
                        color: .orbisSurfaceHex(palette.lightHex, opacity: Double(0.75 * palette.highlightOpacity)),
                        radius: 2.0,
                        x: -1.2,
                        y: -1.2
                    )
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.orbisSurfaceHex(palette.accentHex))
                    .accessibilityHidden(true)
            }
            .frame(width: 24, height: 24)

            Text(presentation.source.name)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Color.orbisSurfaceHex(palette.secondaryHex))
                .lineLimit(1)
                .minimumScaleFactor(0.84)
                .privacySensitive()
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }
}

private struct OrbisPorcelainStatusCapsule: View {
    let presentation: OrbisLiveActivityPresentation
    let palette: OrbisSurfacePalette
    let statusTint: Color
    let dotTint: Color

    var body: some View {
        HStack(spacing: 5) {
            if presentation.status == .running {
                Circle()
                    .fill(dotTint)
                    .frame(width: 6.5, height: 6.5)
                    .overlay {
                        Circle().strokeBorder(Color.white.opacity(palette.dark ? 0.35 : 0.65), lineWidth: 0.6)
                    }
                    .accessibilityHidden(true)
            } else {
                Image(systemName: presentation.statusSymbol)
                    .font(.system(size: 12, weight: .semibold))
                    .accessibilityHidden(true)
            }
            Text(presentation.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .monospacedDigit()
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(statusTint)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background {
            Capsule(style: .continuous)
                .fill(
                    Color.orbisSurfaceHex(palette.baseHex, opacity: palette.dark ? 0.86 : 0.82)
                        .shadow(
                            .inner(
                                color: .orbisSurfaceHex(palette.shadowHex, opacity: Double(0.50 * palette.shadeOpacity)),
                                radius: 2.0,
                                x: 1.4,
                                y: 1.4
                            )
                        )
                        .shadow(
                            .inner(
                                color: .orbisSurfaceHex(palette.lightHex, opacity: Double(0.68 * palette.highlightOpacity)),
                                radius: 2.0,
                                x: -1.4,
                                y: -1.4
                            )
                        )
                )
                .overlay {
                    Capsule(style: .continuous)
                        .strokeBorder(Color.orbisSurfaceHex(palette.outlineHex, opacity: 0.55), lineWidth: 0.7)
                }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .layoutPriority(1)
    }
}

private struct OrbisPorcelainDetailWell: View {
    let presentation: OrbisLiveActivityPresentation
    let palette: OrbisSurfacePalette
    let style: OrbisSystemSurfaceStyle
    let dark: Bool

    var body: some View {
        if let details = presentation.details {
            let activeLip = presentation.status == .running || presentation.status == .attention
            let inks = OrbisSurfacePalette.cloudColors(
                palette: style.cloudStyle.ink,
                finish: style.cloudStyle.finish,
                dark: dark
            )
            let lipHex = style.cloudStyle.enabled && style.cloudStyle.finish != .relief ? inks.gilt : palette.accentHex

            HStack(spacing: 8) {
                // Raised Porcelain Agent Medallion
                ZStack {
                    Circle()
                        .fill(Color.orbisSurfaceHex(palette.topHex))
                        .overlay {
                            Circle().strokeBorder(
                                Color.orbisSurfaceHex(palette.lightHex, opacity: Double(0.75 * palette.highlightOpacity)),
                                lineWidth: 0.8
                            )
                        }
                        .shadow(
                            color: .orbisSurfaceHex(palette.shadowHex, opacity: Double(0.36 * palette.shadeOpacity)),
                            radius: 2.0,
                            x: 1.3,
                            y: 1.3
                        )
                    OrbisActivityMark(agent: presentation.agent, dark: dark, size: 15.5)
                        .foregroundStyle(Color.orbisSurfaceHex(palette.textHex))
                }
                .frame(width: 26, height: 26)

                Text(details)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.orbisSurfaceHex(palette.textHex))
                    .lineLimit(1)
                    .privacySensitive(presentation.title != nil)

                Spacer(minLength: 4)

                if let started = presentation.startedText, details != started {
                    Text(started)
                        .font(.caption.monospacedDigit())
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .foregroundStyle(Color.orbisSurfaceHex(palette.secondaryHex))
                        .layoutPriority(1)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7.5)
            .background {
                let wellShape = RoundedRectangle(cornerRadius: 13, style: .continuous)
                ZStack {
                    OrbisPorcelainPlaqueBackground(
                        style: style,
                        dark: dark,
                        obsidianIsland: false,
                        cornerRadius: 13,
                        kind: presentation.plaqueKind,
                        includeCornerCloud: true,
                        calmTrailingText: true
                    )
                    wellShape
                        .fill(
                            Color.orbisSurfaceHex(palette.baseHex, opacity: dark ? 0.28 : 0.24)
                                .shadow(
                                    .inner(
                                        color: .orbisSurfaceHex(palette.shadowHex, opacity: Double(0.46 * palette.shadeOpacity)),
                                        radius: 2.4,
                                        x: 1.6,
                                        y: 1.6
                                    )
                                )
                                .shadow(
                                    .inner(
                                        color: .orbisSurfaceHex(palette.lightHex, opacity: Double(0.64 * palette.highlightOpacity)),
                                        radius: 2.2,
                                        x: -1.5,
                                        y: -1.5
                                    )
                                )
                        )
                    wellShape.strokeBorder(
                        LinearGradient(
                            colors: [
                                .orbisSurfaceHex(palette.outlineHex, opacity: 0.45),
                                activeLip
                                    ? .orbisSurfaceHex(lipHex, opacity: dark ? 0.55 : 0.48)
                                    : .orbisSurfaceHex(palette.lightHex, opacity: 0.50)
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        ),
                        lineWidth: 0.85
                    )
                }
                .clipShape(wellShape)
            }
            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        }
    }
}

// MARK: - Dynamic Island Obsidian Glazed Porcelain & Gilt Cloud Views

private struct OrbisIslandCompactMedallion<Content: View>: View {
    let style: OrbisSystemSurfaceStyle
    @ViewBuilder let content: () -> Content

    var body: some View {
        let inks = OrbisSurfacePalette.cloudColors(
            palette: style.cloudStyle.ink,
            finish: style.cloudStyle.finish,
            dark: true
        )
        let rimHex = style.cloudStyle.enabled ? inks.keyline : OrbisSurfacePalette.islandLightHex
        ZStack {
            Circle()
                .fill(
                    LinearGradient(
                        colors: [
                            .orbisSurfaceHex(OrbisSurfacePalette.islandTopHex),
                            .orbisSurfaceHex(OrbisSurfacePalette.islandWellHex)
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .overlay {
                    Circle().strokeBorder(
                        LinearGradient(
                            colors: [
                                .orbisSurfaceHex(rimHex, opacity: 0.62),
                                .orbisSurfaceHex(OrbisSurfacePalette.islandShadowHex, opacity: 0.55)
                            ],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 0.8
                    )
                }
            content()
        }
        .frame(width: 20, height: 20)
    }
}

private struct OrbisIslandSource: View {
    let presentation: OrbisLiveActivityPresentation
    let style: OrbisSystemSurfaceStyle

    var body: some View {
        let inks = OrbisSurfacePalette.cloudColors(
            palette: style.cloudStyle.ink,
            finish: style.cloudStyle.finish,
            dark: true
        )
        HStack(spacing: 4.5) {
            ZStack {
                Circle()
                    .fill(Color.orbisSurfaceHex(OrbisSurfacePalette.islandTopHex))
                    .overlay {
                        Circle().strokeBorder(
                            Color.orbisSurfaceHex(
                                style.cloudStyle.enabled ? inks.keyline : OrbisSurfacePalette.islandLightHex,
                                opacity: 0.45
                            ),
                            lineWidth: 0.75
                        )
                    }
                Image(systemName: "desktopcomputer")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(Color.orbisSurfaceHex(style.cloudStyle.enabled ? inks.keyline : 0xAFC6E6))
                    .accessibilityHidden(true)
            }
            .frame(width: 18.5, height: 18.5)

            Text(presentation.source.name)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.orbisSurfaceHex(OrbisSurfacePalette.islandSecondaryHex))
                .lineLimit(2)
                .lineSpacing(-1.5)
                .minimumScaleFactor(0.78)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .privacySensitive()
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }
}

private struct OrbisIslandStatusPill: View {
    let presentation: OrbisLiveActivityPresentation
    let tint: Color
    let style: OrbisSystemSurfaceStyle

    var body: some View {
        HStack(spacing: 4.5) {
            if presentation.status == .running {
                Circle()
                    .fill(tint)
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
            } else {
                Image(systemName: presentation.statusSymbol)
                    .font(.system(size: 11.5, weight: .semibold))
                    .accessibilityHidden(true)
            }
            Text(presentation.headline)
                .lineLimit(1)
                .minimumScaleFactor(0.66)
                .allowsTightening(true)
                .monospacedDigit()
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 6.5)
        .padding(.vertical, 3.5)
        .background {
            Capsule(style: .continuous)
                .fill(Color.orbisSurfaceHex(OrbisSurfacePalette.islandWellHex))
                .overlay {
                    Capsule(style: .continuous)
                        .strokeBorder(tint.opacity(0.32), lineWidth: 0.75)
                }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .layoutPriority(1)
    }
}

private struct OrbisIslandBottomWell: View {
    let presentation: OrbisLiveActivityPresentation
    let style: OrbisSystemSurfaceStyle
    let tint: Color

    var body: some View {
        let fallbackText = presentation.details ?? presentation.headline
        HStack(spacing: 8) {
            ZStack {
                Circle()
                    .fill(Color.orbisSurfaceHex(OrbisSurfacePalette.islandTopHex))
                    .overlay {
                        Circle().strokeBorder(
                            Color.orbisSurfaceHex(OrbisSurfacePalette.islandLightHex, opacity: 0.55),
                            lineWidth: 0.75
                        )
                    }
                OrbisActivityMark(agent: presentation.agent, dark: true, size: 14.5)
                    .foregroundStyle(Color.orbisSurfaceHex(OrbisSurfacePalette.islandTextHex))
            }
            .frame(width: 24, height: 24)

            Text(fallbackText)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color.orbisSurfaceHex(OrbisSurfacePalette.islandTextHex))
                .lineLimit(1)
                .privacySensitive(presentation.title != nil)

            Spacer(minLength: 4)

            if let started = presentation.startedText, fallbackText != started {
                Text(started)
                    .font(.caption.monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .foregroundStyle(Color.orbisSurfaceHex(OrbisSurfacePalette.islandSecondaryHex))
                    .layoutPriority(1)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background {
            OrbisPorcelainPlaqueBackground(
                style: style,
                dark: true,
                obsidianIsland: true,
                cornerRadius: 15,
                kind: presentation.plaqueKind
            )
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
    }
}

// MARK: - Shared Leaf Primitives

private struct OrbisActivityMark: View {
    let agent: AgentIdentity?
    let dark: Bool
    let size: CGFloat

    var body: some View {
        if let monogram = agent?.monogram {
            Text(monogram)
                .font(.system(size: size * (monogram.count >= 3 ? 0.42 : 0.52), weight: .bold, design: .rounded))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .foregroundStyle(dark ? Color(white: 0.92) : Color(white: 0.16))
                .frame(width: size, height: size)
                .background(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill((dark ? Color.white : Color.black).opacity(0.12)))
                .accessibilityHidden(true)
        } else {
            Image(agent?.assetName(dark: dark) ?? "OrbisMark")
                .renderingMode(agent?.original == true ? .original : .template)
                .resizable()
                .scaledToFit()
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

private struct OrbisActivityBadge: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 10, weight: .semibold, design: .monospaced))
            .lineLimit(1)
            .minimumScaleFactor(0.65)
    }
}

private struct OrbisActivityCompactStatus: View {
    let presentation: OrbisLiveActivityPresentation
    let tint: Color

    var body: some View {
        HStack(spacing: 3.5) {
            if presentation.status == .running {
                if presentation.compactText == nil {
                    Circle()
                        .fill(tint)
                        .frame(width: 6, height: 6)
                } else {
                    Circle()
                        .fill(tint)
                        .frame(width: 4.5, height: 4.5)
                }
            } else if presentation.compactText == nil {
                Image(systemName: presentation.statusSymbol)
                    .font(.system(size: 12, weight: .semibold))
            }
            if let text = presentation.compactText {
                Text(text)
                    .font(.system(size: 12, weight: .semibold))
                    .monospacedDigit()
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
        }
    }
}
