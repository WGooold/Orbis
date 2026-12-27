// Orbis 测试用途（场景与判定见本文件断言）：
// - MOT-06 / SC14–16（MOT-06、SC14、C05、C06、R37、M17、V09、V10）
// - MOT-13 / SC35、MOT-15 / SC37（MOT-13、SC35、MOT-15、SC37、R47、R49、M20、M12、V13）
import Foundation
import CoreGraphics
import Testing
@testable import OrbisCore

struct MotionGeometryTests {
    @Test func physicalReleaseAndCancellationNeverFinishADecorativePeak() {
        var state = GlyphFeedbackState()
        #expect(state.update(pressed: false, activation: 0, enabled: true) == .reset)
        #expect(state.update(pressed: true, activation: 0, enabled: true) == .press)
        #expect(state.update(pressed: false, activation: 0, enabled: true) == .release)
        // A click delivered just after up belongs to that same physical gesture.
        #expect(state.update(pressed: false, activation: 1, enabled: true) == .release)
        state.released()
        #expect(state.update(pressed: false, activation: 2, enabled: true) == .activate)
    }

    @Test func repressTakesOverAndDisablingDropsTheOldGesture() {
        var state = GlyphFeedbackState()
        _ = state.update(pressed: true, activation: 0, enabled: true)
        #expect(state.update(pressed: false, activation: 1, enabled: true) == .release)
        #expect(state.update(pressed: true, activation: 1, enabled: true) == .press)
        #expect(state.update(pressed: true, activation: 1, enabled: false) == .reset)
        #expect(state.update(pressed: false, activation: 1, enabled: true) == .reset)
        #expect(state.update(pressed: false, activation: 2, enabled: true) == .activate)
    }

    @Test func mountingAnExistingActivationDoesNotReplayIt() {
        var state = GlyphFeedbackState()
        #expect(state.update(pressed: false, activation: 7, enabled: true) == .reset)
        #expect(state.update(pressed: false, activation: 8, enabled: true) == .activate)
        #expect(state.update(pressed: false, activation: 9, enabled: true) == .activate)
        #expect(state.update(pressed: false, activation: 10, enabled: false) == .reset)
    }

