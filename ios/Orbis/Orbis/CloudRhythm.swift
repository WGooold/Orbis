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
        // Keep the observer alive when the timeline replaces the resting artwork.
        // Paint frame zero during the state change, never a flash of the final fill.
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
    var moving: Bool = true
    var voiceDrift: Double? = nil
    var voiceRipplePhase: Double? = nil
    var voiceAmplitude: Double = 1.0
    var voiceEnergy: Double = 0

    var body: some View {
        let painter = CloudPainter(dark: dark)
        GeometryReader { proxy in
            let size = proxy.size
            let space = max(size.height * 0.52, size.height - CloudArtwork.riverTextBand)
            Canvas(rendersAsynchronously: true) { context, bounds in
                context.scaleBy(x: bounds.width / 326, y: bounds.height / 95)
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

/// Two small paint surfaces, never an owner of gestures, accessibility or layout.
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

    init(_ placement: Placement, pull: OrbisCloudPull? = nil, quiet: Bool = false, viewport: ChatViewportController? = nil, activity: ChatVisualActivity? = nil, flowing: Bool = true) {
        self.flowing = flowing
        self.placement = placement; self.pull = pull; self.quiet = quiet; self.viewport = viewport; self.activity = activity
    }

    var body: some View {
        let still = reduced || !active || scenePhase != .active || !flowing || contrast == .increased
        let scrolling = pull?.scrolling == true
        let painter = CloudPainter(dark: scheme == .dark)
        let dim = !still && (quiet || scrolling || viewport?.following == false || activity?.approval == true)
        GeometryReader { proxy in
            let size = proxy.size
            let scale = min(1.35, size.width / 390, size.height / 280)
            let dial = placement == .dial
            let crown = min(scale, size.height / (dial ? 488 : 370))
            let hem = min(scale * (dial ? 1 : 1.2), size.height / (dial ? 420 : 340))
            let tug = still ? 0 : pull?.fraction ?? 0
            let anchor = placement == .sessions ? 50 + 12 * crown + CloudArtwork.pullCrown * tug : (dial ? 83 : 93) * crown
            let crownY = anchor - 120 * crown
            // The next profile sits about 96pt below the gate. Let the wave emerge beneath it.
            let dialInset = min(CloudArtwork.dialHemInset * hem, max(78 * hem, size.height / 2 - 96))
            let bottom = dial ? dialInset : CloudArtwork.hemInset * hem - CloudArtwork.pullHem * (still ? 0 : tail)
            let topFade = dial ? size.height * CloudArtwork.dialFadeTop : CloudArtwork.edgeTop
            let bottomFade = dial ? size.height * CloudArtwork.dialFadeBottom : CloudArtwork.edgeBottom
            let depth = (scheme == .dark ? 0.9 : 1) * (placement == .settings ? 0.72 : 1.0)
            TimelineView(.animation(minimumInterval: 1.0 / 24, paused: still || scrolling)) { tick in
                let adjusted = still ? 0 : pauseBox.clock.sample(now: tick.date.timeIntervalSinceReferenceDate, paused: scrolling)
                let cycleTime = adjusted.truncatingRemainder(dividingBy: CloudCards.cycle)
                let t = CGFloat(cycleTime < 0 ? cycleTime + CloudCards.cycle : cycleTime)
                if placement == .river {
                    // A single-line composer has less clear porcelain below its text than a voice well.
                    let space = max(size.height * 0.52, size.height - CloudArtwork.riverTextBand)
                    Canvas(rendersAsynchronously: true) { context, bounds in
                        context.scaleBy(x: bounds.width / 326, y: bounds.height / 95)
                        painter.river(in: context, time: t, moving: !still)
                    }.frame(height: min(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax)).frame(maxHeight: .infinity, alignment: .bottom)
                        .offset(y: min(10, size.height * 0.09))
                } else {
                    ZStack(alignment: .topLeading) {
                        Canvas(rendersAsynchronously: true) { context, bounds in
                            var ink = context
                            ink.scaleBy(x: crown, y: crown)
                            ink.translateBy(x: 0, y: -54)
                            ink.opacity = depth * CloudArtwork.crownAlpha
                            painter.crown(in: ink, time: t, moving: !still)
                            painter.fade(in: context, width: bounds.width, from: -crownY, to: topFade - crownY)
                        }
                        .frame(width: 390 * crown, height: 292 * crown)
                        .offset(x: size.width - 390 * crown, y: crownY)
                        Canvas(rendersAsynchronously: true) { context, bounds in
                            var ink = context
                            ink.scaleBy(x: scale, y: hem)
                            ink.opacity = depth * CloudArtwork.hemAlpha
                            painter.hem(in: ink, time: t, moving: !still)
                            painter.fade(in: context, width: bounds.width, from: bottom, to: bottom - bottomFade)
                        }
                        .frame(width: min(size.width, 450 * scale), height: 160 * hem)
                        .offset(y: size.height - bottom)
                    }.frame(width: size.width, height: size.height, alignment: .topLeading)
                }
            }
        }.clipped().allowsHitTesting(false).accessibilityHidden(true)
        .modifier(CloudGlazeHandoff(scheme: scheme, still: still))
        .opacity(dim ? Double(CloudFeedback.quietPercent) / 100 : 1)
        .animation(still ? nil : .easeOut(duration: Double(CloudFeedback.handoffMs) / 1000), value: dim)
        .onChange(of: scrolling) { _, isScrolling in
            if isScrolling { pauseBox.clock.markPaused() }
        }
        .onChange(of: still ? 0 : pull?.fraction ?? 0, initial: true) { _, next in
            // Only the bottom filament trails a release. The gesture and header remain 1:1.
            withAnimation(!still && next < tail ? .easeOut(duration: Double(CloudFeedback.tailMs) / 1000) : nil) { tail = next }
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
    var body: some View {
        let amount = reduced || contrast == .increased ? 0 : min(1.3, max(0, pull.fraction))
        let clamped = min(1, amount)
        let dark = scheme == .dark
        Canvas { context, size in
            guard size.width > 36 else { return }
            let s = min(size.width / 176, size.height / 72)
            context.translateBy(x: 0, y: (size.height - 72 * s) / 2)
            context.scaleBy(x: s, y: s)
            context.opacity = 0.62
            let painter = CloudPainter(dark: dark)
            // Keep the golden sun circular while floating up, with a soft threshold halo ring.
            if let sun = CloudArtwork.finial.first {
                var sunCtx = context
                sunCtx.translateBy(x: 127, y: 27 - 5 * clamped)
                let sunScale = 1 + 0.06 * clamped
                sunCtx.scaleBy(x: sunScale, y: sunScale)
                sunCtx.translateBy(x: -127, y: -27)
                if amount > 0.7 {
                    let haloAlpha = cloudEase(Double((amount - 0.7) / 0.3)) * 0.55
                    let halo = Path(ellipseIn: CGRect(x: 106, y: 6, width: 42, height: 42))
                    var haloCtx = sunCtx
                    haloCtx.opacity *= haloAlpha
                    let foil = dark ? CloudCards.foil.night : CloudCards.foil.day
                    haloCtx.stroke(halo, with: .color(foil), lineWidth: 1.4)
                }
                painter.paint([sun], in: sunCtx)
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
    typealias Dye = (day: Color, night: Color)
    enum Effect { case still, drift, sway, trace, shine, emboss }
    let lines: [CloudCardLine]
    let fill: Dye?
    let edge: Dye
    let alpha, x, y, sx, sy, angle: CGFloat
    let effect: Effect
    let weave: CloudWeave?
}

private let cloudCardArt = CGSize(width: 188, height: 134)
private let cloudThreadTravel: CGFloat = 11

/// Pre-rasterized card stamps shared across every list and approval card per theme and display scale.
/// Adjacent static layers are baked together and the 4-cubic river path is drawn directly as vector ink.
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
    }

    private static let lock = NSLock()
    private static var cache: [CacheKey: CloudCardPrints] = [:]

    static func shared(scale: CGFloat, dark: Bool) -> CloudCardPrints {
        let quantized = max(1, min(4, Int(scale.rounded())))
        let key = CacheKey(scale: quantized, dark: dark)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        lock.unlock()
        let built = CloudCardPrints(scale: CGFloat(quantized), dark: dark)
        lock.lock()
        if let existing = cache[key] {
            lock.unlock()
            return existing
        }
        cache[key] = built
        lock.unlock()
        return built
    }

    let idle: [Stamp]
    let carved: [Stamp]
    let waiting: [Stamp]
    let running: [Stamp]
    let traceLayer: CloudCardLayer?

    private init(scale: CGFloat, dark: Bool) {
        self.traceLayer = CloudCards.running.first { $0.effect == .trace }
        self.idle = Self.bake(CloudCards.idle, scale: scale, dark: dark).map { [$0] } ?? []
        self.carved = Self.bake(CloudCards.carved, scale: scale, dark: dark).map { [$0] } ?? []
        self.waiting = Self.bake(CloudCards.waiting, scale: scale, dark: dark).map { [$0] } ?? []
        var shineOrder = 0
        self.running = Self.batchRunning(CloudCards.running).compactMap { batch in
            let isShine = batch.first?.effect == .shine
            let idx = isShine ? shineOrder : 0
            if isShine { shineOrder += 1 }
            return Self.bake(batch, scale: scale, dark: dark, shineIndex: idx)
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
            if layer.effect == .still {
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

    private static func cgColor(_ dye: CloudCardLayer.Dye, dark: Bool, alpha: CGFloat = 1) -> CGColor {
        let base = dark ? dye.night : dye.day
        return UIColor(alpha == 1 ? base : base.opacity(alpha)).cgColor
    }

    private static func bake(_ layers: [CloudCardLayer], scale: CGFloat, dark: Bool, shineIndex: Int = 0) -> Stamp? {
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
        // Flip CoreGraphics Y axis to match SwiftUI's top-left coordinate system.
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
                ctx.setFillColor(cgColor(fill, dark: dark))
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
                ctx.setStrokeColor(cgColor(layer.edge, dark: dark))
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
                    ctx.setFillColor(cgColor(layer.edge, dark: dark, alpha: line.alpha))
                    ctx.fillPath()
                } else {
                    let width = line.width + (layer.effect == .emboss ? 1.2 : 0)
                    ctx.addPath(cgPath)
                    ctx.setStrokeColor(cgColor(layer.edge, dark: dark))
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
        let color = dark ? traceLayer.edge.night : traceLayer.edge.day
        layer.stroke(line.path, with: .color(color), style: StrokeStyle(lineWidth: line.width, lineCap: .round, lineJoin: .round))
    }

    func drawTraceGlint(in layer: GraphicsContext, dark: Bool, time: Double, gain: Double) {
        guard let traceLayer, let line = traceLayer.lines.first else { return }
        let raw = (time / CloudCards.trace).truncatingRemainder(dividingBy: 1)
        let u = raw < 0 ? raw + 1 : raw
        let fade = PorcelainMotion.traceFade(u) * gain
        guard fade > 0.002 else { return }
        let head = PorcelainMotion.traceHead(u)
        let b = line.path.boundingRect
        let ramps = dark ? CloudArtwork.night : CloudArtwork.day
        let bodyShading = GraphicsContext.Shading.linearGradient(
            ramps[CloudInk.tracer.rawValue],
            startPoint: CGPoint(x: b.minX, y: b.minY + 0.3 * b.height),
            endPoint: CGPoint(x: b.maxX, y: b.minY + 0.7 * b.height)
        )
        let foilColor = dark ? CloudCards.foil.night : CloudCards.foil.day
        let glintColor = dark ? CloudCards.glint.night : CloudCards.glint.day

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
        guard let traceLayer, let line = traceLayer.lines.first else { return }
        let from = PorcelainMotion.nib(nib, progress: progress)
        var c = layer
        c.opacity *= 1 - cloudEase((progress - 0.72) / 0.22)
        let inkColor = dark ? traceLayer.edge.night : traceLayer.edge.day
        let rimColor = dark ? CloudCards.rim.night : CloudCards.rim.day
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
    @OrbisVisualActive private var active

    var body: some View {
        let lag = PorcelainMotion.lag(session) * Double(CloudFeedback.cardLagMs) / 1000
        let scrolling = pull?.scrolling == true
        let quiet = selectionInset != nil || scrolling
        let gain = quiet ? Double(CloudFeedback.quietPercent) / 100 : 1
        GeometryReader { proxy in
            let size = proxy.size
            let fraction = kind == .waiting ? 0.37 : size.width < 320 ? 0.38 : 0.41
            let w = min(size.width * fraction, size.height * 1.9, 224)
            let h = min(size.height, kind == .approval ? 124 : w)
            if w > 0, h > 0, contrast != .increased {
                CloudBeat(signal: finishSignal, duration: CloudFeedback.finishMs, minimumInterval: 1.0 / 30) { progress, edge, tickDate in
                    if kind == .running, active, !reduced {
                        TimelineView(.animation(minimumInterval: 1.0 / 24, paused: scrolling)) { tick in
                            let adjusted = pauseBox.clock.sample(now: tick.date.timeIntervalSinceReferenceDate, paused: scrolling)
                            artwork(cardHeight: size.height, time: phase(adjusted, lag: lag), moving: true, gain: gain)
                        }
                    } else if progress < 1, finishSignal == true {
                        let start = edge ?? tickDate
                        let startPhase = phase(pauseBox.clock.sample(now: start.timeIntervalSinceReferenceDate, paused: true), lag: lag)
                        let rawU = (startPhase / CloudCards.trace).truncatingRemainder(dividingBy: 1)
                        let nib = min(0.98, max(0, PorcelainMotion.traceHead(rawU < 0 ? rawU + 1 : rawU)))
                        let nowPhase = phase(pauseBox.clock.sample(now: tickDate.timeIntervalSinceReferenceDate, paused: false), lag: lag)
                        artwork(cardHeight: size.height, time: nowPhase, moving: true, finish: progress, nib: nib)
                    } else {
                        artwork(cardHeight: size.height, time: 0, moving: false)
                    }
                }
                .frame(width: w, height: h)
                .opacity(0.62 * (kind == .approval ? 0.29 : 1))
                .offset(x: size.width - w, y: size.height - h)
            }
        }
        .onChange(of: scrolling) { _, isScrolling in
            if isScrolling { pauseBox.clock.markPaused() }
        }
        .clipShape(RoundedRectangle(cornerRadius: OrbisRadius.card, style: .continuous))
        .allowsHitTesting(false).accessibilityHidden(true)
    }

    private var finishSignal: Bool? {
        guard enabled, selectionInset == nil else { return nil }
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
        let prints = CloudCardPrints.shared(scale: displayScale, dark: dark)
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
            // Apply corner fade and optional selection marker clearance inside the single canvas.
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
    var body: some View {
        let ringRot = reduced ? -12.0 : -12.0 - profilePosition * g.profileStep * 0.55
        let holeRot = reduced ? -12.0 : -12.0 + agentPosition * g.agentStep * 0.45
        Canvas { context, _ in
            let painter = CloudPainter(dark: scheme == .dark)
            let band = g.radius - g.hubRadius - 30
            let r = g.hubRadius + band / 2 + 10
            let d = min(78, band - 12, g.centerY * 0.5)
            if d > 28 {
                let dy = min(r * 0.57, g.centerY - d / 2 - 4)
                painter.brocade(in: context, x: g.centerX + sqrt(r * r - dy * dy), y: g.centerY - dy, diameter: d, rotation: ringRot)
            }
            let hole = g.holeRadius
            context.clip(to: Path(ellipseIn: CGRect(x: g.centerX - hole, y: g.centerY - hole, width: hole * 2, height: hole * 2)))
            painter.brocade(in: context, x: g.centerX + 0.62 * hole - 4, y: g.centerY, diameter: hole * 1.24, rotation: holeRot)
        }.allowsHitTesting(false).accessibilityHidden(true)
    }
}

private struct CloudPainter {
    let dark: Bool
    let ramps: [Gradient]
    init(dark: Bool) {
        self.dark = dark
        self.ramps = dark ? CloudArtwork.night : CloudArtwork.day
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
        var c = layer
        c.opacity *= opacity
        c.translateBy(x: x, y: y)
        c.scaleBy(x: 1, y: ry / rx)
        let circle = Path(ellipseIn: CGRect(x: -rx, y: -rx, width: 2 * rx, height: 2 * rx))
        c.fill(circle, with: .radialGradient(ramps[CloudInk.haze.rawValue], center: .zero, startRadius: 0, endRadius: rx))
    }

    func brocade(in layer: GraphicsContext, x: CGFloat, y: CGFloat, diameter: CGFloat, rotation: Double = -12) {
        var c = layer
        c.translateBy(x: x, y: y)
        c.scaleBy(x: diameter / 200, y: diameter / 200)
        c.rotate(by: .degrees(rotation))
        c.opacity = 0.31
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
            if moving, let gold = CloudArtwork.crown.last {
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
            if moving, CloudArtwork.trail.count > 3 {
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
            if moving, let gold = CloudArtwork.riverTail.last {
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
            if moving, let gold = CloudArtwork.riverTail.last {
                drawGoldSheen(gold, in: c, wind: .bend, time: rippleTime, progress: sheenU, width: 1.8, intensity: 0.22 + 0.58 * energy, rippleScale: amplitude)
            }
        }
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
        let glintColor = dark ? CloudCards.glint.night : CloudCards.glint.day
        c.stroke(path.trimmedPath(from: from, to: to), with: .color(glintColor), style: StrokeStyle(lineWidth: width, lineCap: .round))
    }

    func paint(_ strokes: [CloudStroke], in layer: GraphicsContext, wind: Wind = .still, time: CGFloat = 0, intensity: CGFloat = 1, rippleScale: CGFloat = 1) {
        guard intensity > 0.002 else { return }
        for stroke in strokes {
            let effectiveOpacity = stroke.alpha * intensity
            guard effectiveOpacity > 0.002 else { continue }
            let path = buildPath(stroke, wind: wind, time: time, rippleScale: rippleScale)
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
