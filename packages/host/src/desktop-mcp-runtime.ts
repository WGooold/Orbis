import { createHash } from "node:crypto";
import type { RemoteDesktopDisplay } from "@orbis/protocol";
import type {
  DesktopHelperInspectNode,
  DesktopHelperScreenshotRegion,
  DesktopHelperWindowBounds,
  DesktopHelperWindowInfo,
  DesktopHelperWindowsAction,
} from "./remote-desktop-helper-client.js";

export const DESKTOP_OBSERVATION_TTL_MS = 30_000;
export const MAX_DESKTOP_OBSERVATIONS = 64;
export const DESKTOP_SNAPSHOT_TTL_MS = 30_000;
export const MAX_DESKTOP_SNAPSHOTS = 16;
export const DEFAULT_HUMAN_TAKEOVER_IDLE_THRESHOLD_MS = 1_200;

export interface DesktopObservationRecord {
  observationId: string;
  displayId: string;
  originX: number;
  originY: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
  region?: DesktopHelperScreenshotRegion | undefined;
  frameHash: string;
  imageWidth: number;
  imageHeight: number;
  issuedAtMs: number;
}

export class DesktopObservationStore {
  readonly #records = new Map<string, DesktopObservationRecord>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  #seq = 0;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.#ttlMs = Math.max(1_000, opts.ttlMs ?? DESKTOP_OBSERVATION_TTL_MS);
    this.#maxEntries = Math.max(4, opts.maxEntries ?? MAX_DESKTOP_OBSERVATIONS);
  }

  issue(
    input: Omit<DesktopObservationRecord, "observationId" | "issuedAtMs">,
    nowMs: number,
  ): DesktopObservationRecord {
    this.#prune(nowMs);
    while (this.#records.size >= this.#maxEntries) {
      const oldestKey = this.#records.keys().next().value;
      if (oldestKey === undefined) break;
      this.#records.delete(oldestKey);
    }
    this.#seq += 1;
    const observationId = `obs_${this.#seq}_${input.frameHash.slice(0, 8)}`;
    const record: DesktopObservationRecord = {
      ...input,
      observationId,
      issuedAtMs: nowMs,
    };
    this.#records.set(observationId, record);
    return record;
  }

  getValid(
    observationId: string,
    nowMs: number,
    currentDisplay?: RemoteDesktopDisplay,
  ): DesktopObservationRecord {
    const trimmed = observationId.trim();
    const rec = this.#records.get(trimmed);
    if (!rec) {
      throw new Error(
        `Unknown observation_id '${observationId}'. Capture a fresh desktop_screenshot first.`,
      );
    }
    if (nowMs - rec.issuedAtMs > this.#ttlMs) {
      this.#records.delete(trimmed);
      throw new Error(
        `observation_id '${observationId}' expired (>${Math.round(this.#ttlMs / 1000)}s TTL). Capture a fresh desktop_screenshot first.`,
      );
    }
    if (
      currentDisplay &&
      (currentDisplay.id !== rec.displayId ||
        currentDisplay.width !== rec.displayWidth ||
        currentDisplay.height !== rec.displayHeight ||
        currentDisplay.originX !== rec.originX ||
        currentDisplay.originY !== rec.originY)
    ) {
      this.#records.delete(trimmed);
      throw new Error(
        `observation_id '${observationId}' is stale because display geometry changed. Capture a fresh desktop_screenshot first.`,
      );
    }
    return rec;
  }

  peek(observationId: string, nowMs: number): DesktopObservationRecord | undefined {
    const rec = this.#records.get(observationId.trim());
    if (!rec) return undefined;
    if (nowMs - rec.issuedAtMs > this.#ttlMs) {
      this.#records.delete(observationId.trim());
      return undefined;
    }
    return rec;
  }

  clear(): void {
    this.#records.clear();
  }

  #prune(nowMs: number): void {
    for (const [id, rec] of this.#records) {
      if (nowMs - rec.issuedAtMs > this.#ttlMs) {
        this.#records.delete(id);
      }
    }
  }
}

