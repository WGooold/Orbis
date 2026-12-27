import Foundation
import CoreGraphics

/// PERF-11: scrolling only publishes viewport boundary crossings. Pixel offsets
/// are native scroll state; the chat needs visibility, paging and question facts.
struct ChatViewportFacts: Equatable {
    struct ReadingRow: Equatable {
        let id: String
        let index: Int
    }
    var readingRow: ReadingRow?

    init(readingRow: ReadingRow? = nil) { self.readingRow = readingRow }
    init(frame: CGRect, viewportHeight: CGFloat, row: ReadingRow) {
        readingRow = frame.maxY > 0 && frame.minY < viewportHeight ? row : nil
    }
}

/// SwiftUI's compatibility stack reports only row/visibility boundary changes.
struct ChatViewportReports {
    private var reports: [UUID: ChatViewportFacts.ReadingRow] = [:]

    mutating func update(_ token: UUID, facts next: ChatViewportFacts?) { reports[token] = next?.readingRow }
    func snapshot() -> ChatViewportFacts {
        .init(readingRow: reports.values.min { $0.index < $1.index })
    }
}

/// IOS-CHAT-04: discrete reading policy. Native scroll adapters retain pixel geometry and
/// anchors; this value changes only when intent, a threshold or a paging edge changes.
struct ChatViewportPolicy: Equatable {
    static let line: CGFloat = 20

    enum Mode: Equatable { case following, reading, interacting }
    enum Target: Equatable { case latest, question(String), page(CGFloat) }
    struct Request: Equatable {
        let target: Target
        let sequence: Int
        let contextGeneration: Int
        let interactionGeneration: Int
    }

    private(set) var mode: Mode = .following
    private(set) var hasPositioned = false
    private(set) var hasBrowsed = false
    private(set) var lastScrollTowardEarlier = false
    private(set) var questionOutsideViewport = false
    private(set) var suppressQuestionPaging = false
    private(set) var awaitingOlderPage = false
    private(set) var showJump = false
    private(set) var request: Request?
    private(set) var contextGeneration = 0
    private(set) var interactionGeneration = 0
    private var requestSequence = 0

    var following: Bool { mode == .following }
    var showQuestionReminder: Bool {
        hasPositioned && hasBrowsed && lastScrollTowardEarlier && showJump && questionOutsideViewport
    }

    mutating func distanceChanged(_ distance: CGFloat, hasMessages: Bool) {
        if distance.isFinite && !hasPositioned && hasMessages { hasPositioned = true }
        updateJump(distance)
    }

    mutating func questionChanged(outside: Bool) { questionOutsideViewport = outside }
    mutating func directionChanged(towardEarlier: Bool) { lastScrollTowardEarlier = towardEarlier }

    mutating func interactionChanged(_ active: Bool, bottomDistance: CGFloat) {
        if active {
            if mode != .interacting { interactionGeneration += 1 }
            mode = .interacting
            hasBrowsed = true
            suppressQuestionPaging = false
            request = nil
        } else {
            // Programmatic scrolling and disclosure layout also report idle. Only a real
            // native user interaction may finish by restoring bottom following.
            guard mode == .interacting else { return }
            mode = !awaitingOlderPage && bottomDistance <= Self.line ? .following : .reading
            if following { hasBrowsed = false }
        }
        updateJump(bottomDistance)
    }

    /// Called synchronously between native freeze and the disclosure's height mutation.
    mutating func disclosureBegan(bottomDistance: CGFloat) {
        interactionGeneration += 1
        mode = .reading
        request = nil
        updateJump(bottomDistance)
    }

    mutating func jumpToLatest() {
        mode = .following
        hasBrowsed = false
        suppressQuestionPaging = false
        showJump = false
        makeRequest(.latest)
    }

    mutating func locateQuestion(_ id: String, bottomDistance: CGFloat) {
        mode = .reading
        suppressQuestionPaging = true
        makeRequest(.question(id))
        updateJump(bottomDistance)
    }

    mutating func olderPageAccepted(bottomDistance: CGFloat) {
        awaitingOlderPage = true
        // Paging does not end a gesture already in flight. Native idle still belongs
        // to that reader, including when they keep moving while the page is loading.
        if mode != .interacting { mode = .reading }
        request = nil
        updateJump(bottomDistance)
    }

    mutating func olderPageFinished() { awaitingOlderPage = false }

    /// FOLD-05: accessible paging keeps overlap and remains in reading mode.
    mutating func turnPage(towardEarlier: Bool, viewportHeight: CGFloat, bottomDistance: CGFloat) {
        guard viewportHeight.isFinite, viewportHeight > 0 else { return }
        mode = .reading
        hasBrowsed = true
        lastScrollTowardEarlier = towardEarlier
        suppressQuestionPaging = false
        makeRequest(.page(viewportHeight * 0.85 * (towardEarlier ? -1 : 1)))
        updateJump(bottomDistance)
    }

