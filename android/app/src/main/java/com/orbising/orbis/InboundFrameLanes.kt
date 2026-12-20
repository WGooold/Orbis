package com.orbising.orbis

import kotlinx.coroutines.channels.Channel
import java.util.concurrent.atomic.AtomicInteger

/**
 * 入站帧按协议通道优先消费，预算与溢出恢复遵循 ADR-0040。
 *
 * **为什么拆优先级。** `hdr.ch` 只把**序号**分开了，投递顺序一点没变：所有帧仍然按到达顺序挤在
 * 同一条队列里，而消费侧要落盘，比网络慢得多。按 channel 拆开之后，消费循环每次回到顶部都先清
 * 控制面，再取一条会话帧，最后才处理一片分片；一条控制帧的最坏等待从「等完整条积压」降到「等
 * 一帧落盘」。
 *
 * **为什么要有界。** 接收侧过去是 `Channel.UNLIMITED` + `trySend`，生产永远成功、消费慢时队列
 * 单调增长。2026-10-23 的真机堆转储里同时有 5,238 个未消费的帧、42MB payload，进程反复 OOM
 * （ADR-0040 Context）。这里给每条面各自一个「未取走」预算：
 *
 * - `ctl`（命令结果、交互、状态）：不可静默丢。超预算时丢最旧并记数，消费侧据此补一次源端同步
 *   （ADR-0040 §5 修订：**不断开连接**）。
 * - `msg`（会话同步、消息增量、会话目录）：可丢。超预算时丢最旧，消费侧据此对可见会话补一次
 *   源端同步——丢帧是背压，不是失败（ADR-0037 §5）。
 * - `bulk`（artifact 分片）：可丢。分片按偏移重传（ADR-0005），丢一片的代价是一次 RTO。
 *
 * 预算是**本机内存**约束，不改线上协议、不改 Host 准入。计数器在生产者与消费者之间共享，竞争
 * 只可能让一次丢弃多算一帧，不会突破上界。
 *
 * `ctl` 的帧数预算给到 4,096：DSH 会话的 `runtime.status`/`runtime.metadata` 每来一个原生事件
 * 就发一对（实测约 40 帧/秒），512 帧只够约 12 秒，一次大快照投影的停顿就能顶爆它。
 */
