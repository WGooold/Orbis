import { describe, expect, it, vi } from "vitest";
import {
  createAwakeClock,
  createBackgroundRunPower,
  parseSystemCapabilities,
  readMacosWakeState,
  WAKE_SETTLE_MS,
} from "./bot-power.js";
import {
  BotBackgroundScheduler,
  isLookAroundDue,
  isTidyUpDue,
  type BackgroundSchedulerState,
} from "./bot-background-scheduler.js";

function baseState(overrides: Partial<BackgroundSchedulerState> = {}): BackgroundSchedulerState {
  return {
    enabled: true,
    autoTidyUp: true,
    lookAroundEnabled: false,
    lookAroundIntervalMinutes: 120,
    botIdle: true,
    memoryLineCount: 40,
    lastTidyUpAt: 0,
    lastLookAroundAt: 0,
    consecutiveTidyUpFailures: 0,
    consecutiveLookAroundFailures: 0,
    hasActionableLookAroundSignals: false,
    ...overrides,
  };
}

describe("bot-power", () => {
  it("parses macOS pmset systemstate Graphics capability for full vs dark wake", async () => {
    const fullOut = "Current System Capabilities are: CPU Graphics Audio Network";
    const darkOut = "Current System Capabilities are: CPU Disk Network";
    expect(parseSystemCapabilities(fullOut)).toEqual(["CPU", "Graphics", "Audio", "Network"]);
    expect(await readMacosWakeState(async () => fullOut)).toBe("full");
    expect(await readMacosWakeState(async () => darkOut)).toBe("dark");
    expect(await readMacosWakeState(async () => "unexpected")).toBe("unlisted");
  });

  it("detects sleep gaps and enforces wake settle window", () => {
    let wall = 1_000_000;
    const clock = createAwakeClock(() => wall, true);
    expect(clock.settled()).toBe(true);
    // Simulate a 5-minute sleep jump
    wall += 5 * 60 * 1000;
    expect(clock.settled()).toBe(false);
    expect(clock.suspends()).toBe(1);
    // Advance awake in 5s steps for 2 minutes
    for (let i = 0; i < 25; i += 1) {
      wall += 5_000;
      clock.sample();
    }
    expect(clock.settled(WAKE_SETTLE_MS)).toBe(true);
  });
});

describe("BotBackgroundScheduler", () => {
  it("defers scheduled runs during macOS dark wake", async () => {
    const power = createBackgroundRunPower({
      platform: "darwin",
      clock: createAwakeClock(() => 10_000_000, true),
      readWakeState: async () => "dark",
      holdAwake: () => () => undefined,
    });
    const runTidyUp = vi.fn(async () => true);
    const scheduler = new BotBackgroundScheduler({
      power,
      now: () => 25 * 60 * 60 * 1000,
      readState: async () => baseState(),
      runTidyUp,
      runLookAround: async () => true,
      recordTidyUpOutcome: vi.fn(async () => undefined),
      recordLookAroundOutcome: vi.fn(async () => undefined),
    });

    const result = await scheduler.tick();
    expect(result).toEqual({ ran: "none", deferredByPower: true });
    expect(runTidyUp).not.toHaveBeenCalled();
  });

  it("runs nightly Tidy-up in full wake and auto-disables after 3 consecutive non-sleep failures", async () => {
    let failures = 0;
    let autoDisabled = false;
    const power = createBackgroundRunPower({
      platform: "darwin",
      clock: createAwakeClock(() => 10_000_000, true),
      readWakeState: async () => "full",
      holdAwake: () => () => undefined,
    });
    const scheduler = new BotBackgroundScheduler({
      power,
      now: () => 25 * 60 * 60 * 1000,
      readState: async () => baseState({ consecutiveTidyUpFailures: failures }),
      runTidyUp: async () => false,
      runLookAround: async () => true,
      recordTidyUpOutcome: async (outcome) => {
        if (!outcome.ok && !outcome.slept) failures += 1;
        if (outcome.autoDisabled) autoDisabled = true;
      },
      recordLookAroundOutcome: async () => undefined,
    });

    await scheduler.tick();
    expect(autoDisabled).toBe(false);
    await scheduler.tick();
    expect(autoDisabled).toBe(false);
    await scheduler.tick();
    expect(autoDisabled).toBe(true);
  });

  it("keeps Look around off by default and skips zero-token when no actionable signals exist", () => {
    const now = 10 * 60 * 60 * 1000;
    expect(isLookAroundDue(baseState({ lookAroundEnabled: false, hasActionableLookAroundSignals: true }), now)).toBe(false);
    expect(isLookAroundDue(baseState({ lookAroundEnabled: true, hasActionableLookAroundSignals: false }), now)).toBe(false);
    expect(isLookAroundDue(baseState({ lookAroundEnabled: true, hasActionableLookAroundSignals: true }), now)).toBe(true);
    expect(isTidyUpDue(baseState({ memoryLineCount: 95, lastTidyUpAt: now - 7 * 60 * 60 * 1000 }), now)).toBe(true);
  });
});
