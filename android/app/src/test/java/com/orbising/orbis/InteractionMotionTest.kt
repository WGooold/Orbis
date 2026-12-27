// Orbis 测试用途（场景与判定见本文件断言）：
// - MOT-06 / SC14–16（MOT-06、SC14、C05、C06、R37、M17、V09、V10）
// - MOT-11 / SC33（MOT-11、SC33、R45、M08、M14）
// - MOT-13 / SC35、MOT-15 / SC37（MOT-13、SC35、MOT-15、SC37、R47、R49、M20、M12、V13）
package com.orbising.orbis

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.Rect
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class InteractionMotionTest {
    @Test fun physicalReleaseAndCancellationNeverFinishADecorativePeak() {
        val state = GlyphFeedbackState()
        assertEquals(GlyphFeedbackState.Response.Reset, state.update(false, 0, true))
        assertEquals(GlyphFeedbackState.Response.Press, state.update(true, 0, true))
        assertEquals(GlyphFeedbackState.Response.Release, state.update(false, 0, true))
        assertEquals(GlyphFeedbackState.Response.Release, state.update(false, 1, true))
        state.released()
        assertEquals(GlyphFeedbackState.Response.Activate, state.update(false, 2, true))
    }

    @Test fun repressTakesOverAndDisablingDropsTheOldGesture() {
        val state = GlyphFeedbackState()
        state.update(true, 0, true)
        assertEquals(GlyphFeedbackState.Response.Release, state.update(false, 1, true))
        assertEquals(GlyphFeedbackState.Response.Press, state.update(true, 1, true))
        assertEquals(GlyphFeedbackState.Response.Reset, state.update(true, 1, false))
        assertEquals(GlyphFeedbackState.Response.Reset, state.update(false, 1, true))
        assertEquals(GlyphFeedbackState.Response.Activate, state.update(false, 2, true))
    }

    @Test fun mountingAnExistingActivationDoesNotReplayIt() {
        val state = GlyphFeedbackState()
        assertEquals(GlyphFeedbackState.Response.Reset, state.update(false, 7, true))
        assertEquals(GlyphFeedbackState.Response.Activate, state.update(false, 8, true))
        assertEquals(GlyphFeedbackState.Response.Activate, state.update(false, 9, true))
        assertEquals(GlyphFeedbackState.Response.Reset, state.update(false, 10, false))
    }

    @Test fun sendStartsQuicklyAndContinuouslySlowsToAStopWithoutBouncing() {
        val source = Offset(160f, 620f); val target = Offset(260f, 410f)
        run { // PW05: continuous even at the former 25% elbow.
            val points = (0..20).map { InteractionMotion.sendPoint(source, target, it / 20f) }
            val distances = points.zipWithNext().map { (a, b) -> (b-a).getDistance() }
            distances.zipWithNext().forEach { (before, after) -> assertTrue(after <= before + 0.001f) }
            assertTrue(distances.first() > distances.last() * 100)
            assertTrue(distances.last() < 0.1f)
        }
        assertEquals(0.875f, InteractionMotion.sendEaseOut(0.5f))
        assertEquals(0f, InteractionMotion.sendEaseOut(-1f))
        assertEquals(1f, InteractionMotion.sendEaseOut(2f))
    }

    @Test fun sendArrivesCompactThenUnfoldsToTheWholeMessageWithoutAHeightCap() {
        val source = Rect(24f, 620f, 324f, 676f)
        for (target in listOf(Rect(80f, 490f, 320f, 554f), Rect(44f, 180f, 320f, 580f))) {
            assertEquals(source, InteractionMotion.sendFrame(source, target, 0f))
            val right = InteractionMotion.sendFrame(source, target, 70f / InteractionMotion.Send)
            assertTrue(right.center.x >= source.center.x + 20)
            assertTrue(right.center.y < source.center.y && right.center.y > target.bottom - 36)
            val arrival = InteractionMotion.sendFrame(source, target, InteractionMotion.SendArrival)
            assertEquals(target.bottomRight, arrival.bottomRight)
            assertTrue(arrival.width < target.width && arrival.height < target.height)
            var previous = arrival
            for (step in 1..100) {
                val p = InteractionMotion.SendArrival + (1-InteractionMotion.SendArrival) * step / 100f
                val frame = InteractionMotion.sendFrame(source, target, p)
                assertEquals(target.right, frame.right, 0.001f)
                assertEquals(target.bottom, frame.bottom, 0.001f)
                assertTrue(frame.width >= previous.width && frame.height >= previous.height)
                previous = frame
            }
            assertEquals(target, previous)
            assertEquals(target, InteractionMotion.sendFrame(source, target, 2f))
        }
    }

    @Test fun revealCoversEveryCornerForEdgeAndCentralTouches() {
        val size = Size(340f, 126f)
        val corners = listOf(Offset.Zero, Offset(340f, 0f), Offset(0f, 126f), Offset(340f, 126f))
        for (origin in listOf(Offset.Zero, Offset(330f, 4f), Offset(170f, 63f))) {
            val radius = InteractionMotion.revealRadius(origin, size)
            corners.forEach { assertTrue((it - origin).getDistance() <= radius + 0.001f) }
        }
        assertEquals(Offset(170f, 63f), InteractionMotion.touchOrigin(null, size))
        assertEquals(Offset(0f, 126f), InteractionMotion.touchOrigin(Offset(-20f, 400f), size))
    }

    @Test fun sendCurvesRightAndUpWithoutOvershooting() {
        val source = Offset(160f, 620f); val target = Offset(260f, 410f)
        val samples = (0..100).map { InteractionMotion.sendPoint(source, target, it / 100f) }
        assertEquals(source, samples.first()); assertEquals(target, samples.last())
        assertTrue(samples[25].x in 240f..260f && samples[25].y in 490f..530f)
        assertTrue(kotlin.math.abs(samples[26].y - 2 * samples[25].y + samples[24].y) < 0.2f)
        samples.zipWithNext().forEach { (a, b) ->
            assertTrue(b.x >= a.x && b.y <= a.y)
            assertTrue(b.x <= target.x && b.y >= target.y)
        }
        assertEquals(source, InteractionMotion.sendPoint(source, target, -1f))
        assertEquals(target, InteractionMotion.sendPoint(source, target, 2f))
        val leftTarget = Offset(120f, 410f)
        val lead = InteractionMotion.sendPoint(source, leftTarget, 0.07f)
        assertTrue(lead.x > source.x && lead.y < source.y)
        assertEquals(leftTarget, InteractionMotion.sendPoint(source, leftTarget, 1f))
    }
    /** PW02–03: cycle seams, staggered cards and the last running nib stay continuous. */
    @Test fun windAndTraceContinueForward() {
        val wind = (0..320).map { PorcelainMotion.wind(it / 10f, 16f, CloudFeedback.gustPercent) }
        assertTrue(wind.zipWithNext().all { (a, b) -> b > a })
        assertEquals(16f, wind[160], 0.001f)
        assertEquals(wind[1], wind[161] - 16f, 0.001f)
        assertTrue(PorcelainMotion.lag("session-a") != PorcelainMotion.lag("session-b"))
        for (start in listOf(0f, 0.43f, 0.99f)) {
            val nib = (0..100).map { PorcelainMotion.nib(start, it / 100f) }
            assertEquals(start, nib.first(), 0.0001f)
            assertEquals(1f, nib.last(), 0.0001f)
            assertTrue(nib.zipWithNext().all { (a, b) -> b >= a })
        }
    }

    /** PW04: the composer yields to the actual work, speech, approval or streamed prose. */
    @Test fun inkHandoffHasOneOwner() {
        for (bits in 0..31) {
            val owner = chatInk(bits and 1 != 0, bits and 2 != 0, bits and 4 != 0, bits and 8 != 0, bits and 16 != 0)
            assertEquals(when (bits) { 1 -> ChatInk.Waiting; 9 -> ChatInk.Tool; else -> ChatInk.Quiet }, owner)
        }
    }

    /** Cloud frame pacing: 24fps quantization stays inside [0, period) and merges adjacent static layers. */
    @Test fun cloudWindQuantizationAndRunningLayerBatching() {
        val a = quantizeCloudWind(origin = 15.9f, clock = 0.21f, period = 16f, fps = 24f)
        val b = quantizeCloudWind(origin = 15.9f, clock = 0.22f, period = 16f, fps = 24f)
        assertTrue(a in 0f..<16f)
        assertEquals(a, b, 0.0001f)
        val negativeWrap = quantizeCloudWind(origin = 0f, clock = -0.1f, period = 16f, fps = 24f)
        assertTrue(negativeWrap in 0f..<16f)

        // Three 20fps slots advance on distinct 1/60s frames, never all on the same frame.
        val transitions = (0..2).map { slot ->
            val values = (0..11).map { frame -> staggerCloudCardTime(frame / 60f + 0.001f, slot) }
            values.zipWithNext().mapIndexedNotNull { idx, (prev, next) -> if (next != prev) idx else null }.toSet()
        }
        assertTrue(transitions[0].intersect(transitions[1]).isEmpty())
        assertTrue(transitions[1].intersect(transitions[2]).isEmpty())
        assertTrue(transitions[0].intersect(transitions[2]).isEmpty())

        val runningOrder = listOf(
            CloudCardEffect.Still,
            CloudCardEffect.Drift,
            CloudCardEffect.Sway,
            CloudCardEffect.Still,
            CloudCardEffect.Still,
            CloudCardEffect.Trace,
            CloudCardEffect.Shine,
        )
        val batches = batchRunningEffects(runningOrder) { it }
        assertEquals(
            listOf(
                listOf(CloudCardEffect.Still),
                listOf(CloudCardEffect.Drift),
                listOf(CloudCardEffect.Sway),
                listOf(CloudCardEffect.Still, CloudCardEffect.Still),
                listOf(CloudCardEffect.Shine),
            ),
            batches,
        )
    }

    @Test fun edgeBackAlwaysLeavesBothSidesVisibleAndMirrorsOnlyItsBias() {
        for (width in listOf(320f, 393f, 800f)) for (p in listOf(0f, 0.2f, 0.65f, 1f)) {
            val inset = width * InteractionMotion.EdgeShrink * p / 2
            val left = InteractionMotion.edgeShift(width, p, 1f, 8f)
            val right = InteractionMotion.edgeShift(width, p, -1f, 8f)
            assertEquals(left, -right, 0.001f)
            assertTrue(left >= 0f)
            assertTrue(inset - left >= 8f * p - 0.001f)
            assertTrue(inset + right >= 8f * p - 0.001f)
        }
    }

    @Test fun vitalityTokensPreserveStaggerCapOrganicPeriodicityAndReduceMotionFallback() {
        assertEquals(0L, OrbisVitalityTokens.staggerDelayMillis(0, motionEnabled = true))
        assertEquals(18L, OrbisVitalityTokens.staggerDelayMillis(1, motionEnabled = true))
        assertEquals(90L, OrbisVitalityTokens.staggerDelayMillis(5, motionEnabled = true))
        assertEquals(90L, OrbisVitalityTokens.staggerDelayMillis(12, motionEnabled = true))
        assertEquals(0L, OrbisVitalityTokens.staggerDelayMillis(4, motionEnabled = false))

        assertEquals(0f, OrbisVitalityTokens.organicOrbitDegrees(0f), 0.001f)
        assertEquals(0f, OrbisVitalityTokens.organicOrbitDegrees(1f), 0.001f)
        assertTrue(OrbisVitalityTokens.organicOrbitDegrees(0.25f) > 90f)
        assertTrue(OrbisVitalityTokens.organicOrbitDegrees(0.75f) < 270f)

        assertEquals(0f, OrbisVitalityTokens.organicAuraDegrees(0f), 0.001f)
        assertEquals(0f, OrbisVitalityTokens.organicAuraDegrees(1f), 0.001f)
        assertTrue(OrbisVitalityTokens.organicAuraDegrees(0.25f) > 90f)

        assertEquals(OrbisVitalityTokens.AuraInnerTintAlpha, OrbisVitalityTokens.voiceAuraAlpha(0.9f, motionEnabled = false), 0.001f)
        assertTrue(OrbisVitalityTokens.voiceAuraAlpha(1f, motionEnabled = true) > OrbisVitalityTokens.voiceAuraAlpha(0f, motionEnabled = true))
    }

    @Test fun oneWayCloudFlowPauseContinuityVoiceEnvelopeAndRunningStamps() {
        // Two staggered one-way streams overlap smoothly with no dark gap.
        assertEquals(0f, PorcelainMotion.streamFade(0f), 0.0001f)
        assertEquals(0f, PorcelainMotion.streamFade(1f), 0.0001f)
        assertEquals(1f, PorcelainMotion.streamFade(0.5f), 0.0001f)
        for (step in 0..40) {
            val u = step / 40f
            val primary = PorcelainMotion.streamFade(u, edgeIn = 0.20f, edgeOut = 0.78f)
            val echo = PorcelainMotion.streamFade((u + 0.5f) % 1f, edgeIn = 0.20f, edgeOut = 0.78f)
            assertTrue(primary + echo >= 0.99f)
        }

        // Tapered gold tracer moves monotonically forward with clean edge fade.
        val heads = (0..20).map { PorcelainMotion.traceHead(it / 20f) }
        assertTrue(heads.zipWithNext().all { (a, b) -> b > a })
        assertEquals(0f, PorcelainMotion.traceFade(0f), 0.0001f)
        assertEquals(0f, PorcelainMotion.traceFade(1f), 0.0001f)
        assertEquals(1f, PorcelainMotion.traceFade(0.5f), 0.0001f)

        // Bottom-lip edge highlight moves monotonically left-to-right and fades cleanly at edges.
        val glazes = (0..20).map { PorcelainMotion.glazeProgress(it / 20f) }
        assertEquals(0f, glazes.first(), 0.0001f)
        assertEquals(1f, glazes.last(), 0.0001f)
        assertTrue(glazes.zipWithNext().all { (a, b) -> b > a })
        assertEquals(0f, PorcelainMotion.glazeFade(0f), 0.001f)
        assertEquals(1f, PorcelainMotion.glazeFade(0.5f), 0.001f)
        assertEquals(0f, PorcelainMotion.glazeFade(1f), 0.001f)

        // Pausing skips clock reads completely and resumes from the exact frozen phase.
        val continuity = CloudWindContinuity(period = 48f, fps = 0f).apply { seed(10f) }
        var clockValue = 2f
        var reads = 0
        val readClock = { reads++; clockValue }
        assertEquals(12f, continuity.sample(10f, readClock, paused = false), 0.0001f)
        clockValue = 6f
        val readsBeforePause = reads
        assertEquals(12f, continuity.sample(10f, readClock, paused = true), 0.0001f)
        assertEquals(readsBeforePause, reads)
        assertEquals(12f, continuity.sample(10f, readClock, paused = false), 0.0001f)
        clockValue = 6.25f
        assertEquals(12.25f, continuity.sample(10f, readClock, paused = false), 0.0001f)

        // Voice envelope ramps smoothly, speeds up one-way flow while speaking, and never reverses.
        val quiet = VoiceCloudEnvelope()
        val speaking = VoiceCloudEnvelope()
        var lastRipple = 0f
        repeat(20) {
            quiet.step(0f, 1f / 30f)
            speaking.step(0.9f, 1f / 30f)
            assertTrue(speaking.ripplePhase > lastRipple)
            assertTrue(speaking.energy in 0f..1f)
            lastRipple = speaking.ripplePhase
        }
        assertTrue(speaking.energy > 0.5f)
        assertTrue(speaking.ripplePhase > quiet.ripplePhase)
        assertTrue(speaking.rippleAmplitude > quiet.rippleAmplitude)
        speaking.reset()
        assertEquals(0f, speaking.energy, 0.0001f)

        // Running cards batch all 5 steady cloud bodies into 1 stamp plus 3 staggered shine stamps.
        val runningBatches = batchRunningCardLayers(CloudCards.running)
        assertEquals(4, runningBatches.size)
        assertEquals(5, runningBatches[0].size)
        assertTrue(runningBatches[0].all { it.effect == CloudCardEffect.Still })
        assertTrue(runningBatches.drop(1).all { it.size == 1 && it[0].effect == CloudCardEffect.Shine })
    }

    @Test fun cloudStyleOptionsCouplingSpeedContinuityAndCraftLayerBatching() {
        val defaults = CloudStyleSettings.Default
        assertEquals(CloudPalette.China, defaults.ink)
        assertEquals(CloudFinish.Paint, defaults.finish)
        assertEquals(CloudPattern.Breeze, defaults.pattern)
        assertTrue(defaults.showsForeground && defaults.showsGround && defaults.showsCorners)
        assertEquals(62, defaults.density)
        assertEquals(38, defaults.depth)
        assertEquals(1.0f, defaults.speed, 0.0001f)

        val clamped = CloudStyleSettings(
            ink = CloudPalette.China,
            finish = CloudFinish.Relief,
            pattern = CloudPattern.Seal,
            enabled = true,
            corners = true,
            animated = true,
            density = 180,
            depth = -10,
            speed = 8.4f,
        ).normalized()
        assertEquals(100, clamped.density)
        assertEquals(0, clamped.depth)
        assertEquals(2.0f, clamped.speed, 0.0001f)
        assertTrue(!clamped.showsGround)
        assertEquals(0.69f, clamped.glazeMultiplier, 0.0001f)

        val hidden = CloudStyleSettings(
            ink = CloudPalette.Gold,
            finish = CloudFinish.Paint,
            pattern = CloudPattern.Plain,
            enabled = false,
            corners = true,
            animated = false,
            density = 0,
            depth = 0,
            speed = 0.05f,
        ).normalized()
        assertEquals(0.2f, hidden.speed, 0.0001f)
        assertTrue(!hidden.showsForeground && !hidden.showsGround)

        val pickedInk = hidden.selectingInk(CloudPalette.China)
        assertEquals(CloudPalette.China, pickedInk.ink)
        assertTrue(pickedInk.enabled)
        assertEquals(defaults.density, pickedInk.density)

        val pickedSeal = hidden.selectingPattern(CloudPattern.Seal)
        assertEquals(CloudPattern.Seal, pickedSeal.pattern)
        assertTrue(pickedSeal.enabled && pickedSeal.showsGround)
        assertEquals(defaults.depth, pickedSeal.depth)

        val pickedPlain = pickedSeal.selectingPattern(CloudPattern.Plain)
        assertEquals(CloudPattern.Plain, pickedPlain.pattern)
        assertTrue(!pickedPlain.showsGround)

        val spedUp = hidden.settingSpeed(1.56f)
        assertTrue(spedUp.animated)
        assertEquals(1.6f, spedUp.speed, 0.0001f)

        // Speed changes integrate smoothly without phase jumps.
        val continuity = CloudWindContinuity(period = 48f, fps = 0f).apply { seed(10f) }
        var clockValue = 0f
        assertEquals(10f, continuity.sample(10f, { clockValue }, paused = false, speed = 1.0f), 0.0001f)
        clockValue = 1f
        assertEquals(11f, continuity.sample(10f, { clockValue }, paused = false, speed = 1.0f), 0.0001f)
        clockValue = 2f
        assertEquals(13f, continuity.sample(10f, { clockValue }, paused = false, speed = 2.0f), 0.0001f)
        clockValue = 3f
        assertEquals(13.5f, continuity.sample(10f, { clockValue }, paused = false, speed = 0.5f), 0.0001f)

        // Line and Relief running cards merge Emboss + Still into a single static stamp.
        val lineBatches = batchRunningCardLayers(CloudCards.lineRunning)
        assertEquals(4, lineBatches.size)
        assertEquals(2, lineBatches[0].size)
        assertTrue(lineBatches.drop(1).all { it.size == 1 && it[0].effect == CloudCardEffect.Shine })

        val reliefBatches = batchRunningCardLayers(CloudCards.reliefRunning)
        assertEquals(1, reliefBatches.size)
        assertEquals(2, reliefBatches[0].size)
    }

}
