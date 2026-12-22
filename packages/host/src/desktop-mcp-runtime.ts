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
export const DEFAULT_INLINE_ELEMENT_TABLE_LIMIT = 60;
export const MAX_INLINE_ELEMENT_TABLE_LIMIT = 150;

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
  snapshotId?: string | undefined;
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

export function normalizeInspectedElementId(rawElementId: string): string {
  const cleaned = rawElementId.trim().replace(/^#+/, "").toLowerCase();
  if (/^\d+$/.test(cleaned)) {
    return `e${cleaned}`;
  }
  return cleaned;
}

export class DesktopInspectSnapshotStore {
  readonly #snapshots = new Map<string, DesktopInspectSnapshotRecord>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  #seq = 0;
  #latestSnapshotId: string | undefined;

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
      if (this.#latestSnapshotId === oldest) {
        this.#latestSnapshotId = undefined;
      }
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
    this.#latestSnapshotId = snapshotId;
    return record;
  }

  peekLatest(nowMs: number, displayId?: string): DesktopInspectSnapshotRecord | undefined {
    this.#prune(nowMs);
    if (displayId) {
      let best: DesktopInspectSnapshotRecord | undefined;
      for (const snap of this.#snapshots.values()) {
        if (snap.displayId === displayId) {
          best = snap;
        }
      }
      if (best) return best;
    }
    if (this.#latestSnapshotId) {
      const latest = this.#snapshots.get(this.#latestSnapshotId);
      if (latest) return latest;
    }
    let fallback: DesktopInspectSnapshotRecord | undefined;
    for (const snap of this.#snapshots.values()) {
      fallback = snap;
    }
    return fallback;
  }

  resolveElement(
    snapshotId: string | undefined,
    elementId: string,
    nowMs: number,
    preferredDisplayId?: string,
  ): { snapshot: DesktopInspectSnapshotRecord; element: DesktopInspectedElement } {
    this.#prune(nowMs);
    const trimmedSnap = (snapshotId ?? "").trim();
    let snap: DesktopInspectSnapshotRecord | undefined;
    if (!trimmedSnap || trimmedSnap.toLowerCase() === "latest") {
      snap = this.peekLatest(nowMs, preferredDisplayId);
      if (!snap) {
        throw new Error(
          `No active accessibility snapshot available for element '${elementId}'. Capture desktop_screenshot or run desktop_inspect first.`,
        );
      }
    } else {
      snap = this.#snapshots.get(trimmedSnap);
      if (!snap) {
        throw new Error(
          `Unknown or expired snapshot_id '${snapshotId}'. Capture desktop_screenshot or run desktop_inspect(action='tree') again.`,
        );
      }
    }

    const normalizedId = normalizeInspectedElementId(elementId);
    const elem = snap.elementsById.get(normalizedId);
    if (!elem) {
      throw new Error(
        `Element '${elementId}' not found in snapshot '${snap.snapshotId}'. Available range: e1..e${snap.elements.length}.`,
      );
    }
    return { snapshot: snap, element: elem };
  }

  clear(): void {
    this.#snapshots.clear();
    this.#latestSnapshotId = undefined;
  }

  #prune(nowMs: number): void {
    for (const [id, snap] of this.#snapshots) {
      if (nowMs - snap.issuedAtMs > this.#ttlMs) {
        this.#snapshots.delete(id);
        if (this.#latestSnapshotId === id) {
          this.#latestSnapshotId = undefined;
        }
      }
    }
  }
}

const ACTIONABLE_ROLE_KEYWORDS = [
  "button",
  "textfield",
  "textarea",
  "searchfield",
  "securetextfield",
  "combobox",
  "checkbox",
  "radiobutton",
  "menuitem",
  "menubutton",
  "popupbutton",
  "link",
  "tab",
  "slider",
  "incrementor",
  "disclosure",
  "document",
  "edit",
  "cell",
  "row",
];

function isPriorityInteractiveElement(el: DesktopInspectedElement): boolean {
  if (el.focused || el.isSecure) return true;
  if (el.actions && el.actions.length > 0) return true;
  const r = el.role.toLowerCase();
  return ACTIONABLE_ROLE_KEYWORDS.some((kw) => r.includes(kw));
}

