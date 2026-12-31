import SwiftUI
import UIKit

func cloudEase(_ value: Double) -> Double {
    let t = max(0, min(1, value))
    return t * t * (3 - 2 * t)
}

/// A one-shot on a visible edge, never an entrance animation. nil breaks continuity
/// (selection, stale state, lost focus). Only the decorative subtree owns a clock.
struct CloudBeat<Artwork: View>: View {
    let signal: Bool?
    let duration: Int
    var bothEdges = false
    var minimumInterval: TimeInterval? = nil
    @ViewBuilder let artwork: (Double, Date?, Date) -> Artwork
    @OrbisVisualActive private var active
    @Environment(\.scenePhase) private var phase
    @Environment(\.orbisReduceMotion) private var reduced
    @State private var previous: Bool?
    @State private var start: Date?

    init(
        signal: Bool?,
        duration: Int,
        bothEdges: Bool = false,
        minimumInterval: TimeInterval? = nil,
        @ViewBuilder artwork: @escaping (Double, Date?, Date) -> Artwork
    ) {
        self.signal = signal
        self.duration = duration
        self.bothEdges = bothEdges
        self.minimumInterval = minimumInterval
        self.artwork = artwork
    }

    init(
        signal: Bool?,
        duration: Int,
        bothEdges: Bool = false,
        minimumInterval: TimeInterval? = nil,
        @ViewBuilder artwork: @escaping (Double, Date?) -> Artwork
    ) {
        self.signal = signal
        self.duration = duration
        self.bothEdges = bothEdges
        self.minimumInterval = minimumInterval
        self.artwork = { progress, edge, _ in artwork(progress, edge) }
    }

    var body: some View {
        let input = active && phase == .active && !reduced ? signal : nil
        let edge = previous != nil && input != nil && previous != input && (bothEdges || input == true)
        let edgeStart = edge ? Date() : nil
        ZStack {
            if let start, input != nil, input == previous {
                let schedule: AnimationTimelineSchedule = minimumInterval.map { .animation(minimumInterval: $0) } ?? .animation
                TimelineView(schedule) { tick in
                    artwork(min(1, max(0, tick.date.timeIntervalSince(start) * 1000 / Double(duration))), start, tick.date)
                }
                .task(id: start) {
                    try? await Task.sleep(for: .milliseconds(duration))
                    if !Task.isCancelled, self.start == start { self.start = nil }
                }
            } else { artwork(edge ? 0 : 1, edgeStart, edgeStart ?? Date()) }
        }
        .onChange(of: input, initial: true) { _, new in
            previous = new
            start = edgeStart
        }
        .onDisappear { previous = nil; start = nil }
        .transaction { $0.animation = nil }
    }
}

/// YUN-07. Reuse the selection probe. Light lives behind the label and follows the
/// nearest bevel; scrolling, selection and a new press dispose of the release stroke.
struct CloudGlaze: View {
    let origin: CGPoint
    let pressed: Bool
    let radius: CGFloat
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = OrbisPalette(scheme)
        CloudBeat(signal: !pressed, duration: CloudFeedback.glazeMs) { phase, _ in
            if pressed || phase < 1 {
                Canvas { c, size in
                    let bounds = CGRect(origin: .zero, size: size)
                    let rim = RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: bounds)
                    c.clip(to: rim)
                    func edge(_ x: CGFloat, _ y: CGFloat, _ reach: CGFloat, _ ink: Color, _ width: CGFloat) {
                        var edge = c
                        edge.clip(to: Path(CGRect(x: 0, y: y - radius, width: size.width, height: radius * 2)))
                        edge.stroke(rim, with: .linearGradient(Gradient(colors: [.clear, ink, .clear]),
                            startPoint: CGPoint(x: x - reach, y: y), endPoint: CGPoint(x: x + reach, y: y)), lineWidth: width)
                    }
                    if pressed {
                        var shade = c
                        shade.scaleBy(x: 1, y: 0.2)
                        shade.fill(Path(CGRect(x: 0, y: 0, width: size.width, height: size.height * 5)),
                            with: .radialGradient(Gradient(colors: [palette.shadow.opacity(0.48), .clear]),
                                center: CGPoint(x: origin.x, y: 0), startRadius: 0, endRadius: 105))
                        edge(origin.x, 0, 99, palette.faint.opacity(0.45), 1.8)
                        edge(origin.x, size.height, 116, palette.light, 2.2)
                    } else {
                        let strength = cloudEase(phase / 0.29) * (1 - cloudEase((phase - 0.29) / 0.71))
                        let y = origin.y < size.height * 0.45 ? 0 : size.height
                        let sign = origin.x < size.width / 2 ? -1.0 : 1.0
                        let x = min(size.width - 6, max(6, origin.x + sign * (71 * (1 - pow(1 - phase, 1.9)) - 5)))
                        c.opacity = strength
                        edge(x, y, 62, palette.light, 3.2)
                        edge(x, y, 36, .white.opacity(palette.dark ? 0.22 : 0.95), 1.5)
                    }
                }
            }
        }.allowsHitTesting(false).accessibilityHidden(true)
    }
}

struct CloudStroke {
    let ink: CloudInk
    let alpha, width, lag: CGFloat
    let points: [CGFloat]

    init(_ ink: CloudInk, _ alpha: CGFloat, _ width: CGFloat, _ lag: CGFloat, _ points: [CGFloat]) {
        self.ink = ink; self.alpha = alpha; self.width = width; self.lag = lag; self.points = points
    }
}

/// Only the two painted leaves observe overscroll. The native scroll owns the return spring.
@Observable final class OrbisCloudPull {
    var fraction: CGFloat = 0
    var scrolling = false
}

extension View {
    @ViewBuilder func cloudScroll(_ pull: OrbisCloudPull) -> some View {
        if #available(iOS 18, *) {
            onScrollPhaseChange { _, phase in pull.scrolling = phase.isScrolling }
        } else { self }
    }

    /// Porcelain occludes the wash. Only the small engraving lives on a card.
    func orbisCloudRhythm(_ placement: OrbisCloudRhythm.Placement, pull: OrbisCloudPull? = nil, quiet: Bool = false, viewport: ChatViewportController? = nil, activity: ChatVisualActivity? = nil) -> some View {
        // Include the fixed host row so the first stroke can enter from the edge, not a hard seam.
        let top: CGFloat = placement == .sessions ? -50 : 0
        return background { OrbisCloudRhythm(placement, pull: pull, quiet: quiet, viewport: viewport, activity: activity).padding(.top, top) }
    }
}

private final class CloudPauseBox {
    var clock = CloudPauseClock()
}

/// Shared river canvas so an active aura well can drive its rim and river from one clock.
struct OrbisCloudRiverCanvas: View {
    let time: Double
    let dark: Bool
    var palette: CloudPalette = .gold
    var finish: CloudFinish = .paint
    var moving: Bool = true
    var voiceDrift: Double? = nil
    var voiceRipplePhase: Double? = nil
    var voiceAmplitude: Double = 1.0
    var voiceEnergy: Double = 0

    var body: some View {
        let painter = CloudPainter(palette: palette, finish: finish, dark: dark)
        let finishAlpha: Double = finish == .relief ? 0.56 : finish == .line ? 0.72 : 1.0
        GeometryReader { proxy in
            let size = proxy.size
            let space = max(size.height * 0.52, size.height - CloudArtwork.riverTextBand)
            Canvas(rendersAsynchronously: true) { context, bounds in
                context.scaleBy(x: bounds.width / 326, y: bounds.height / 95)
                context.opacity *= finishAlpha
                if let drift = voiceDrift, let ripplePhase = voiceRipplePhase {
                    painter.voiceRiver(
                        in: context,
                        drift: CGFloat(drift),
                        ripplePhase: CGFloat(ripplePhase),
                        amplitude: CGFloat(voiceAmplitude),
                        energy: CGFloat(voiceEnergy),
                        moving: moving
                    )
                } else {
                    painter.river(in: context, time: CGFloat(time), moving: moving)
                }
            }
            .frame(height: min(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax))
            .frame(maxHeight: .infinity, alignment: .bottom)
            .offset(y: min(10, size.height * 0.09))
        }
        .clipped().allowsHitTesting(false).accessibilityHidden(true)
    }
}

/// Pre-rasterized roundel medallions (seal) and diagonal brocade tile (weave) per theme/palette/finish.
private final class CloudOrnamentPrints {
    private struct CacheKey: Hashable {
        let scale: Int
        let dark: Bool
        let palette: CloudPalette
        let finish: CloudFinish
    }

    private static let lock = NSLock()
    private static var cache: [CacheKey: CloudOrnamentPrints] = [:]

    static func shared(scale: CGFloat, dark: Bool, palette: CloudPalette, finish: CloudFinish) -> CloudOrnamentPrints {
        let quantized = max(1, min(4, Int(scale.rounded())))
        let key = CacheKey(scale: quantized, dark: dark, palette: palette, finish: finish)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        lock.unlock()
        let built = CloudOrnamentPrints(scale: CGFloat(quantized), dark: dark, palette: palette, finish: finish)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        if cache.count >= 12 { cache.removeAll(keepingCapacity: true) }
        cache[key] = built
        lock.unlock()
        return built
    }

    static let roundelBox: CGFloat = 164
    static let weaveWidth: CGFloat = 76
    static let weaveHeight: CGFloat = 62

    let roundelPrimary: Image?
    let roundelAccent: Image?
    let weaveTile: Image?

    private init(scale: CGFloat, dark: Bool, palette: CloudPalette, finish: CloudFinish) {
        self.roundelPrimary = Self.bakeRoundel(scale: scale, dark: dark, palette: palette, finish: finish, accent: false)
        self.roundelAccent = Self.bakeRoundel(scale: scale, dark: dark, palette: palette, finish: finish, accent: true)
        self.weaveTile = Self.bakeWeaveTile(scale: scale, dark: dark, palette: palette, finish: finish)
    }

    private static func cgColor(_ dye: CloudDye, palette: CloudPalette, dark: Bool, alpha: CGFloat = 1) -> CGColor {
        let base = CloudCards.color(dye, palette: palette, dark: dark)
        return UIColor(alpha == 1 ? base : base.opacity(alpha)).cgColor
    }