    /// A branch or source owner changed. Editor state and native anchoring are not owned
    /// here, and resetting this value never issues a programmatic scroll request.
    mutating func resetContext() {
        let generation = contextGeneration + 1, sequence = requestSequence
        self = Self()
        contextGeneration = generation
        requestSequence = sequence
    }

    func owns(_ candidate: Request) -> Bool {
        request == candidate && candidate.contextGeneration == contextGeneration &&
            candidate.interactionGeneration == interactionGeneration
    }

    private mutating func makeRequest(_ target: Target) {
        requestSequence += 1
        request = Request(target: target, sequence: requestSequence, contextGeneration: contextGeneration,
                          interactionGeneration: interactionGeneration)
    }

    private mutating func updateJump(_ distance: CGFloat) {
        showJump = !following && distance > Self.line * 3
    }
}

/// Native layout readiness is independent of message/paging readiness: an empty
/// transcript can settle, and a mounted collection must measure its own first rows.
/// This value owns no following intent; the adapter reads ChatViewportPolicy for that.
struct ChatNativeViewportPlacement: Equatable {
    private(set) var isReady = false

    mutating func measured(visibleContent: Bool, bottomDistance: CGFloat) {
        if !isReady, visibleContent, bottomDistance.isFinite, abs(bottomDistance) <= 1 { isReady = true }
    }
}

/// Prefer a row whose beginning is still readable. A preceding, clipped row can
/// grow above it; anchoring that row's offscreen top would move the reader instead.
/// A single tall reply still falls back to its existing clipped-row anchor.
enum ChatViewportAnchorPriority {
    static func precedes(_ lhsTop: CGFloat, _ rhsTop: CGFloat) -> Bool {
        if (lhsTop >= 0) != (rhsTop >= 0) { return lhsTop >= 0 }
        return lhsTop < rhsTop
    }
}

/// ADR-0058. Pure geometry shared by selection, send feedback and edge navigation.
enum MotionGeometry {
    static let replyGrowthDuration = 0.18
    static let replyArrivalDuration = 0.22
    static let glyphPressDuration = 0.08
    static let glyphReleaseDuration = 0.16
    static let glyphPressedScale = 0.94
    static let glyphPressedOpacity = 0.82
    static let sendTravelDuration = 0.28
    static let sendExpandDuration = 0.16
    static let sendDuration = sendTravelDuration + sendExpandDuration
    static let sendArrival = sendTravelDuration / sendDuration

    /// Fast departure, progressively smaller steps, and zero velocity at the destination.
    /// Keep the animation clock linear; this curve is applied once to each spatial stage.
    static func sendEaseOut(_ progress: CGFloat) -> CGFloat {
        let remaining = 1 - min(1, max(0, progress))
        return 1 - remaining * remaining * remaining
    }

    /// The compact message arrives at the row's bottom-right, then unfolds in place.
    /// Only the travelling preview is height-limited; the last frame is the full bubble.
    static func sendFrame(from source: CGRect, to target: CGRect, progress: CGFloat) -> CGRect {
        let p = min(1, max(0, progress))
        let compact = CGSize(width: min(source.width, target.width) * 0.86,
                             height: min(72, source.height, target.height * 0.86))
        let landing = CGRect(x: target.maxX - compact.width, y: target.maxY - compact.height,
                             width: compact.width, height: compact.height)
        if p < sendArrival {
            let travel = p / sendArrival
            let center = sendPoint(from: CGPoint(x: source.midX, y: source.midY),
                                   to: CGPoint(x: landing.midX, y: landing.midY), progress: travel)
            let narrow = sendEaseOut(travel / 0.48)
            let size = CGSize(width: source.width + (compact.width - source.width) * narrow,
                              height: source.height + (compact.height - source.height) * narrow)
            return CGRect(x: center.x - size.width / 2, y: center.y - size.height / 2,
                          width: size.width, height: size.height)
        }
        let t = (p - sendArrival) / (1 - sendArrival)
        let eased = t * t * (3 - 2 * t)
        let size = CGSize(width: compact.width + (target.width - compact.width) * eased,
                          height: compact.height + (target.height - compact.height) * eased)
        return CGRect(x: target.maxX - size.width, y: target.maxY - size.height,
                      width: size.width, height: size.height)
    }

    static func touchOrigin(_ point: CGPoint?, size: CGSize) -> CGPoint {
        CGPoint(x: min(max(0, point?.x ?? size.width / 2), size.width),
                y: min(max(0, point?.y ?? size.height / 2), size.height))
    }

    static func revealRadius(origin: CGPoint, size: CGSize) -> CGFloat {
        hypot(max(origin.x, size.width - origin.x), max(origin.y, size.height - origin.y))
    }