function cleanSingleLineText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "").replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Formats an inspected accessibility snapshot into Freefall-style compact single-line entries
 * (`#e1 AXButton "Deploy Now" @235.4,224.0 [focused] [in dialog]`) aligned to the exact `[0..1000]`
 * coordinate space of the accompanying screenshot (full display or cropped `region`).
 */
export function formatFreefallElementTable(
  snapshot: DesktopInspectSnapshotRecord,
  options: {
    display: RemoteDesktopDisplay;
    region?: DesktopHelperScreenshotRegion | undefined;
    limit?: number | undefined;
  },
): { lines: string[]; visibleCount: number; truncated: boolean } {
  const maxItems = Math.max(
    1,
    Math.min(MAX_INLINE_ELEMENT_TABLE_LIMIT, Math.round(options.limit ?? DEFAULT_INLINE_ELEMENT_TABLE_LIMIT)),
  );
  const localReg = options.region ? normalizeRegionToDisplayLocal(options.region, options.display) : undefined;
  const frameX = localReg ? localReg.x : 0;
  const frameY = localReg ? localReg.y : 0;
  const frameW = Math.max(1, localReg ? localReg.width : options.display.width);
  const frameH = Math.max(1, localReg ? localReg.height : options.display.height);

  interface CandidateItem {
    index: number;
    priority: number;
    line: string;
  }

  const candidates: CandidateItem[] = [];
  for (let i = 0; i < snapshot.elements.length; i += 1) {
    const el = snapshot.elements[i]!;
    const b = el.displayLocalBounds;
    let coordSuffix = "";
    if (b && b.width > 0 && b.height > 0) {
      const cx = b.x + b.width * 0.5;
      const cy = b.y + b.height * 0.5;
      if (cx < frameX || cx > frameX + frameW || cy < frameY || cy > frameY + frameH) {
        continue;
      }
      const nx = Math.round(((cx - frameX) / frameW) * 1000 * 10) / 10;
      const ny = Math.round(((cy - frameY) / frameH) * 1000 * 10) / 10;
      coordSuffix = ` @${nx},${ny}`;
    } else if (localReg) {
      continue;
    }

    const label = cleanSingleLineText(el.title || el.description || "", 60);
    const val = el.value ? cleanSingleLineText(el.value, 48) : "";
    let line = `#${el.id} ${el.role}`;
    if (label) {
      line += ` ${JSON.stringify(label)}`;
    }
    if (val && val !== label) {
      line += ` = ${JSON.stringify(val)}`;
    }
    line += coordSuffix;
    const flags: string[] = [];
    if (el.focused) flags.push("focused");
    if (el.isSecure) flags.push("secure");
    if (!el.enabled) flags.push("disabled");
    if (snapshot.dialogScoped) flags.push("in dialog");
    if (flags.length > 0) {
      line += ` [${flags.join(", ")}]`;
    }

    const priority = (el.focused ? 4 : 0) + (isPriorityInteractiveElement(el) ? 2 : 0) + (el.enabled ? 1 : 0);
    candidates.push({ index: i, priority, line });
  }

  const visibleCount = candidates.length;
  let selected = candidates;
  if (candidates.length > maxItems) {
    selected = [...candidates]
      .sort((a, b) => b.priority - a.priority || a.index - b.index)
      .slice(0, maxItems)
      .sort((a, b) => a.index - b.index);
  }

  return {
    lines: selected.map((c) => c.line),
    visibleCount,
    truncated: snapshot.truncated || visibleCount > maxItems,
  };
}

/**
 * Blocks session-lethal OS chords (lock screen, logout, Force Quit) in all modes, and
 * blocks global desktop/window-manager shortcuts in `background: true` mode so keys stay inside the target app
 * (ported from `FreefallClient/Executor.swift` `sessionChords` & `appOnlyChords`).
 */