internal class InboundFrameLanes(
    private val controlLimits: LaneLimits = LaneLimits(frames = 4_096, payload = 4_194_304),
    private val sessionLimits: LaneLimits = LaneLimits(frames = 256, payload = 4_194_304),
    private val bulkLimits: LaneLimits = LaneLimits(frames = 256, payload = 16_777_216),
) {
    /** 一条面的「未取走」上界。文本按 `payload.length`（UTF-16 字符）计，分片按字节计。 */
    internal data class LaneLimits(val frames: Int, val payload: Int) {
        init {
            require(frames > 0) { "lane frame limit must be positive" }
            require(payload > 0) { "lane payload limit must be positive" }
        }
    }

    internal sealed interface BulkFrame { val cost: Int }
    internal data class InteractiveFrame(val payload: String, val channel: String?) : BulkFrame {
        override val cost: Int get() = payload.length
    }
    internal data class BinaryFrame(val payload: ByteArray) : BulkFrame {
        override val cost: Int get() = payload.size
    }

    /** 自上次读取以来因预算而丢弃的帧数；两面都触发重同步（ADR-0040 §4/§5）。 */
    internal data class Overflow(val sessionFrames: Int, val controlFrames: Int) {
        val any: Boolean get() = sessionFrames > 0 || controlFrames > 0
    }

    private class Accounting(val limits: LaneLimits) {
        val frames = AtomicInteger()
        val payload = AtomicInteger()
    }

    /** 控制 / 消息面：命令结果、状态、会话同步、协议错误。 */
    private val control = Channel<InteractiveFrame>(Channel.UNLIMITED)
    private val session = Channel<InteractiveFrame>(Channel.UNLIMITED)
    private val history = Channel<InteractiveFrame>(Channel.UNLIMITED)
    private val catchup = Channel<InteractiveFrame>(Channel.UNLIMITED)

    /** 分片面：保留 data JSON 与 bin 裸字节类型，共用优先级和预算。 */
    private val bulk = Channel<BulkFrame>(Channel.UNLIMITED)

    /** 叫醒信号。合并成一条：积压多少都只需要通知一次。 */
    private val wakeup = Channel<Unit>(Channel.CONFLATED)

    private val controlCount = Accounting(controlLimits)
    private val sessionCount = Accounting(sessionLimits)
    private val bulkCount = Accounting(bulkLimits)
    private val droppedSession = AtomicInteger()
    private val droppedControl = AtomicInteger()

    /**
     * 入队一条载荷。[channel] 是信封头上的逻辑 channel。
     *
     * 类型是 `String?` 只是因为 `RoutingHeaderV2` 与握手帧共用一份定义（`hs`/`pair` 不带 `ch`）；
     * 加密帧缺 `ch` 在 `E2eChannel.open` 就被拒了（ADR-0011），所以实际取值只有 `ctl` / `msg` /
     * `bulk` 及已协商扩展；不带 `ch` 的握手 / 配对等控制帧按 `ctl` 处理。
     */
    fun offer(payload: String, channel: String?): Boolean {
        if (channel == BULK_CHANNEL) return offerBulkFrame(InteractiveFrame(payload, channel))
        val sessionLane = channel == MESSAGE_CHANNEL || channel == "history" || channel == "catchup"
        val queue = when (channel) { MESSAGE_CHANNEL -> session; "history" -> history; "catchup" -> catchup; else -> control }
        val accounting = if (sessionLane) sessionCount else controlCount
        val dropped = if (sessionLane) droppedSession else droppedControl
        val cost = payload.length
        if (sessionLane) {
            while (sessionCount.frames.get() >= sessionLimits.frames || sessionCount.payload.get() + cost > sessionLimits.payload) {
                val removed = catchup.tryReceive().getOrNull() ?: history.tryReceive().getOrNull() ?: session.tryReceive().getOrNull() ?: break
                sessionCount.frames.decrementAndGet(); sessionCount.payload.addAndGet(-removed.cost); droppedSession.incrementAndGet()
            }
        } else dropOldestText(queue, accounting, dropped, cost)
        if (queue.trySend(InteractiveFrame(payload, channel)).isFailure) return false
        accounting.frames.incrementAndGet()
        accounting.payload.addAndGet(cost)
        wakeup.trySend(Unit)
        return true
    }

    /** 入队一片裸字节分片（E2E `bin` 帧）。 */
    fun offerBulk(bytes: ByteArray): Boolean = offerBulkFrame(BinaryFrame(bytes))

    private fun offerBulkFrame(frame: BulkFrame): Boolean {
        dropOldestBulk(frame.cost)
        if (bulk.trySend(frame).isFailure) return false
        bulkCount.frames.incrementAndGet()
        bulkCount.payload.addAndGet(frame.cost)
        wakeup.trySend(Unit)
        return true
    }

    fun close() {
        control.close()
        session.close()
        history.close()
        catchup.close()
        bulk.close()
        wakeup.close()
    }

    /** Shared by the production consumer and its regression: ctl > msg/history/catchup > bulk. */
    fun takeNext(): BulkFrame? = takeControl() ?: takeSession() ?: takeBulk()

    /** 取一条控制帧。`null` = 控制面暂时空了。 */
    fun takeControl(): InteractiveFrame? = takeText(control, controlCount)

    /** 取一条会话面帧。`null` = 会话面暂时空了。 */
    fun takeSession(): InteractiveFrame? = takeText(session, sessionCount) ?: takeText(history, sessionCount) ?: takeText(catchup, sessionCount)

    /** 取一片分片。`null` = 暂时没有。 */
    fun takeBulk(): BulkFrame? {
        val frame = bulk.tryReceive().getOrNull() ?: return null
        bulkCount.frames.decrementAndGet()
        bulkCount.payload.addAndGet(-frame.cost)
        return frame
    }

    /** 两面都空时挂起等叫醒。返回 `false` = 通道已关闭，消费循环该收工了。 */
    suspend fun awaitWork(): Boolean = wakeup.receiveCatching().isSuccess

    /** 读取并清零丢弃计数；消费循环每轮调用一次。 */
    fun drainOverflow(): Overflow = Overflow(droppedSession.getAndSet(0), droppedControl.getAndSet(0))

    private fun takeText(queue: Channel<InteractiveFrame>, accounting: Accounting): InteractiveFrame? {
        val frame = queue.tryReceive().getOrNull() ?: return null
        accounting.frames.decrementAndGet()
        accounting.payload.addAndGet(-frame.payload.length)
        return frame
    }

    private fun dropOldestText(
        queue: Channel<InteractiveFrame>,
        accounting: Accounting,
        dropped: AtomicInteger,
        incoming: Int,
    ) {
        while (accounting.frames.get() >= accounting.limits.frames ||
            accounting.payload.get() + incoming > accounting.limits.payload
        ) {
            val oldest = queue.tryReceive().getOrNull() ?: return
            accounting.frames.decrementAndGet()
            accounting.payload.addAndGet(-oldest.payload.length)
            dropped.incrementAndGet()
        }
    }

    private fun dropOldestBulk(incoming: Int) {
        while (bulkCount.frames.get() >= bulkLimits.frames ||
            bulkCount.payload.get() + incoming > bulkLimits.payload
        ) {
            val oldest = bulk.tryReceive().getOrNull() ?: return
            bulkCount.frames.decrementAndGet()
            bulkCount.payload.addAndGet(-oldest.cost)
            // JSON history/detail pages have no offset-based binary retransmit.
            if (oldest is InteractiveFrame) droppedSession.incrementAndGet()
        }
    }

    private companion object {
        const val BULK_CHANNEL = "bulk"
        const val MESSAGE_CHANNEL = "msg"
    }
}