    @Test func sendStartsQuicklyAndContinuouslySlowsToAStopWithoutBouncing() {
        let source = CGPoint(x: 160, y: 620), target = CGPoint(x: 260, y: 410)
        do { // PW05: one uninterrupted deceleration, including the former 25% elbow.
            let points = (0...20).map { MotionGeometry.sendPoint(from: source, to: target,
                progress: CGFloat($0) / 20) }
            let distances = zip(points, points.dropFirst()).map { hypot($1.x - $0.x, $1.y - $0.y) }
            for (before, after) in zip(distances, distances.dropFirst()) { #expect(after <= before + 0.001) }
            #expect(distances.first! > distances.last! * 100)
            #expect(distances.last! < 0.1)
        }
        #expect(MotionGeometry.sendEaseOut(0.5) == 0.875)
        #expect(MotionGeometry.sendEaseOut(-1) == 0)
        #expect(MotionGeometry.sendEaseOut(2) == 1)
    }

    @Test func sendArrivesCompactThenUnfoldsToTheEntireMessageWithoutAHeightCap() {
        let source = CGRect(x: 24, y: 620, width: 300, height: 56)
        for target in [CGRect(x: 80, y: 490, width: 240, height: 64),
                       CGRect(x: 44, y: 180, width: 276, height: 400)] {
            #expect(MotionGeometry.sendFrame(from: source, to: target, progress: 0) == source)
            let right = MotionGeometry.sendFrame(from: source, to: target, progress: 0.07 / MotionGeometry.sendDuration)
            #expect(right.midX >= source.midX + 20)
            #expect(right.midY < source.midY && right.midY > target.maxY - 36)
            let arrival = MotionGeometry.sendFrame(from: source, to: target, progress: MotionGeometry.sendArrival)
            #expect(arrival.maxX == target.maxX && arrival.maxY == target.maxY)
            #expect(arrival.width < target.width && arrival.height < target.height)
            var previous = arrival
            for step in 1...100 {
                let progress = MotionGeometry.sendArrival + (1 - MotionGeometry.sendArrival) * CGFloat(step) / 100
                let frame = MotionGeometry.sendFrame(from: source, to: target, progress: progress)
                #expect(abs(frame.maxX - target.maxX) < 0.001 && abs(frame.maxY - target.maxY) < 0.001)
                #expect(frame.width >= previous.width && frame.height >= previous.height)
                previous = frame
            }
            #expect(previous == target)
            #expect(MotionGeometry.sendFrame(from: source, to: target, progress: 2) == target)
        }
    }

    @Test func aRevealCoversEveryCornerEvenForTouchesNearTheEdge() {
        let size = CGSize(width: 340, height: 126)
        for origin in [CGPoint.zero, CGPoint(x: 330, y: 4), CGPoint(x: 170, y: 63)] {
            let radius = MotionGeometry.revealRadius(origin: origin, size: size)
            for corner in [CGPoint.zero, CGPoint(x: 340, y: 0), CGPoint(x: 0, y: 126), CGPoint(x: 340, y: 126)] {
                #expect(hypot(corner.x - origin.x, corner.y - origin.y) <= radius + 0.001)
            }
        }
        #expect(MotionGeometry.touchOrigin(nil, size: size) == CGPoint(x: 170, y: 63))
        #expect(MotionGeometry.touchOrigin(CGPoint(x: -20, y: 400), size: size) == CGPoint(x: 0, y: 126))
    }

    @Test func sendCurvesRightAndUpWithoutOvershootingItsDestination() {
        let source = CGPoint(x: 160, y: 620), target = CGPoint(x: 260, y: 410)
        let samples = (0...100).map { MotionGeometry.sendPoint(from: source, to: target, progress: CGFloat($0) / 100) }
        #expect(samples.first == source); #expect(samples.last == target)
        #expect(samples[25].x > 240 && samples[25].x < 260)
        #expect(samples[25].y > 490 && samples[25].y < 530)
        #expect(abs(samples[26].y - 2 * samples[25].y + samples[24].y) < 0.2)
        for (a, b) in zip(samples, samples.dropFirst()) {
            #expect(b.x >= a.x); #expect(b.y <= a.y)
            #expect(b.x <= target.x && b.y >= target.y)
        }
        #expect(MotionGeometry.sendPoint(from: source, to: target, progress: -1) == source)
        #expect(MotionGeometry.sendPoint(from: source, to: target, progress: 2) == target)
        let leftTarget = CGPoint(x: 120, y: 410)
        let lead = MotionGeometry.sendPoint(from: source, to: leftTarget, progress: 0.07)
        #expect(lead.x > source.x && lead.y < source.y)
        #expect(MotionGeometry.sendPoint(from: source, to: leftTarget, progress: 1) == leftTarget)
    }

    @Test("PW02–03: continuous gust, stable phase, no backward stroke at completion")
    func windContinuesThroughEachSeam() {
        let wind = (0...320).map { PorcelainMotion.wind(Double($0) / 10, period: 16, gust: 78) }
        #expect(abs(wind[160] - 16) < 0.001)
        #expect(zip(wind, wind.dropFirst()).allSatisfy { $1 > $0 })
        #expect(abs(wind[161] - 16 - wind[1]) < 0.001)
        #expect(PorcelainMotion.lag("session-a") != PorcelainMotion.lag("session-b"))
        for start in [0.0, 0.43, 0.99] {
            let nib = (0...100).map { PorcelainMotion.nib(start, progress: Double($0) / 100) }
            #expect(nib.first == start && nib.last == 1)
            #expect(zip(nib, nib.dropFirst()).allSatisfy { $1 >= $0 })
        }
    }

    @MainActor @Test("PW04: decisions and streaming take precedence over decorative ink")
    func inkHandoff() {
        let activity = ChatVisualActivity()
        for running in [false, true] { for approval in [false, true] { for streaming in [false, true] { for tool in [false, true] {
            activity.handoff(running: running, approval: approval, streaming: streaming, tool: tool)
            let quiet = !running || approval || streaming
            #expect(activity.ink == (quiet ? .quiet : tool ? .tool : .waiting))
            #expect(activity.approval == approval)
            activity.recording = true
            #expect(activity.ink == .quiet)
            activity.recording = false
        } } } }
        // Work can change while recording; release must reveal the current owner, not the former one.
        activity.recording = true
        activity.handoff(running: true, approval: false, streaming: false, tool: false)
        #expect(activity.ink == .quiet)
        activity.recording = false
        #expect(activity.ink == .waiting)
    }

    // FOLD-01: Duo portrait has a horizontal division and must not display a top directory panel;
    // Duo landscape has a vertical division and keeps the side directory; non-fold wide screens keep theirs.
    @Test func persistentSessionDirectoryHidesOnHorizontalFoldDivisionAndKeepsSidePanels() {
        let duoPortrait = CGSize(width: 669, height: 951)
        let duoLandscape = CGSize(width: 951, height: 669)
        let horizontalDivision = CGRect(x: 0, y: 475, width: 669, height: 1)
        let verticalDivision = CGRect(x: 475, y: 0, width: 1, height: 669)

        #expect(!showsPersistentSessionDirectory(hasHost: true, containerSize: duoPortrait, divisionFrame: horizontalDivision))
        #expect(!showsPersistentSessionDirectory(hasHost: true, containerSize: duoPortrait, divisionFrame: .zero))
        #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: duoLandscape, divisionFrame: verticalDivision))
        #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: duoLandscape, divisionFrame: .zero))

        #expect(!showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 466, height: 678), divisionFrame: nil))
        // FOLD-03: the closed landscape viewport must remain wide enough for the provider controls.
        #expect(!showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 678, height: 466), divisionFrame: nil, compactHeight: true))
        #expect(!showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 678, height: 466), divisionFrame: .zero, compactHeight: true))
        // A regular-height tablet retains its directory when the keyboard reduces the viewport.
        #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 1180, height: 420), divisionFrame: nil))
        #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 820, height: 1180), divisionFrame: nil))
        #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: CGSize(width: 1180, height: 820), divisionFrame: nil))
        #expect(!showsPersistentSessionDirectory(hasHost: false, containerSize: duoLandscape, divisionFrame: verticalDivision))
    }

    // FOLD-08: the expanded canvas can arrive before the closed screen's compact
    // size class clears. Its first frame must already reserve the left directory.
    @Test func expandedLandscapeDoesNotWaitForSizeClassUpdate() {
        let size = CGSize(width: 951, height: 669)
        for division: CGRect? in [nil, .zero, CGRect(x: 475, y: 0, width: 1, height: 669)] {
            #expect(showsPersistentSessionDirectory(hasHost: true, containerSize: size,
                divisionFrame: division, compactHeight: true))
        }
    }

    @Test("ADR-0125: micro-stagger caps at 6 items, organic orbits wrap smoothly, and reduceMotion zeroes motion")
    func vitalityGeometryInvariants() {
        #expect(VitalityGeometry.staggerDelay(index: 0) == 0)
        #expect(abs(VitalityGeometry.staggerDelay(index: 3) - 0.054) < 0.0001)
        #expect(abs(VitalityGeometry.staggerDelay(index: 5) - 0.090) < 0.0001)
        #expect(VitalityGeometry.staggerDelay(index: 12) == VitalityGeometry.staggerDelay(index: 5))
        #expect(VitalityGeometry.staggerDelay(index: 3, reducedMotion: true) == 0)

        #expect(abs(VitalityGeometry.organicOrbitDegrees(elapsed: 0)) < 0.001)
        #expect(abs(VitalityGeometry.organicOrbitDegrees(elapsed: VitalityGeometry.orbitOrganicDuration)) < 0.001)
        let midOrbit = VitalityGeometry.organicOrbitDegrees(elapsed: VitalityGeometry.orbitOrganicDuration * 0.25)
        #expect(midOrbit > 95 && midOrbit < 120)

        #expect(VitalityGeometry.voiceAuraOpacity(level: 0.9, reducedMotion: true) == VitalityGeometry.auraInnerTintOpacity)
        #expect(VitalityGeometry.voiceAuraOpacity(level: 1.0) > VitalityGeometry.voiceAuraOpacity(level: 0.0))
        #expect(VitalityGeometry.voiceWellDepthScale(level: 0.8, reducedMotion: true) == 1.0)
    }

    @Test("One-way cloud stream fade, tapered gold tracer, bottom glaze, scroll-pause continuity, and voice envelope")
    func oneWayCloudFlowContinuityAndVoiceEnvelope() {
        // Two staggered one-way streams never leave a dark gap across the full cycle.
        #expect(PorcelainMotion.streamFade(0) == 0)
        #expect(PorcelainMotion.streamFade(1) == 0)
        #expect(PorcelainMotion.streamFade(0.5) == 1)
        for step in 0...40 {
            let u = Double(step) / 40.0
            let primary = PorcelainMotion.streamFade(u, edgeIn: 0.20, edgeOut: 0.78)
            let echo = PorcelainMotion.streamFade((u + 0.5).truncatingRemainder(dividingBy: 1), edgeIn: 0.20, edgeOut: 0.78)
            #expect(primary + echo >= 0.99)
        }

        // Tapered gold tracer moves monotonically forward with smooth entry/exit fade.
        let heads = (0...20).map { PorcelainMotion.traceHead(Double($0) / 20.0) }
        #expect(zip(heads, heads.dropFirst()).allSatisfy { $1 > $0 })
        #expect(PorcelainMotion.traceFade(0) == 0)
        #expect(PorcelainMotion.traceFade(1) == 0)
        #expect(PorcelainMotion.traceFade(0.5) == 1)

        // Bottom-lip edge highlight moves monotonically left-to-right and fades cleanly at edges.
        let glazes = (0...20).map { PorcelainMotion.glazeProgress(Double($0) / 20.0) }
        #expect(glazes.first == 0 && glazes.last == 1)
        #expect(zip(glazes, glazes.dropFirst()).allSatisfy { $1 > $0 })
        #expect(abs(PorcelainMotion.glazeFade(0)) < 0.0001)
        #expect(abs(PorcelainMotion.glazeFade(0.5) - 1) < 0.0001)
        #expect(abs(PorcelainMotion.glazeFade(1)) < 0.0001)

        // Pausing during scroll and resuming later never jumps cloud phase forward.
        var clock = CloudPauseClock()
        #expect(abs(clock.sample(now: 100.0, paused: false) - 100.0) < 0.0001)
        #expect(abs(clock.sample(now: 100.5, paused: false) - 100.5) < 0.0001)
        clock.markPaused()
        #expect(abs(clock.sample(now: 102.0, paused: true) - 100.5) < 0.0001)
        #expect(abs(clock.sample(now: 105.0, paused: false) - 100.5) < 0.0001)
        #expect(abs(clock.sample(now: 105.25, paused: false) - 100.75) < 0.0001)

        // Voice envelope smoothly ramps up, accelerates one-way drift, and never reverses.
        var quiet = VoiceCloudEnvelope()
        var speaking = VoiceCloudEnvelope()
        var lastRipple = 0.0
        for _ in 0..<20 {
            quiet.step(target: 0.0, dt: 1.0 / 30.0)
            speaking.step(target: 0.9, dt: 1.0 / 30.0)
            #expect(speaking.ripplePhase > lastRipple)
            #expect(speaking.energy >= 0 && speaking.energy <= 1)
            lastRipple = speaking.ripplePhase
        }
        #expect(speaking.energy > 0.5)
        #expect(speaking.ripplePhase > quiet.ripplePhase)
        #expect(speaking.rippleAmplitude > quiet.rippleAmplitude)
        speaking.reset()
        #expect(speaking.energy == 0 && speaking.ripplePhase == 0)
    }

    @Test("Cloud style options: defaults, clamping, smart coupling, persistence, and jump-free speed scaling")
    func cloudStyleOptionsAndSpeedContinuity() {
        let defaults = CloudStyleSettings.defaults
        #expect(defaults.ink == .china)
        #expect(defaults.finish == .paint)
        #expect(defaults.pattern == .breeze)
        #expect(defaults.enabled && defaults.corners && defaults.animated)
        #expect(defaults.density == 62 && defaults.depth == 38 && abs(defaults.speed - 1.0) < 0.0001)
        #expect(defaults.showsForeground && defaults.showsGround && defaults.showsCorners)

        // Out-of-bounds values normalize safely.
        let clamped = CloudStyleSettings(
            ink: .china, finish: .relief, pattern: .seal,
            enabled: true, corners: true, animated: true,
            density: 180, depth: -15, speed: 9.9
        ).normalized()
        #expect(clamped.density == 100 && clamped.depth == 0 && abs(clamped.speed - 2.0) < 0.0001)
        #expect(!clamped.showsGround)
        #expect(abs(clamped.glazeMultiplier - 0.69) < 0.0001)

        // Smart coupling: selecting ink or non-plain pattern wakes hidden clouds and restores zeroed sliders.
        var hidden = CloudStyleSettings(
            ink: .gold, finish: .paint, pattern: .plain,
            enabled: false, corners: true, animated: false,
            density: 0, depth: 0, speed: 0.1
        ).normalized()
        #expect(abs(hidden.speed - 0.2) < 0.0001)
        #expect(!hidden.showsForeground && !hidden.showsGround)

        let pickedInk = hidden.selectingInk(.china)
        #expect(pickedInk.ink == .china && pickedInk.enabled && pickedInk.density == defaults.density)

        let pickedSeal = hidden.selectingPattern(.seal)
        #expect(pickedSeal.pattern == .seal && pickedSeal.enabled && pickedSeal.depth == defaults.depth && pickedSeal.showsGround)

        let pickedPlain = pickedSeal.selectingPattern(.plain)
        #expect(pickedPlain.pattern == .plain && !pickedPlain.showsGround)

        let spedUp = hidden.settingSpeed(1.56)
        #expect(spedUp.animated && abs(spedUp.speed - 1.6) < 0.0001)

        // UserDefaults persistence round-trip in an isolated suite.
        let suiteName = "orbis.tests.cloudStyle.\(UUID().uuidString)"
        let store = UserDefaults(suiteName: suiteName)!
        defer { store.removePersistentDomain(forName: suiteName) }
        let custom = CloudStyleSettings(
            ink: .cinnabar, finish: .line, pattern: .weave,
            enabled: true, corners: false, animated: true,
            density: 45, depth: 70, speed: 1.4
        )
        custom.save(to: store)
        #expect(CloudStyleSettings.load(from: store) == custom)

        // Changing speed never jumps accumulated cloud phase backward or forward instantaneously.
        var clock = CloudPauseClock()
        #expect(abs(clock.sample(now: 10.0, paused: false, speed: 1.0) - 10.0) < 0.0001)
        #expect(abs(clock.sample(now: 11.0, paused: false, speed: 1.0) - 11.0) < 0.0001)
        #expect(abs(clock.sample(now: 12.0, paused: false, speed: 2.0) - 13.0) < 0.0001)
        #expect(abs(clock.sample(now: 13.0, paused: false, speed: 0.5) - 13.5) < 0.0001)
    }
}
