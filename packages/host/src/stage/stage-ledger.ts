import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface StageLedgerFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Minimal WAL entry persisted before moving a window onto the Stage virtual display (ADR-0139 §4.7).
 * First-record-wins per `windowId`: repeated switches within a session never overwrite the original frame.
 */
export interface StageLedgerEntry {
  windowId: string;
  pid: number;
  appName: string;
  bundleId?: string;
  originalFrame: StageLedgerFrame;
  wasMinimized?: boolean;
  wasFullScreen?: boolean;
  stagedAt: number;
}

export type StageLedgerRecordInput = Omit<StageLedgerEntry, "stagedAt"> & {
  stagedAt?: number;
};

export interface StageLedgerRecoveryResult {
  recovered: string[];
  failed: Array<{ windowId: string; error: string }>;
}

export interface StageLedgerOptions {
  /** Path to the WAL file (defaults to `~/.orbis/stage-ledger.json`). */
  filePath?: string;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (line: string) => void;
}

interface PersistedLedgerPayload {
  version: 1;
  entries: StageLedgerEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFrame(raw: unknown): StageLedgerFrame | undefined {
  if (!isRecord(raw)) return undefined;
  const { x, y, width, height } = raw;
  if (
    typeof x !== "number" || !Number.isFinite(x) ||
    typeof y !== "number" || !Number.isFinite(y) ||
    typeof width !== "number" || !Number.isFinite(width) || width <= 0 ||
    typeof height !== "number" || !Number.isFinite(height) || height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function parseEntry(raw: unknown): StageLedgerEntry | undefined {
  if (!isRecord(raw)) return undefined;
  const windowId = typeof raw.windowId === "string" ? raw.windowId.trim() : "";
  const pid = typeof raw.pid === "number" && Number.isFinite(raw.pid) && raw.pid > 0
    ? Math.round(raw.pid)
    : 0;
  const originalFrame = parseFrame(raw.originalFrame);
  const stagedAt = typeof raw.stagedAt === "number" && Number.isFinite(raw.stagedAt)
    ? Math.round(raw.stagedAt)
    : 0;
  if (!windowId || pid <= 0 || !originalFrame) return undefined;
  return {
    windowId,
    pid,
    appName: typeof raw.appName === "string" ? raw.appName : "",
    ...(typeof raw.bundleId === "string" && raw.bundleId.length > 0 ? { bundleId: raw.bundleId } : {}),
    originalFrame,
    ...(typeof raw.wasMinimized === "boolean" ? { wasMinimized: raw.wasMinimized } : {}),
    ...(typeof raw.wasFullScreen === "boolean" ? { wasFullScreen: raw.wasFullScreen } : {}),
    stagedAt,
  };
}

function cloneEntry(entry: StageLedgerEntry): StageLedgerEntry {
  return {
    ...entry,
    originalFrame: { ...entry.originalFrame },
  };
}

export function defaultStageLedgerPath(): string {
  return join(homedir(), ".orbis", "stage-ledger.json");
}

/**
 * Lean crash-safe WAL ledger tracking original window geometry before staging (ADR-0139 §4.7).
 * Uses atomic write-temp + rename persistence and enforces first-record-wins semantics per windowId.
 */
export class StageLedger {
  readonly #filePath: string;
  readonly #now: () => number;
  readonly #log: ((line: string) => void) | undefined;
  readonly #entries = new Map<string, StageLedgerEntry>();

  #loaded = false;
  #loadPromise: Promise<void> | undefined;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(options: StageLedgerOptions = {}) {
    this.#filePath = options.filePath ?? defaultStageLedgerPath();
    this.#now = options.now ?? Date.now;
    this.#log = options.log;
  }

  get filePath(): string {
    return this.#filePath;
  }

  async ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loadPromise ??= this.#loadFromDisk();
    await this.#loadPromise;
  }

  async #loadFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const items = isRecord(parsed) && Array.isArray(parsed.entries)
        ? parsed.entries
        : Array.isArray(parsed)
          ? parsed
          : [];
      for (const item of items) {
        const entry = parseEntry(item);
        if (entry && !this.#entries.has(entry.windowId)) {
          this.#entries.set(entry.windowId, entry);
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        this.#log?.(`StageLedger load failed (${this.#filePath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.#loaded = true;
    }
  }

  /**
   * Records a window's original frame before it is moved into Stage.
   * First-record-wins: if `windowId` is already recorded, returns the original entry unchanged.
   */
  async recordBeforeStage(input: StageLedgerRecordInput): Promise<StageLedgerEntry> {
    await this.ensureLoaded();
    const existing = this.#entries.get(input.windowId);
    if (existing) {
      return cloneEntry(existing);
    }
    const entry: StageLedgerEntry = {
      windowId: input.windowId,
      pid: Math.round(input.pid),
      appName: input.appName,
      ...(input.bundleId !== undefined && input.bundleId.length > 0 ? { bundleId: input.bundleId } : {}),
      originalFrame: {
        x: input.originalFrame.x,
        y: input.originalFrame.y,
        width: input.originalFrame.width,
        height: input.originalFrame.height,
      },
      ...(input.wasMinimized !== undefined ? { wasMinimized: input.wasMinimized } : {}),
      ...(input.wasFullScreen !== undefined ? { wasFullScreen: input.wasFullScreen } : {}),
      stagedAt: input.stagedAt ?? this.#now(),
    };
    this.#entries.set(entry.windowId, entry);
    await this.#persist();
    return cloneEntry(entry);
  }

  get(windowId: string): StageLedgerEntry | undefined {
    const entry = this.#entries.get(windowId);
    return entry ? cloneEntry(entry) : undefined;
  }

  list(): StageLedgerEntry[] {
    return [...this.#entries.values()].map(cloneEntry);
  }

  async remove(windowId: string): Promise<boolean> {
    await this.ensureLoaded();
    if (!this.#entries.delete(windowId)) {
      return false;
    }
    await this.#persist();
    return true;
  }

  /**
   * Restores all recorded windows via `restoreFn` and removes successfully recovered entries.
   * Entries whose restoration throws remain in the ledger so a subsequent recovery can retry.
   */
  async recoverAll(
    restoreFn: (entry: StageLedgerEntry) => Promise<void> | void,
  ): Promise<StageLedgerRecoveryResult> {
    await this.ensureLoaded();
    const snapshot = this.list();
    if (snapshot.length === 0) {
      return { recovered: [], failed: [] };
    }

    const recovered: string[] = [];
    const failed: Array<{ windowId: string; error: string }> = [];

    for (const entry of snapshot) {
      try {
        await restoreFn(cloneEntry(entry));
        this.#entries.delete(entry.windowId);
        recovered.push(entry.windowId);
      } catch (err) {
        failed.push({
          windowId: entry.windowId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (recovered.length > 0) {
      await this.#persist();
    }
    return { recovered, failed };
  }

  #persist(): Promise<void> {
    const task = async () => {
      const payload: PersistedLedgerPayload = {
        version: 1,
        entries: [...this.#entries.values()].map(cloneEntry),
      };
      const dir = dirname(this.#filePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${this.#filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      const serialized = `${JSON.stringify(payload, null, 2)}\n`;
      try {
        await writeFile(tmpPath, serialized, "utf8");
        await rename(tmpPath, this.#filePath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    };
    const next = this.#writeChain.then(task, task);
    this.#writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