    static func sendPoint(from: CGPoint, to: CGPoint, progress: CGFloat) -> CGPoint {
        // PW05. One quadratic with a right-biased tangent, no stop at the old elbow.
        let t = sendEaseOut(progress)
        let x = max(from.x + 24, to.x)
        let y = from.y + (to.y - from.y) * 0.35
        let bend = 2 * t * (1 - t)
        return CGPoint(x: from.x + (x - from.x) * bend + (to.x - from.x) * t * t,
                       y: from.y + (y - from.y) * bend + (to.y - from.y) * t * t)
    }
}

/// IOS-CHAT-05: network polling follows the top page at rest; visual work also
/// includes the source revealed during a return and uses orbisVisible instead.
struct OrbisPageActivity: Equatable {
    let isTop: Bool
    let isStationary: Bool
    let hasArrived: Bool

    func pollsGit(sceneActive: Bool) -> Bool { sceneActive && isTop && isStationary && hasArrived }
}

/// Parser completion can lag visibility. Keep the newest hidden source as a
/// baseline until its prepared document (or a foreground successor) is consumed.
struct OrbisRevealCatchUp {
    private(set) var hiddenSource: String?

    mutating func sourceChanged(_ source: String, active: Bool) {
        if !active { hiddenSource = source }
    }

    mutating func visibilityChanged(active: Bool, source: String, preparedSource: String?) {
        if !active { hiddenSource = source }
        else if let preparedSource { consumeIfCaughtUp(preparedSource, currentSource: source) }
    }

    mutating func allowsReveal(preparedSource: String?, currentSource: String, active: Bool) -> Bool {
        guard active else { return false }
        guard hiddenSource != nil else { return true }
        if let preparedSource { consumeIfCaughtUp(preparedSource, currentSource: currentSource) }
        return false
    }

    private mutating func consumeIfCaughtUp(_ prepared: String, currentSource: String) {
        guard let hiddenSource else { return }
        if prepared == hiddenSource || prepared.hasPrefix(hiddenSource) || prepared == currentSource {
            self.hiddenSource = nil
        }
    }
}

/// A paused periodic schedule emits its current frame once and owns no future
/// ticks. The SwiftUI adapter supplies the current absolute start on resumption.
struct OrbisPeriodicEntries: Sequence {
    let start: Date
    let interval: TimeInterval
    let paused: Bool

    init(start: Date, interval: TimeInterval, paused: Bool) {
        self.start = start; self.interval = interval.isFinite && interval > 0 ? interval : 1; self.paused = paused
    }
    struct Iterator: IteratorProtocol {
        var nextDate: Date?
        let interval: TimeInterval
        let paused: Bool
        mutating func next() -> Date? {
            guard let value = nextDate else { return nil }
            nextDate = paused ? nil : value.addingTimeInterval(interval)
            return value
        }
    }
    func makeIterator() -> Iterator { Iterator(nextDate: start, interval: interval, paused: paused) }
}

/// Decorative work queued before hide/cancel cannot revive after a later show.
struct OrbisVisualWorkGate {
    private(set) var active = true
    private(set) var generation = 0
    mutating func setActive(_ value: Bool) {
        guard active != value else { return }
        active = value; invalidate()
    }
    mutating func invalidate() { generation &+= 1 }
    func permits(_ captured: Int) -> Bool { active && captured == generation }
}

/// IOS-CHAT-03: the editor owns its natural height at one remaining width. The
/// side actions keep their measured touch targets and all three children share a bottom edge.
struct ChatComposerRowGeometry: Equatable {
    static let spacing: CGFloat = 10
    let size: CGSize
    let leading: CGRect
    let editor: CGRect
    let trailing: CGRect

    static func finiteWidth(_ width: CGFloat?) -> CGFloat? {
        guard let width, width.isFinite else { return nil }
        return max(0, width)
    }

    static func editorWidth(in rowWidth: CGFloat?, leading: CGSize, trailing: CGSize) -> CGFloat? {
        guard let rowWidth = finiteWidth(rowWidth) else { return nil }
        return max(0, rowWidth - finiteSize(leading).width - finiteSize(trailing).width - 2 * spacing)
    }

    init(proposedWidth: CGFloat?, leading: CGSize, editor: CGSize, trailing: CGSize) {
        let leading = Self.finiteSize(leading), editor = Self.finiteSize(editor), trailing = Self.finiteSize(trailing)
        let editorWidth = Self.editorWidth(in: proposedWidth, leading: leading, trailing: trailing) ?? editor.width
        let height = max(leading.height, editor.height, trailing.height)
        let occupiedWidth = leading.width + 2 * Self.spacing + trailing.width
        size = CGSize(width: max(Self.finiteWidth(proposedWidth) ?? occupiedWidth + editorWidth, occupiedWidth), height: height)
        self.leading = CGRect(x: 0, y: height - leading.height, width: leading.width, height: leading.height)
        self.editor = CGRect(x: leading.width + Self.spacing, y: height - editor.height, width: editorWidth, height: editor.height)
        self.trailing = CGRect(x: self.editor.maxX + Self.spacing, y: height - trailing.height, width: trailing.width, height: trailing.height)
    }