export function checkForbiddenKeyChord(params: {
  key: string;
  modifiers?: readonly string[] | undefined;
  platform?: NodeJS.Platform | undefined;
  background?: boolean | undefined;
}): string | undefined {
  const plat = params.platform ?? process.platform;
  const normMod = (raw: string): string | undefined => {
    const t = raw.trim().toLowerCase();
    if (t === "shift" || t === "shiftleft" || t === "shiftright") return "shift";
    if (t === "ctrl" || t === "control" || t === "controlleft" || t === "controlright") return "ctrl";
    if (t === "alt" || t === "opt" || t === "option" || t === "altleft" || t === "altright") return "alt";
    if (t === "meta" || t === "cmd" || t === "command" || t === "win" || t === "super") return "meta";
    return undefined;
  };

  const mods = new Set<string>();
  for (const m of params.modifiers ?? []) {
    const nm = normMod(m);
    if (nm) mods.add(nm);
  }
  const keyLower = params.key.trim().toLowerCase();
  const normalizedKey = keyLower === "esc" ? "escape" : keyLower === "spacebar" || keyLower === " " ? "space" : keyLower;
  if (mods.size === 0) return undefined;

  const chordSig = `${[...mods].sort().join("+")}+${normalizedKey}`;

  if (plat === "darwin") {
    const macSessionChords = new Set([
      "ctrl+meta+q",
      "meta+shift+q",
      "alt+meta+shift+q",
      "alt+meta+escape",
      "alt+meta+shift+escape",
    ]);
    if (macSessionChords.has(chordSig)) {
      return "session_chord_refused: system lock/logout/Force-Quit shortcut is blocked for safety.";
    }
    if (params.background) {
      const macAppOnlyBlocked = new Set([
        "meta+space",
        "alt+meta+space",
        "meta+tab",
        "meta+shift+tab",
        "alt+meta+d",
        "meta+f5",
        "alt+meta+f5",
        "ctrl+f2",
        "ctrl+f3",
        "ctrl+f8",
        "meta+shift+3",
        "meta+shift+4",
        "meta+shift+5",
        "ctrl+meta+shift+3",
        "ctrl+meta+shift+4",
        "ctrl+meta+shift+5",
      ]);
      if (macAppOnlyBlocked.has(chordSig)) {
        return `background_system_chord_refused: global system shortcut (${chordSig}) cannot be sent in background mode; switch to foreground mode or use desktop_windows.`;
      }
    }
  } else if (plat === "win32") {
    if (chordSig === "meta+l") {
      return "session_chord_refused: Windows lock-screen shortcut (Win+L) is blocked for safety.";
    }
    if (params.background) {
      const winAppOnlyBlocked = new Set([
        "alt+tab",
        "alt+shift+tab",
        "meta+tab",
        "meta+d",
        "meta+r",
      ]);
      if (winAppOnlyBlocked.has(chordSig)) {
        return `background_system_chord_refused: global system shortcut (${chordSig}) cannot be sent in background mode; switch to foreground mode or use desktop_windows.`;
      }
    }
  }
  return undefined;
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

// ── Skydive & Freefall-Aligned MCP Tool Argument & Output Contracts (ADR-0123 / ADR-0127) ──

export type DesktopExecutionMode = "drive" | "background" | "guide" | "dry_run";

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
  background?: boolean;
  wait_for_window?: boolean;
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
  background?: boolean;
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
  condition?: "changed" | "stable" | "ui_present" | "ui_absent" | "delay";
  duration_ms?: number;
  seconds?: number;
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
  condition: NonNullable<DesktopMcpWaitArgs["condition"]>;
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
      snapshot_id?: string;
      element_id?: string;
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
      background?: boolean;
      target_pid?: number;
      window_id?: string;
      check_occlusion?: boolean;
    }
  | {
      type: "keyboard";
      action: "type" | "press" | "hotkey";
      text?: string;
      key?: string;
      keys?: string[];
      modifiers?: string[];
      target_window?: string;
      snapshot_id?: string;
      element_id?: string;
      background?: boolean;
      target_pid?: number;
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
      background?: boolean;
    }
  | {
      type: "inspect_action";
      action: "press" | "focus" | "set_value";
      snapshot_id?: string;
      element_id: string;
      value?: string;
      fallback_click?: boolean;
      background?: boolean;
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
  steps?: DesktopMcpBatchStep[];
  /** Freefall-style compact line commands & instant natural phrases (e.g. `["click #e2", "type \"hello\"", "press Enter"]`). */
  commands?: string[];
  /** Execution mode: 'drive' (foreground cursor), 'background' (non-intrusive AX / PID events), 'guide' (annotate only), or 'dry_run'. */
  mode?: DesktopExecutionMode;
  /** Shorthand for `mode: "background"` — runs without moving the physical pointer or stealing foreground focus. */
  background?: boolean;
  snapshot_id?: string;
  target_pid?: number;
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

// ── Freefall Line DSL & `instant.py` Zero-Model Command Parser (ADR-0127) ──

const INSTANT_WORD_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
};