    private static func bakeRoundel(scale: CGFloat, dark: Bool, palette: CloudPalette, finish: CloudFinish, accent: Bool) -> Image? {
        let px = max(1, Int(ceil(roundelBox * scale)))
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: 0, y: CGFloat(px))
        ctx.scaleBy(x: scale, y: -scale)
        ctx.translateBy(x: roundelBox / 2, y: roundelBox / 2)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)

        let inkDye: CloudDye = finish == .relief ? .sub : (accent ? .gilt : .thread)
        let inkColor = cgColor(inkDye, palette: palette, dark: dark)
        let pearlColor = cgColor(.pearl, palette: palette, dark: dark)
        let mistColor = cgColor(.mist, palette: palette, dark: dark)
        let highColor = cgColor(.high, palette: palette, dark: dark, alpha: 0.65)
        let paintFill = finish == .paint

        func drawRoundelPass(strokeColor: CGColor, allowFill: Bool, allowCutout: Bool) {
            let outer = CGRect(x: -78, y: -78, width: 156, height: 156)
            if allowFill && paintFill {
                ctx.setFillColor(pearlColor)
                ctx.fillEllipse(in: outer)
            }
            ctx.setStrokeColor(strokeColor)
            ctx.setLineWidth(1.8)
            ctx.strokeEllipse(in: outer)
            ctx.setLineWidth(1.0)
            ctx.strokeEllipse(in: CGRect(x: -74.5, y: -74.5, width: 149, height: 149))

            let arm = CloudOrnaments.roundelArm.path.cgPath
            let sat = CloudOrnaments.roundelSatellite.path.cgPath
            let fine = CloudOrnaments.roundelFine.path.cgPath
            let fillPath = CloudOrnaments.roundelFill.path.cgPath
            for index in 0..<3 {
                ctx.saveGState()
                ctx.rotate(by: CGFloat(index) * 2 * .pi / 3)
                ctx.addPath(arm); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(12.4); ctx.strokePath()
                if allowCutout {
                    ctx.saveGState()
                    if !paintFill { ctx.setBlendMode(.clear) }
                    ctx.addPath(arm); ctx.setStrokeColor(pearlColor); ctx.setLineWidth(9.2); ctx.strokePath()
                    ctx.restoreGState()
                }
                ctx.addPath(arm); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(4.1); ctx.strokePath()
                if allowCutout {
                    ctx.saveGState()
                    if !paintFill { ctx.setBlendMode(.clear) }
                    ctx.addPath(arm); ctx.setStrokeColor(mistColor); ctx.setLineWidth(2.0); ctx.strokePath()
                    ctx.restoreGState()
                }
                ctx.addPath(sat); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(8.4); ctx.strokePath()
                if allowCutout {
                    ctx.saveGState()
                    if !paintFill { ctx.setBlendMode(.clear) }
                    ctx.addPath(sat); ctx.setStrokeColor(pearlColor); ctx.setLineWidth(5.4); ctx.strokePath()
                    ctx.restoreGState()
                }
                ctx.addPath(sat); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(1.4); ctx.strokePath()
                ctx.addPath(fine); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(1.55); ctx.strokePath()
                if allowFill {
                    ctx.addPath(fillPath); ctx.setFillColor(strokeColor); ctx.fillPath()
                }
                ctx.restoreGState()
            }
            ctx.addPath(CloudOrnaments.roundelCore.path.cgPath)
            ctx.setStrokeColor(strokeColor)
            ctx.setLineWidth(2.25)
            ctx.strokePath()
        }

        if finish == .relief {
            ctx.saveGState()
            ctx.translateBy(x: 1, y: 1)
            drawRoundelPass(strokeColor: highColor, allowFill: false, allowCutout: false)
            ctx.restoreGState()
        }
        drawRoundelPass(strokeColor: inkColor, allowFill: finish != .relief, allowCutout: true)

        guard let cgImage = ctx.makeImage() else { return nil }
        return Image(decorative: cgImage, scale: scale)
    }

    private static func bakeWeaveTile(scale: CGFloat, dark: Bool, palette: CloudPalette, finish: CloudFinish) -> Image? {
        let pxW = max(1, Int(ceil(weaveWidth * scale)))
        let pxH = max(1, Int(ceil(weaveHeight * scale)))
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: pxW, height: pxH, bitsPerComponent: 8, bytesPerRow: 0,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: scale, y: -scale)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)

        let threadColor = cgColor(finish == .relief ? .sub : .thread, palette: palette, dark: dark)
        let washColor = cgColor(.clothWash, palette: palette, dark: dark)
        let giltColor = cgColor(finish == .relief ? .sub : .gilt, palette: palette, dark: dark)
        let highColor = cgColor(.high, palette: palette, dark: dark, alpha: 0.65)
        let body = CloudOrnaments.knotBody.path.cgPath
        let hook = CloudOrnaments.knotHook.path.cgPath
        let diamond = CloudOrnaments.knotDiamond.path.cgPath
        let offsets: [(CGFloat, CGFloat)] = [(38, 22), (0, 53), (76, 53), (0, -9), (76, -9)]

        func drawKnot(x: CGFloat, y: CGFloat, strokeColor: CGColor, drawWash: Bool, drawDiamond: Bool) {
            ctx.saveGState()
            ctx.translateBy(x: x, y: y)
            if drawWash {
                ctx.addPath(body); ctx.setFillColor(washColor); ctx.fillPath()
            }
            ctx.addPath(body); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(1.26); ctx.strokePath()
            ctx.addPath(hook); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(1.26); ctx.strokePath()
            ctx.saveGState()
            ctx.scaleBy(x: -1, y: 1)
            ctx.addPath(hook); ctx.setStrokeColor(strokeColor); ctx.setLineWidth(1.26); ctx.strokePath()
            ctx.restoreGState()
            if drawDiamond {
                ctx.addPath(diamond); ctx.setFillColor(giltColor); ctx.fillPath()
            }
            ctx.restoreGState()
        }

        for (x, y) in offsets {
            if finish == .relief {
                drawKnot(x: x + 0.9, y: y + 0.9, strokeColor: highColor, drawWash: false, drawDiamond: false)
            }
            drawKnot(x: x, y: y, strokeColor: threadColor, drawWash: finish == .paint, drawDiamond: true)
        }
        guard let cgImage = ctx.makeImage() else { return nil }
        return Image(decorative: cgImage, scale: scale)
    }
}

/// Decorative underglaze background supporting Breeze, Seal (roundels), Weave (brocade), and Plain.
struct OrbisCloudRhythm: View {
    enum Placement { case sessions, chat, dial, settings, river }
    let placement: Placement
    let pull: OrbisCloudPull?
    let quiet: Bool
    let viewport: ChatViewportController?
    let activity: ChatVisualActivity?
    @State private var tail: CGFloat = 0
    @State private var pauseBox = CloudPauseBox()
    @Environment(\.scenePhase) private var scenePhase
    let flowing: Bool
    @OrbisVisualActive private var active
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.displayScale) private var displayScale
    @Environment(\.orbisCloudStyle) private var cloudStyle

    init(_ placement: Placement, pull: OrbisCloudPull? = nil, quiet: Bool = false, viewport: ChatViewportController? = nil, activity: ChatVisualActivity? = nil, flowing: Bool = true) {
        self.flowing = flowing
        self.placement = placement; self.pull = pull; self.quiet = quiet; self.viewport = viewport; self.activity = activity
    }

    var body: some View {
        let shouldShow = placement == .river ? cloudStyle.showsForeground : cloudStyle.showsGround
        if shouldShow {
            let still = reduced || !cloudStyle.animated || !active || scenePhase != .active || !flowing || contrast == .increased
            let scrolling = pull?.scrolling == true
            let dark = scheme == .dark
            let painter = CloudPainter(palette: cloudStyle.ink, finish: cloudStyle.finish, dark: dark)
            let dim = !still && (quiet || scrolling || viewport?.following == false || activity?.approval == true)
            GeometryReader { proxy in
                rhythmTimeline(size: proxy.size, painter: painter, dark: dark, still: still, scrolling: scrolling)
            }.clipped().allowsHitTesting(false).accessibilityHidden(true)
            .modifier(CloudGlazeHandoff(scheme: scheme, still: still))
            .opacity(dim ? Double(CloudFeedback.quietPercent) / 100 : 1)
            .animation(still ? nil : .easeOut(duration: Double(CloudFeedback.handoffMs) / 1000), value: dim)
            .onChange(of: scrolling) { _, isScrolling in
                if isScrolling { pauseBox.clock.markPaused() }
            }
            .onChange(of: still ? 0 : pull?.fraction ?? 0, initial: true) { _, next in
                withAnimation(!still && next < tail ? .easeOut(duration: Double(CloudFeedback.tailMs) / 1000) : nil) { tail = next }
            }
        }
    }

    @ViewBuilder
    private func rhythmTimeline(size: CGSize, painter: CloudPainter, dark: Bool, still: Bool, scrolling: Bool) -> some View {
        let scale: CGFloat = min(1.35, size.width / 390, size.height / 280)
        let dial = placement == .dial
        let crown: CGFloat = min(scale, size.height / (dial ? 488 : 370))
        let hem: CGFloat = min(scale * (dial ? 1 : 1.2), size.height / (dial ? 420 : 340))
        let tug: CGFloat = still ? 0 : pull?.fraction ?? 0
        let anchor: CGFloat = placement == .sessions ? 50 + 12 * crown + CloudArtwork.pullCrown * tug : (dial ? 83 : 93) * crown
        let crownY: CGFloat = anchor - 120 * crown
        let dialInset: CGFloat = min(CloudArtwork.dialHemInset * hem, max(78 * hem, size.height / 2 - 96))
        let bottom: CGFloat = dial ? dialInset : CloudArtwork.hemInset * hem - CloudArtwork.pullHem * (still ? 0 : tail)
        let topFade: CGFloat = dial ? size.height * CloudArtwork.dialFadeTop : CloudArtwork.edgeTop
        let bottomFade: CGFloat = dial ? size.height * CloudArtwork.dialFadeBottom : CloudArtwork.edgeBottom
        let depth: CGFloat = CGFloat((dark ? 0.9 : 1.0) * (placement == .settings ? 0.72 : 1.0) * cloudStyle.depthScale * cloudStyle.glazeMultiplier)
        TimelineView(.animation(minimumInterval: 1.0 / 24, paused: still || scrolling)) { tick in
            let adjusted = still ? 0 : pauseBox.clock.sample(now: tick.date.timeIntervalSinceReferenceDate, paused: scrolling, speed: cloudStyle.speed)
            let t = CGFloat(adjusted)
            if placement == .river {
                riverLayer(size: size, painter: painter, time: t, moving: !still)
            } else {
                groundLayer(
                    size: size, painter: painter, dark: dark, time: t, moving: !still,
                    scale: scale, crown: crown, hem: hem, crownY: crownY, bottom: bottom,
                    tug: tug, topFade: topFade, bottomFade: bottomFade, depth: depth
                )
            }
        }
    }

    private func riverLayer(size: CGSize, painter: CloudPainter, time: CGFloat, moving: Bool) -> some View {
        let space = max(size.height * 0.52, size.height - CloudArtwork.riverTextBand)
        let gain = cloudStyle.foregroundOpacity / 0.62
        return Canvas(rendersAsynchronously: true) { context, bounds in
            context.scaleBy(x: bounds.width / 326, y: bounds.height / 95)
            context.opacity *= gain
            painter.river(in: context, time: time, moving: moving)
        }
        .frame(height: min(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax))
        .frame(maxHeight: .infinity, alignment: .bottom)
        .offset(y: min(10, size.height * 0.09))
    }

    @ViewBuilder
    private func groundLayer(
        size: CGSize,
        painter: CloudPainter,
        dark: Bool,
        time: CGFloat,
        moving: Bool,
        scale: CGFloat,
        crown: CGFloat,
        hem: CGFloat,
        crownY: CGFloat,
        bottom: CGFloat,
        tug: CGFloat,
        topFade: CGFloat,
        bottomFade: CGFloat,
        depth: CGFloat
    ) -> some View {
        switch cloudStyle.pattern {
        case .breeze:
            let crownOpacity = min(1.0, Double(depth * CloudArtwork.crownAlpha))
            let hemOpacity = min(1.0, Double(depth * CloudArtwork.hemAlpha))
            ZStack(alignment: .topLeading) {
                Canvas(rendersAsynchronously: true) { context, bounds in
                    var ink = context
                    ink.scaleBy(x: crown, y: crown)
                    ink.translateBy(x: 0, y: -54)
                    ink.opacity = crownOpacity
                    painter.crown(in: ink, time: time, moving: moving)
                    painter.fade(in: context, width: bounds.width, from: -crownY, to: topFade - crownY)
                }
                .frame(width: 390 * crown, height: 292 * crown)
                .offset(x: size.width - 390 * crown, y: crownY)
                Canvas(rendersAsynchronously: true) { context, bounds in
                    var ink = context
                    ink.scaleBy(x: scale, y: hem)
                    ink.opacity = hemOpacity
                    painter.hem(in: ink, time: time, moving: moving)
                    painter.fade(in: context, width: bounds.width, from: bottom, to: bottom - bottomFade)
                }
                .frame(width: min(size.width, 450 * scale), height: 160 * hem)
                .offset(y: size.height - bottom)
            }.frame(width: size.width, height: size.height, alignment: .topLeading)
        case .seal:
            let ornaments = CloudOrnamentPrints.shared(scale: displayScale, dark: dark, palette: cloudStyle.ink, finish: cloudStyle.finish)
            let sealDepth = min(CGFloat(1), depth * CloudArtwork.hemAlpha)
            let topOffset: CGFloat = placement == .sessions ? 50 + CloudArtwork.pullCrown * tug : CloudArtwork.pullCrown * tug
            let bottomLift: CGFloat = CloudArtwork.pullHem * (moving ? tail : 0)
            Canvas(rendersAsynchronously: true) { context, canvasSize in
                painter.sealGround(
                    in: context,
                    bounds: CGRect(origin: .zero, size: canvasSize),
                    ornaments: ornaments,
                    time: time,
                    depth: sealDepth,
                    scale: scale,
                    topOffset: topOffset,
                    bottomLift: bottomLift,
                    topFade: topFade,
                    bottomFade: bottomFade,
                    moving: moving
                )
            }
        case .weave:
            let ornaments = CloudOrnamentPrints.shared(scale: displayScale, dark: dark, palette: cloudStyle.ink, finish: cloudStyle.finish)
            let weaveDepth = min(CGFloat(1), depth * CloudArtwork.hemAlpha)
            Canvas(rendersAsynchronously: true) { context, canvasSize in
                painter.weaveGround(
                    in: context,
                    bounds: CGRect(origin: .zero, size: canvasSize),
                    ornaments: ornaments,
                    time: time,
                    depth: weaveDepth,
                    topFade: topFade,
                    bottomFade: bottomFade,
                    moving: moving
                )
            }
        case .plain:
            EmptyView()
        }
    }
}

