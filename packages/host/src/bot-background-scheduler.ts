import { type BackgroundRunPower, watchBackgroundRun } from "./bot-power.js";

export const SCHEDULER_TICK_MS = 60 * 1000;
export const TIDY_UP_DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const TIDY_UP_PRESSURE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const TIDY_UP_PRESSURE_LINE_THRESHOLD = 90;
export const MAX_CONSECUTIVE_FAILURES_TO_DISABLE = 3;

export interface BackgroundSchedulerState {
  enabled: boolean;
  autoTidyUp: boolean;
  lookAroundEnabled: boolean;
  lookAroundIntervalMinutes: number;
  botIdle: boolean;
  memoryLineCount: number;
  lastTidyUpAt: number | null;
  lastLookAroundAt: number | null;
  consecutiveTidyUpFailures: number;
  consecutiveLookAroundFailures: number;
  hasActionableLookAroundSignals: boolean;
}

export interface BackgroundSchedulerDeps {
  power: BackgroundRunPower;
  now?: () => number;
  readState: () => Promise<BackgroundSchedulerState>;
  runTidyUp: () => Promise<boolean>;
  runLookAround: () => Promise<boolean>;
  recordTidyUpOutcome: (outcome: { ok: boolean; slept: boolean; at: number; autoDisabled: boolean }) => Promise<void>;
  recordLookAroundOutcome: (outcome: { ok: boolean; slept: boolean; at: number; autoDisabled: boolean }) => Promise<void>;
}

export function isTidyUpDue(state: BackgroundSchedulerState, now: number): boolean {
  if (!state.enabled || !state.autoTidyUp || !state.botIdle) return false;
  if (state.memoryLineCount <= 0) return false;
  const elapsed = state.lastTidyUpAt === null ? Number.POSITIVE_INFINITY : now - state.lastTidyUpAt;
  if (state.memoryLineCount >= TIDY_UP_PRESSURE_LINE_THRESHOLD) {
    return elapsed >= TIDY_UP_PRESSURE_INTERVAL_MS;
  }
  return elapsed >= TIDY_UP_DAILY_INTERVAL_MS;
}

export function isLookAroundDue(state: BackgroundSchedulerState, now: number): boolean {
  if (!state.enabled || !state.lookAroundEnabled || !state.botIdle) return false;
  if (!state.hasActionableLookAroundSignals) return false;
  const intervalMs = Math.max(30, state.lookAroundIntervalMinutes) * 60 * 1000;
  const elapsed = state.lastLookAroundAt === null ? Number.POSITIVE_INFINITY : now - state.lastLookAroundAt;
  return elapsed >= intervalMs;
}

export class BotBackgroundScheduler {
  #deps: BackgroundSchedulerDeps;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking = false;
  #disposed = false;

  constructor(deps: BackgroundSchedulerDeps) {
    this.#deps = deps;
  }

  start(tickMs = SCHEDULER_TICK_MS): void {
    if (this.#disposed || this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, Math.max(1_000, tickMs));
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.stop();
  }

  async tick(): Promise<{ ran: "none" | "tidy_up" | "look_around"; deferredByPower?: boolean }> {
    if (this.#disposed || this.#ticking) return { ran: "none" };
    this.#ticking = true;
    try {
      const now = this.#deps.now ? this.#deps.now() : Date.now();
      const state = await this.#deps.readState();
      const tidyDue = isTidyUpDue(state, now);
      const lookDue = !tidyDue && isLookAroundDue(state, now);
      if (!tidyDue && !lookDue) return { ran: "none" };

      if (!this.#deps.power.settled()) {
        return { ran: "none", deferredByPower: true };
      }
      const fullWake = await this.#deps.power.checkFullWake();
      if (!fullWake) {
        return { ran: "none", deferredByPower: true };
      }

      if (tidyDue) {
        const watch = watchBackgroundRun(this.#deps.power);
        let ok = false;
        try {
          ok = await this.#deps.runTidyUp();
        } catch {
          ok = false;
        } finally {
          watch.releaseHold();
        }
        const slept = !ok && watch.slept();
        const failures = ok || slept ? 0 : state.consecutiveTidyUpFailures + 1;
        await this.#deps.recordTidyUpOutcome({
          ok,
          slept,
          at: this.#deps.now ? this.#deps.now() : Date.now(),
          autoDisabled: !ok && !slept && failures >= MAX_CONSECUTIVE_FAILURES_TO_DISABLE,
        });
        return { ran: "tidy_up" };
      }

      const watch = watchBackgroundRun(this.#deps.power);
      let ok = false;
      try {
        ok = await this.#deps.runLookAround();
      } catch {
        ok = false;
      } finally {
        watch.releaseHold();
      }
      const slept = !ok && watch.slept();
      const failures = ok || slept ? 0 : state.consecutiveLookAroundFailures + 1;
      await this.#deps.recordLookAroundOutcome({
        ok,
        slept,
        at: this.#deps.now ? this.#deps.now() : Date.now(),
        autoDisabled: !ok && !slept && failures >= MAX_CONSECUTIVE_FAILURES_TO_DISABLE,
      });
      return { ran: "look_around" };
    } finally {
      this.#ticking = false;
    }
  }
}
