import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import {
  StagePluginSurfaceSchema,
  StagePluginValueSchema,
  type StagePluginActionEvent,
  type StagePluginSurface,
  type StagePluginValue,
} from "@orbis/protocol";
import { z } from "zod";
import type {
  StagePluginActivateResult,
  StagePluginDeactivateReason,
  StagePluginDefinition,
  StagePluginEnvironment,
  StagePluginFocusTarget,
  StagePluginHostCallbacks,
  StagePluginInstance,
  StagePluginInvokeInput,
  StagePluginInvokeResult,
} from "../../stage-plugin-types.js";
import {
  ORBIS_BLENDER_BRIDGE_MANAGED_MARKER,
  ORBIS_BLENDER_STAGE_BRIDGE_PY,
} from "./orbis-stage-bridge-script.js";

const BRIDGE_CALL_TIMEOUT_MS = 8_000;
const BRIDGE_RENDER_TIMEOUT_MS = 60_000;
const BRIDGE_DEACTIVATE_TIMEOUT_MS = 1_200;
const GRACEFUL_QUIT_WATCH_POLL_MS = 250;
const GRACEFUL_QUIT_WATCH_MAX_MS = 12_000;
const BRIDGE_DISCOVERY_POLL_MS = 150;
const BRIDGE_DISCOVERY_ATTEMPTS = 14;
const VERSION_DIR_RE = /^(\d+)\.(\d+)$/;
const MANAGED_HEADER_PREFIX = "# orbis-managed-blender-stage-bridge:";
const StateRecordSchema = z.record(z.string().min(1).max(64), StagePluginValueSchema);

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

interface BlenderBridgeEndpointInfo {
  pid: number;
  port: number;
  token: string;
  blenderVersion?: string;
}

export const BLENDER_STUDIO_PLUGIN_DEFINITION: StagePluginDefinition = {
  id: "blender-studio",
  match: {
    bundleIds: ["org.blenderfoundation.blender"],
    exeStems: ["blender"],
    appNames: ["blender"],
  },
  prepareForActiveStage(env: StagePluginEnvironment): void {
    ensureBlenderStartupHookInstalled({
      ...(env.platform !== undefined ? { platform: env.platform } : {}),
      ...(env.log !== undefined ? { log: env.log } : {}),
    });
  },
  createInstance(env: StagePluginEnvironment): StagePluginInstance {
    return new BlenderStudioPluginInstance(env);
  },
};

function resolveBlenderUserBaseDir(platform: NodeJS.Platform, home = homedir()): string {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Blender");
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "Blender Foundation", "Blender");
  }
  return join(home, ".config", "blender");
}

function discoverInstalledBlenderVersions(
  userBaseDir: string,
  platform: NodeJS.Platform,
  exeOrBundleHint?: string,
): string[] {
  const versions = new Set<string>();

  if (existsSync(userBaseDir)) {
    try {
      for (const entry of readdirSync(userBaseDir, { withFileTypes: true })) {
        if (entry.isDirectory() && VERSION_DIR_RE.test(entry.name)) {
          versions.add(entry.name);
        }
      }
    } catch {
      // Ignore unreadable user dir.
    }
  }

  const scanAppRootForVersionFolder = (dir: string): void => {
    if (!existsSync(dir)) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && VERSION_DIR_RE.test(entry.name)) {
          versions.add(entry.name);
        }
      }
    } catch {
      // Ignore unreadable install dir.
    }
  };

  if (exeOrBundleHint) {
    if (platform === "win32" && exeOrBundleHint.toLowerCase().endsWith(".exe")) {
      scanAppRootForVersionFolder(dirname(exeOrBundleHint));
    } else if (platform === "darwin" && exeOrBundleHint.endsWith(".app")) {
      scanAppRootForVersionFolder(join(exeOrBundleHint, "Contents", "Resources"));
    }
  }

  if (platform === "darwin") {
    for (const candidateApp of [
      "/Applications/Blender.app",
      "/Volumes/WD1TB/Applications/Blender.app",
      join(homedir(), "Applications", "Blender.app"),
    ]) {
      scanAppRootForVersionFolder(join(candidateApp, "Contents", "Resources"));
    }
  } else if (platform === "win32") {
    const pf = process.env.ProgramFiles?.trim() || "C:\\Program Files";
    const bfDir = join(pf, "Blender Foundation");
    if (existsSync(bfDir)) {
      try {
        for (const sub of readdirSync(bfDir, { withFileTypes: true })) {
          if (sub.isDirectory()) {
            scanAppRootForVersionFolder(join(bfDir, sub.name));
          }
        }
      } catch {
        // Ignore unreadable Program Files.
      }
    }
  }

  return [...versions].filter((v) => {
    const match = VERSION_DIR_RE.exec(v);
    if (!match) return false;
    const major = Number(match[1]);
    return major >= 4;
  });
}