export interface DesktopInspectedElement {
  id: string;
  path: string;
  depth: number;
  role: string;
  subrole?: string;
  title: string;
  description?: string;
  value?: string;
  isSecure?: boolean;
  enabled: boolean;
  focused: boolean;
  bounds?: DesktopHelperWindowBounds;
  displayLocalBounds?: DesktopHelperWindowBounds;
  normX?: number;
  normY?: number;
  actions?: string[];
}

export interface DesktopInspectSnapshotRecord {
  snapshotId: string;
  displayId: string;
  window: DesktopHelperWindowInfo;
  dialogScoped: boolean;
  truncated: boolean;
  issuedAtMs: number;
  elementsById: Map<string, DesktopInspectedElement>;
  elements: DesktopInspectedElement[];
}

export class DesktopInspectSnapshotStore {
  readonly #snapshots = new Map<string, DesktopInspectSnapshotRecord>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  #seq = 0;

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.#ttlMs = Math.max(1_000, opts.ttlMs ?? DESKTOP_SNAPSHOT_TTL_MS);
    this.#maxEntries = Math.max(2, opts.maxEntries ?? MAX_DESKTOP_SNAPSHOTS);
  }

  issue(
    params: {
      display: RemoteDesktopDisplay;
      window: DesktopHelperWindowInfo;
      dialogScoped: boolean;
      truncated: boolean;
      rawNodes: DesktopHelperInspectNode[];
    },
    nowMs: number,
  ): DesktopInspectSnapshotRecord {
    this.#prune(nowMs);
    while (this.#snapshots.size >= this.#maxEntries) {
      const oldest = this.#snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.#snapshots.delete(oldest);
    }
    this.#seq += 1;
    const snapshotId = `snap_${this.#seq}`;
    const elements: DesktopInspectedElement[] = [];
    const elementsById = new Map<string, DesktopInspectedElement>();
    const disp = params.display;

    for (let idx = 0; idx < params.rawNodes.length; idx += 1) {
      const node = params.rawNodes[idx]!;
      const id = `e${idx + 1}`;
      let displayLocalBounds: DesktopHelperWindowBounds | undefined;
      let normX: number | undefined;
      let normY: number | undefined;

      if (node.bounds && node.bounds.width > 0 && node.bounds.height > 0) {
        const localX = node.bounds.x - disp.originX;
        const localY = node.bounds.y - disp.originY;
        displayLocalBounds = {
          x: Math.round(localX),
          y: Math.round(localY),
          width: Math.round(node.bounds.width),
          height: Math.round(node.bounds.height),
        };
        const cx = localX + node.bounds.width * 0.5;
        const cy = localY + node.bounds.height * 0.5;
        if (cx >= 0 && cx <= disp.width && cy >= 0 && cy <= disp.height) {
          normX = Math.round(((cx / Math.max(1, disp.width)) * 1000) * 10) / 10;
          normY = Math.round(((cy / Math.max(1, disp.height)) * 1000) * 10) / 10;
        }
      }

      const elem: DesktopInspectedElement = {
        id,
        path: node.path,
        depth: node.depth,
        role: node.role,
        ...(node.subrole ? { subrole: node.subrole } : {}),
        title: node.title,
        ...(node.description ? { description: node.description } : {}),
        ...(node.value ? { value: node.value } : {}),
        ...(node.isSecure ? { isSecure: true } : {}),
        enabled: node.enabled,
        focused: node.focused,
        ...(node.bounds ? { bounds: node.bounds } : {}),
        ...(displayLocalBounds ? { displayLocalBounds } : {}),
        ...(normX !== undefined ? { normX } : {}),
        ...(normY !== undefined ? { normY } : {}),
        ...(node.actions ? { actions: node.actions } : {}),
      };
      elements.push(elem);
      elementsById.set(id, elem);
    }

    const record: DesktopInspectSnapshotRecord = {
      snapshotId,
      displayId: disp.id,
      window: params.window,
      dialogScoped: params.dialogScoped,
      truncated: params.truncated,
      issuedAtMs: nowMs,
      elementsById,
      elements,
    };
    this.#snapshots.set(snapshotId, record);
    return record;
  }

  resolveElement(
    snapshotId: string,
    elementId: string,
    nowMs: number,
  ): { snapshot: DesktopInspectSnapshotRecord; element: DesktopInspectedElement } {
    const snap = this.#snapshots.get(snapshotId.trim());
    if (!snap) {
      throw new Error(
        `Unknown snapshot_id '${snapshotId}'. Run desktop_inspect with action='tree' first.`,
      );
    }
    if (nowMs - snap.issuedAtMs > this.#ttlMs) {
      this.#snapshots.delete(snapshotId.trim());
      throw new Error(
        `snapshot_id '${snapshotId}' expired (>${Math.round(this.#ttlMs / 1000)}s TTL). Run desktop_inspect with action='tree' again.`,
      );
    }
    const normalizedId = elementId.trim().replace(/^#/, "").toLowerCase();
    const elem = snap.elementsById.get(normalizedId);
    if (!elem) {
      throw new Error(
        `Element '${elementId}' not found in snapshot '${snapshotId}'. Available range: e1..e${snap.elements.length}.`,
      );
    }
    return { snapshot: snap, element: elem };
  }

  clear(): void {
    this.#snapshots.clear();
  }

  #prune(nowMs: number): void {
    for (const [id, snap] of this.#snapshots) {
      if (nowMs - snap.issuedAtMs > this.#ttlMs) {
        this.#snapshots.delete(id);
      }
    }
  }
}