function tokenizeCommandLine(raw: string): Array<{ text: string; quoted: boolean }> {
  const tokens: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
    if (i >= raw.length) break;
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let buf = "";
      let closed = false;
      while (i < raw.length) {
        const c = raw[i]!;
        if (c === "\\" && i + 1 < raw.length) {
          const next = raw[i + 1]!;
          if (next === "n") buf += "\n";
          else if (next === "t") buf += "\t";
          else if (next === "r") buf += "\r";
          else buf += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        buf += c;
        i += 1;
      }
      if (!closed) {
        throw new Error(`Unterminated quoted string in command: ${raw}`);
      }
      tokens.push({ text: buf, quoted: true });
    } else {
      const start = i;
      while (i < raw.length && !/\s/.test(raw[i]!)) i += 1;
      tokens.push({ text: raw.slice(start, i), quoted: false });
    }
  }
  return tokens;
}

function isElementToken(tok: { text: string; quoted: boolean } | undefined): string | undefined {
  if (!tok || tok.quoted) return undefined;
  const m = /^#?(?:e(\d+)|#(\d+))$/i.exec(tok.text.trim()) ?? (tok.text.startsWith("#") ? /^#(\d+)$/.exec(tok.text.trim()) : null);
  if (!m) return undefined;
  const num = m[1] ?? m[2];
  return num ? `e${num}` : undefined;
}

function parseFiniteNum(tok: { text: string; quoted: boolean } | undefined): number | undefined {
  if (!tok || tok.quoted) return undefined;
  const v = Number(tok.text);
  return Number.isFinite(v) ? v : undefined;
}

const KNOWN_MODIFIER_NAMES = new Set([
  "cmd",
  "command",
  "meta",
  "win",
  "super",
  "ctrl",
  "control",
  "alt",
  "opt",
  "option",
  "shift",
]);

function parseChordOrSingleKey(rawExpr: string): DesktopMcpBatchStep {
  const parts = rawExpr
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new Error(`Empty key expression '${rawExpr}'`);
  }
  if (parts.length === 1) {
    return { type: "keyboard", action: "press", key: parts[0]! };
  }
  const hasMod = parts.some((p) => KNOWN_MODIFIER_NAMES.has(p.toLowerCase()));
  if (!hasMod) {
    throw new Error(`Invalid key chord '${rawExpr}': expected modifier+key (e.g. cmd+c or ctrl+shift+p)`);
  }
  return { type: "keyboard", action: "hotkey", keys: parts };
}

/**
 * Parses Freefall-style compact line commands (`click #e2`, `type #e1 "hello"`, `click 450 320`, `press cmd+k`)
 * and Freefall `instant.py` natural phrases (`scroll down 3`, `page down`, `next tab`, `zoom in`, `open "Safari"`)
 * into validated `DesktopMcpBatchStep[]`.
 */