    private static func finiteSize(_ size: CGSize) -> CGSize {
        CGSize(width: size.width.isFinite ? max(0, size.width) : 0,
               height: size.height.isFinite ? max(0, size.height) : 0)
    }
}

/// Layout validity owns these entries. A child/environment update invalidates both;
/// a changed parent height alone does not change the editor's width/natural-height proposal.
struct ChatComposerRowCache<Value> {
    private var ideal: Value?
    private var constrained: (width: CGFloat, value: Value)?

    func value(for width: CGFloat?) -> Value? {
        guard let width else { return ideal }
        return constrained?.width == width ? constrained?.value : nil
    }

    mutating func store(_ value: Value, for width: CGFloat?) {
        if let width { constrained = (width, value) } else { ideal = value }
    }

    mutating func invalidate() { self = Self() }
}

/// Only append-only live content may animate its natural height. Disclosures, reflow,
/// rewrites and history are separate operations and must not inherit a streaming animation.
struct ReplyCardPart: Equatable {
    let id: String
    let text: String
}

struct ReplyCardGrowth {
    private var size: CGSize?
    private var parts: [ReplyCardPart] = []
    private var live = false
    private(set) var animates = false

    mutating func update(size next: CGSize, parts nextParts: [ReplyCardPart], live nextLive: Bool,
                         reduced: Bool, entering: Bool = false) -> Bool {
        let appended = nextParts != parts && nextParts.count >= parts.count && zip(parts, nextParts).allSatisfy {
            $0.id == $1.id && $1.text.hasPrefix($0.text)
        }
        if let size {
            if reduced || next.width != size.width || (!appended && nextParts != parts) {
                animates = false
            } else if next.height != size.height {
                animates = next.height > size.height && appended && (live || nextLive)
            }
            // Same-height tokens keep the running transition and never restart it.
        } else {
            animates = entering && !reduced
        }
        size = next; parts = nextParts; live = nextLive
        return animates
    }
}

/// An explicit presentation height lets a rewrite snap even when the new target equals
/// the old target. Retargeting samples the current frame instead of restarting at the old size.
struct ReplyCardHeight {
    private(set) var target: CGFloat?
    private var start: CGFloat = 0
    private var started: TimeInterval = 0
    private var duration: TimeInterval = 0

    func value(at time: TimeInterval) -> CGFloat? {
        guard let target else { return nil }
        guard duration > 0 else { return target }
        let fraction = min(1, max(0, (time - started) / duration))
        // Invert the x coordinate of cubic-bezier(0.2, 0, 0, 1).
        var low = 0.0, high = 1.0
        for _ in 0..<20 {
            let t = (low + high) / 2, remaining = 1 - t
            let x = 0.6 * remaining * remaining * t + t * t * t
            if x < fraction { low = t } else { high = t }
        }
        let t = (low + high) / 2
        let eased = fraction == 0 ? 0 : fraction == 1 ? 1 : 3 * (1 - t) * t * t + t * t * t
        return start + (target - start) * eased
    }

    func isAnimating(at time: TimeInterval) -> Bool {
        target != nil && start != target && time < started + duration
    }

    mutating func retarget(_ next: CGFloat, at time: TimeInterval, animated: Bool,
                          duration nextDuration: TimeInterval, initial: CGFloat? = nil) {
        if animated && target == next { return }
        start = animated ? (value(at: time) ?? initial ?? next) : next
        target = next; started = time; duration = animated ? nextDuration : 0
    }
}

/// Page-local, bounded arrival tickets. A lazy row may consume a ticket once, promptly;
/// scrolling back to it, replacing live IDs or loading an old page cannot replay entry.
final class ReplyCardArrivals {
    private var previous: [String]?
    private var members: Set<String> = []
    private var ready = false
    private var tickets: [String: TimeInterval] = [:]

    func observe(rows: [(id: String, members: [String])], ready nextReady: Bool,
                 following: Bool, now: TimeInterval) {
        let ids = rows.map(\.id)
        tickets = tickets.filter { now - $0.value <= MotionGeometry.replyArrivalDuration && ids.contains($0.key) }
        if let previous, ready && nextReady && following,
           ids.count > previous.count, Array(ids.prefix(previous.count)) == previous {
            for row in rows.dropFirst(previous.count) where Set(row.members).isDisjoint(with: members) {
                tickets[row.id] = now
            }
        }
        if !nextReady || !following { tickets.removeAll() }
        previous = ids; members = Set(rows.flatMap(\.members)); ready = nextReady
    }

    /// Losing following/readiness invalidates unclaimed tickets immediately, even
    /// when no transcript publication accompanies the policy/visibility change.
    func setReadiness(_ nextReady: Bool, following: Bool) {
        ready = nextReady
        if !nextReady || !following { tickets.removeAll() }
    }

