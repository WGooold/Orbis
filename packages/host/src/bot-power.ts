import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PMSET_BIN = "/usr/bin/pmset";
const PMSET_TIMEOUT_MS = 2_000;

/** Wait 2 minutes after wake before admitting scheduled background runs. */
export const WAKE_SETTLE_MS = 2 * 60 * 1000;
/** Wall-clock jump larger than this indicates host sleep/stall. */
export const SLEEP_GAP_MS = 10 * 1000;
const NOT_FULL_REUSE_MS = 5_000;
const UNKNOWN_FIRST_RETRY_MS = 60_000;
const UNKNOWN_MAX_RETRY_MS = 30 * 60_000;

export type MacosWakeReading = "full" | "dark" | "unlisted" | "failed";
export type PmsetRunner = (args: string[]) => Promise<string>;

export function parseSystemCapabilities(output: string): string[] | null {
  const match = /Current System Capabilities are:(.*)/.exec(output);
  return match?.[1] !== undefined ? match[1].trim().split(/\s+/).filter(Boolean) : null;
}

export function fullWakeOf(reading: MacosWakeReading): boolean | null {
  if (reading === "full") return true;
  if (reading === "dark") return false;
  return null;
}

const defaultPmsetRunner: PmsetRunner = async (args) => {
  const { stdout } = await execFileAsync(PMSET_BIN, args, {
    timeout: PMSET_TIMEOUT_MS,
    maxBuffer: 8 * 1024,
    encoding: "utf8",
  });
  return stdout;
};

let warnedUnread = false;

export async function readMacosWakeState(run: PmsetRunner = defaultPmsetRunner): Promise<MacosWakeReading> {
  try {
    const output = await run(["-g", "systemstate"]);
    const caps = parseSystemCapabilities(output);
    if (caps === null) {
      if (!warnedUnread) {
        warnedUnread = true;
        console.warn("[bot-power] pmset listed no system capabilities; scheduled bot runs will wait");
      }
      return "unlisted";
    }
    return caps.includes("Graphics") ? "full" : "dark";
  } catch {
    return "failed";
  }
}

export interface AwakeClock {
  now(): number;
  wallNow(): number;
  settled(settleMs?: number): boolean;
  suspends(): number;
  epoch(): number;
  sample(): void;
}

export function createAwakeClock(
  wallClock?: () => number,
  initialSettled = true,
): AwakeClock {
  const useMonotonic = wallClock === undefined;
  const readWall = wallClock ?? (() => Date.now());
  let lastWall = readWall();
  let lastMono = useMonotonic ? performance.now() : 0;
  let awakeMs = 0;
  let lastWakeAwakeMs = initialSettled ? -WAKE_SETTLE_MS : 0;
  let suspendCount = 0;
  let powerEpoch = 0;

  const sample = (): void => {
    const nowWall = readWall();
    const delta = nowWall - lastWall;
    lastWall = nowWall;
    if (delta <= 0) {
      if (useMonotonic) lastMono = performance.now();
      return;
    }
    if (useMonotonic) {
      const nowMono = performance.now();
      const monoDelta = nowMono - lastMono;
      lastMono = nowMono;
      // Compare wall-clock advancement against monotonic active time so normal
      // periodic scheduler ticks (>10s) are not misclassified as host sleep.
      if (delta - monoDelta > SLEEP_GAP_MS) {
        suspendCount += 1;
        powerEpoch += 1;
        lastWakeAwakeMs = awakeMs;
      } else {
        awakeMs += delta;
      }
      return;
    }
    if (delta > SLEEP_GAP_MS) {
      suspendCount += 1;
      powerEpoch += 1;
      lastWakeAwakeMs = awakeMs;
    } else {
      awakeMs += delta;
    }
  };

  return {
    now() {
      sample();
      return awakeMs;
    },
    wallNow() {
      return readWall();
    },
    settled(settleMs = WAKE_SETTLE_MS) {
      sample();
      return awakeMs - lastWakeAwakeMs >= settleMs;
    },
    suspends() {
      sample();
      return suspendCount;
    },
    epoch() {
      sample();
      return powerEpoch;
    },
    sample,
  };
}