/**
 * Idempotently provisions `orbis_stage_bridge.py` into discovered Blender 4.x / 5.x user
 * `scripts/startup` folders. Never overwrites non-Orbis files (ADR-0101 ownership check).
 */
export function ensureBlenderStartupHookInstalled(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  userBaseDir?: string;
  exeOrBundleHint?: string;
  log?: (line: string) => void;
}): string[] {
  const platform = options?.platform ?? process.platform;
  const userBaseDir =
    options?.userBaseDir ?? resolveBlenderUserBaseDir(platform, options?.homeDir);
  const versions = discoverInstalledBlenderVersions(
    userBaseDir,
    platform,
    options?.exeOrBundleHint,
  );
  const installedPaths: string[] = [];

  for (const ver of versions) {
    const startupDir = join(userBaseDir, ver, "scripts", "startup");
    const targetFile = join(startupDir, "orbis_stage_bridge.py");
    try {
      if (existsSync(targetFile)) {
        const existing = readFileSync(targetFile, "utf8");
        if (
          !existing.startsWith(MANAGED_HEADER_PREFIX) &&
          !existing.startsWith(ORBIS_BLENDER_BRIDGE_MANAGED_MARKER)
        ) {
          continue;
        }
        if (existing === ORBIS_BLENDER_STAGE_BRIDGE_PY) {
          installedPaths.push(targetFile);
          continue;
        }
      }
      mkdirSync(startupDir, { recursive: true });
      const tmpFile = join(startupDir, `.orbis_stage_bridge.${process.pid}.tmp`);
      writeFileSync(tmpFile, ORBIS_BLENDER_STAGE_BRIDGE_PY, { encoding: "utf8" });
      renameSync(tmpFile, targetFile);
      installedPaths.push(targetFile);
    } catch (err) {
      options?.log?.(
        `Blender startup hook provision skipped for ${ver}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return installedPaths;
}

function buildFallbackUnbridgedSurface(): {
  surface: StagePluginSurface;
  state: Record<string, StagePluginValue>;
} {
  const surface: StagePluginSurface = {
    pluginId: "blender-studio",
    title: "Blender 3D 体感导演台",
    titleEn: "Blender 3D Director",
    shortTitle: "导演台",
    shortTitleEn: "Director",
    icon: "cube.transparent",
    status: {
      id: "studio_status",
      actionId: "relaunch_blender_bridge",
      actionLabel: "重启接入导演台",
      actionLabelEn: "Relaunch Bridge",
      actionIcon: "bolt.horizontal.circle",
    },
    sections: [
      {
        id: "quick_fallback",
        title: "视口基础控制",
        titleEn: "Viewport Quick Controls",
        controls: [
          {
            kind: "button",
            id: "fb_play",
            label: "播放动画",
            labelEn: "Play / Pause",
            icon: "play.fill",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fb_camera",
            label: "摄像机视角",
            labelEn: "Camera View",
            icon: "video",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fb_sidebar",
            label: "属性侧栏",
            labelEn: "Sidebar (N)",
            icon: "sidebar.right",
            behavior: "tap",
          },
          {
            kind: "button",
            id: "fb_toolbar",
            label: "工具栏",
            labelEn: "Toolbar (T)",
            icon: "sidebar.left",
            behavior: "tap",
          },
        ],
      },
    ],
    pinnedIds: ["fb_play", "fb_camera", "fb_sidebar"],
  };

  const state: Record<string, StagePluginValue> = {
    studio_status: {
      text: "旧会话未加载实时桥 · 点右侧重启接入",
      textEn: "Restart Blender once to enable live 3D Director",
      tone: "warning",
      actionLabel: "重启接入",
      actionLabelEn: "Relaunch",
      actionIcon: "arrow.clockwise",
    },
  };
  return { surface, state };
}

export class BlenderStudioPluginInstance implements StagePluginInstance {
  readonly pluginId = "blender-studio";
  readonly #env: StagePluginEnvironment;

  #target: StagePluginFocusTarget | undefined;
  #callbacks: StagePluginHostCallbacks | undefined;
  #socket: Socket | undefined;
  #rl: ReadlineInterface | undefined;
  #bridged = false;
  #deactivated = false;
  #nextRpcId = 1;
  readonly #pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(env: StagePluginEnvironment) {
    this.#env = env;
  }

  async activate(
    target: StagePluginFocusTarget,
    callbacks: StagePluginHostCallbacks,
  ): Promise<StagePluginActivateResult> {
    this.#target = target;
    this.#callbacks = callbacks;
    this.#deactivated = false;
    this.#bridged = false;

    ensureBlenderStartupHookInstalled({
      ...(this.#env.platform !== undefined ? { platform: this.#env.platform } : {}),
      ...(target.bundleId !== undefined ? { exeOrBundleHint: target.bundleId } : {}),
      ...(this.#env.log !== undefined ? { log: this.#env.log } : {}),
    });

    if (target.pid !== undefined && target.pid > 0) {
      const endpoint = await this.#discoverBridgeEndpoint(target.pid);
      if (this.#deactivated) {
        return buildFallbackUnbridgedSurface();
      }
      if (endpoint) {
        try {
          const activated = await this.#connectAndActivateBridge(endpoint);
          if (activated) {
            this.#bridged = true;
            return activated;
          }
        } catch (err) {
          this.#env.log?.(
            `BlenderStudio bridge connect failed (pid=${target.pid}): ${err instanceof Error ? err.message : String(err)}`,
          );
          this.#closeSocket();
        }
      }
    }

    return buildFallbackUnbridgedSurface();
  }

  async invoke(input: StagePluginInvokeInput): Promise<StagePluginInvokeResult | void> {
    if (this.#deactivated) return;

    if (!this.#bridged) {
      return this.#invokeFallbackControl(input.controlId, input.event);
    }

    const timeoutMs =
      input.controlId === "render_hq" ? BRIDGE_RENDER_TIMEOUT_MS : BRIDGE_CALL_TIMEOUT_MS;
    const raw = await this.#callBridge(
      "invoke",
      {
        controlId: input.controlId,
        event: input.event,
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.imu !== undefined ? { imu: input.imu } : {}),
      },
      timeoutMs,
    );

    if (typeof raw.renderedImagePath === "string" && raw.renderedImagePath.length > 0) {
      await this.#env.helper
        .clipboard({
          action: "write_files",
          paths: [raw.renderedImagePath],
        })
        .catch(() => {});
    }

    const out: StagePluginInvokeResult = {};
    if (raw.surface !== undefined) {
      const sp = StagePluginSurfaceSchema.safeParse(raw.surface);
      if (sp.success) out.surface = sp.data;
    }
    if (raw.state !== undefined) {
      const st = StateRecordSchema.safeParse(raw.state);
      if (st.success) out.statePatch = st.data;
    }
    if (typeof raw.notice === "string" && raw.notice.length > 0) {
      out.notice = raw.notice.slice(0, 256);
    }
    if (typeof raw.noticeEn === "string" && raw.noticeEn.length > 0) {
      out.noticeEn = raw.noticeEn.slice(0, 256);
    }
    return out;
  }

  async interruptControl(): Promise<void> {
    if (this.#deactivated || !this.#bridged || !this.#socket || this.#socket.destroyed) {
      return;
    }
    await this.#callBridge(
      "invoke",
      { controlId: "director_imu", event: "up" },
      1_200,
    ).catch(() => {});
  }

  async deactivate(reason: StagePluginDeactivateReason): Promise<void> {
    if (this.#deactivated) return;
    this.#deactivated = true;
    // Note: when Blender exits gracefully after `Cmd+Q`/`Ctrl+Q`, its window closes right before
    // the process terminates, triggering `deactivate("focus_changed")`. Keep the unref'd exit
    // watcher alive across `focus_changed` so `open_app` completes the relaunch; cancel on
    // `session_ended` / `shutdown`.
    if (reason !== "focus_changed" && this.#relaunchWatchTimer) {
      clearInterval(this.#relaunchWatchTimer);
      this.#relaunchWatchTimer = undefined;
    }
    if (this.#bridged && this.#socket && !this.#socket.destroyed) {
      try {
        await this.#callBridge("deactivate", { reason }, BRIDGE_DEACTIVATE_TIMEOUT_MS);
      } catch {
        // Socket closing also triggers Blender-side viewport restoration.
      }
    }
    this.#bridged = false;
    this.#closeSocket();
  }

  #relaunchWatchTimer: NodeJS.Timeout | undefined;

  async #invokeFallbackControl(
    controlId: string,
    event: StagePluginActionEvent,
  ): Promise<StagePluginInvokeResult | void> {
    if (event !== "tap") return;
    const pid = this.#target?.pid;

    if (controlId === "relaunch_blender_bridge") {
      // Data-safety invariant: NEVER call force-killing `quit_app` (SIGKILL / TerminateProcess).
      // Send standard graceful quit shortcut (Cmd+Q / Ctrl+Q) so Blender shows its native Save prompt
      // if `.blend` has unsaved changes, and only reopen once `pid` actually exits cleanly.
      const primaryMod = (this.#env.platform ?? process.platform) === "darwin" ? "meta" : "ctrl";
      const targetSnapshot = this.#target;
      await this.#env.helper
        .sendInput({
          events: [
            {
              kind: "key",
              action: "press",
              key: "q",
              modifiers: [primaryMod],
              ...(pid !== undefined ? { targetPid: pid } : {}),
            },
          ],
        })
        .catch(() => {});

      if (this.#relaunchWatchTimer) {
        clearInterval(this.#relaunchWatchTimer);
        this.#relaunchWatchTimer = undefined;
      }
      if (pid !== undefined && pid > 0 && this.#env.helper.stageWindowAction && targetSnapshot) {
        const startedAt = Date.now();
        const timer = setInterval(() => {
          if (isProcessAlive(pid)) {
            if (Date.now() - startedAt >= GRACEFUL_QUIT_WATCH_MAX_MS) {
              clearInterval(timer);
              if (this.#relaunchWatchTimer === timer) {
                this.#relaunchWatchTimer = undefined;
              }
            }
            return;
          }
          clearInterval(timer);
          if (this.#relaunchWatchTimer === timer) {
            this.#relaunchWatchTimer = undefined;
          }
          void this.#env.helper
            .stageWindowAction?.({
              action: "open_app",
              ...(targetSnapshot.bundleId !== undefined ? { bundleId: targetSnapshot.bundleId } : {}),
              ...(targetSnapshot.appName !== undefined ? { appName: targetSnapshot.appName } : {}),
            })
            .catch(() => {});
        }, GRACEFUL_QUIT_WATCH_POLL_MS);
        timer.unref?.();
        this.#relaunchWatchTimer = timer;
      }
      return {
        notice: "已请求优雅退出 Blender（如有未保存修改请在画面中保存，退出后自动重连导演台）",
        noticeEn: "Requested graceful Blender quit (save unsaved changes if prompted; will auto-relaunch)",
      };
    }

    const keyByControl: Record<string, string> = {
      fb_play: "Space",
      fb_camera: "Numpad0",
      fb_sidebar: "n",
      fb_toolbar: "t",
    };
    const key = keyByControl[controlId];
    if (!key) return;
    await this.#env.helper.sendInput({
      events: [
        {
          kind: "key",
          action: "press",
          key,
          ...(pid !== undefined ? { targetPid: pid } : {}),
        },
      ],
    });
  }

  #candidateRunDirs(): string[] {
    const dirs: string[] = [];
    if (this.#env.stateDir) {
      dirs.push(join(this.#env.stateDir, "run"));
    }
    const defaultRun = join(homedir(), ".orbis", "run");
    if (!dirs.includes(defaultRun)) {
      dirs.push(defaultRun);
    }
    return dirs;
  }

  #readBridgeEndpointOnce(pid: number): BlenderBridgeEndpointInfo | undefined {
    const filename = `blender-bridge-${pid}.json`;
    for (const runDir of this.#candidateRunDirs()) {
      const candidate = join(runDir, filename);
      if (!existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
        const filePid = Number(parsed.pid);
        const port = Number(parsed.port);
        const token = typeof parsed.token === "string" ? parsed.token : "";
        if (
          filePid === pid &&
          Number.isInteger(port) &&
          port > 0 &&
          port <= 65535 &&
          token.length >= 32
        ) {
          return {
            pid: filePid,
            port,
            token,
            ...(typeof parsed.blenderVersion === "string"
              ? { blenderVersion: parsed.blenderVersion }
              : {}),
          };
        }
      } catch {
        // Ignore mid-write or malformed file.
      }
    }
    return undefined;
  }

  async #discoverBridgeEndpoint(pid: number): Promise<BlenderBridgeEndpointInfo | undefined> {
    for (let attempt = 0; attempt < BRIDGE_DISCOVERY_ATTEMPTS; attempt++) {
      if (this.#deactivated) return undefined;
      const found = this.#readBridgeEndpointOnce(pid);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, BRIDGE_DISCOVERY_POLL_MS));
    }
    return undefined;
  }

  async #connectAndActivateBridge(
    endpoint: BlenderBridgeEndpointInfo,
  ): Promise<StagePluginActivateResult | null> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = createConnection({ host: "127.0.0.1", port: endpoint.port });
      s.setNoDelay(true);
      const onError = (err: Error) => {
        s.destroy();
        reject(err);
      };
      s.once("error", onError);
      s.once("connect", () => {
        s.removeListener("error", onError);
        resolve(s);
      });
    });

    if (this.#deactivated) {
      socket.destroy();
      return null;
    }

    this.#socket = socket;
    socket.on("error", (err) => {
      this.#failAllPending(err);
    });
    socket.on("close", () => {
      this.#bridged = false;
      this.#failAllPending(new Error("blender_bridge_socket_closed"));
    });

    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    this.#rl = rl;
    rl.on("line", (line) => {
      this.#handleSocketLine(line);
    });

    const authRes = await this.#callBridge("auth", { token: endpoint.token }, 2_000);
    if (authRes.ok !== true) {
      this.#closeSocket();
      return null;
    }

    const actRes = await this.#callBridge("activate", {
      autoCleanViewport: true,
      sessionId: this.#target?.sessionId,
      windowId: this.#target?.windowId,
    });
    if (actRes.ok !== true) {
      this.#closeSocket();
      return null;
    }

    const surfaceParsed = StagePluginSurfaceSchema.safeParse(actRes.surface);
    if (!surfaceParsed.success) {
      this.#closeSocket();
      return null;
    }
    const stateParsed = StateRecordSchema.safeParse(actRes.state ?? {});
    return {
      surface: surfaceParsed.data,
      state: stateParsed.success ? stateParsed.data : {},
    };
  }

  #callBridge(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = BRIDGE_CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const socket = this.#socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new Error("blender_bridge_disconnected"));
    }
    const id = this.#nextRpcId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`blender_bridge_timeout:${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        const payload =
          method === "auth"
            ? { id, method, token: params.token }
            : { id, method, params };
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #handleSocketLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.#pending.delete(msg.id);
      if (msg.ok === false && typeof msg.error === "string") {
        pending.reject(new Error(msg.error));
      } else {
        pending.resolve(msg);
      }
      return;
    }

    if (this.#deactivated) return;

    if (msg.method === "state.patch" && msg.patch && typeof msg.patch === "object") {
      const parsed = StateRecordSchema.safeParse(msg.patch);
      if (parsed.success) {
        const notice = typeof msg.notice === "string" ? msg.notice.slice(0, 256) : undefined;
        const noticeEn = typeof msg.noticeEn === "string" ? msg.noticeEn.slice(0, 256) : undefined;
        this.#callbacks?.onStatePatched(parsed.data, notice, noticeEn);
      }
    } else if (msg.method === "surface.updated") {
      const sp = StagePluginSurfaceSchema.safeParse(msg.surface);
      const st = StateRecordSchema.safeParse(msg.state ?? {});
      if (sp.success) {
        this.#callbacks?.onSurfaceUpdated(sp.data, st.success ? st.data : {});
      }
    }
  }

  #failAllPending(err: Error): void {
    for (const [id, entry] of this.#pending.entries()) {
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(err);
    }
  }

  #closeSocket(): void {
    this.#rl?.close();
    this.#rl = undefined;
    this.#failAllPending(new Error("blender_bridge_closed"));
    if (this.#socket && !this.#socket.destroyed) {
      try {
        this.#socket.destroy();
      } catch {
        // Ignore socket teardown errors.
      }
    }
    this.#socket = undefined;
  }
}