/**
 * Generation-bound out-of-band preemptive stop controller (modeled on DiveMakeup & DeskDive `session_stop`).
 * Cancels any running `desktop_batch` or `desktop_wait` in <15ms without a finishing older call clearing a newer one.
 */
export class DesktopPreemptiveStopController {
  #nextGeneration = 0;
  #activeGeneration = 0;
  #activeController: AbortController | undefined;
  #stoppedCount = 0;

  register(parentSignal?: AbortSignal): { signal: AbortSignal; release: () => void } {
    if (parentSignal && this.#activeController?.signal === parentSignal) {
      return {
        signal: parentSignal,
        release: () => {},
      };
    }
    const controller = new AbortController();
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener("abort", () => controller.abort(parentSignal.reason), { once: true });
      }
    }
    if (this.#activeController && !this.#activeController.signal.aborted) {
      this.#activeController.abort(new Error("Preempted by a newer desktop operation"));
    }
    this.#nextGeneration += 1;
    const myGen = this.#nextGeneration;
    this.#activeGeneration = myGen;
    this.#activeController = controller;

    return {
      signal: controller.signal,
      release: () => {
        if (this.#activeGeneration === myGen) {
          this.#activeGeneration = 0;
          this.#activeController = undefined;
        }
      },
    };
  }

  preempt(): { preemptedInFlight: boolean; stoppedCount: number } {
    const hadActive = this.#activeController !== undefined && !this.#activeController.signal.aborted;
    const ctrl = this.#activeController;
    this.#activeGeneration = 0;
    this.#activeController = undefined;
    this.#stoppedCount += 1;
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(new Error("Stopped by desktop_stop"));
    }
    return {
      preemptedInFlight: hadActive,
      stoppedCount: this.#stoppedCount,
    };
  }
}

export function computeImageFallbackHash(imageBytes: Uint8Array): string {
  return createHash("sha256").update(imageBytes).digest("hex").slice(0, 16);
}

/**
 * Normalizes a region rect into display-local logical coordinates (`0..display.width`, `0..display.height`).
 */