    func claim(_ id: String, now: TimeInterval) -> Bool {
        guard let start = tickets.removeValue(forKey: id) else { return false }
        return now - start <= MotionGeometry.replyArrivalDuration
    }
}

/// Physical release/cancel always wins over decorative activation. No minimum press hold.
struct GlyphFeedbackState {
    enum Response { case press, release, activate, reset }
    private var lastActivation: Int?
    private var physicalCycle = false

    mutating func update(pressed: Bool, activation: Int, enabled: Bool) -> Response {
        let activated = lastActivation.map { $0 != activation } ?? false
        lastActivation = activation
        guard enabled else { physicalCycle = false; return .reset }
        if pressed { physicalCycle = true; return .press }
        if physicalCycle { return .release }
        return activated ? .activate : .reset
    }

    mutating func released() { physicalCycle = false }
}

/// Foldable inner screens in portrait divide top and bottom across a horizontal hinge;
/// keep the directory in its slide-over drawer instead of showing a top panel.
func showsPersistentSessionDirectory(hasHost: Bool, containerSize: CGSize, divisionFrame: CGRect?, compactHeight: Bool = false) -> Bool {
    // FOLD-07/08: posture does not hide a landscape directory. During unfolding,
    // expanded bounds can arrive before the closed screen's size class clears.
    // A tablet keyboard still keeps its regular-height directory.
    guard hasHost, containerSize.width >= 600, !compactHeight || containerSize.height >= 600 else { return false }
    guard let divisionFrame else { return true }
    let horizontalDivision = divisionFrame.width != divisionFrame.height
        ? divisionFrame.width > divisionFrame.height
        : containerSize.height > containerSize.width
    return !horizontalDivision
}

/// FOLD-08: resolve both panes together from the current layout pass. Remembering
/// the device's hinge covers a temporarily absent/zero division while opening.
struct SessionShellGeometry: Equatable {
    let directory: CGRect
    let content: CGRect
    let reading: Bool
    var showsDirectory: Bool { directory.width > 0 }

    init(size: CGSize, divisionFrame: CGRect?, hasHost: Bool, compactHeight: Bool,
         partiallyOpen: Bool, hasHinge: Bool = false) {
        let division = divisionFrame ?? (hasHinge ? CGRect.zero : nil)
        let showsDirectory = showsPersistentSessionDirectory(hasHost: hasHost, containerSize: size,
            divisionFrame: division, compactHeight: compactHeight)
        let directoryEnd: CGFloat
        let contentStart: CGFloat
        if showsDirectory, let division {
            if division.minX > 0, division.maxX < size.width, division.height > division.width {
                directoryEnd = division.minX
                contentStart = division.maxX
            } else {
                // The inner canvas is present before its physical division has
                // supplied a frame. Reserve its two halves immediately.
                directoryEnd = size.width / 2
                contentStart = directoryEnd
            }
        } else {
            directoryEnd = showsDirectory ? min(320, size.width) : 0
            contentStart = directoryEnd
        }
        directory = CGRect(x: 0, y: 0, width: directoryEnd, height: size.height)
        content = CGRect(x: contentStart, y: 0, width: max(0, size.width - contentStart), height: size.height)
        reading = usesFoldReadingLayout(partiallyOpen: partiallyOpen, containerSize: size, divisionFrame: division)
    }
}

/// FOLD-04: use the horizontal physical division, never an ordinary wide window.
func usesFoldReadingLayout(partiallyOpen: Bool, containerSize: CGSize, divisionFrame: CGRect?) -> Bool {
    guard partiallyOpen, let divisionFrame else { return false }
    return divisionFrame.width != divisionFrame.height
        ? divisionFrame.width > divisionFrame.height
        : containerSize.height > containerSize.width
}

/// FOLD-05: the blank lower area is the reading surface. Keyboard resizing reserves
/// the editor first and removes the surface before shortening the upper viewport.
struct FoldReadingGeometry {
    let transcript: CGRect
    let header: CGRect
    let surface: CGRect
    let composer: CGRect
    let showsSurface: Bool
    let showsHeader: Bool