export function parseFreefallCommands(
  commands: readonly string[],
  options: {
    platform?: NodeJS.Platform | undefined;
    displayHeight?: number | undefined;
    defaultSnapshotId?: string | undefined;
  } = {},
): DesktopMcpBatchStep[] {
  const plat = options.platform ?? process.platform;
  const primaryMod = plat === "darwin" ? "cmd" : "ctrl";
  const pagePx = Math.max(120, Math.round((options.displayHeight ?? 900) * 0.85));
  const snapField = options.defaultSnapshotId ? { snapshot_id: options.defaultSnapshotId } : {};
  const out: DesktopMcpBatchStep[] = [];

  for (let idx = 0; idx < commands.length; idx += 1) {
    const rawLine = (commands[idx] ?? "").trim();
    if (!rawLine) continue;
    const stripped = rawLine
      .replace(/^(?:please\s+|hey\s+orbis[,\s]+|orbis[,\s]+|can you\s+|could you\s+)+/i, "")
      .replace(/\s+please[.!]*$/i, "")
      .trim();

    // 1. Instant natural shortcuts (`freefall/instant.py` parity)
    if (/^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?next\s+tab$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: ["ctrl", "Tab"] });
      continue;
    }
    if (/^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(?:previous|prev)\s+tab$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: ["ctrl", "shift", "Tab"] });
      continue;
    }
    const zoomMatch = /^zoom\s+(in|out)$/i.exec(stripped);
    if (zoomMatch) {
      out.push({
        type: "keyboard",
        action: "hotkey",
        keys: [primaryMod, zoomMatch[1]!.toLowerCase() === "in" ? "=" : "-"],
      });
      continue;
    }
    if (/^(?:open\s+)?(?:a\s+)?new\s+tab$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "t"] });
      continue;
    }
    if (/^close\s+(?:this\s+|the\s+)?tab$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "w"] });
      continue;
    }
    if (/^(?:reload|refresh)(?:\s+(?:the|this)\s+page)?$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "r"] });
      continue;
    }
    if (/^(?:find|find\s+(?:on|in)\s+(?:this\s+|the\s+)?page|(?:open|show)\s+(?:the\s+)?find(?:\s+bar)?)$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "f"] });
      continue;
    }
    if (/^(?:go\s+)?back(?:\s+a\s+page)?$/i.test(stripped)) {
      out.push({
        type: "keyboard",
        action: "hotkey",
        keys: plat === "darwin" ? ["cmd", "["] : ["alt", "ArrowLeft"],
      });
      continue;
    }
    if (/^go\s+forward$/i.test(stripped)) {
      out.push({
        type: "keyboard",
        action: "hotkey",
        keys: plat === "darwin" ? ["cmd", "]"] : ["alt", "ArrowRight"],
      });
      continue;
    }
    if (/^undo(?:\s+(?:that|it|this))?$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "z"] });
      continue;
    }
    if (/^redo(?:\s+(?:that|it|this))?$/i.test(stripped)) {
      out.push({
        type: "keyboard",
        action: "hotkey",
        keys: plat === "darwin" ? ["cmd", "shift", "z"] : ["ctrl", "y"],
      });
      continue;
    }
    if (/^select\s+all$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "a"] });
      continue;
    }
    if (/^copy$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "c"] });
      continue;
    }
    if (/^paste$/i.test(stripped)) {
      out.push({ type: "keyboard", action: "hotkey", keys: [primaryMod, "v"] });
      continue;
    }

    const pageKeyMatch = /^page\s+(up|down)$/i.exec(stripped);
    if (pageKeyMatch) {
      const sign = pageKeyMatch[1]!.toLowerCase() === "down" ? -1 : 1;
      out.push({ type: "mouse", action: "scroll", scroll_x: 0, scroll_y: sign * pagePx });
      continue;
    }
    const pageScrollMatch =
      /^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(?:(half)\s+(?:a\s+|of\s+a\s+)?|(a|an|one|two|three|four|five|\d{1,2})\s+(?:full\s+|whole\s+|entire\s+)?)(?:page|screen)s?$/i.exec(
        stripped,
      );
    if (pageScrollMatch) {
      const dir = pageScrollMatch[1]!.toLowerCase() === "down" ? -1 : 1;
      const mult = pageScrollMatch[2]
        ? 0.5
        : (INSTANT_WORD_NUMBERS[pageScrollMatch[3]!.toLowerCase()] ?? Math.min(10, Math.max(1, Number(pageScrollMatch[3]))));
      out.push({ type: "mouse", action: "scroll", scroll_x: 0, scroll_y: Math.round(dir * pagePx * mult) });
      continue;
    }
    const dirScrollMatch =
      /^scroll\s+(up|down|left|right)(?:\s+(?:by\s+)?(\d{1,2})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+little|a\s+lot|more))?$/i.exec(
        stripped,
      );
    if (dirScrollMatch) {
      const dir = dirScrollMatch[1]!.toLowerCase();
      const countRaw = dirScrollMatch[2];
      const qual = dirScrollMatch[3]?.toLowerCase() ?? "";
      const notches = countRaw
        ? Math.min(30, Math.max(1, Number(countRaw)))
        : qual.includes("little")
          ? 1
          : qual.includes("lot")
            ? 8
            : 3;
      const delta = notches * 120;
      if (dir === "down" || dir === "up") {
        out.push({ type: "mouse", action: "scroll", scroll_x: 0, scroll_y: dir === "down" ? -delta : delta });
      } else {
        out.push({ type: "mouse", action: "scroll", scroll_x: dir === "right" ? -delta : delta, scroll_y: 0 });
      }
      continue;
    }

    // 2. Tokenized Freefall line DSL (`click #e2`, `type #e1 "hello"`, `click 450 220`, `press cmd+k`, `open "Safari"`)
    let tokens: Array<{ text: string; quoted: boolean }>;
    try {
      tokens = tokenizeCommandLine(stripped);
    } catch (err) {
      throw new Error(`Command #${idx + 1} (${rawLine}): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (tokens.length === 0) continue;
    const verb = tokens[0]!.text.toLowerCase();

    if (verb === "click" || verb === "left_click" || verb === "right_click" || verb === "right" || verb === "middle_click" || verb === "double" || verb === "double_click" || verb === "move" || verb === "hover" || verb === "down" || verb === "up") {
      const button: "left" | "right" | "middle" =
        verb === "right_click" || verb === "right" ? "right" : verb === "middle_click" ? "middle" : "left";
      const mouseAction: "click" | "double_click" | "move" | "down" | "up" =
        verb === "double" || verb === "double_click"
          ? "double_click"
          : verb === "move" || verb === "hover"
            ? "move"
            : verb === "down"
              ? "down"
              : verb === "up"
                ? "up"
                : "click";

      const elId = isElementToken(tokens[1]);
      if (elId) {
        if (mouseAction === "click" && button === "left") {
          out.push({
            type: "inspect_action",
            action: "press",
            ...snapField,
            element_id: elId,
            fallback_click: true,
          });
        } else {
          out.push({
            type: "mouse",
            action: mouseAction,
            button,
            ...snapField,
            element_id: elId,
          });
        }
        continue;
      }

      if (tokens.length === 1 && (mouseAction === "click" || mouseAction === "double_click")) {
        out.push({ type: "mouse", action: mouseAction, button });
        continue;
      }

      // Support `@normX,normY` (from element_table), explicit logical pixels (`click px X Y` or `click Xpx Ypx`),
      // and default `[0..1000]` normalized coordinates (`click X Y`).
      const atCoordMatch = !tokens[1]?.quoted ? /^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(tokens[1]?.text ?? "") : null;
      if (atCoordMatch) {
        out.push({
          type: "mouse",
          action: mouseAction,
          button,
          norm_x: Number(atCoordMatch[1]),
          norm_y: Number(atCoordMatch[2]),
        });
        continue;
      }

      if (!tokens[1]?.quoted && /^(?:px|logical)$/i.test(tokens[1]?.text ?? "")) {
        const lx = parseFiniteNum(tokens[2]);
        const ly = parseFiniteNum(tokens[3]);
        if (lx === undefined || ly === undefined) {
          throw new Error(`Command #${idx + 1} ('${rawLine}'): expected 'click px X Y' with finite logical pixel coordinates`);
        }
        out.push({
          type: "mouse",
          action: mouseAction,
          button,
          x: lx,
          y: ly,
        });
        continue;
      }

      const pxSuffixX = !tokens[1]?.quoted ? /^(-?\d+(?:\.\d+)?)px$/i.exec(tokens[1]?.text ?? "") : null;
      const pxSuffixY = !tokens[2]?.quoted ? /^(-?\d+(?:\.\d+)?)px$/i.exec(tokens[2]?.text ?? "") : null;
      if (pxSuffixX && pxSuffixY) {
        out.push({
          type: "mouse",
          action: mouseAction,
          button,
          x: Number(pxSuffixX[1]),
          y: Number(pxSuffixY[1]),
        });
        continue;
      }

      const nx = parseFiniteNum(tokens[1]);
      const ny = parseFiniteNum(tokens[2]);
      if (nx === undefined || ny === undefined) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): expected '#eN', '@normX,normY', 'px X Y', or normalized 'X Y' in [0..1000]`);
      }
      out.push({
        type: "mouse",
        action: mouseAction,
        button,
        norm_x: nx,
        norm_y: ny,
      });
      continue;
    }

    if (verb === "drag") {
      const filtered = tokens.slice(1).filter((t) => t.quoted || t.text.toLowerCase() !== "to");
      const x1 = parseFiniteNum(filtered[0]);
      const y1 = parseFiniteNum(filtered[1]);
      const x2 = parseFiniteNum(filtered[2]);
      const y2 = parseFiniteNum(filtered[3]);
      const dur = parseFiniteNum(filtered[4]);
      if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): drag expects 'drag X1 Y1 X2 Y2 [durationMs]'`);
      }
      out.push({
        type: "mouse",
        action: "drag",
        norm_x: x1,
        norm_y: y1,
        end_norm_x: x2,
        end_norm_y: y2,
        ...(dur !== undefined ? { duration_ms: dur } : {}),
      });
      continue;
    }

    if (verb === "scroll") {
      const elId = isElementToken(tokens[1]);
      if (elId) {
        const dx = parseFiniteNum(tokens[2]) ?? 0;
        const dy = parseFiniteNum(tokens[3]) ?? -360;
        out.push({
          type: "mouse",
          action: "scroll",
          ...snapField,
          element_id: elId,
          scroll_x: dx,
          scroll_y: dy,
        });
        continue;
      }
      const x = parseFiniteNum(tokens[1]);
      const y = parseFiniteNum(tokens[2]);
      const dx = parseFiniteNum(tokens[3]);
      const dy = parseFiniteNum(tokens[4]);
      if (x !== undefined && y !== undefined && dx !== undefined && dy !== undefined) {
        out.push({
          type: "mouse",
          action: "scroll",
          norm_x: x,
          norm_y: y,
          scroll_x: dx,
          scroll_y: dy,
        });
        continue;
      }
      throw new Error(
        `Command #${idx + 1} ('${rawLine}'): scroll expects 'scroll down [N]', 'scroll #eN [dx dy]', or 'scroll X Y DX DY'`,
      );
    }

    if (verb === "focus") {
      const elId = isElementToken(tokens[1]);
      if (!elId) {
        const targetTitle = tokens.slice(1).map((t) => t.text).join(" ").trim();
        if (!targetTitle) {
          throw new Error(`Command #${idx + 1} ('${rawLine}'): focus expects '#eN' or window/app name`);
        }
        out.push({ type: "window", action: "activate", app_name: targetTitle });
        continue;
      }
      out.push({ type: "inspect_action", action: "focus", ...snapField, element_id: elId });
      continue;
    }

    if (verb === "set" || verb === "set_value") {
      const elId = isElementToken(tokens[1]);
      if (!elId || tokens.length < 3) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): ${verb} expects '${verb} #eN "text"'`);
      }
      const val = tokens.length === 3 ? tokens[2]!.text : tokens.slice(2).map((t) => t.text).join(" ");
      out.push({
        type: "inspect_action",
        action: "set_value",
        ...snapField,
        element_id: elId,
        value: val,
      });
      continue;
    }

    if (verb === "type") {
      const elId = isElementToken(tokens[1]);
      if (elId) {
        if (tokens.length < 3) {
          throw new Error(`Command #${idx + 1} ('${rawLine}'): type #eN requires text to type`);
        }
        const text = tokens.length === 3 ? tokens[2]!.text : tokens.slice(2).map((t) => t.text).join(" ");
        out.push({
          type: "keyboard",
          action: "type",
          ...snapField,
          element_id: elId,
          text,
        });
        continue;
      }
      const rawAfterVerb = stripped.slice(tokens[0]!.text.length).trim();
      const text = tokens.length === 2 && tokens[1]!.quoted ? tokens[1]!.text : rawAfterVerb;
      if (!text) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): type requires non-empty text`);
      }
      out.push({ type: "keyboard", action: "type", text });
      continue;
    }

    if (verb === "press" || verb === "key" || verb === "hotkey") {
      const elId = isElementToken(tokens[1]);
      if (elId && verb === "press") {
        out.push({
          type: "inspect_action",
          action: "press",
          ...snapField,
          element_id: elId,
          fallback_click: true,
        });
        continue;
      }
      const expr = tokens.slice(1).map((t) => t.text).join("+");
      if (!expr) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): ${verb} requires a key or modifier+key chord`);
      }
      out.push(parseChordOrSingleKey(expr));
      continue;
    }

    if (verb === "open" || verb === "launch") {
      const target = tokens.length === 2 ? tokens[1]!.text.trim() : tokens.slice(1).map((t) => t.text).join(" ").trim();
      if (!target) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): ${verb} requires an app name or http(s) URL`);
      }
      if (/^https?:\/\//i.test(target)) {
        out.push({ type: "window", action: "open_url", url: target });
      } else {
        out.push({ type: "window", action: "launch_app", app: target });
      }
      continue;
    }

    if (verb === "activate") {
      const target = tokens.length === 2 ? tokens[1]!.text.trim() : tokens.slice(1).map((t) => t.text).join(" ").trim();
      if (!target) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): activate requires an app or window name`);
      }
      out.push({ type: "window", action: "activate", app_name: target });
      continue;
    }

    if (verb === "wait" || verb === "sleep") {
      const ms = parseFiniteNum(tokens[1]);
      if (ms === undefined || ms < 0 || ms > 10_000) {
        throw new Error(`Command #${idx + 1} ('${rawLine}'): wait expects milliseconds in [0..10000]`);
      }
      out.push({ type: "wait", wait_ms: Math.round(ms) });
      continue;
    }

    if (verb === "point" || verb === "circle" || verb === "box" || verb === "highlight") {
      const shapeKind: "circle" | "box" = verb === "box" ? "box" : "circle";
      const elId = isElementToken(tokens[1]);
      if (elId) {
        const label = tokens.slice(2).map((t) => t.text).join(" ").trim();
        out.push({
          type: "annotate",
          shapes: [
            {
              kind: shapeKind,
              ...snapField,
              element_id: elId,
              color: "amber",
              ...(label ? { label } : {}),
            },
          ],
        });
        continue;
      }
      const nx = parseFiniteNum(tokens[1]);
      const ny = parseFiniteNum(tokens[2]);
      if (nx !== undefined && ny !== undefined) {
        const label = tokens.slice(3).map((t) => t.text).join(" ").trim();
        out.push({
          type: "annotate",
          shapes: [
            {
              kind: shapeKind,
              norm_x: nx,
              norm_y: ny,
              color: "amber",
              ...(label ? { label } : {}),
            },
          ],
        });
        continue;
      }
      throw new Error(`Command #${idx + 1} ('${rawLine}'): ${verb} expects '#eN [label]' or 'X Y [label]'`);
    }

    if (verb === "clear_annotations" || (verb === "clear" && tokens[1]?.text.toLowerCase() === "annotations")) {
      out.push({ type: "annotate", clear: true, shapes: [] });
      continue;
    }

    throw new Error(
      `Command #${idx + 1} ('${rawLine}'): unknown command verb '${verb}'. Supported: click, double, right_click, move, drag, scroll, page down/up, type, set, focus, press, hotkey, next/previous tab, zoom in/out, open, activate, point/circle/box, wait.`,
    );
  }

  return out;
}