export function normalizeRegionToDisplayLocal(
  region: DesktopHelperScreenshotRegion,
  display: RemoteDesktopDisplay,
): DesktopHelperScreenshotRegion {
  let lx = region.x;
  let ly = region.y;
  if (
    (lx < 0 || lx >= display.width || ly < 0 || ly >= display.height) &&
    lx >= display.originX &&
    lx < display.originX + display.width &&
    ly >= display.originY &&
    ly < display.originY + display.height
  ) {
    lx -= display.originX;
    ly -= display.originY;
  }
  const clampedX = Math.max(0, Math.min(display.width - 1, lx));
  const clampedY = Math.max(0, Math.min(display.height - 1, ly));
  const clampedW = Math.max(1, Math.min(display.width - clampedX, region.width));
  const clampedH = Math.max(1, Math.min(display.height - clampedY, region.height));
  return { x: clampedX, y: clampedY, width: clampedW, height: clampedH };
}

/**
 * Projects normalized `[0..1000]` coordinates captured inside a cropped `region` (via `observation_id` or explicit `region`)
 * back onto full-display `[0..1000]` or display-local logical coordinates so cropped-region clicks land cleanly.
 */
export function projectRegionCoordinatesToFullDisplay(
  display: RemoteDesktopDisplay,
  region: DesktopHelperScreenshotRegion | undefined,
  coords: { normX?: number | undefined; normY?: number | undefined; x?: number | undefined; y?: number | undefined },
): { normX?: number; normY?: number; x?: number; y?: number } {
  if (!region) {
    return {
      ...(coords.normX !== undefined ? { normX: coords.normX } : {}),
      ...(coords.normY !== undefined ? { normY: coords.normY } : {}),
      ...(coords.x !== undefined ? { x: coords.x } : {}),
      ...(coords.y !== undefined ? { y: coords.y } : {}),
    };
  }
  const localReg = normalizeRegionToDisplayLocal(region, display);
  if (coords.normX !== undefined || coords.normY !== undefined) {
    if (coords.normX === undefined || coords.normY === undefined) {
      return {
        ...(coords.normX !== undefined ? { normX: coords.normX } : {}),
        ...(coords.normY !== undefined ? { normY: coords.normY } : {}),
      };
    }
    if (
      !Number.isFinite(coords.normX) ||
      !Number.isFinite(coords.normY) ||
      coords.normX < 0 ||
      coords.normX > 1000 ||
      coords.normY < 0 ||
      coords.normY > 1000
    ) {
      throw new Error(
        `Region-scoped normalized coordinates (${String(coords.normX)}, ${String(coords.normY)}) must be within [0, 1000]`,
      );
    }
    const fullLocalX = localReg.x + (coords.normX / 1000) * localReg.width;
    const fullLocalY = localReg.y + (coords.normY / 1000) * localReg.height;
    return {
      x: Math.min(display.width, Math.max(0, fullLocalX)),
      y: Math.min(display.height, Math.max(0, fullLocalY)),
    };
  }
  return {
    ...(coords.x !== undefined ? { x: coords.x } : {}),
    ...(coords.y !== undefined ? { y: coords.y } : {}),
  };
}

// ── Skydive-Grade MCP Tool Argument & Output Contracts ──

export interface DesktopMcpWindowsArgs {
  action: DesktopHelperWindowsAction;
  window_id?: string;
  pid?: number;
  app_name?: string;
  title?: string;
  include_minimized?: boolean;
  bounds?: Partial<DesktopHelperWindowBounds>;
  url?: string;
  app?: string;
}

export interface DesktopMcpInspectArgs {
  action?: "tree" | "press" | "focus" | "set_value";
  window_id?: string;
  pid?: number;
  app_name?: string;
  title?: string;
  max_depth?: number;
  max_nodes?: number;
  query?: string;
  snapshot_id?: string;
  element_id?: string;
  value?: string;
  fallback_click?: boolean;
}