// Re-tint only the painted layer. Navigation and content geometry keep their own transactions.
private struct CloudGlazeHandoff: ViewModifier {
    let scheme: ColorScheme
    let still: Bool

    func body(content: Content) -> some View {
        content.keyframeAnimator(initialValue: Double(1), trigger: scheme) { view, strength in
                view.opacity(still ? 1 : strength)
            } keyframes: { _ in
                MoveKeyframe(0.72)
                CubicKeyframe(1.0, duration: Double(CloudFeedback.inkMs) / 1000)
            }
    }
}

struct OrbisCloudFinial: View {
    let pull: OrbisCloudPull
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.orbisCloudStyle) private var cloudStyle

    var body: some View {
        if cloudStyle.showsForeground {
            let amount = reduced || !cloudStyle.animated || contrast == .increased ? 0 : min(1.3, max(0, pull.fraction))
            let clamped = min(1, amount)
            let dark = scheme == .dark
            let baseOpacity = cloudStyle.foregroundOpacity * (cloudStyle.finish == .relief ? 0.72 : 1.0)
            Canvas { context, size in
                guard size.width > 36 else { return }
                let s = min(size.width / 176, size.height / 72)
                context.translateBy(x: 0, y: (size.height - 72 * s) / 2)
                context.scaleBy(x: s, y: s)
                context.opacity = baseOpacity
                let painter = CloudPainter(palette: cloudStyle.ink, finish: cloudStyle.finish, dark: dark)
                // Keep the golden sun circular while floating up, with a soft threshold halo ring.
                if let sun = CloudArtwork.finial.first {
                    var sunCtx = context
                    sunCtx.translateBy(x: 127, y: 27 - 5 * clamped)
                    let sunScale = 1 + 0.06 * clamped
                    sunCtx.scaleBy(x: sunScale, y: sunScale)
                    sunCtx.translateBy(x: -127, y: -27)
                    if amount > 0.7 && cloudStyle.finish != .relief {
                        let haloAlpha = cloudEase(Double((amount - 0.7) / 0.3)) * 0.55
                        let halo = Path(ellipseIn: CGRect(x: 106, y: 6, width: 42, height: 42))
                        var haloCtx = sunCtx
                        haloCtx.opacity *= haloAlpha
                        let foil = CloudCards.color(.foil, palette: cloudStyle.ink, dark: dark)
                        haloCtx.stroke(halo, with: .color(foil), lineWidth: 1.4)
                    }
                    if cloudStyle.finish == .paint {
                        painter.paint([sun], in: sunCtx)
                    } else {
                        let ring = Path(ellipseIn: CGRect(x: 111, y: 11, width: 32, height: 32))
                        let strokeDye: CloudDye = cloudStyle.finish == .relief ? .sub : .gilt
                        sunCtx.stroke(ring, with: .color(CloudCards.color(strokeDye, palette: cloudStyle.ink, dark: dark)), lineWidth: 1.7)
                    }
                }
                // Only the cloud plume and gold ribbon stretch during pull-to-refresh.
                var plumeCtx = context
                plumeCtx.translateBy(x: 4 * amount, y: 58 + 2 * amount)
                plumeCtx.scaleBy(x: 1 + 0.10 * amount, y: 1 + 0.14 * amount)
                plumeCtx.translateBy(x: 0, y: -58)
                painter.paint(Array(CloudArtwork.finial.dropFirst()), in: plumeCtx)
            }
            .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

// Compound paths are immutable. All visible cards reuse the same contours, including
// the two impressions of the raised line, without parsing artwork during a scroll.
struct CloudCardLine {
    let width, alpha: CGFloat
    let path: Path

    init(_ width: CGFloat, _ contours: [CGFloat]..., alpha: CGFloat = 1) {
        self.width = width
        self.alpha = alpha
        path = Path { path in
            for points in contours {
                func point(_ i: Int) -> CGPoint { CGPoint(x: points[i], y: points[i + 1]) }
                path.move(to: point(0))
                for i in stride(from: 2, to: points.count, by: 6) {
                    path.addCurve(to: point(i + 4), control1: point(i), control2: point(i + 2))
                }
            }
        }
    }
}

/// Tile once in motif coordinates. A moving plume carries the grain with it.
struct CloudWeave {
    let path: Path
    let tile: CloudCardLine

    init(_ dx: CGFloat, _ dy: CGFloat, _ angle: CGFloat, _ left: Int, _ right: Int,
         _ top: Int, _ bottom: Int, _ tile: CloudCardLine) {
        self.tile = tile
        var row = Path(), cloth = Path()
        for i in left...right { row.addPath(tile.path, transform: .init(translationX: CGFloat(i) * dx, y: 0)) }
        for j in top...bottom { cloth.addPath(row, transform: .init(translationX: 0, y: CGFloat(j) * dy)) }
        path = cloth.applying(.init(rotationAngle: angle * .pi / 180))
    }
}

struct CloudCardLayer {
    enum Effect { case still, drift, sway, trace, shine, emboss }
    let lines: [CloudCardLine]
    let fill: CloudDye?
    let edge: CloudDye
    let alpha, x, y, sx, sy, angle: CGFloat
    let effect: Effect
    let weave: CloudWeave?
}

private let cloudCardArt = CGSize(width: 188, height: 134)
private let cloudThreadTravel: CGFloat = 11

/// Pre-rasterized card stamps shared across every list and approval card per theme, palette, finish, and scale.
private final class CloudCardPrints {
    struct Stamp {
        let effect: CloudCardLayer.Effect
        let shineIndex: Int
        let image: Image
        let rect: CGRect
    }

    private struct CacheKey: Hashable {
        let scale: Int
        let dark: Bool
        let palette: CloudPalette
        let finish: CloudFinish
    }

    private static let lock = NSLock()
    private static var cache: [CacheKey: CloudCardPrints] = [:]

    static func shared(scale: CGFloat, dark: Bool, palette: CloudPalette = .gold, finish: CloudFinish = .paint) -> CloudCardPrints {
        let quantized = max(1, min(4, Int(scale.rounded())))
        let key = CacheKey(scale: quantized, dark: dark, palette: palette, finish: finish)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        lock.unlock()
        let built = CloudCardPrints(scale: CGFloat(quantized), dark: dark, palette: palette, finish: finish)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        if cache.count >= 12 { cache.removeAll(keepingCapacity: true) }
        cache[key] = built
        lock.unlock()
        return built
    }

    let palette: CloudPalette
    let finish: CloudFinish
    let idle: [Stamp]
    let carved: [Stamp]
    let waiting: [Stamp]
    let running: [Stamp]
    let traceLayer: CloudCardLayer?

    private init(scale: CGFloat, dark: Bool, palette: CloudPalette, finish: CloudFinish) {
        self.palette = palette
        self.finish = finish
        let runningSource: [CloudCardLayer]
        let waitingSource: [CloudCardLayer]
        let idleSource: [CloudCardLayer]
        let carvedSource: [CloudCardLayer]
        switch finish {
        case .paint:
            runningSource = CloudCards.running
            waitingSource = CloudCards.waiting
            idleSource = CloudCards.idle
            carvedSource = CloudCards.carved
        case .line:
            runningSource = CloudCards.lineRunning
            waitingSource = CloudCards.lineWaiting
            idleSource = CloudCards.lineIdle
            carvedSource = CloudCards.carved
        case .relief:
            runningSource = CloudCards.reliefRunning
            waitingSource = CloudCards.reliefWaiting
            idleSource = CloudCards.reliefIdle
            carvedSource = CloudCards.reliefCarved
        }
        self.traceLayer = runningSource.first { $0.effect == .trace }
        self.idle = Self.bake(idleSource, scale: scale, dark: dark, palette: palette).map { [$0] } ?? []
        self.carved = Self.bake(carvedSource, scale: scale, dark: dark, palette: palette).map { [$0] } ?? []
        self.waiting = Self.bake(waitingSource, scale: scale, dark: dark, palette: palette).map { [$0] } ?? []
        var shineOrder = 0
        self.running = Self.batchRunning(runningSource).compactMap { batch in
            let isShine = batch.first?.effect == .shine
            let idx = isShine ? shineOrder : 0
            if isShine { shineOrder += 1 }
            return Self.bake(batch, scale: scale, dark: dark, palette: palette, shineIndex: idx)
        }
    }

    private static func batchRunning(_ layers: [CloudCardLayer]) -> [[CloudCardLayer]] {
        var batches: [[CloudCardLayer]] = []
        var pendingStill: [CloudCardLayer] = []
        func flushStill() {
            if !pendingStill.isEmpty {
                batches.append(pendingStill)
                pendingStill.removeAll(keepingCapacity: true)
            }
        }
        for layer in layers {
            if layer.effect == .trace { continue }
            if layer.effect == .still || layer.effect == .emboss {
                pendingStill.append(layer)
            } else {
                flushStill()
                batches.append([layer])
            }
        }
        flushStill()
        return batches
    }

    private static func tightBounds(_ layer: CloudCardLayer) -> CGRect? {
        guard layer.effect == .shine, layer.weave == nil,
              layer.x == 0, layer.y == 0, layer.angle == 0, layer.sx == 1, layer.sy == 1 else { return nil }
        var union = CGRect.null
        for line in layer.lines {
            union = union.union(line.path.boundingRect)
        }
        guard !union.isNull, union.width > 0, union.height > 0 else { return nil }
        let expanded = union.insetBy(dx: -2, dy: -2).intersection(CGRect(origin: .zero, size: cloudCardArt))
        return expanded.width > 0 && expanded.height > 0 ? expanded : nil
    }

    private static func cgColor(_ dye: CloudDye, palette: CloudPalette, dark: Bool, alpha: CGFloat = 1) -> CGColor {
        let base = CloudCards.color(dye, palette: palette, dark: dark)
        return UIColor(alpha == 1 ? base : base.opacity(alpha)).cgColor
    }

    private static func bake(_ layers: [CloudCardLayer], scale: CGFloat, dark: Bool, palette: CloudPalette, shineIndex: Int = 0) -> Stamp? {
        guard let first = layers.first else { return nil }
        let effect = first.effect
        let artRect: CGRect
        if layers.count == 1, let tight = tightBounds(first) {
            artRect = tight
        } else {
            let inset: CGFloat = (effect == .drift || effect == .sway) ? cloudThreadTravel : 0
            artRect = CGRect(x: -inset, y: -inset, width: cloudCardArt.width + 2 * inset, height: cloudCardArt.height + 2 * inset)
        }
        let pxW = max(1, Int(ceil(artRect.width * scale)))
        let pxH = max(1, Int(ceil(artRect.height * scale)))
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: pxW,
            height: pxH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: scale, y: -scale)
        ctx.translateBy(x: -artRect.minX, y: -artRect.minY)

        let shadeStops = CloudArtwork.day[CloudInk.shade.rawValue].stops
        let shadeColors = shadeStops.map { UIColor($0.color).cgColor } as CFArray
        let shadeLocations = shadeStops.map { $0.location }
        let shadeGradient = CGGradient(colorsSpace: colorSpace, colors: shadeColors, locations: shadeLocations)

        for layer in layers {
            ctx.saveGState()
            ctx.setAlpha(layer.alpha)
            ctx.translateBy(x: layer.x, y: layer.y)
            ctx.rotate(by: layer.angle * .pi / 180)
            ctx.scaleBy(x: layer.sx, y: layer.sy)

            let silhouette = layer.lines[0].path.cgPath
            if let fill = layer.fill {
                ctx.addPath(silhouette)
                ctx.setFillColor(cgColor(fill, palette: palette, dark: dark))
                ctx.fillPath()
            }
            if let weave = layer.weave {
                let bounds = silhouette.boundingBoxOfPath
                if let shadeGradient {
                    ctx.saveGState()
                    ctx.addPath(silhouette)
                    ctx.clip()
                    ctx.drawLinearGradient(
                        shadeGradient,
                        start: bounds.origin,
                        end: CGPoint(x: bounds.minX + 0.2 * bounds.width, y: bounds.maxY),
                        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
                    )
                    ctx.restoreGState()
                }
                ctx.saveGState()
                ctx.addPath(silhouette)
                ctx.clip()
                ctx.setAlpha(layer.alpha * weave.tile.alpha)
                ctx.addPath(weave.path.cgPath)
                ctx.setStrokeColor(cgColor(layer.edge, palette: palette, dark: dark))
                ctx.setLineWidth(weave.tile.width)
                ctx.setLineCap(.round)
                ctx.setLineJoin(.round)
                ctx.strokePath()
                ctx.restoreGState()
            }
            for line in layer.lines {
                let cgPath = line.path.cgPath
                if line.width == 0 {
                    ctx.addPath(cgPath)
                    ctx.setFillColor(cgColor(layer.edge, palette: palette, dark: dark, alpha: line.alpha))
                    ctx.fillPath()
                } else {
                    let width = line.width + (layer.effect == .emboss ? 1.2 : 0)
                    ctx.addPath(cgPath)
                    ctx.setStrokeColor(cgColor(layer.edge, palette: palette, dark: dark))
                    ctx.setLineWidth(width)
                    ctx.setLineCap(.round)
                    ctx.setLineJoin(.round)
                    ctx.strokePath()
                }
            }
            ctx.restoreGState()
        }
        guard let cgImage = ctx.makeImage() else { return nil }
        return Stamp(effect: effect, shineIndex: shineIndex, image: Image(decorative: cgImage, scale: scale), rect: artRect)
    }

    func draw(_ stamp: Stamp, in layer: GraphicsContext, time: Double, opacity: Double = 1, moving: Bool = true) {
        func wave(_ duration: Double, lead: Double = 0) -> Double { (1 - cos(.pi * (time + lead) / duration)) / 2 }
        var c = layer
        if stamp.effect == .shine {
            let period: Double
            let lead: Double
            switch stamp.shineIndex % 3 {
            case 1: period = CloudCards.shineB; lead = CloudCards.shineLeadB
            case 2: period = CloudCards.shineC; lead = CloudCards.shineLeadC
            default: period = CloudCards.shine; lead = CloudCards.shineLead
            }
            let glint = moving ? 0.34 + 0.64 * (1 - cos(2 * .pi * (time + lead) / period)) / 2 : 0.72
            c.opacity *= opacity * glint
        } else {
            c.opacity *= opacity
        }
        switch stamp.effect {
        case .drift:
            let phase = wave(CloudCards.drift)
            c.translateBy(x: 4 - cloudThreadTravel * phase, y: -2 + 4 * phase)
        case .sway:
            let phase = wave(CloudCards.sway, lead: CloudCards.swayLead)
            c.translateBy(x: -6 + cloudThreadTravel * phase, y: 1 - 5 * phase)
            c.translateBy(x: 135, y: 93)
            c.rotate(by: .degrees(-0.7 + 1.8 * phase))
            c.translateBy(x: -135, y: -93)
        default: break
        }
        c.draw(stamp.image, in: stamp.rect)
    }

    func drawTraceBase(in layer: GraphicsContext, dark: Bool) {
        guard let traceLayer, let line = traceLayer.lines.first else { return }
        let color = CloudCards.color(traceLayer.edge, palette: palette, dark: dark)
        let width = finish == .line ? 1.6 : line.width
        layer.stroke(line.path, with: .color(color), style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
    }

    func drawTraceGlint(in layer: GraphicsContext, dark: Bool, time: Double, gain: Double) {
        guard finish != .relief, let traceLayer, let line = traceLayer.lines.first else { return }
        let raw = (time / CloudCards.trace).truncatingRemainder(dividingBy: 1)
        let u = raw < 0 ? raw + 1 : raw
        let fade = PorcelainMotion.traceFade(u) * gain
        guard fade > 0.002 else { return }
        let head = PorcelainMotion.traceHead(u)
        let b = line.path.boundingRect
        let ramps = CloudArtwork.ramps(palette: palette, finish: finish, dark: dark)
        let bodyShading = GraphicsContext.Shading.linearGradient(
            ramps[CloudInk.tracer.rawValue],
            startPoint: CGPoint(x: b.minX, y: b.minY + 0.3 * b.height),
            endPoint: CGPoint(x: b.maxX, y: b.minY + 0.7 * b.height)
        )
        let foilColor = CloudCards.color(.foil, palette: palette, dark: dark)
        let glintColor = CloudCards.color(.glint, palette: palette, dark: dark)

        func strokeTail(length: Double, width: CGFloat, alpha: Double, shading: GraphicsContext.Shading) {
            let from = max(0, min(1, head - length))
            let to = max(0, min(1, head))
            guard to - from > 0.001 else { return }
            var c = layer
            c.opacity *= fade * alpha
            c.stroke(line.path.trimmedPath(from: from, to: to), with: shading, style: StrokeStyle(lineWidth: width, lineCap: .round))
        }

        // Three-stroke tapered gold tracer: soft wider wake, main gold body, bright leading tip.
        strokeTail(length: 0.22, width: 4.0, alpha: 0.26, shading: .color(foilColor))
        strokeTail(length: 0.11, width: 2.15, alpha: 0.92, shading: bodyShading)
        strokeTail(length: 0.032, width: 2.75, alpha: 1.0, shading: .color(glintColor))
    }

    func drawTraceFinish(in layer: GraphicsContext, dark: Bool, progress: Double, nib: Double) {
        guard finish != .relief, let traceLayer, let line = traceLayer.lines.first else { return }
        let from = PorcelainMotion.nib(nib, progress: progress)
        var c = layer
        c.opacity *= 1 - cloudEase((progress - 0.72) / 0.22)
        let inkColor = CloudCards.color(traceLayer.edge, palette: palette, dark: dark)
        let rimColor = CloudCards.color(.rim, palette: palette, dark: dark)
        c.stroke(line.path.trimmedPath(from: from, to: 1), with: .color(inkColor), lineWidth: 1.1)
        c.stroke(
            line.path.trimmedPath(from: from, to: min(1, from + 0.085)),
            with: .color(rimColor),
            style: StrokeStyle(lineWidth: 2.1, lineCap: .round)
        )
    }
}

/// Printed on the card, below text and selection controls, inside its existing swipe transform.
struct OrbisCardEngraving: View {
    enum Kind {
        case running, waiting, idle, carved, approval

        init(_ card: HomeRuntimeCard) {
            let status = card.runtime.presentationStatus
            if card.hasPendingInteraction || ["waiting", "waiting_interaction", "waiting_local_interaction"].contains(status) {
                self = .waiting
            } else if ["running", "compacting", "starting", "background"].contains(status) {
                self = .running
            } else {
                // Never alternate by list position: reordering must not repaint an existing session.
                let id = card.runtime.sessionId ?? card.id
                self = (id.utf8.last ?? 0).isMultiple(of: 2) ? .idle : .carved
            }
        }
    }

    let kind: Kind
    var selectionInset: CGFloat? = nil
    var settling = false
    var session = ""
    var pull: OrbisCloudPull? = nil
    @State private var pauseBox = CloudPauseBox()
    @Environment(\.isEnabled) private var enabled
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.displayScale) private var displayScale
    @Environment(\.orbisCloudStyle) private var cloudStyle
    @OrbisVisualActive private var active

    var body: some View {
        if cloudStyle.showsCorners {
            let lag = PorcelainMotion.lag(session) * Double(CloudFeedback.cardLagMs) / 1000
            let scrolling = pull?.scrolling == true
            let quiet = selectionInset != nil || scrolling
            let gain = quiet ? Double(CloudFeedback.quietPercent) / 100 : 1
            let canAnimate = active && !reduced && cloudStyle.animated && cloudStyle.finish != .relief
            let cardOpacity = cloudStyle.foregroundOpacity * (kind == .approval ? 0.29 : 1) * (cloudStyle.finish == .relief ? 0.78 : 1)
            GeometryReader { proxy in
                let size = proxy.size
                let fraction = kind == .waiting ? 0.37 : size.width < 320 ? 0.38 : 0.41
                let w = min(size.width * fraction, size.height * 1.9, 224)
                let h = min(size.height, kind == .approval ? 124 : w)
                if w > 0, h > 0, contrast != .increased {
                    CloudBeat(signal: finishSignal, duration: CloudFeedback.finishMs, minimumInterval: 1.0 / 30) { progress, edge, tickDate in
                        if kind == .running, canAnimate {
                            TimelineView(.animation(minimumInterval: 1.0 / 24, paused: scrolling)) { tick in
                                let adjusted = pauseBox.clock.sample(now: tick.date.timeIntervalSinceReferenceDate, paused: scrolling, speed: cloudStyle.speed)
                                artwork(cardHeight: size.height, time: phase(adjusted, lag: lag), moving: true, gain: gain)
                            }
                        } else if progress < 1, finishSignal == true, cloudStyle.animated, cloudStyle.finish != .relief {
                            let start = edge ?? tickDate
                            let startPhase = phase(pauseBox.clock.sample(now: start.timeIntervalSinceReferenceDate, paused: true, speed: cloudStyle.speed), lag: lag)
                            let rawU = (startPhase / CloudCards.trace).truncatingRemainder(dividingBy: 1)
                            let nib = min(0.98, max(0, PorcelainMotion.traceHead(rawU < 0 ? rawU + 1 : rawU)))
                            let nowPhase = phase(pauseBox.clock.sample(now: tickDate.timeIntervalSinceReferenceDate, paused: false, speed: cloudStyle.speed), lag: lag)
                            artwork(cardHeight: size.height, time: nowPhase, moving: true, finish: progress, nib: nib)
                        } else {
                            artwork(cardHeight: size.height, time: 0, moving: false)
                        }
                    }
                    .frame(width: w, height: h)
                    .opacity(cardOpacity)
                    .offset(x: size.width - w, y: size.height - h)
                }
            }
            .onChange(of: scrolling) { _, isScrolling in
                if isScrolling { pauseBox.clock.markPaused() }
            }
            .clipShape(RoundedRectangle(cornerRadius: OrbisRadius.card, style: .continuous))
            .allowsHitTesting(false).accessibilityHidden(true)
        }
    }

    private var finishSignal: Bool? {
        guard enabled, selectionInset == nil, cloudStyle.animated, cloudStyle.finish != .relief else { return nil }
        if kind == .running { return false }
        return settling && (kind == .idle || kind == .carved) ? true : nil
    }

    // YUN-08. Dry the running impression towards the curl, within the same text/selection mask.
    private func phase(_ seconds: TimeInterval, lag: Double) -> Double {
        let raw = (seconds - lag).truncatingRemainder(dividingBy: CloudCards.cycle)
        return raw < 0 ? raw + CloudCards.cycle : raw
    }

    private func stamps(from prints: CloudCardPrints) -> [CloudCardPrints.Stamp] {
        switch kind {
        case .running: return prints.running
        case .waiting, .approval: return prints.waiting
        case .idle: return prints.idle
        case .carved: return prints.carved
        }
    }

    private func artwork(cardHeight: CGFloat, time: Double, moving: Bool, finish: Double = 1, nib: Double = 0, gain: Double = 1) -> some View {
        let dark = scheme == .dark
        let prints = CloudCardPrints.shared(scale: displayScale, dark: dark, palette: cloudStyle.ink, finish: cloudStyle.finish)
        let layers = stamps(from: prints)
        let running = kind == .running
        let wait = kind == .waiting
        let inset = selectionInset
        return Canvas(rendersAsynchronously: true) { context, size in
            var scaled = context
            scaled.scaleBy(x: size.width / cloudCardArt.width, y: size.height / cloudCardArt.height)
            if finish < 1 {
                let restingOpacity = cloudEase(finish / 0.65)
                for stamp in layers { prints.draw(stamp, in: scaled, time: 0, opacity: restingOpacity, moving: false) }
                scaled.drawLayer { wash in
                    for stamp in prints.running { prints.draw(stamp, in: wash, time: time, moving: moving) }
                    let x = -78 + 310 * finish
                    wash.blendMode = .destinationIn
                    wash.fill(Path(CGRect(origin: .zero, size: cloudCardArt)),
                              with: .linearGradient(Gradient(colors: [.clear, .black]),
                                  startPoint: CGPoint(x: x - 28, y: 99), endPoint: CGPoint(x: x + 37, y: 74)))
                }
                prints.drawTraceFinish(in: scaled, dark: dark, progress: finish, nib: nib)
            } else {
                var baseDrawn = false
                for stamp in layers {
                    if running, !baseDrawn, stamp.effect == .shine {
                        prints.drawTraceBase(in: scaled, dark: dark)
                        baseDrawn = true
                    }
                    prints.draw(stamp, in: scaled, time: time, moving: moving)
                }
                if running {
                    if !baseDrawn { prints.drawTraceBase(in: scaled, dark: dark) }
                    if moving { prints.drawTraceGlint(in: scaled, dark: dark, time: time, gain: gain) }
                }
            }
            let angle = CGFloat.pi * (wait ? 30 : 20) / 180
            let radius = (size.width * cos(angle) + size.height * sin(angle)) / 2
            let dx = cos(angle) * radius, dy = sin(angle) * radius
            let center = CGPoint(x: size.width / 2, y: size.height / 2)
            var fadeCtx = context
            fadeCtx.blendMode = .destinationIn
            fadeCtx.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .linearGradient(
                    Gradient(stops: [
                        .init(color: .clear, location: wait ? 0.19 : 0.06),
                        .init(color: .black.opacity(wait ? 0.4 : 0.533), location: wait ? 0.44 : 0.37),
                        .init(color: .black, location: wait ? 0.75 : 0.65)
                    ]),
                    startPoint: CGPoint(x: center.x - dx, y: center.y - dy),
                    endPoint: CGPoint(x: center.x + dx, y: center.y + dy)
                )
            )
            if let inset {
                let marker = CGPoint(x: size.width - (inset + 12), y: size.height - (cardHeight - inset - 12))
                var clearCtx = context
                clearCtx.blendMode = .destinationOut
                clearCtx.fill(
                    Path(ellipseIn: CGRect(x: marker.x - 23, y: marker.y - 23, width: 46, height: 46)),
                    with: .radialGradient(
                        Gradient(stops: [.init(color: .black, location: 14.0 / 23.0), .init(color: .clear, location: 1)]),
                        center: marker,
                        startRadius: 0,
                        endRadius: 23
                    )
                )
            }
        }
    }
}