    init(size: CGSize, division: CGRect, headerHeight: CGFloat, composerHeight: CGFloat, editing: Bool) {
        let width = max(0, size.width), height = max(0, size.height)
        let hingeTop = division == .zero ? height / 2 : division.minY
        let hingeBottom = division == .zero ? height / 2 : division.maxY
        let editorHeight = min(max(0, composerHeight), height)
        let editorY = height - editorHeight
        let lowerHeaderY = max(0, hingeBottom + 12)
        let headerFitsBelowHinge = !editing && editorY - lowerHeaderY >= headerHeight
        let headerAtTop = !editing && !headerFitsBelowHinge && headerHeight > 0 && editorY >= headerHeight
        let surfaceY = lowerHeaderY + headerHeight
        showsHeader = headerFitsBelowHinge || headerAtTop
        showsSurface = headerFitsBelowHinge && editorY - surfaceY >= 44
        let readingBottom = min(max(0, hingeTop - 12), max(0, editorY - 12))
        if headerAtTop {
            header = CGRect(x: 0, y: 0, width: width, height: headerHeight)
            transcript = CGRect(x: 0, y: headerHeight, width: width, height: max(0, readingBottom - headerHeight))
        } else {
            transcript = CGRect(x: 0, y: 0, width: width, height: readingBottom)
            header = CGRect(x: 0, y: lowerHeaderY, width: width, height: headerFitsBelowHinge ? headerHeight : 0)
        }
        surface = CGRect(x: 0, y: surfaceY, width: width, height: showsSurface ? editorY - surfaceY : 0)
        composer = CGRect(x: 0, y: editorY, width: width, height: editorHeight)
    }
}

/// CHAT-PAGING-01: a gesture that starts blocked stays blocked. Completion and
/// geometry have no authority to begin or replay it. Distances are in points.
struct ChatHistoryPan {
    private var startedNearTop: Bool?
    mutating func begin(nearTop: Bool, admitted: Bool) { startedNearTop = admitted ? nearTop : nil }
    mutating func cancel() { startedNearTop = nil }
    func progress(translation: CGPoint, nearTop: Bool = true, admitted: Bool = true) -> CGFloat {
        guard let startedNearTop, nearTop, admitted, translation.y > abs(translation.x) else { return 0 }
        return min(1, translation.y / (startedNearTop ? 44 : 12))
    }
    mutating func release(translation: CGPoint, nearTop: Bool = true, admitted: Bool = true) -> Bool {
        defer { cancel() }
        return progress(translation: translation, nearTop: nearTop, admitted: admitted) == 1
    }
}

/// ADR-0125 (VITALITY-01..05): cross-platform tactile porcelain & living ink parameters.
enum VitalityGeometry {
    static let specularRimOpacity: Double = 0.82
    static let pointerSpotOpacity: Double = 0.11
    static let pointerSpotRadius: CGFloat = 180
    static let keycapStiffness: Double = 420
    static let keycapDampingRatio: Double = 0.74
    static let keycapResponse: Double = 0.31
    static let auraInnerTintOpacity: Double = 0.18
    static let auraCycleDuration: TimeInterval = 2.2
    static let orbitOrganicDuration: TimeInterval = 1.4
    static let microStaggerStep: TimeInterval = 0.018
    static let microStaggerMaxItems: Int = 6
    static let latchPopScale: CGFloat = 1.065
    static let ceramicGrainLightOpacity: Double = 0.018
    static let ceramicGrainDarkOpacity: Double = 0.022
    static let frostedLightOpacity: Double = 0.78
    static let frostedDarkOpacity: Double = 0.82

    static func staggerDelay(index: Int, reducedMotion: Bool = false) -> TimeInterval {
        guard !reducedMotion, index > 0 else { return 0 }
        return Double(min(index, microStaggerMaxItems - 1)) * microStaggerStep
    }

    static func organicOrbitDegrees(elapsed: TimeInterval) -> Double {
        guard elapsed.isFinite, orbitOrganicDuration > 0 else { return 0 }
        let raw = (elapsed / orbitOrganicDuration).truncatingRemainder(dividingBy: 1.0)
        let u = raw < 0 ? raw + 1.0 : raw
        return u * 360.0 + sin(u * .pi * 2.0) * 20.0
    }

    static func organicAuraDegrees(elapsed: TimeInterval) -> Double {
        guard elapsed.isFinite, auraCycleDuration > 0 else { return 0 }
        let raw = (elapsed / auraCycleDuration).truncatingRemainder(dividingBy: 1.0)
        let u = raw < 0 ? raw + 1.0 : raw
        return u * 360.0 + sin(u * .pi * 2.0) * 26.0
    }

    static func voiceAuraOpacity(level: CGFloat, reducedMotion: Bool = false) -> Double {
        guard !reducedMotion, level.isFinite else { return auraInnerTintOpacity }
        let clamped = min(1.0, max(0.0, Double(level)))
        return 0.12 + clamped * 0.14
    }

    static func voiceWellDepthScale(level: CGFloat, reducedMotion: Bool = false) -> CGFloat {
        guard !reducedMotion, level.isFinite else { return 1.0 }
        let clamped = min(1.0, max(0.0, level))
        return 0.88 + clamped * 0.30
    }
}

/// ADR-0138 PW02–03. Same UTF-16 phase on both clients; no dependence on list order.
enum PorcelainMotion {
    static func lag(_ id: String) -> Double {
        let seed = id.utf16.reduce(0) { ($0 * 31 + Int($1)) % 997 }
        return Double(seed * 617 % 997) / 997
    }