export interface DesktopMcpAnnotateShapeInput {
  kind: "circle" | "box" | "arrow" | "label";
  norm_x?: number;
  norm_y?: number;
  x?: number;
  y?: number;
  end_norm_x?: number;
  end_norm_y?: number;
  end_x?: number;
  end_y?: number;
  width?: number;
  height?: number;
  norm_width?: number;
  norm_height?: number;
  radius?: number;
  snapshot_id?: string;
  element_id?: string;
  color?: "blue" | "red" | "green" | "amber" | "purple" | "white";
  label?: string;
}

export interface DesktopMcpAnnotateArgs {
  display_id?: string;
  observation_id?: string;
  region?: DesktopHelperScreenshotRegion;
  clear?: boolean;
  ttl_ms?: number;
  shapes?: DesktopMcpAnnotateShapeInput[];
}

export interface DesktopMcpWaitArgs {
  condition: "changed" | "stable" | "ui_present" | "ui_absent";
  display_id?: string;
  observation_id?: string;
  region?: DesktopHelperScreenshotRegion;
  timeout_ms?: number;
  stable_ms?: number;
  poll_ms?: number;
  text?: string;
  role?: string;
  app_name?: string;
  pid?: number;
  include_screenshot?: boolean;
}

export interface DesktopMcpWaitOutput {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  condition: DesktopMcpWaitArgs["condition"];
  imageBase64?: string;
  mimeType?: "image/jpeg" | "image/png";
  metadata: Record<string, unknown>;
}

export type DesktopMcpBatchStep =
  | {
      type: "mouse";
      action: "move" | "click" | "double_click" | "down" | "up" | "drag" | "scroll";
      display_id?: string;
      observation_id?: string;
      region?: DesktopHelperScreenshotRegion;
      norm_x?: number;
      norm_y?: number;
      x?: number;
      y?: number;
      end_norm_x?: number;
      end_norm_y?: number;
      end_x?: number;
      end_y?: number;
      duration_ms?: number;
      steps?: number;
      button?: "left" | "right" | "middle";
      scroll_x?: number;
      scroll_y?: number;
      modifiers?: string[];
    }
  | {
      type: "keyboard";
      action: "type" | "press" | "hotkey";
      text?: string;
      key?: string;
      keys?: string[];
      modifiers?: string[];
      target_window?: string;
      allow_secure_field?: boolean;
    }
  | {
      type: "window";
      action: "activate" | "minimize" | "restore" | "close" | "move_resize" | "open_url" | "launch_app";
      window_id?: string;
      pid?: number;
      app_name?: string;
      title?: string;
      bounds?: Partial<DesktopHelperWindowBounds>;
      url?: string;
      app?: string;
    }
  | {
      type: "inspect_action";
      action: "press" | "focus" | "set_value";
      snapshot_id: string;
      element_id: string;
      value?: string;
      fallback_click?: boolean;
    }
  | {
      type: "annotate";
      display_id?: string;
      clear?: boolean;
      ttl_ms?: number;
      shapes?: DesktopMcpAnnotateShapeInput[];
    }
  | {
      type: "wait";
      wait_ms: number;
    };

export interface DesktopMcpBatchArgs {
  steps: DesktopMcpBatchStep[];
  display_id?: string;
  observation_id?: string;
  region?: DesktopHelperScreenshotRegion;
  interval_ms?: number;
  dry_run?: boolean;
  respect_human_input?: boolean;
  observe_after?: boolean;
  wait_after?: {
    condition: "changed" | "stable" | "ui_present" | "ui_absent";
    timeout_ms?: number;
    stable_ms?: number;
    text?: string;
    role?: string;
  };
}

export interface DesktopMcpBatchOutput {
  ok: boolean;
  dryRun: boolean;
  completedSteps: number;
  totalSteps: number;
  stoppedReason?: string;
  imageBase64?: string;
  mimeType?: "image/jpeg" | "image/png";
  summary: Record<string, unknown>;
}

export interface DesktopMcpStopArgs {
  clear_annotations?: boolean;
}