/// The hub's real axis is off screen. Keep its engraving cropped, and repeat the same three
/// branches in the visible upper annulus, clear of the pin, the Agent seats and the scale.
struct OrbisDialBrocade: View {
    let g: ProviderDialGeometry.Layout
    var profilePosition: Double = 0
    var agentPosition: Double = 0
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.orbisCloudStyle) private var cloudStyle

    var body: some View {
        if cloudStyle.showsForeground {
            let allowTurn = !reduced && cloudStyle.animated
            let ringRot = allowTurn ? -12.0 - profilePosition * g.profileStep * 0.55 : -12.0
            let holeRot = allowTurn ? -12.0 + agentPosition * g.agentStep * 0.45 : -12.0
            let alpha = min(0.55, 0.31 * (cloudStyle.foregroundOpacity / 0.62) * (cloudStyle.finish == .relief ? 0.75 : 1.0))
            Canvas { context, _ in
                let painter = CloudPainter(palette: cloudStyle.ink, finish: cloudStyle.finish, dark: scheme == .dark)
                let band = g.radius - g.hubRadius - 30
                let r = g.hubRadius + band / 2 + 10
                let d = min(78, band - 12, g.centerY * 0.5)
                if d > 28 {
                    let dy = min(r * 0.57, g.centerY - d / 2 - 4)
                    painter.brocade(in: context, x: g.centerX + sqrt(r * r - dy * dy), y: g.centerY - dy, diameter: d, rotation: ringRot, opacity: alpha)
                }
                let hole = g.holeRadius
                context.clip(to: Path(ellipseIn: CGRect(x: g.centerX - hole, y: g.centerY - hole, width: hole * 2, height: hole * 2)))
                painter.brocade(in: context, x: g.centerX + 0.62 * hole - 4, y: g.centerY, diameter: hole * 1.24, rotation: holeRot, opacity: alpha)
            }.allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

/// Settings panel for all cloud style options (palette, finish, pattern, toggles, sliders, reset).
struct OrbisCloudStylePanel: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var systemReduced
    @Environment(\.orbisCloudStyle) private var style

    private var palette: OrbisPalette {
        OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
    }

    var body: some View {
        let dark = scheme == .dark
        VStack(spacing: 16) {
            // Color palette swatches + reset
            VStack(spacing: 12) {
                HStack {
                    ForEach(CloudPalette.allCases, id: \.self) { choice in
                        inkSwatch(choice, dark: dark)
                    }
                    Spacer(minLength: 4)
                    OrbisMotionButton {
                        OrbisDisplaySettings.shared.resetCloudStyle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.counterclockwise")
                                .font(.system(size: 13, weight: .semibold))
                            Text(L10n.tr("重置"))
                                .font(.orbisLabel(.semibold))
                                .lineLimit(1)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                        .foregroundStyle(style == .defaults ? palette.faint : palette.accent)
                        .frame(minHeight: 36)
                        .padding(.horizontal, 8)
                    }
                    .buttonStyle(.plain)
                    .disabled(style == .defaults)
                    .accessibilityIdentifier("cloud-style-reset")
                }
            }

            // Finish segmented control: 釉彩 / 描线 / 浅刻
            HStack(spacing: 4) {
                ForEach(CloudFinish.allCases, id: \.self) { choice in
                    let selected = style.finish == choice
                    OrbisMotionButton {
                        OrbisDisplaySettings.shared.updateCloudStyle { $0.selectingFinish(choice) }
                    } label: {
                        Text(finishLabel(choice))
                            .font(.orbisLabel(selected ? .semibold : .regular))
                            .foregroundStyle(selected ? palette.accent : palette.secondary)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 38)
                            .background {
                                if selected {
                                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                                        .fill(palette.top)
                                        .shadow(color: palette.shadow.opacity(palette.shadeOpacity * 0.45), radius: 3, x: 1, y: 1.5)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("cloud-finish-\(choice.rawValue)")
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(4)
            .neuSurface(inset: true, radius: 15, intensity: 0.45, concentric: false, press: false)

            // Background pattern 4-tile visual grid: 流岚 / 团云 / 暗锦 / 素底
            VStack(alignment: .leading, spacing: 8) {
                Text(L10n.tr("背景云纹"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.secondary)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4), spacing: 8) {
                    ForEach(CloudPattern.allCases, id: \.self) { choice in
                        patternTile(choice, dark: dark)
                    }
                }
            }

            // Sliders: 前景 / 底纹 / 流速
            VStack(spacing: 12) {
                cloudSliderRow(
                    title: L10n.tr("前景"),
                    valueText: "\(style.density)%",
                    value: Binding(
                        get: { Double(style.density) },
                        set: { val in OrbisDisplaySettings.shared.updateCloudStyle { $0.settingDensity(Int(val.rounded())) } }
                    ),
                    range: 0...100,
                    step: 1,
                    disabled: false,
                    identifier: "cloud-density-slider"
                )
                cloudSliderRow(
                    title: L10n.tr("底纹"),
                    valueText: style.pattern == .plain ? "—" : "\(style.depth)%",
                    value: Binding(
                        get: { Double(style.depth) },
                        set: { val in OrbisDisplaySettings.shared.updateCloudStyle { $0.settingDepth(Int(val.rounded())) } }
                    ),
                    range: 0...100,
                    step: 1,
                    disabled: style.pattern == .plain,
                    identifier: "cloud-depth-slider"
                )
                cloudSliderRow(
                    title: L10n.tr("流速"),
                    valueText: systemReduced ? "—" : String(format: "%.1f×", style.speed),
                    value: Binding(
                        get: { style.speed },
                        set: { val in OrbisDisplaySettings.shared.updateCloudStyle { $0.settingSpeed(val) } }
                    ),
                    range: 0.2...2.0,
                    step: 0.1,
                    disabled: systemReduced,
                    identifier: "cloud-speed-slider"
                )
            }

            // Switches: 显示云纹 / 卡片角花 / 云纹动效
            VStack(spacing: 4) {
                cloudToggleRow(
                    title: L10n.tr("显示云纹"),
                    isOn: Binding(
                        get: { style.enabled },
                        set: { next in OrbisDisplaySettings.shared.updateCloudStyle { var s = $0; s.enabled = next; return s } }
                    ),
                    disabled: false,
                    identifier: "cloud-style-enabled"
                )
                cloudToggleRow(
                    title: L10n.tr("卡片角花"),
                    isOn: Binding(
                        get: { style.corners },
                        set: { next in OrbisDisplaySettings.shared.updateCloudStyle { var s = $0; s.corners = next; return s } }
                    ),
                    disabled: !style.showsForeground,
                    identifier: "cloud-style-corners"
                )
                cloudToggleRow(
                    title: L10n.tr("云纹动效"),
                    isOn: Binding(
                        get: { !systemReduced && style.animated },
                        set: { next in OrbisDisplaySettings.shared.updateCloudStyle { var s = $0; s.animated = next; return s } }
                    ),
                    disabled: systemReduced,
                    identifier: "cloud-style-animated"
                )
            }
        }
    }

    private func inkLabel(_ choice: CloudPalette) -> String {
        switch choice {
        case .gold: return L10n.tr("黛金")
        case .china: return L10n.tr("青花")
        case .cinnabar: return L10n.tr("朱砂")
        }
    }

    private func finishLabel(_ choice: CloudFinish) -> String {
        switch choice {
        case .paint: return L10n.tr("釉彩")
        case .line: return L10n.tr("描线")
        case .relief: return L10n.tr("浅刻")
        }
    }

    private func patternLabel(_ choice: CloudPattern) -> String {
        switch choice {
        case .breeze: return L10n.tr("流岚")
        case .seal: return L10n.tr("团云")
        case .weave: return L10n.tr("暗锦")
        case .plain: return L10n.tr("素底")
        }
    }

    private func inkSwatch(_ choice: CloudPalette, dark: Bool) -> some View {
        let selected = style.ink == choice
        let azure = CloudCards.color(.azure, palette: choice, dark: dark)
        let blue = CloudCards.color(.blue, palette: choice, dark: dark)
        let pale = CloudCards.color(.pale, palette: choice, dark: dark)
        let rim = CloudCards.color(.rim, palette: choice, dark: dark)
        return OrbisMotionButton {
            OrbisDisplaySettings.shared.updateCloudStyle { $0.selectingInk(choice) }
        } label: {
            VStack(spacing: 6) {
                Canvas { c, size in
                    let sx = size.width / 100, sy = size.height / 100
                    c.scaleBy(x: sx, y: sy)
                    c.fill(Path(CGRect(x: 0, y: 0, width: 100, height: 100)), with: .color(azure))
                    var upper = Path()
                    upper.move(to: CGPoint(x: -5, y: 0))
                    upper.addLine(to: CGPoint(x: 110, y: 0))
                    upper.addLine(to: CGPoint(x: 110, y: 40))
                    upper.addCurve(to: CGPoint(x: -5, y: 65), control1: CGPoint(x: 48, y: 19), control2: CGPoint(x: 37, y: 86))
                    upper.closeSubpath()
                    c.fill(upper, with: .color(blue))
                    var lower = Path()
                    lower.move(to: CGPoint(x: -5, y: 96))
                    lower.addCurve(to: CGPoint(x: 103, y: 51), control1: CGPoint(x: 30, y: 68), control2: CGPoint(x: 70, y: 100))
                    lower.addLine(to: CGPoint(x: 103, y: 100))
                    lower.addLine(to: CGPoint(x: -5, y: 100))
                    lower.closeSubpath()
                    c.fill(lower, with: .color(pale))
                    // Mini cloud curl preview
                    var curl = c
                    curl.translateBy(x: -28, y: 10)
                    curl.scaleBy(x: 0.9, y: 0.92)
                    for stroke in CloudArtwork.finial.dropFirst(2).prefix(3) {
                        var p = Path()
                        p.move(to: CGPoint(x: stroke.points[0], y: stroke.points[1]))
                        for i in stride(from: 2, to: stroke.points.count, by: 6) {
                            p.addCurve(
                                to: CGPoint(x: stroke.points[i + 4], y: stroke.points[i + 5]),
                                control1: CGPoint(x: stroke.points[i], y: stroke.points[i + 1]),
                                control2: CGPoint(x: stroke.points[i + 2], y: stroke.points[i + 3])
                            )
                        }
                        curl.stroke(p, with: .color(rim), style: StrokeStyle(lineWidth: stroke.width * 1.15, lineCap: .round, lineJoin: .round))
                    }
                }
                .frame(width: 40, height: 40)
                .clipShape(Circle())
                .overlay {
                    Circle().strokeBorder(selected ? palette.accent : palette.outline.opacity(0.35), lineWidth: selected ? 2.2 : 0.8)
                }
                .padding(3)
                .neuSurface(inset: selected, radius: 23, intensity: 0.4, concentric: false, press: false)
                Text(inkLabel(choice))
                    .font(.orbisLabel(selected ? .semibold : .regular))
                    .foregroundStyle(selected ? palette.accent : palette.secondary)
                    .lineLimit(1)
            }
            .frame(minWidth: 56, minHeight: 68)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("cloud-ink-\(choice.rawValue)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func patternTile(_ choice: CloudPattern, dark: Bool) -> some View {
        let selected = style.pattern == choice
        let threadColor = CloudCards.color(style.finish == .relief ? .sub : .thread, palette: style.ink, dark: dark)
        let giltColor = CloudCards.color(style.finish == .relief ? .sub : .gilt, palette: style.ink, dark: dark)
        let pearlColor = CloudCards.color(.pearl, palette: style.ink, dark: dark)
        let mistColor = CloudCards.color(.mist, palette: style.ink, dark: dark)
        return OrbisMotionButton {
            OrbisDisplaySettings.shared.updateCloudStyle { $0.selectingPattern(choice) }
        } label: {
            VStack(spacing: 6) {
                Canvas { c, size in
                    switch choice {
                    case .breeze:
                        let s = min(size.width / 100, size.height / 64)
                        c.translateBy(x: (size.width - 100 * s) / 2, y: (size.height - 64 * s) / 2)
                        c.scaleBy(x: s, y: s)
                        var curl = c
                        curl.translateBy(x: -18, y: 3)
                        curl.scaleBy(x: 0.78, y: 0.78)
                        for stroke in CloudArtwork.finial.dropFirst(2).prefix(3) {
                            var p = Path()
                            p.move(to: CGPoint(x: stroke.points[0], y: stroke.points[1]))
                            for i in stride(from: 2, to: stroke.points.count, by: 6) {
                                p.addCurve(
                                    to: CGPoint(x: stroke.points[i + 4], y: stroke.points[i + 5]),
                                    control1: CGPoint(x: stroke.points[i], y: stroke.points[i + 1]),
                                    control2: CGPoint(x: stroke.points[i + 2], y: stroke.points[i + 3])
                                )
                            }
                            curl.stroke(p, with: .color(threadColor), style: StrokeStyle(lineWidth: stroke.width * 1.15, lineCap: .round))
                        }
                        var gold = Path()
                        gold.move(to: CGPoint(x: -3, y: 59))
                        gold.addCurve(to: CGPoint(x: 110, y: 19), control1: CGPoint(x: 47, y: 34), control2: CGPoint(x: 77, y: 71))
                        c.stroke(gold, with: .color(giltColor), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                    case .seal:
                        let r = min(size.width, size.height) * 0.42
                        c.translateBy(x: size.width / 2, y: size.height / 2)
                        c.scaleBy(x: r / 78, y: r / 78)
                        c.rotate(by: .degrees(-20))
                        let circle = Path(ellipseIn: CGRect(x: -78, y: -78, width: 156, height: 156))
                        if style.finish == .paint { c.fill(circle, with: .color(pearlColor)) }
                        c.stroke(circle, with: .color(threadColor), lineWidth: 3)
                        for i in 0..<3 {
                            var arm = c
                            arm.rotate(by: .degrees(Double(i) * 120))
                            arm.stroke(CloudOrnaments.roundelArm.path, with: .color(threadColor), style: StrokeStyle(lineWidth: 11, lineCap: .round))
                            arm.stroke(CloudOrnaments.roundelArm.path, with: .color(style.finish == .paint ? mistColor : palette.base), style: StrokeStyle(lineWidth: 5, lineCap: .round))
                        }
                        c.stroke(CloudOrnaments.roundelCore.path, with: .color(threadColor), style: StrokeStyle(lineWidth: 4, lineCap: .round))
                    case .weave:
                        let s = min(size.width / 100, size.height / 64) * 0.6
                        c.scaleBy(x: s, y: s)
                        for (x, y) in [(38.0, 22.0), (114.0, 22.0), (0.0, 53.0), (76.0, 53.0), (152.0, 53.0)] {
                            var k = c
                            k.translateBy(x: x, y: y)
                            k.stroke(CloudOrnaments.knotBody.path, with: .color(threadColor), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
                            k.fill(CloudOrnaments.knotDiamond.path, with: .color(giltColor))
                        }
                    case .plain:
                        break
                    }
                }
                .frame(height: 44)
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .neuSurface(inset: !selected, radius: 12, intensity: 0.4, concentric: false, press: false)
                .overlay {
                    if selected {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(palette.accent, lineWidth: 1.5)
                    }
                }
                Text(patternLabel(choice))
                    .font(.orbisLabel(selected ? .semibold : .regular))
                    .foregroundStyle(selected ? palette.accent : palette.secondary)
                    .lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("cloud-pattern-\(choice.rawValue)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func cloudSliderRow(
        title: String,
        valueText: String,
        value: Binding<Double>,
        range: ClosedRange<Double>,
        step: Double,
        disabled: Bool,
        identifier: String
    ) -> some View {
        VStack(spacing: 4) {
            HStack {
                Text(title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(disabled ? palette.faint : palette.text)
                Spacer(minLength: 8)
                Text(valueText)
                    .font(.orbisCaption(.semibold).monospacedDigit())
                    .foregroundStyle(disabled ? palette.faint : palette.secondary)
            }
            Slider(value: value, in: range, step: step)
                .tint(palette.accent)
                .disabled(disabled)
                .accessibilityIdentifier(identifier)
        }
        .opacity(disabled ? 0.55 : 1)
    }

    private func cloudToggleRow(
        title: String,
        isOn: Binding<Bool>,
        disabled: Bool,
        identifier: String
    ) -> some View {
        HStack(spacing: 12) {
            Text(title)
                .font(.orbisBody(.semibold))
                .foregroundStyle(disabled ? palette.faint : palette.text)
                .accessibilityHidden(true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Toggle(title, isOn: isOn)
                .toggleStyle(NeuCompactToggleStyle(label: title))
                .disabled(disabled)
                .accessibilityIdentifier(identifier)
        }
        .frame(minHeight: 44)
        .opacity(disabled ? 0.55 : 1)
    }
}

private struct CloudPainter {
    let palette: CloudPalette
    let finish: CloudFinish
    let dark: Bool
    let ramps: [Gradient]

    init(palette: CloudPalette = .gold, finish: CloudFinish = .paint, dark: Bool) {
        self.palette = palette
        self.finish = finish
        self.dark = dark
        self.ramps = CloudArtwork.ramps(palette: palette, finish: finish, dark: dark)
    }

    private func sample(_ values: [CGFloat], _ time: CGFloat) -> CGFloat {
        let index = time * CGFloat(values.count) / CloudArtwork.period
        let base = floor(index)
        let i = (Int(base) % values.count + values.count) % values.count
        return values[i] + (values[(i + 1) % values.count] - values[i]) * (index - base)
    }

    private func unit(_ value: CGFloat, period: CGFloat) -> CGFloat {
        let raw = value.truncatingRemainder(dividingBy: period) / period
        return raw < 0 ? raw + 1 : raw
    }

    // Feather the two canvas edges in viewport space without masking the entire page.
    func fade(in layer: GraphicsContext, width: CGFloat, from: CGFloat, to: CGFloat) {
        var c = layer
        c.blendMode = .destinationOut
        let strip = CGRect(x: 0, y: min(from, to), width: width, height: abs(to - from))
        c.fill(Path(strip), with: .linearGradient(Gradient(colors: [.black, .clear]),
               startPoint: CGPoint(x: 0, y: from), endPoint: CGPoint(x: 0, y: to)))
    }

    private func haze(in layer: GraphicsContext, x: CGFloat, y: CGFloat, rx: CGFloat, ry: CGFloat, opacity: CGFloat = 0.86) {
        guard finish == .paint else { return }
        var c = layer
        c.opacity *= opacity
        c.translateBy(x: x, y: y)
        c.scaleBy(x: 1, y: ry / rx)
        let circle = Path(ellipseIn: CGRect(x: -rx, y: -rx, width: 2 * rx, height: 2 * rx))
        c.fill(circle, with: .radialGradient(ramps[CloudInk.haze.rawValue], center: .zero, startRadius: 0, endRadius: rx))
    }

    func brocade(in layer: GraphicsContext, x: CGFloat, y: CGFloat, diameter: CGFloat, rotation: Double = -12, opacity: CGFloat = 0.31) {
        var c = layer
        c.translateBy(x: x, y: y)
        c.scaleBy(x: diameter / 200, y: diameter / 200)
        c.rotate(by: .degrees(rotation))
        c.opacity = opacity
        for _ in 0..<3 {
            var arm = c
            arm.translateBy(x: -100, y: -100)
            paint(CloudArtwork.brocade, in: arm)
            c.rotate(by: .degrees(120))
        }
    }

    private func drawTwoStreams(
        in layer: GraphicsContext,
        primaryU: CGFloat,
        travelX: CGFloat,
        travelY: CGFloat,
        echoDy: CGFloat,
        echoScale: CGFloat,
        edgeIn: Double = 0.16,
        edgeOut: Double = 0.84,
        moving: Bool,
        draw: (GraphicsContext) -> Void
    ) {
        if !moving {
            draw(layer)
            return
        }
        for copy in 0..<2 {
            let u = (primaryU + CGFloat(copy) * 0.5).truncatingRemainder(dividingBy: 1)
            let fade = CGFloat(PorcelainMotion.streamFade(Double(u), edgeIn: edgeIn, edgeOut: edgeOut))
            guard fade > 0.002 else { continue }
            var c = layer
            c.opacity *= fade
            c.translateBy(x: -travelX + 2 * travelX * u, y: -travelY + 2 * travelY * u)
            if copy == 1 {
                c.translateBy(x: 0, y: echoDy)
                c.scaleBy(x: echoScale, y: echoScale)
            }
            draw(c)
        }
    }

    func crown(in layer: GraphicsContext, time: CGFloat, moving: Bool) {
        let u = unit(time + CloudArtwork.crownDuration * 0.5, period: CloudArtwork.crownDuration)
        let sheenU = unit(time + 4.6, period: CloudArtwork.sheenDuration)
        drawTwoStreams(
            in: layer,
            primaryU: u,
            travelX: CloudArtwork.crownTravelX,
            travelY: CloudArtwork.crownTravelY,
            echoDy: CloudArtwork.crownEchoDy,
            echoScale: CloudArtwork.crownEchoScale,
            moving: moving
        ) { c in
            haze(in: c, x: 406, y: 211, rx: 169, ry: 134)
            paint(CloudArtwork.crown, in: c, wind: moving ? .crown : .still, time: time + 2.7)
            if moving, finish != .relief, let gold = CloudArtwork.crown.last {
                drawGoldSheen(gold, in: c, wind: .crown, time: time + 2.7, progress: sheenU, width: 1.45, intensity: 0.65)
            }
        }
    }

    func hem(in layer: GraphicsContext, time: CGFloat, moving: Bool) {
        let u = unit(time + CloudArtwork.hemDuration * 0.5, period: CloudArtwork.hemDuration)
        let sheenU = unit(time + 1.8, period: CloudArtwork.sheenDuration)
        drawTwoStreams(
            in: layer,
            primaryU: u,
            travelX: CloudArtwork.hemTravelX,
            travelY: CloudArtwork.hemTravelY,
            echoDy: CloudArtwork.hemEchoDy,
            echoScale: CloudArtwork.hemEchoScale,
            moving: moving
        ) { c in
            haze(in: c, x: 18, y: 95, rx: 151, ry: 64)
            paint(CloudArtwork.curl, in: c, wind: moving ? .bend : .still, time: time + 1.5)
            paint(CloudArtwork.trail, in: c, wind: moving ? .bend : .still, time: time + 1.5)
            if moving, finish != .relief, CloudArtwork.trail.count > 3 {
                drawGoldSheen(CloudArtwork.trail[3], in: c, wind: .bend, time: time + 1.5, progress: sheenU, width: 1.5, intensity: 0.68)
            }
        }
    }

    func river(in layer: GraphicsContext, time: CGFloat, moving: Bool) {
        let u = unit(time + CloudArtwork.riverDuration * 0.5, period: CloudArtwork.riverDuration)
        let sheenU = unit(time + 2.2, period: CloudArtwork.sheenDuration)
        drawTwoStreams(
            in: layer,
            primaryU: u,
            travelX: CloudArtwork.riverTravelX,
            travelY: 0,
            echoDy: CloudArtwork.riverEchoDy,
            echoScale: CloudArtwork.riverEchoScale,
            edgeIn: 0.20,
            edgeOut: 0.78,
            moving: moving
        ) { c in
            haze(in: c, x: 152, y: 64, rx: 148, ry: 44, opacity: 0.55)
            paint(CloudArtwork.riverHead, in: c, wind: moving ? .bend : .still, time: time + 2.5, intensity: 0.64)
            paint(CloudArtwork.riverTail, in: c, wind: moving ? .bend : .still, time: time + 2.5, intensity: 0.64)
            if moving, finish != .relief, let gold = CloudArtwork.riverTail.last {
                drawGoldSheen(gold, in: c, wind: .bend, time: time + 2.5, progress: sheenU, width: 1.75, intensity: 0.62)
            }
        }
    }

    func voiceRiver(in layer: GraphicsContext, drift: CGFloat, ripplePhase: CGFloat, amplitude: CGFloat, energy: CGFloat, moving: Bool) {
        let rippleTime = ripplePhase * (CloudArtwork.period / (2 * .pi))
        let sheenU = unit(ripplePhase * 0.22, period: 1)
        drawTwoStreams(
            in: layer,
            primaryU: drift,
            travelX: CloudArtwork.riverTravelX,
            travelY: 0,
            echoDy: CloudArtwork.riverEchoDy,
            echoScale: CloudArtwork.riverEchoScale,
            edgeIn: 0.20,
            edgeOut: 0.78,
            moving: moving
        ) { c in
            haze(in: c, x: 152, y: 64, rx: 148, ry: 44, opacity: 0.62)
            paint(CloudArtwork.riverHead, in: c, wind: moving ? .bend : .still, time: rippleTime, intensity: 0.66, rippleScale: amplitude)
            paint(CloudArtwork.riverTail, in: c, wind: moving ? .bend : .still, time: rippleTime, intensity: 0.66, rippleScale: amplitude)
            if moving, finish != .relief, let gold = CloudArtwork.riverTail.last {
                drawGoldSheen(gold, in: c, wind: .bend, time: rippleTime, progress: sheenU, width: 1.8, intensity: 0.22 + 0.58 * energy, rippleScale: amplitude)
            }
        }
    }

    /// Seal (团云) background: anchored medallions turning very slowly around dead center + drifting flecks.
    func sealGround(
        in context: GraphicsContext,
        bounds: CGRect,
        ornaments: CloudOrnamentPrints,
        time: CGFloat,
        depth: CGFloat,
        scale: CGFloat,
        topOffset: CGFloat,
        bottomLift: CGFloat,
        topFade: CGFloat,
        bottomFade: CGFloat,
        moving: Bool
    ) {
        guard depth > 0.002 else { return }
        let giltColor = CloudCards.color(finish == .relief ? .sub : .gilt, palette: palette, dark: dark)

        func drawSeal(_ c: GraphicsContext, x: CGFloat, y: CGFloat, radius: CGFloat, baseAngle: CGFloat, period: CGFloat, phase: CGFloat, accent: Bool) {
            guard let img = accent ? ornaments.roundelAccent : ornaments.roundelPrimary else { return }
            let turn = moving ? unit(time + phase, period: period) * 360 : 0
            let box = radius * (CloudOrnamentPrints.roundelBox / 78)
            var rc = c
            rc.translateBy(x: x, y: y)
            rc.rotate(by: .degrees(Double(baseAngle + turn)))
            rc.draw(img, in: CGRect(x: -box / 2, y: -box / 2, width: box, height: box))
        }

        func drawDust(_ c: GraphicsContext, lines: [CloudCardLine], phase: CGFloat) {
            guard finish != .relief else { return }
            let u = moving ? unit(time + phase, period: 11) : 0.45
            let fade: CGFloat = moving
                ? (u < 0.26 ? u / 0.26 * 0.9 : u < 0.74 ? 0.9 - (u - 0.26) / 0.48 * 0.22 : (1 - u) / 0.26 * 0.68)
                : 0.78
            guard fade > 0.002 else { return }
            var dc = c
            dc.opacity *= fade
            dc.translateBy(x: -26 + 68 * u, y: 9 - 24 * u)
            for line in lines {
                var lc = dc
                lc.opacity *= line.alpha
                lc.fill(line.path, with: .color(giltColor))
            }
        }

        // 1. Crown cluster (top-right)
        var crownCtx = context
        crownCtx.opacity *= depth * 0.70
        crownCtx.translateBy(x: bounds.width - 390 * scale, y: topOffset)
        crownCtx.scaleBy(x: scale, y: scale)
        drawSeal(crownCtx, x: 310, y: 48, radius: 24, baseAngle: -14, period: 38, phase: 7.8, accent: true)
        drawSeal(crownCtx, x: 391, y: 20, radius: 46, baseAngle: 20, period: 56, phase: 12.0, accent: false)
        drawDust(crownCtx, lines: CloudOrnaments.sealDustCrown, phase: 3.1)

        // 2. Selvage side medallions
        let selvageTop = bounds.height * 0.12
        let selvageH = bounds.height * 0.81
        if selvageH > 80 {
            context.drawLayer { sc in
                var inner = sc
                inner.opacity *= depth * 0.56
                inner.translateBy(x: (bounds.width - 390 * scale) / 2, y: selvageTop)
                inner.scaleBy(x: scale, y: selvageH / 536)
                drawSeal(inner, x: -13, y: 112, radius: 76, baseAngle: 12, period: 56, phase: 8.0, accent: false)
                drawSeal(inner, x: 57, y: 199, radius: 29, baseAngle: -6, period: 38, phase: 4.0, accent: true)
                drawSeal(inner, x: 399, y: 292, radius: 67, baseAngle: -19, period: 56, phase: 13.0, accent: false)
                drawSeal(inner, x: -8, y: 436, radius: 35, baseAngle: 12, period: 38, phase: 10.0, accent: true)
                var mask = sc
                mask.blendMode = .destinationIn
                mask.fill(
                    Path(CGRect(x: 0, y: selvageTop, width: bounds.width, height: selvageH)),
                    with: .linearGradient(
                        Gradient(stops: [
                            .init(color: .clear, location: 0),
                            .init(color: .black, location: 0.15),
                            .init(color: .black, location: 0.83),
                            .init(color: .clear, location: 1),
                        ]),
                        startPoint: CGPoint(x: 0, y: selvageTop),
                        endPoint: CGPoint(x: 0, y: selvageTop + selvageH)
                    )
                )
            }
        }

        // 3. Hem cluster (bottom)
        var hemCtx = context
        hemCtx.opacity *= depth
        let hemH = 130 * scale
        hemCtx.translateBy(x: (bounds.width - 390 * scale) / 2, y: bounds.height - hemH + bottomLift)
        hemCtx.scaleBy(x: scale, y: scale)
        haze(in: hemCtx, x: 75, y: 64, rx: 136, ry: 64)
        drawSeal(hemCtx, x: 55, y: 59, radius: 53, baseAngle: -9, period: 56, phase: 3.9, accent: false)
        drawSeal(hemCtx, x: 168, y: 84, radius: 24, baseAngle: 14, period: 38, phase: 9.1, accent: true)
        drawSeal(hemCtx, x: 224, y: 39, radius: 9, baseAngle: -6, period: 32, phase: 2.1, accent: false)
        drawSeal(hemCtx, x: 389, y: 47, radius: 46, baseAngle: 17, period: 56, phase: 12.6, accent: true)
        drawSeal(hemCtx, x: 292, y: 87, radius: 16, baseAngle: 0, period: 38, phase: 3.7, accent: false)
        drawDust(hemCtx, lines: CloudOrnaments.sealDustHemA, phase: 4.5)
        drawDust(hemCtx, lines: CloudOrnaments.sealDustHemB, phase: 6.2)

        fade(in: context, width: bounds.width, from: 0, to: topFade)
        fade(in: context, width: bounds.width, from: bounds.height, to: bounds.height - bottomFade)
    }

    /// Weave (暗锦) background: diagonal knot brocade climbing seamlessly with soft corner masks.
    func weaveGround(
        in context: GraphicsContext,
        bounds: CGRect,
        ornaments: CloudOrnamentPrints,
        time: CGFloat,
        depth: CGFloat,
        topFade: CGFloat,
        bottomFade: CGFloat,
        moving: Bool
    ) {
        guard depth > 0.002, let tile = ornaments.weaveTile else { return }
        let u = moving ? unit(time, period: 19) : 0
        let ox = u * CloudOrnamentPrints.weaveWidth
        let oy = -u * CloudOrnamentPrints.weaveHeight
        context.drawLayer { layer in
            var tileCtx = layer
            tileCtx.opacity *= depth
            tileCtx.fill(
                Path(bounds),
                with: .tiledImage(tile, origin: CGPoint(x: ox, y: oy))
            )
            // Subtle one-way diagonal lustre band across the woven cloth.
            if moving && finish != .relief {
                let lu = unit(time + 4, period: 10)
                let sweepAlpha = sin(.pi * lu) * 0.44
                if sweepAlpha > 0.002 {
                    let shift = (-1.08 + 2.16 * lu) * bounds.width
                    let porcelain = CloudCards.color(.porcelain, palette: palette, dark: dark)
                    var lc = layer
                    lc.opacity *= sweepAlpha
                    lc.fill(
                        Path(bounds),
                        with: .linearGradient(
                            Gradient(stops: [
                                .init(color: .clear, location: 0.25),
                                .init(color: porcelain, location: 0.5),
                                .init(color: .clear, location: 0.75),
                            ]),
                            startPoint: CGPoint(x: shift, y: 0),
                            endPoint: CGPoint(x: shift + bounds.width * 0.85, y: bounds.height * 0.45)
                        )
                    )
                }
            }
            // Keep the center clean porcelain via the four soft corner/edge radial masks.
            var mask = layer
            mask.blendMode = .destinationIn
            mask.drawLayer { m in
                func spot(cx: CGFloat, cy: CGFloat, rx: CGFloat, ry: CGFloat, peak: CGFloat) {
                    guard rx > 1, ry > 1 else { return }
                    var s = m
                    s.translateBy(x: cx, y: cy)
                    s.scaleBy(x: 1, y: ry / rx)
                    let circle = Path(ellipseIn: CGRect(x: -rx, y: -rx, width: 2 * rx, height: 2 * rx))
                    s.fill(circle, with: .radialGradient(
                        Gradient(stops: [
                            .init(color: .black.opacity(peak), location: 0),
                            .init(color: .black.opacity(peak * 0.62), location: 0.45),
                            .init(color: .clear, location: 1),
                        ]),
                        center: .zero, startRadius: 0, endRadius: rx
                    ))
                }
                spot(cx: bounds.width * 0.07, cy: bounds.height, rx: bounds.width * 0.74, ry: bounds.height * 0.37, peak: 1.0)
                spot(cx: bounds.width * 1.02, cy: bounds.height * 0.06, rx: bounds.width * 0.37, ry: bounds.height * 0.28, peak: 0.72)
                spot(cx: 0, cy: bounds.height * 0.34, rx: bounds.width * 0.37, ry: bounds.height * 0.27, peak: 0.62)
                spot(cx: bounds.width * 1.01, cy: bounds.height * 0.76, rx: bounds.width * 0.44, ry: bounds.height * 0.32, peak: 0.72)
            }
        }
        fade(in: context, width: bounds.width, from: 0, to: topFade)
        fade(in: context, width: bounds.width, from: bounds.height, to: bounds.height - bottomFade)
    }

    enum Wind { case still, bend, crown }

    private func buildPath(_ stroke: CloudStroke, wind: Wind, time: CGFloat, rippleScale: CGFloat) -> Path {
        func point(_ i: Int) -> CGPoint {
            let x = stroke.points[i], y = stroke.points[i + 1]
            if wind == .still { return CGPoint(x: x, y: y) }
            // Pure gentle vertical traveling ripple (dx = 0) so the cloud never reverses horizontally.
            let phase = time - stroke.lag - x / 105
            let reach: CGFloat = wind == .crown ? 0.55 : 1.15 - y / 210
            return CGPoint(x: x, y: y + sample(CloudArtwork.ripple, phase) * reach * rippleScale)
        }
        var path = Path()
        path.move(to: point(0))
        for i in stride(from: 2, to: stroke.points.count, by: 6) {
            path.addCurve(to: point(i + 4), control1: point(i), control2: point(i + 2))
        }
        return path
    }

    private func drawGoldSheen(
        _ stroke: CloudStroke,
        in layer: GraphicsContext,
        wind: Wind,
        time: CGFloat,
        progress: CGFloat,
        width: CGFloat,
        intensity: CGFloat,
        rippleScale: CGFloat = 1
    ) {
        let fade = sin(.pi * progress)
        let alpha = fade * intensity
        guard alpha > 0.002 else { return }
        let path = buildPath(stroke, wind: wind, time: time, rippleScale: rippleScale)
        let head = -0.04 + 1.18 * progress
        let from = max(0, min(1, head - 0.15))
        let to = max(0, min(1, head))
        guard to - from > 0.002 else { return }
        var c = layer
        c.opacity *= alpha
        let glintColor = CloudCards.color(.glint, palette: palette, dark: dark)
        c.stroke(path.trimmedPath(from: from, to: to), with: .color(glintColor), style: StrokeStyle(lineWidth: width, lineCap: .round))
    }

    func paint(_ strokes: [CloudStroke], in layer: GraphicsContext, wind: Wind = .still, time: CGFloat = 0, intensity: CGFloat = 1, rippleScale: CGFloat = 1) {
        guard intensity > 0.002 else { return }
        for stroke in strokes {
            // Line & relief finishes suppress soft ink washes.
            if finish != .paint && stroke.ink == .wash { continue }
            let effectiveOpacity = stroke.alpha * intensity
            guard effectiveOpacity > 0.002 else { continue }
            let path = buildPath(stroke, wind: wind, time: time, rippleScale: rippleScale)
            if finish == .relief && stroke.width > 0 {
                var hi = layer
                hi.opacity *= effectiveOpacity * 0.55
                hi.translateBy(x: 1, y: 1)
                let hiColor = CloudCards.color(.high, palette: palette, dark: dark)
                hi.stroke(path, with: .color(hiColor), style: StrokeStyle(lineWidth: stroke.width + 0.6, lineCap: .round))
            }
            var canvas = layer
            canvas.opacity *= effectiveOpacity
            let bounds = path.boundingRect
            let end = stroke.ink == .wash ? CGPoint(x: bounds.minX, y: bounds.maxY) : CGPoint(x: bounds.maxX, y: bounds.minY)
            let shading = GraphicsContext.Shading.linearGradient(ramps[stroke.ink.rawValue], startPoint: bounds.origin, endPoint: end)
            if stroke.width == 0 { canvas.fill(path, with: shading) }
            else { canvas.stroke(path, with: shading, style: StrokeStyle(lineWidth: stroke.width, lineCap: .round)) }
        }
    }
}