    /// A monotone clock with slow and quick stretches. No pause or reversal at the seam.
    static func wind(_ time: Double, period: Double, gust: Int) -> Double {
        let rate = 2 * Double.pi / period
        return time - sin(time * rate) * (Double(gust) / 100) / rate
    }

    static func nib(_ start: Double, progress: Double) -> Double {
        let t = min(1, max(0, progress / 0.9))
        return start + (1 - start) * t * t * (3 - 2 * t)
    }

    static func smoothstep(_ edge0: Double, _ edge1: Double, _ value: Double) -> Double {
        guard edge0 != edge1 else { return value >= edge1 ? 1 : 0 }
        let t = min(1, max(0, (value - edge0) / (edge1 - edge0)))
        return t * t * (3 - 2 * t)
    }

    /// Smooth fade-in and fade-out envelope for one-way drifting cloud streams.
    static func streamFade(_ unit: Double, edgeIn: Double = 0.16, edgeOut: Double = 0.84) -> Double {
        let u = min(1, max(0, unit))
        return smoothstep(0, edgeIn, u) * smoothstep(1, edgeOut, u)
    }

    /// Tapered gold tracer head position along [0, 1] with gentle deceleration into the curl.
    static func traceHead(_ unit: Double) -> Double {
        let u = min(1, max(0, unit))
        return -0.05 + 1.24 * (1 - pow(1 - u, 1.45))
    }

    /// Smooth start/end opacity envelope for the running card gold tracer.
    static func traceFade(_ unit: Double) -> Double {
        let u = min(1, max(0, unit))
        return smoothstep(0, 0.09, u) * (1 - smoothstep(0.84, 1.0, u))
    }

    /// Smooth left-to-right progress and edge fade for the recessed well bottom-lip highlight.
    static func glazeProgress(_ unit: Double) -> Double {
        let u = min(1, max(0, unit))
        return u * u * (3 - 2 * u) * 0.32 + u * 0.68
    }

    static func glazeFade(_ unit: Double) -> Double {
        let u = min(1, max(0, unit))
        return sin(Double.pi * u)
    }
}

/// Cloud color palette, finish craft, and background pattern choices shared across mobile clients.
enum CloudPalette: String, CaseIterable, Codable, Hashable {
    case gold, china, cinnabar
}

enum CloudFinish: String, CaseIterable, Codable, Hashable {
    case paint, line, relief
}

enum CloudPattern: String, CaseIterable, Codable, Hashable {
    case breeze, seal, weave, plain
}

struct CloudStyleSettings: Equatable, Hashable, Codable {
    var ink: CloudPalette = .china
    var finish: CloudFinish = .paint
    var pattern: CloudPattern = .breeze
    var enabled: Bool = true
    var corners: Bool = true
    var animated: Bool = true
    var density: Int = 62
    var depth: Int = 38
    var speed: Double = 1.0

    static let defaults = CloudStyleSettings()

    var showsForeground: Bool { enabled && density > 0 }
    var showsGround: Bool { enabled && depth > 0 && pattern != .plain }
    var showsCorners: Bool { showsForeground && corners }
    var foregroundOpacity: Double { Double(density) / 100.0 }
    var depthScale: Double { Double(depth) / 38.0 }
    var glazeMultiplier: Double { finish == .relief ? 0.69 : 1.0 }

    func normalized() -> CloudStyleSettings {
        var copy = self
        copy.density = min(100, max(0, copy.density))
        copy.depth = min(100, max(0, copy.depth))
        let clampedSpeed = copy.speed.isFinite ? min(2.0, max(0.2, copy.speed)) : 1.0
        copy.speed = (clampedSpeed * 10).rounded() / 10
        return copy
    }

    func selectingInk(_ next: CloudPalette) -> CloudStyleSettings {
        var copy = self
        copy.ink = next
        copy.enabled = true
        if copy.density == 0 && (copy.depth == 0 || copy.pattern == .plain) {
            copy.density = Self.defaults.density
        }
        return copy.normalized()
    }

    func selectingFinish(_ next: CloudFinish) -> CloudStyleSettings {
        var copy = self
        copy.finish = next
        return copy.normalized()
    }

    func selectingPattern(_ next: CloudPattern) -> CloudStyleSettings {
        var copy = self
        copy.pattern = next
        if next != .plain {
            copy.enabled = true
            if copy.depth == 0 { copy.depth = Self.defaults.depth }
        }
        return copy.normalized()
    }

    func settingDensity(_ next: Int) -> CloudStyleSettings {
        var copy = self
        copy.density = next
        if next > 0 { copy.enabled = true }
        return copy.normalized()
    }

    func settingDepth(_ next: Int) -> CloudStyleSettings {
        var copy = self
        copy.depth = next
        if next > 0 { copy.enabled = true }
        return copy.normalized()
    }