export function holdMacosIdleSleep(): () => void {
  if (process.platform !== "darwin") return () => undefined;
  let child: ReturnType<typeof spawn> | null = null;
  try {
    child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], {
      stdio: "ignore",
      detached: false,
    });
    child.unref();
    child.on("error", () => undefined);
  } catch {
    child = null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      child?.kill("SIGTERM");
    } catch {
      // ignore
    }
    child = null;
  };
}

export interface BackgroundRunPower {
  settled(): boolean;
  checkFullWake(): Promise<boolean>;
  suspends(): number;
  epoch(): number;
  awakeNow(): number;
  wallNow(): number;
  holdAwake(): () => void;
}

export interface BackgroundRunWatch {
  awakeFor(): number;
  slept(): boolean;
  releaseHold(): void;
}

export function watchBackgroundRun(power: BackgroundRunPower): BackgroundRunWatch {
  const startAwake = power.awakeNow();
  const startWall = power.wallNow();
  const startSuspends = power.suspends();
  let release: (() => void) | null = power.holdAwake();
  return {
    awakeFor() {
      return power.awakeNow() - startAwake;
    },
    slept() {
      return (
        power.suspends() > startSuspends ||
        power.wallNow() - startWall - (power.awakeNow() - startAwake) > SLEEP_GAP_MS
      );
    },
    releaseHold() {
      const fn = release;
      release = null;
      try {
        fn?.();
      } catch {
        // ignore
      }
    },
  };
}

export function createBackgroundRunPower(options?: {
  platform?: NodeJS.Platform;
  clock?: AwakeClock;
  readWakeState?: () => Promise<MacosWakeReading>;
  holdAwake?: () => () => void;
  settleMs?: number;
}): BackgroundRunPower {
  const platform = options?.platform ?? process.platform;
  const clock = options?.clock ?? createAwakeClock();
  const readWakeState = options?.readWakeState ?? (() => readMacosWakeState());
  const holdAwake = options?.holdAwake ?? holdMacosIdleSleep;
  const settleMs = options?.settleMs ?? WAKE_SETTLE_MS;

  let inflight: { epoch: number; promise: Promise<boolean | null> } | null = null;
  let cached: { epoch: number; reading: MacosWakeReading; at: number } | null = null;
  let unknownRetryMs = 0;

  const readFullWake = async (): Promise<boolean | null> => {
    if (platform !== "darwin") return true;
    const ep = clock.epoch();
    if (inflight?.epoch === ep) return inflight.promise;
    const nowAwake = clock.now();
    if (cached?.epoch === ep) {
      if (cached.reading === "dark" && nowAwake - cached.at < NOT_FULL_REUSE_MS) return false;
      if (cached.reading === "unlisted" && nowAwake - cached.at < unknownRetryMs) return null;
    } else {
      unknownRetryMs = 0;
    }
    const promise = readWakeState().then((reading) => {
      cached = { epoch: ep, reading, at: clock.now() };
      unknownRetryMs =
        reading === "unlisted"
          ? Math.min(Math.max(unknownRetryMs * 2, UNKNOWN_FIRST_RETRY_MS), UNKNOWN_MAX_RETRY_MS)
          : 0;
      return fullWakeOf(reading);
    });
    const entry = { epoch: ep, promise };
    inflight = entry;
    void promise.finally(() => {
      if (inflight === entry) inflight = null;
    });
    return promise;
  };

  return {
    settled: () => clock.settled(settleMs),
    async checkFullWake() {
      if (!clock.settled(settleMs)) return false;
      const ep = clock.epoch();
      const full = (await readFullWake()) === true;
      return full && clock.settled(settleMs) && clock.epoch() === ep;
    },
    suspends: () => clock.suspends(),
    epoch: () => clock.epoch(),
    awakeNow: () => clock.now(),
    wallNow: () => clock.wallNow(),
    holdAwake,
  };
}