    func settingSpeed(_ next: Double) -> CloudStyleSettings {
        var copy = self
        copy.speed = next
        copy.animated = true
        return copy.normalized()
    }

    private enum Keys {
        static let ink = "orbis.cloud.ink"
        static let finish = "orbis.cloud.finish"
        static let pattern = "orbis.cloud.pattern"
        static let enabled = "orbis.cloud.enabled"
        static let corners = "orbis.cloud.corners"
        static let animated = "orbis.cloud.animated"
        static let density = "orbis.cloud.density"
        static let depth = "orbis.cloud.depth"
        static let speed = "orbis.cloud.speed"
    }

    static func load(from store: UserDefaults = .standard) -> CloudStyleSettings {
        var value = defaults
        if let raw = store.string(forKey: Keys.ink), let ink = CloudPalette(rawValue: raw) { value.ink = ink }
        if let raw = store.string(forKey: Keys.finish), let finish = CloudFinish(rawValue: raw) { value.finish = finish }
        if let raw = store.string(forKey: Keys.pattern), let pattern = CloudPattern(rawValue: raw) { value.pattern = pattern }
        if store.object(forKey: Keys.enabled) != nil { value.enabled = store.bool(forKey: Keys.enabled) }
        if store.object(forKey: Keys.corners) != nil { value.corners = store.bool(forKey: Keys.corners) }
        if store.object(forKey: Keys.animated) != nil { value.animated = store.bool(forKey: Keys.animated) }
        if store.object(forKey: Keys.density) != nil { value.density = store.integer(forKey: Keys.density) }
        if store.object(forKey: Keys.depth) != nil { value.depth = store.integer(forKey: Keys.depth) }
        if store.object(forKey: Keys.speed) != nil { value.speed = store.double(forKey: Keys.speed) }
        return value.normalized()
    }

    func save(to store: UserDefaults = .standard) {
        let clean = normalized()
        store.set(clean.ink.rawValue, forKey: Keys.ink)
        store.set(clean.finish.rawValue, forKey: Keys.finish)
        store.set(clean.pattern.rawValue, forKey: Keys.pattern)
        store.set(clean.enabled, forKey: Keys.enabled)
        store.set(clean.corners, forKey: Keys.corners)
        store.set(clean.animated, forKey: Keys.animated)
        store.set(clean.density, forKey: Keys.density)
        store.set(clean.depth, forKey: Keys.depth)
        store.set(clean.speed, forKey: Keys.speed)
    }
}

/// Preserves continuous cloud phase across scroll pauses and speed adjustments so resuming never snaps.
struct CloudPauseClock {
    private(set) var lastTimestamp: TimeInterval?
    private(set) var accumulated: TimeInterval = 0
    private(set) var wasPaused = false

    mutating func markPaused() {
        wasPaused = true
    }

    mutating func sample(now: TimeInterval, paused: Bool, speed: Double = 1.0) -> TimeInterval {
        guard now.isFinite else { return accumulated }
        if paused {
            wasPaused = true
            lastTimestamp = now
            return accumulated
        }
        let rate = speed.isFinite ? max(0, speed) : 1.0
        if let last = lastTimestamp {
            if !wasPaused {
                accumulated += max(0, now - last) * rate
            }
        } else {
            accumulated = now
        }
        wasPaused = false
        lastTimestamp = now
        return accumulated
    }
}

/// Critically damped envelope driving one-way voice cloud flow speed and gentle ripple depth.
struct VoiceCloudEnvelope {
    private(set) var energy: Double = 0
    private(set) var velocity: Double = 0
    private(set) var drift: Double = 0.5
    private(set) var ripplePhase: Double = 0
    private(set) var glazeTravel: Double = 0

    var rippleAmplitude: Double { 0.28 + 0.72 * energy }

    mutating func step(target: Double, dt rawDt: Double, speed: Double = 1.0) {
        let dt = min(0.04, max(0, rawDt.isFinite ? rawDt : 0))
        guard dt > 0 else { return }
        let clampedTarget = min(1, max(0, target.isFinite ? target : 0))
        let rate = speed.isFinite ? min(2.0, max(0.2, speed)) : 1.0
        let stiffness = 14.0
        let damping = 7.6
        velocity += ((clampedTarget - energy) * stiffness - velocity * damping) * dt
        energy = min(1, max(0, energy + velocity * dt))
        drift = (drift + dt * (0.055 + 0.105 * energy) * rate).truncatingRemainder(dividingBy: 1)
        ripplePhase += dt * (0.55 + 1.45 * energy) * rate
        glazeTravel = (glazeTravel + dt * (0.16 + 0.22 * energy) * rate).truncatingRemainder(dividingBy: 1)
    }

    mutating func reset() {
        energy = 0
        velocity = 0
        drift = 0.5
        ripplePhase = 0
        glazeTravel = 0
    }
}
