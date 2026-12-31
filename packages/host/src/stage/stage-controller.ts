import type {
  HostDesktopStageEventMessage,
  HostDesktopStageLauncherListRequest,
  HostDesktopStageLauncherStateMessage,
  HostDesktopStageMenuInvokeRequest,
  HostDesktopStageMenuInvokeResultMessage,
  HostDesktopStageMenuListRequest,
  HostDesktopStageMenuStateMessage,
  HostDesktopStageTextCommitRequest,
  HostDesktopStageTextCommitResultMessage,
  HostDesktopStageWindowActionRequest,
  HostDesktopStageWindowActionResultMessage,
  RemoteDesktopStageBackend,
  RemoteDesktopStageMode,
  RemoteDesktopStageRect,
  RemoteDesktopStageState,
  RemoteDesktopStageViewport,
  StageLauncherWindow,
} from "@orbis/protocol";
import type {
  DesktopHelperDriver,
  DesktopHelperStageEvent,
} from "../remote-desktop-helper-client.js";
import { StageLedger, type StageLedgerEntry } from "./stage-ledger.js";
import type {
  StagePluginDeactivateReason,
  StagePluginFocusTarget,
} from "./plugins/stage-plugin-types.js";

export const DEFAULT_OPEN_APP_WAIT_TIMEOUT_MS = 22_000;
const DEFAULT_OPEN_APP_RECHECK_INTERVAL_MS = 250;
const MAX_RECENT_WINDOWS = 32;

export interface StageControllerCallbacks {
  sendStageEvent: (deviceId: string, event: HostDesktopStageEventMessage) => void;
  sendDesktopState: (deviceId: string, sessionId: string) => void;
  onStageLayoutUpdated?: (
    deviceId: string,
    sessionId: string,
    shownArea: RemoteDesktopStageRect | undefined,
  ) => void;
  onStageExitedToDesktop?: (
    deviceId: string,
    sessionId: string,
    exitedVirtualDisplayId: string | undefined,
  ) => void;
  onStageFocusChanged?: (
    focus: StagePluginFocusTarget | null,
    reason?: StagePluginDeactivateReason,
  ) => void | Promise<void>;
  onBeforeStageExit?: () => Promise<void>;
  onStageOwnerChanged?: (owner: { deviceId: string; sessionId: string } | undefined) => void;
  promoteHelperForStage?: () => Promise<boolean>;
}

export interface StageControllerOptions {
  helper: DesktopHelperDriver;
  ledger?: StageLedger;
  ledgerPath?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  openAppTimeoutMs?: number;
  openAppRecheckIntervalMs?: number;
  log?: (line: string) => void;
  callbacks: StageControllerCallbacks;
}

export interface StageConfigureInput {
  deviceId: string;
  sessionId: string;
  stageMode?: RemoteDesktopStageMode | undefined;
  viewportPoints?: RemoteDesktopStageViewport | undefined;
  targetWindowId?: string | null | undefined;
  privacyCover?: boolean | undefined;
  targetFps?: number | undefined;
}

export interface StageConfigureOutcome {
  state: RemoteDesktopStageState;
  displayId?: string | undefined;
  superseded?: boolean | undefined;
  helperPromoted?: boolean | undefined;
  error?: string | undefined;
}

interface StageOwner {
  deviceId: string;
  sessionId: string;
}

interface RecentStageWindow {
  windowId: string;
  pid: number;
  appName: string;
  bundleId?: string;
}

interface PendingWindowMatch {
  windowId: string;
  pid?: number | undefined;
  appName?: string | undefined;
  bundleId?: string | undefined;
  activeDocumentPath?: string | null | undefined;
  secondaryWindowId?: string | null | undefined;
  secondaryPid?: number | undefined;
  secondaryAppName?: string | undefined;
  splitRatio?: number | undefined;
  shownArea?: RemoteDesktopStageRect | undefined;
  originalFrame?: RemoteDesktopStageRect | undefined;
  wasMinimized?: boolean | undefined;
  wasFullScreen?: boolean | undefined;
  restoredWindowIds?: string[] | undefined;
  adoptedByHelperEvent?: boolean | undefined;
}

interface PendingWindowWaiter {
  matches: (candidate: PendingWindowMatch) => boolean;
  resolve: (match: PendingWindowMatch | undefined) => void;
}

function desktopStageState(): RemoteDesktopStageState {
  return {
    mode: "desktop",
    backend: "desktop",
    activeWindowId: null,
  };
}

function normalizeLower(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIdentityPathKey(value: string | undefined): string | undefined {
  const lower = normalizeLower(value);
  return lower ? lower.replaceAll("/", "\\") : undefined;
}

function isConcreteWindowsExePath(normLowerPath: string | undefined): normLowerPath is string {
  if (!normLowerPath || !normLowerPath.endsWith(".exe")) return false;
  return /^[a-z]:\\/.test(normLowerPath) || normLowerPath.startsWith("\\\\");
}

function extractWindowsExeStem(normLowerPath: string): string {
  const slash = normLowerPath.lastIndexOf("\\");
  const base = slash >= 0 ? normLowerPath.slice(slash + 1) : normLowerPath;
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function stripWindowsLauncherSuffix(lowerStem: string): { base: string; wasLauncher: boolean } {
  for (const suf of ["-launcher", "_launcher", "launcher", "-app", "_app"]) {
    if (lowerStem.length > suf.length + 2 && lowerStem.endsWith(suf)) {
      return { base: lowerStem.slice(0, -suf.length), wasLauncher: true };
    }
  }
  return { base: lowerStem, wasLauncher: false };
}

function isBroadWindowsContainerDir(dir: string): boolean {
  return (
    /^[a-z]:\\$/.test(dir) ||
    /^[a-z]:\\windows\\/.test(dir) ||
    /^[a-z]:\\(?:program files(?: \(x86\))?|users)\\$/.test(dir) ||
    dir.endsWith("\\windowsapps\\")
  );
}

function deriveSpecificWindowsInstallDir(normLowerExe: string): string | undefined {
  const slash = normLowerExe.lastIndexOf("\\");
  if (slash <= 2) return undefined;
  let dir = normLowerExe.slice(0, slash + 1);
  if (dir.length > 6 && dir.endsWith("\\bin\\")) {
    const candidateParent = dir.slice(0, -4);
    if (!isBroadWindowsContainerDir(candidateParent)) {
      dir = candidateParent;
    }
  }
  return isBroadWindowsContainerDir(dir) ? undefined : dir;
}

function msixSpecMatchesWindowsExePath(
  normLowerSpec: string | undefined,
  normLowerCandExe: string | undefined,
  candApp: string | undefined,
  queryApp: string | undefined,
  hasConflictingPid: boolean,
): boolean {
  if (!normLowerSpec || !normLowerCandExe) return false;
  if (normLowerSpec === "ms-settings:") {
    return normLowerCandExe.includes("\\immersivecontrolpanel\\systemsettings.exe");
  }
  const prefix = "shell:appsfolder\\";
  if (!normLowerSpec.startsWith(prefix) || normLowerCandExe.startsWith(prefix)) return false;
  const aumid = normLowerSpec.slice(prefix.length);
  const bang = aumid.indexOf("!");
  if (bang < 3 || bang + 1 >= aumid.length) return false;
  const family = aumid.slice(0, bang);
  const appSubId = aumid.slice(bang + 1);
  const us = family.lastIndexOf("_");
  if (us <= 0 || us + 1 >= family.length) return false;
  const pkgName = family.slice(0, us);
  const pubId = family.slice(us + 1);
  if (pkgName === "windows.immersivecontrolpanel") {
    return normLowerCandExe.includes("\\immersivecontrolpanel\\");
  }
  const marker = `\\windowsapps\\${pkgName}_`;
  const idx = normLowerCandExe.indexOf(marker);
  if (idx < 0) return false;
  const dirStart = idx + "\\windowsapps\\".length;
  const nextSlash = normLowerCandExe.indexOf("\\", dirStart);
  if (nextSlash < 0) return false;
  const pkgFullDir = normLowerCandExe.slice(dirStart, nextSlash);
  if (!pkgFullDir.endsWith(`_${pubId}`)) return false;

  const exeStem = extractWindowsExeStem(normLowerCandExe);
  const isSingleOrMatchingExeEntry =
    appSubId === "app" ||
    appSubId === pkgName ||
    exeStem === appSubId ||
    appSubId.endsWith(`.${exeStem}`) ||
    pkgName.endsWith(`.${exeStem}`);
  if (isSingleOrMatchingExeEntry) {
    return !hasConflictingPid;
  }

  // Multi-entry MSIX package sharing a host binary (e.g. Mail + Calendar sharing `HxOutlook.exe`):
  // never match across conflicting PIDs or distinct localized/entry names.
  if (hasConflictingPid) return false;
  const lastDot = appSubId.lastIndexOf(".");
  const subAppLeaf = lastDot >= 0 ? appSubId.slice(lastDot + 1) : appSubId;
  return Boolean(
    candApp &&
      ((queryApp !== undefined && candApp === queryApp) ||
        (subAppLeaf.length > 0 && candApp === subAppLeaf)),
  );
}

function isConcreteMacAppIdentity(normLowerSpec: string | undefined): normLowerSpec is string {
  if (!normLowerSpec) return false;
  if (
    normLowerSpec.startsWith("\\") &&
    !normLowerSpec.startsWith("\\\\") &&
    normLowerSpec.endsWith(".app")
  ) {
    return true;
  }
  if (
    normLowerSpec.includes("\\") ||
    normLowerSpec.includes(":") ||
    /\.(?:exe|lnk|url|bat|cmd|com|msi|appref-ms)$/.test(normLowerSpec)
  ) {
    return false;
  }
  return /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/.test(normLowerSpec);
}

function isShortcutOrProtocolWindowsTarget(normLowerSpec: string | undefined): boolean {
  if (!normLowerSpec) return false;
  return (
    normLowerSpec.endsWith(".lnk") ||
    normLowerSpec.endsWith(".url") ||
    normLowerSpec.includes("://") ||
    normLowerSpec.includes(":\\\\")
  );
}

function extractPrimaryShortcutLabel(normLowerAppName: string | undefined): string | undefined {
  if (!normLowerAppName) return undefined;
  const paren = normLowerAppName.indexOf("(");
  const base = (paren > 0 ? normLowerAppName.slice(0, paren) : normLowerAppName).trim();
  return base.length >= 3 ? base : undefined;
}

function matchesAppIdentity(
  candidate: {
    pid?: number | undefined;
    bundleId?: string | undefined;
    appName?: string | undefined;
    title?: string | undefined;
  },
  query: { pid?: number | undefined; bundleId?: string | undefined; appId?: string | undefined; appName?: string | undefined },
  options?: { allowShortcutTitleMatch?: boolean | undefined },
): boolean {
  const candBundle = normalizeIdentityPathKey(candidate.bundleId);
  const queryBundle = normalizeIdentityPathKey(query.bundleId);
  const queryAppId = normalizeIdentityPathKey(query.appId);
  const candApp = normalizeLower(candidate.appName);
  const queryApp = normalizeLower(query.appName);
  const msixPrefix = "shell:appsfolder\\";
  if (candBundle?.startsWith(msixPrefix)) {
    const queryMsix = queryBundle?.startsWith(msixPrefix)
      ? queryBundle
      : queryAppId?.startsWith(msixPrefix)
        ? queryAppId
        : undefined;
    if (queryMsix) {
      return candBundle === queryMsix;
    }
  }
  const hasConflictingPid =
    query.pid !== undefined &&
    candidate.pid !== undefined &&
    query.pid > 0 &&
    candidate.pid > 0 &&
    candidate.pid !== query.pid;
  if (query.pid !== undefined && candidate.pid !== undefined && candidate.pid === query.pid) {
    return true;
  }
  if (candBundle && (candBundle === queryBundle || candBundle === queryAppId)) {
    return true;
  }
  if (
    msixSpecMatchesWindowsExePath(queryBundle, candBundle, candApp, queryApp, hasConflictingPid) ||
    msixSpecMatchesWindowsExePath(queryAppId, candBundle, candApp, queryApp, hasConflictingPid)
  ) {
    return true;
  }
  const queryExe = isConcreteWindowsExePath(queryBundle)
    ? queryBundle
    : isConcreteWindowsExePath(queryAppId)
      ? queryAppId
      : undefined;
  if (queryExe && isConcreteWindowsExePath(candBundle)) {
    const qDir = deriveSpecificWindowsInstallDir(queryExe);
    if (!qDir || !candBundle.startsWith(qDir)) {
      return false;
    }
    const qStem = stripWindowsLauncherSuffix(extractWindowsExeStem(queryExe));
    const cStem = stripWindowsLauncherSuffix(extractWindowsExeStem(candBundle));
    if (qStem.base.length > 0 && qStem.base === cStem.base) {
      return true;
    }
    if (qStem.wasLauncher && qStem.base.length >= 4 && cStem.base.startsWith(qStem.base)) {
      return true;
    }
    return false;
  }
  const queryMacId = isConcreteMacAppIdentity(queryBundle)
    ? queryBundle
    : isConcreteMacAppIdentity(queryAppId)
      ? queryAppId
      : undefined;
  if (queryMacId && isConcreteMacAppIdentity(candBundle)) {
    return candBundle === queryMacId;
  }
  const queryIsIsolatedWindowsLnk =
    Boolean(queryBundle?.endsWith(".lnk")) ||
    (queryBundle === undefined && Boolean(queryAppId?.endsWith(".lnk")));
  const rawQueryAppId = normalizeLower(query.appId);
  if (!queryIsIsolatedWindowsLnk && candApp && (candApp === queryApp || candApp === rawQueryAppId)) {
    return true;
  }
  if (isShortcutOrProtocolWindowsTarget(queryBundle) || isShortcutOrProtocolWindowsTarget(queryAppId)) {
    const primaryLabel = extractPrimaryShortcutLabel(queryApp);
    if (primaryLabel) {
      if (!queryIsIsolatedWindowsLnk && candBundle && candBundle.includes(`\\${primaryLabel}\\`)) {
        return true;
      }
      if (options?.allowShortcutTitleMatch) {
        const candTitle = normalizeLower(candidate.title);
        if (
          candTitle &&
          (candTitle === primaryLabel ||
            candTitle.startsWith(`${primaryLabel} `) ||
            candTitle.startsWith(`${primaryLabel} -`))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function isConcreteRuntimeIdentitySpec(normLowerSpec: string | undefined): boolean {
  if (!normLowerSpec) return false;
  if (normLowerSpec.startsWith("shell:appsfolder\\") || normLowerSpec === "ms-settings:") {
    return true;
  }
  return isConcreteWindowsExePath(normLowerSpec) || isConcreteMacAppIdentity(normLowerSpec);
}

function helperAdoptedEventMatchesOpenApp(
  candidate: PendingWindowMatch,
  query: { pid?: number | undefined; bundleId?: string | undefined; appId?: string | undefined; appName?: string | undefined },
  preLaunchWindowIds: ReadonlySet<string>,
  preLaunchActiveWindowId: string | null,
): boolean {
  const options = { allowShortcutTitleMatch: !preLaunchWindowIds.has(candidate.windowId) };
  if (matchesAppIdentity(candidate, query, options)) {
    return true;
  }
  if (candidate.windowId === preLaunchActiveWindowId) {
    return false;
  }
  const candBundle = normalizeIdentityPathKey(candidate.bundleId);
  const queryPrimarySpec = normalizeIdentityPathKey(query.bundleId ?? query.appId);
  if (isConcreteRuntimeIdentitySpec(candBundle) && isConcreteRuntimeIdentitySpec(queryPrimarySpec)) {
    return false;
  }
  return true;
}

/**
 * Lightweight, event-driven Orbis Stage Core orchestrator (ADR-0139 §3.2).
 *
 * - Owns a single active Stage session at a time (macOS or helper advertising `stage_core`).
 * - Generation-based cancellation: superseded `configureStage` / `windowAction` calls abort cleanly.
 * - Zero 350ms background polling: reacts purely to `onStageEvent` pushed from native Helper.
 * - Crash-safe window restoration via `StageLedger` WAL on stop, mode switch, disconnect, or startup.
 */
export class StageController {
  readonly #helper: DesktopHelperDriver;
  readonly #ledger: StageLedger;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #openAppTimeoutMs: number;
  readonly #openAppRecheckIntervalMs: number;
  readonly #log: ((line: string) => void) | undefined;
  readonly #callbacks: StageControllerCallbacks;

  readonly #helperCapabilities = new Set<string>();
  readonly #windowCache = new Map<string, StageLauncherWindow>();
  readonly #recentWindows: RecentStageWindow[] = [];
  readonly #pendingWaiters = new Set<PendingWindowWaiter>();
  readonly #textCommitByRequestKey = new Map<string, Promise<HostDesktopStageTextCommitResultMessage>>();

  #owner: StageOwner | undefined;
  #mode: RemoteDesktopStageMode = "desktop";
  #backend: RemoteDesktopStageBackend = "desktop";
  #virtualDisplayId: string | undefined;
  #viewportPoints: RemoteDesktopStageViewport | undefined;
  #activeWindowId: string | null = null;
  #activePid: number | undefined;
  #activeAppName: string | undefined;
  #activeBundleId: string | undefined;
  #activeDocumentPath: string | undefined;
  #secondaryWindowId: string | null = null;
  #secondaryPid: number | undefined;
  #secondaryAppName: string | undefined;
  #splitRatio: number | undefined;
  #dpiScalePercent: number | undefined;
  #refreshRate: number | undefined;
  #nativeTouch: boolean | undefined;
  #shownArea: RemoteDesktopStageRect | undefined;
  #privacyCoverRequested = false;
  #privacyCoverActive = false;
  #reportedStageOwner: StageOwner | undefined;
  #stageGeneration = 0;
  #inFlightOpenAppGen: number | undefined;
  #inFlightStageTarget: StageOwner | undefined;
  #lifecycleChain: Promise<void> = Promise.resolve();
  #startupRecoveryDone = false;
  #startupRecoveryPromise: Promise<void> | undefined;
  #crashRecoveryPromise: Promise<void> | undefined;

  constructor(options: StageControllerOptions) {
    this.#helper = options.helper;
    this.#ledger = options.ledger ?? new StageLedger({
      ...(options.ledgerPath !== undefined ? { filePath: options.ledgerPath } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? Date.now;
    this.#openAppTimeoutMs = Math.max(50, options.openAppTimeoutMs ?? DEFAULT_OPEN_APP_WAIT_TIMEOUT_MS);
    this.#openAppRecheckIntervalMs = Math.max(10, options.openAppRecheckIntervalMs ?? DEFAULT_OPEN_APP_RECHECK_INTERVAL_MS);
    this.#log = options.log;
    this.#callbacks = options.callbacks;
  }

  get ledger(): StageLedger {
    return this.#ledger;
  }

  get generation(): number {
    return this.#stageGeneration;
  }

  setHelperCapabilities(capabilities: readonly string[] | undefined): void {
    this.#helperCapabilities.clear();
    if (!capabilities) return;
    for (const cap of capabilities) {
      if (typeof cap === "string" && cap.length > 0) {
        this.#helperCapabilities.add(cap);
      }
    }
  }

  isStageSupported(): boolean {
    if (!this.#helper.stageConfigure) return false;
    if (this.#platform === "darwin" || this.#platform === "win32") return true;
    return this.#helperCapabilities.has("stage_core");
  }

  isStageActive(): boolean {
    return this.#mode === "stage" && this.#owner !== undefined;
  }

  getOwnerDeviceId(): string | undefined {
    if (this.#mode === "stage" || this.#privacyCoverActive || this.#privacyCoverRequested) {
      return this.#owner?.deviceId;
    }
    return undefined;
  }

  isStageActiveFor(deviceId: string, sessionId?: string): boolean {
    if (this.#mode !== "stage" || !this.#owner) return false;
    if (this.#owner.deviceId !== deviceId) return false;
    if (sessionId !== undefined && this.#owner.sessionId !== sessionId) return false;
    return true;
  }

  /**
   * ADR-0151 Invariant 3: Seamlessly transfers active Stage or Desktop privacy-cover session
   * lease ownership across same-device `sessionId` transitions so early `host.desktop.state`
   * snapshots never emit a false state flash.
   */
  adoptDeviceSession(deviceId: string, sessionId: string): boolean {
    if (!this.#owner || this.#owner.deviceId !== deviceId) {
      return false;
    }
    if (this.#mode !== "stage" && !this.#privacyCoverActive && !this.#privacyCoverRequested) {
      return false;
    }
    this.#owner = { deviceId, sessionId };
    if (this.#mode === "stage") {
      this.#notifyPluginFocus("focus_changed");
    }
    return true;
  }

  getActiveFocusTarget(): StagePluginFocusTarget | null {
    if (this.#mode !== "stage" || !this.#owner) return null;
    const cachedTitle = this.#activeWindowId
      ? this.#windowCache.get(this.#activeWindowId)?.title
      : undefined;
    return {
      deviceId: this.#owner.deviceId,
      sessionId: this.#owner.sessionId,
      windowId: this.#activeWindowId,
      ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
      ...(this.#activeAppName !== undefined ? { appName: this.#activeAppName } : {}),
      ...(this.#activeBundleId !== undefined ? { bundleId: this.#activeBundleId } : {}),
      ...(cachedTitle ? { windowTitle: cachedTitle } : {}),
      ...(this.#activeDocumentPath !== undefined
        ? { activeDocumentPath: this.#activeDocumentPath }
        : {}),
      ...(this.#shownArea !== undefined ? { windowRect: this.#shownArea } : {}),
      ...(this.#dpiScalePercent !== undefined ? { dpiScalePercent: this.#dpiScalePercent } : {}),
    };
  }

  #notifyPluginFocus(reason: StagePluginDeactivateReason = "focus_changed"): void {
    void this.#callbacks.onStageFocusChanged?.(this.getActiveFocusTarget(), reason);
  }

  #enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#lifecycleChain.then(fn, fn);
    this.#lifecycleChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * ADR-0151 §2.2: Enforces `mode == "desktop" <=> virtualDisplay == nil && stageActive == false`
   * through the serialized Helper lifecycle queue before starting any physical Desktop Mode stream.
   */
  async ensureDesktopModeForStart(): Promise<void> {
    const gen = this.#bumpGeneration();
    await this.#enqueueLifecycle(async () => {
      if (this.#crashRecoveryPromise) {
        await this.#crashRecoveryPromise;
      }
      await this.#ledger.ensureLoaded();
      if (gen !== this.#stageGeneration) return;
      const prevOwner = this.#owner;
      const wasStageMode = this.#mode === "stage";
      const prevVirtualDisplayId = this.#virtualDisplayId;
      if (
        this.#mode === "stage" ||
        this.#privacyCoverActive ||
        this.#privacyCoverRequested ||
        prevOwner !== undefined ||
        this.#ledger.list().length > 0
      ) {
        await this.#recoverAndResetToDesktop();
        if (prevOwner && wasStageMode) {
          this.#callbacks.onStageExitedToDesktop?.(prevOwner.deviceId, prevOwner.sessionId, prevVirtualDisplayId);
          this.#callbacks.sendDesktopState(prevOwner.deviceId, prevOwner.sessionId);
        }
      }
    });
  }
  getVirtualDisplayId(): string | undefined {
    return this.#mode === "stage" ? this.#virtualDisplayId : undefined;
  }

  getShownArea(): RemoteDesktopStageRect | undefined {
    return this.#mode === "stage" && this.#shownArea ? { ...this.#shownArea } : undefined;
  }

  getStageRefreshHz(): number | undefined {
    return this.#mode === "stage" ? this.#refreshRate : undefined;
  }

  getStageStateForSession(deviceId: string, sessionId?: string): RemoteDesktopStageState {
    if (!this.isStageActiveFor(deviceId, sessionId)) {
      const ownsDesktopPrivacy =
        this.#mode === "desktop" &&
        this.#privacyCoverActive &&
        this.#owner !== undefined &&
        this.#owner.deviceId === deviceId &&
        (sessionId === undefined || this.#owner.sessionId === sessionId);
      return ownsDesktopPrivacy
        ? { ...desktopStageState(), privacyCoverActive: true }
        : desktopStageState();
    }
    return {
      mode: this.#mode,
      backend: this.#backend,
      activeWindowId: this.#activeWindowId,
      ...(this.#activePid !== undefined ? { activePid: this.#activePid } : {}),
      ...(this.#activeAppName !== undefined ? { activeAppName: this.#activeAppName } : {}),
      ...(this.#activeBundleId !== undefined ? { activeBundleId: this.#activeBundleId } : {}),
      ...(this.#activeDocumentPath !== undefined ? { activeDocumentPath: this.#activeDocumentPath } : {}),
      ...(this.#secondaryWindowId !== null ? { secondaryWindowId: this.#secondaryWindowId } : {}),
      ...(this.#secondaryPid !== undefined ? { secondaryPid: this.#secondaryPid } : {}),
      ...(this.#secondaryAppName !== undefined ? { secondaryAppName: this.#secondaryAppName } : {}),
      ...(this.#splitRatio !== undefined ? { splitRatio: this.#splitRatio } : {}),
      ...(this.#dpiScalePercent !== undefined ? { dpiScalePercent: this.#dpiScalePercent } : {}),
      ...(this.#refreshRate !== undefined ? { refreshRate: this.#refreshRate } : {}),
      ...(this.#nativeTouch !== undefined ? { nativeTouch: this.#nativeTouch } : {}),
      ...(this.#shownArea !== undefined ? { shownArea: { ...this.#shownArea } } : {}),
      privacyCoverActive: this.#privacyCoverActive,
    };
  }

  /**
   * Startup orphan recovery (ADR-0139 §4.7): restores windows left in `~/.orbis/stage-ledger.json`
   * after an unexpected Host/Helper crash. Performs zero helper work when the ledger is empty (Zero-Idle Tax).
   */
  async recoverOrphansOnStartup(): Promise<void> {
    if (this.#startupRecoveryDone) return;
    this.#startupRecoveryPromise ??= this.#runStartupRecovery();
    await this.#startupRecoveryPromise;
  }

  async #runStartupRecovery(): Promise<void> {
    try {
      await this.#ledger.ensureLoaded();
      if (this.#ledger.list().length === 0) {
        return;
      }
      await this.#ledger.recoverAll((entry) => this.#restoreLedgerEntry(entry));
      await this.#helper.stageConfigure?.({ stageMode: "desktop" }).catch(() => {});
    } catch (err) {
      this.#log?.(`Stage startup orphan recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#startupRecoveryDone = true;
    }
  }

  async configureStage(input: StageConfigureInput): Promise<StageConfigureOutcome> {
    const fastIsCurrentOwner =
      this.#owner?.deviceId === input.deviceId && this.#owner.sessionId === input.sessionId;
    const fastDesiredMode: RemoteDesktopStageMode =
      input.stageMode ?? (fastIsCurrentOwner ? this.#mode : "desktop");

    // Do not abort an in-flight `open_app` when mobile sends a passive viewport/FPS/privacy update
    // (e.g. 120-150ms debounced canvas resize right after closing the Stage Launcher sheet).
    if (
      fastIsCurrentOwner &&
      this.#mode === "stage" &&
      fastDesiredMode === "stage" &&
      input.targetWindowId === undefined &&
      this.#inFlightOpenAppGen !== undefined &&
      this.#inFlightOpenAppGen === this.#stageGeneration
    ) {
      if (input.viewportPoints !== undefined) {
        this.#viewportPoints = { ...input.viewportPoints };
      }
      if (input.privacyCover !== undefined && input.privacyCover !== this.#privacyCoverRequested) {
        this.#privacyCoverRequested = input.privacyCover;
        this.#privacyCoverActive = input.privacyCover;
        await this.#helper.stageConfigure?.({
          stageMode: "stage",
          ...(this.#viewportPoints !== undefined ? { viewportPoints: this.#viewportPoints } : {}),
          privacyCover: this.#privacyCoverRequested,
          ...(input.targetFps !== undefined ? { targetFps: input.targetFps } : {}),
        }).catch(() => {});
      }
      return {
        state: this.getStageStateForSession(input.deviceId, input.sessionId),
        displayId: this.#virtualDisplayId,
      };
    }

    const gen = this.#bumpGeneration();
    const targetOwner: StageOwner = { deviceId: input.deviceId, sessionId: input.sessionId };
    this.#inFlightStageTarget = targetOwner;

    return this.#enqueueLifecycle(async (): Promise<StageConfigureOutcome> => {
      let helperPromoted = false;
      try {
        if (this.#crashRecoveryPromise) {
          await this.#crashRecoveryPromise;
        }
        await this.#ledger.ensureLoaded();
        if (gen !== this.#stageGeneration) {
          return { state: this.getStageStateForSession(input.deviceId, input.sessionId), superseded: true };
        }

        const isCurrentOwner =
          this.#owner?.deviceId === input.deviceId && this.#owner.sessionId === input.sessionId;
        const isSameDeviceStageOwner =
          this.#owner?.deviceId === input.deviceId && this.#mode === "stage";
        const isSameDeviceOwner =
          this.#owner?.deviceId === input.deviceId &&
          (this.#mode === "stage" || this.#privacyCoverActive || this.#privacyCoverRequested);
        const desiredMode: RemoteDesktopStageMode =
          input.stageMode ?? ((isCurrentOwner || isSameDeviceStageOwner) ? this.#mode : "desktop");
        const desiredPrivacyCover =
          input.privacyCover !== undefined
            ? input.privacyCover
            : (isCurrentOwner || isSameDeviceOwner)
              ? this.#privacyCoverRequested
              : false;

        if (input.viewportPoints !== undefined) {
          this.#viewportPoints = { ...input.viewportPoints };
        }
        this.#privacyCoverRequested = desiredPrivacyCover;

        if (desiredMode === "desktop") {
          if (desiredPrivacyCover) {
            if (!this.isStageSupported()) {
              if (
                this.#mode === "stage" ||
                this.#ledger.list().length > 0 ||
                isCurrentOwner ||
                isSameDeviceOwner
              ) {
                await this.#recoverAndResetToDesktop();
              } else {
                this.#resetInMemoryState();
              }
              return {
                state: desktopStageState(),
                error: "stage_not_supported",
              };
            }
            return this.#transitionToDesktopWithPrivacyCover(
              gen,
              { deviceId: input.deviceId, sessionId: input.sessionId },
            );
          }
          if (
            this.#mode === "stage" ||
            this.#ledger.list().length > 0 ||
            isCurrentOwner ||
            isSameDeviceOwner ||
            this.#privacyCoverActive
          ) {
            await this.#recoverAndResetToDesktop();
          }
          return { state: desktopStageState() };
        }

        if (!this.isStageSupported()) {
          this.#log?.(
            `StageController configureStage rejected (device=${input.deviceId}, session=${input.sessionId}): stage_not_supported`,
          );
          return {
            state: desktopStageState(),
            error: "stage_not_supported",
          };
        }

        const effectiveTargetWindowId =
          input.targetWindowId !== undefined
            ? input.targetWindowId
            : (isCurrentOwner || isSameDeviceStageOwner)
              ? this.#activeWindowId
              : undefined;

        // If a specific target window is known in cache, persist its original frame BEFORE moving it (WAL).
        if (typeof effectiveTargetWindowId === "string" && effectiveTargetWindowId.length > 0) {
          await this.#recordCachedWindowBeforeStage(effectiveTargetWindowId);
          if (gen !== this.#stageGeneration) {
            return { state: this.getStageStateForSession(input.deviceId, input.sessionId), superseded: true };
          }
        }

        const stageConfigureParams = {
          stageMode: "stage" as const,
          ...(this.#viewportPoints !== undefined ? { viewportPoints: this.#viewportPoints } : {}),
          ...(effectiveTargetWindowId !== undefined ? { targetWindowId: effectiveTargetWindowId } : {}),
          privacyCover: this.#privacyCoverRequested,
          ...(input.targetFps !== undefined ? { targetFps: input.targetFps } : {}),
        };
        let result = await this.#helper.stageConfigure!(stageConfigureParams);

        const parseRestartHelperUnderlyingError = (rawErr: string | undefined): string | undefined => {
          if (rawErr === "service_ready_restart_helper") return "idd_adapter_enable_access_denied";
          const prefix = "service_ready_restart_helper:";
          if (typeof rawErr === "string" && rawErr.startsWith(prefix)) {
            return rawErr.slice(prefix.length) || "idd_adapter_enable_access_denied";
          }
          return undefined;
        };

        const restartUnderlyingErr = !result.ok
          ? parseRestartHelperUnderlyingError(result.error)
          : undefined;
        if (restartUnderlyingErr !== undefined && this.#callbacks.promoteHelperForStage) {
          const promoted = await this.#callbacks.promoteHelperForStage();
          if (promoted) {
            helperPromoted = true;
          }
          if (gen !== this.#stageGeneration) {
            return {
              state: this.getStageStateForSession(input.deviceId, input.sessionId),
              superseded: true,
              ...(helperPromoted ? { helperPromoted: true } : {}),
            };
          }
          if (promoted) {
            result = await this.#helper.stageConfigure!(stageConfigureParams);
          }
          if (!result.ok) {
            const retryUnderlying = parseRestartHelperUnderlyingError(result.error);
            if (retryUnderlying !== undefined) {
              result = { ...result, error: retryUnderlying };
            }
          }
        } else if (restartUnderlyingErr !== undefined) {
          result = { ...result, error: restartUnderlyingErr };
        }

        const helperCommittedStage =
          result.ok && result.mode !== "desktop" && result.backend !== "desktop";
        if (!helperCommittedStage) {
          const failureReason = result.error ?? "helper_rejected_stage";
          this.#log?.(
            `StageController configureStage failed (device=${input.deviceId}, session=${input.sessionId}, mode=${result.mode}, backend=${result.backend}): ${failureReason}`,
          );
          await this.#recoverAndResetToDesktop();
          if (gen !== this.#stageGeneration) {
            return {
              state: this.getStageStateForSession(input.deviceId, input.sessionId),
              superseded: true,
              ...(helperPromoted ? { helperPromoted: true } : {}),
            };
          }
          return {
            state: desktopStageState(),
            ...(helperPromoted ? { helperPromoted: true } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
          };
        }

        // Always commit the Helper's actual Stage state 1:1 before checking whether a newer
        // queued transition superseded us, so StageController memory never diverges from Helper.
        await this.#removeRestoredWindowsFromLedger(result.restoredWindowIds);
        if (result.activeWindowId && result.originalFrame && result.activePid) {
          await this.#ledger.recordBeforeStage({
            windowId: result.activeWindowId,
            pid: result.activePid,
            appName: result.activeAppName ?? "",
            ...(result.activeBundleId !== undefined ? { bundleId: result.activeBundleId } : {}),
            originalFrame: result.originalFrame,
            ...(result.wasMinimized !== undefined ? { wasMinimized: result.wasMinimized } : {}),
            ...(result.wasFullScreen !== undefined ? { wasFullScreen: result.wasFullScreen } : {}),
          });
        }
        this.#owner = { deviceId: input.deviceId, sessionId: input.sessionId };
        this.#mode = "stage";
        this.#notifyStageOwnerIfChanged();
        this.#backend = result.backend;
        if (result.displayId !== undefined) {
          this.#virtualDisplayId = result.displayId;
        }
        this.#activeWindowId = result.activeWindowId;
        this.#activePid = result.activePid;
        this.#activeAppName = result.activeAppName;
        this.#activeBundleId = result.activeBundleId;
        this.#activeDocumentPath = result.activeDocumentPath ?? undefined;
        this.#secondaryWindowId = result.secondaryWindowId ?? null;
        this.#secondaryPid = result.secondaryPid;
        this.#secondaryAppName = result.secondaryAppName;
        this.#splitRatio = result.splitRatio;
        this.#dpiScalePercent = result.dpiScalePercent;
        this.#refreshRate = result.refreshRate;
        this.#nativeTouch = result.nativeTouch;
        this.#shownArea = result.shownArea ? { ...result.shownArea } : undefined;
        this.#privacyCoverActive = result.privacyCoverActive ?? this.#privacyCoverRequested;

        if (result.activeWindowId && result.activePid) {
          this.#pushRecentWindow({
            windowId: result.activeWindowId,
            pid: result.activePid,
            appName: result.activeAppName ?? "",
            ...(result.activeBundleId !== undefined ? { bundleId: result.activeBundleId } : {}),
          });
        }
        this.#notifyPluginFocus("focus_changed");

        if (gen !== this.#stageGeneration) {
          return {
            state: this.getStageStateForSession(input.deviceId, input.sessionId),
            ...(this.isStageActiveFor(input.deviceId, input.sessionId) && this.#virtualDisplayId !== undefined
              ? { displayId: this.#virtualDisplayId }
              : {}),
            superseded: true,
            ...(helperPromoted ? { helperPromoted: true } : {}),
          };
        }
        return {
          state: this.getStageStateForSession(input.deviceId, input.sessionId),
          displayId: this.#virtualDisplayId,
          ...(helperPromoted ? { helperPromoted: true } : {}),
        };
      } catch (err) {
        await this.#recoverAndResetToDesktop();
        if (gen !== this.#stageGeneration) {
          return {
            state: this.getStageStateForSession(input.deviceId, input.sessionId),
            superseded: true,
            ...(helperPromoted ? { helperPromoted: true } : {}),
          };
        }
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 512);
        this.#log?.(`Stage configure failed, falling back to desktop: ${message}`);
        return {
          state: desktopStageState(),
          ...(helperPromoted ? { helperPromoted: true } : {}),
          error: message,
        };
      } finally {
        if (this.#inFlightStageTarget === targetOwner) {
          this.#inFlightStageTarget = undefined;
        }
      }
    });
  }

  async handleLauncherList(
    _deviceId: string,
    request: HostDesktopStageLauncherListRequest,
  ): Promise<HostDesktopStageLauncherStateMessage> {
    if (!this.isStageSupported() || !this.#helper.stageLauncherList) {
      return {
        type: "host.desktop.stage.launcher.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        windows: [],
        apps: [],
        error: "stage_not_supported",
      };
    }

    try {
      const result = await this.#helper.stageLauncherList({
        ...(request.query !== undefined ? { query: request.query } : {}),
        ...(request.includeThumbnails !== undefined ? { includeThumbnails: request.includeThumbnails } : {}),
        ...(request.knownIconAppIds !== undefined ? { knownIconAppIds: request.knownIconAppIds } : {}),
      });
      this.#updateWindowCache(result.windows);
      return {
        type: "host.desktop.stage.launcher.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        windows: result.windows,
        apps: result.apps,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    } catch (err) {
      return {
        type: "host.desktop.stage.launcher.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        windows: [],
        apps: [],
        error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
  }

  async handleWindowAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    const gen = this.#bumpGeneration();
    const protectsFromPassiveViewportConfigure =
      request.action === "open_app" || request.action === "focus" || request.action === "new_window";
    if (protectsFromPassiveViewportConfigure) {
      this.#inFlightOpenAppGen = gen;
    }
    try {
      await this.#lifecycleChain;
      if (this.#crashRecoveryPromise) {
        await this.#crashRecoveryPromise;
      }
      await this.#ledger.ensureLoaded();
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }

      if (!this.isStageSupported() || !this.#helper.stageWindowAction) {
        return this.#actionError(request, "stage_not_supported");
      }

      if (request.action === "focus") {
        return await this.#handleFocusAction(deviceId, request, gen);
      }
      if (request.action === "open_app") {
        return await this.#handleOpenAppAction(deviceId, request, gen);
      }
      if (request.action === "new_window") {
        return await this.#handleNewWindowAction(deviceId, request, gen);
      }
      if (request.action === "snap_secondary" || request.action === "unsnap_secondary") {
        return await this.#handleSnapSecondaryAction(deviceId, request, gen);
      }
      if (request.action === "quit_app") {
        return await this.#handleQuitAppAction(deviceId, request, gen);
      }
      return await this.#handleCloseAction(deviceId, request, gen);
    } finally {
      if (protectsFromPassiveViewportConfigure && this.#inFlightOpenAppGen === gen) {
        this.#inFlightOpenAppGen = undefined;
      }
    }
  }

  async handleTextCommit(
    deviceId: string,
    request: HostDesktopStageTextCommitRequest,
  ): Promise<HostDesktopStageTextCommitResultMessage> {
    if (!this.isStageSupported() || !this.#helper.stageTextCommit) {
      return {
        type: "host.desktop.stage.text.commit.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error: "stage_not_supported",
      };
    }

    const reqId = request.requestId?.trim();
    const dedupKey = reqId ? `${deviceId}:${request.sessionId}:${reqId}` : undefined;
    if (dedupKey) {
      const existing = this.#textCommitByRequestKey.get(dedupKey);
      if (existing) {
        return existing;
      }
    }

    const helperFn = this.#helper.stageTextCommit.bind(this.#helper);
    const runPromise = (async (): Promise<HostDesktopStageTextCommitResultMessage> => {
      try {
        const result = await helperFn({
          text: request.text,
          ...(request.backspacesBefore !== undefined ? { backspacesBefore: request.backspacesBefore } : {}),
        });
        return {
          type: "host.desktop.stage.text.commit.result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ok: result.ok,
          ...(result.insertedUtf16 !== undefined ? { insertedUtf16: result.insertedUtf16 } : {}),
          ...(result.backspaces !== undefined ? { backspaces: result.backspaces } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
      } catch (err) {
        return {
          type: "host.desktop.stage.text.commit.result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ok: false,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
        };
      }
    })();

    if (dedupKey) {
      if (this.#textCommitByRequestKey.size >= 256) {
        const oldestKey = this.#textCommitByRequestKey.keys().next().value;
        if (oldestKey !== undefined) {
          this.#textCommitByRequestKey.delete(oldestKey);
        }
      }
      this.#textCommitByRequestKey.set(dedupKey, runPromise);
    }
    return runPromise;
  }

  async handleMenuList(
    _deviceId: string,
    request: HostDesktopStageMenuListRequest,
  ): Promise<HostDesktopStageMenuStateMessage> {
    if (!this.isStageSupported() || !this.#helper.stageMenuList) {
      return {
        type: "host.desktop.stage.menu.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        items: [],
        error: "stage_not_supported",
      };
    }
    const targetPid = request.pid ?? this.#activePid;
    try {
      const result = await this.#helper.stageMenuList({
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        ...(request.parentPath !== undefined ? { parentPath: request.parentPath } : {}),
        ...(request.query !== undefined ? { query: request.query } : {}),
      });
      return {
        type: "host.desktop.stage.menu.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ...(result.pid !== undefined ? { pid: result.pid } : targetPid !== undefined ? { pid: targetPid } : {}),
        ...(result.appName !== undefined
          ? { appName: result.appName }
          : this.#activeAppName !== undefined
            ? { appName: this.#activeAppName }
            : {}),
        ...(result.parentPath !== undefined ? { parentPath: result.parentPath } : {}),
        items: result.items,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    } catch (err) {
      return {
        type: "host.desktop.stage.menu.state",
        requestId: request.requestId,
        sessionId: request.sessionId,
        items: [],
        error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
  }

  async handleMenuInvoke(
    _deviceId: string,
    request: HostDesktopStageMenuInvokeRequest,
  ): Promise<HostDesktopStageMenuInvokeResultMessage> {
    if (!this.isStageSupported() || !this.#helper.stageMenuInvoke) {
      return {
        type: "host.desktop.stage.menu.invoke.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error: "stage_not_supported",
      };
    }
    const targetPid = request.pid ?? this.#activePid;
    try {
      const result = await this.#helper.stageMenuInvoke({
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        menuPath: request.menuPath,
      });
      return {
        type: "host.desktop.stage.menu.invoke.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: result.ok,
        ...(result.triggeredTitle !== undefined ? { triggeredTitle: result.triggeredTitle } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    } catch (err) {
      return {
        type: "host.desktop.stage.menu.invoke.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: false,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
  }

  /**
   * Event-driven handler for native `stage.event` packets pushed by Helper (`AXObserver` + `NSWorkspace`).
   */
  handleHelperStageEvent(event: DesktopHelperStageEvent): void {
    const helperAdoptedMatch =
      event.eventKind === "focus_changed" && event.windowId !== undefined
        ? this.#toHelperAdoptedMatch(event)
        : undefined;

    const owner = this.#owner;
    if (!owner) {
      if (helperAdoptedMatch && this.#pendingWaiters.size > 0) {
        this.#notifyPendingWaiters(helperAdoptedMatch);
      }
      return;
    }

    if (event.eventKind === "privacy_cover_changed") {
      if (event.privacyCoverActive !== undefined) {
        this.#privacyCoverActive = event.privacyCoverActive;
        this.#privacyCoverRequested = event.privacyCoverActive;
      }
      if (this.#mode === "desktop" && !this.#privacyCoverActive) {
        this.#owner = undefined;
      }
      this.#callbacks.sendStageEvent(owner.deviceId, {
        type: "host.desktop.stage.event",
        sessionId: owner.sessionId,
        eventKind: "privacy_cover_changed",
        privacyCoverActive: this.#privacyCoverActive,
      });
      this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
      return;
    }

    if (this.#mode !== "stage") {
      if (helperAdoptedMatch && this.#pendingWaiters.size > 0) {
        this.#notifyPendingWaiters(helperAdoptedMatch);
      }
      return;
    }

    if (event.restoredWindowIds && event.restoredWindowIds.length > 0) {
      void this.#removeRestoredWindowsFromLedger(event.restoredWindowIds);
    }

    if (event.eventKind === "recalled_to_desktop") {
      const exitedVirtualDisplayId = this.#virtualDisplayId;
      this.#bumpGeneration();
      this.#resetInMemoryState();
      void this.#ledger.recoverAll(async () => {}).catch(() => {});
      this.#callbacks.onStageExitedToDesktop?.(owner.deviceId, owner.sessionId, exitedVirtualDisplayId);
      this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
      return;
    }

    if (event.eventKind === "text_focus") {
      this.#callbacks.sendStageEvent(owner.deviceId, {
        type: "host.desktop.stage.event",
        sessionId: owner.sessionId,
        eventKind: "text_focus",
        ...(event.windowId !== undefined ? { windowId: event.windowId } : {}),
        ...(event.pid !== undefined ? { pid: event.pid } : {}),
        ...(event.focused !== undefined ? { focused: event.focused } : {}),
        ...(event.caretNormRect !== undefined ? { caretNormRect: event.caretNormRect } : {}),
        ...(event.secure !== undefined ? { secure: event.secure } : {}),
        ...(event.tapTriggered !== undefined ? { tapTriggered: event.tapTriggered } : {}),
        ...(event.tapHitEditable !== undefined ? { tapHitEditable: event.tapHitEditable } : {}),
      });
      return;
    }

    if (event.eventKind === "layout_updated") {
      if (
        event.windowId !== undefined &&
        this.#activeWindowId !== null &&
        event.windowId !== this.#activeWindowId
      ) {
        return;
      }
      if (event.shownArea !== undefined) {
        this.#shownArea = { ...event.shownArea };
      }
      if (event.activeDocumentPath !== undefined) {
        this.#activeDocumentPath = event.activeDocumentPath ?? undefined;
      }
      if (event.secondaryWindowId !== undefined) {
        this.#secondaryWindowId = event.secondaryWindowId;
        this.#secondaryPid = event.secondaryWindowId === null ? undefined : event.secondaryPid;
        this.#secondaryAppName = event.secondaryWindowId === null ? undefined : event.secondaryAppName;
      }
      if (event.splitRatio !== undefined) {
        this.#splitRatio = event.splitRatio;
      } else if (this.#secondaryWindowId === null) {
        this.#splitRatio = undefined;
      }
      this.#callbacks.onStageLayoutUpdated?.(owner.deviceId, owner.sessionId, this.#shownArea);
      this.#callbacks.sendStageEvent(owner.deviceId, {
        type: "host.desktop.stage.event",
        sessionId: owner.sessionId,
        eventKind: "layout_updated",
        ...(event.windowId !== undefined ? { windowId: event.windowId } : {}),
        ...(event.pid !== undefined ? { pid: event.pid } : {}),
        ...(event.appName !== undefined ? { appName: event.appName } : {}),
        ...(event.bundleId !== undefined ? { bundleId: event.bundleId } : {}),
        ...(event.activeDocumentPath !== undefined ? { activeDocumentPath: event.activeDocumentPath } : {}),
        ...(event.shownArea !== undefined ? { shownArea: event.shownArea } : {}),
      });
      this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
      return;
    }

    if (event.eventKind === "focus_changed") {
      if (event.secondaryWindowId !== undefined) {
        this.#secondaryWindowId = event.secondaryWindowId;
        this.#secondaryPid = event.secondaryWindowId === null ? undefined : event.secondaryPid;
        this.#secondaryAppName = event.secondaryWindowId === null ? undefined : event.secondaryAppName;
        if (event.secondaryWindowId === null) {
          this.#splitRatio = undefined;
        }
      } else if (event.windowId !== undefined && event.windowId === this.#secondaryWindowId) {
        this.#secondaryWindowId = null;
        this.#secondaryPid = undefined;
        this.#secondaryAppName = undefined;
        this.#splitRatio = undefined;
      }
      if (event.windowId !== undefined) {
        const prevWindowId = this.#activeWindowId;
        this.#activeWindowId = event.windowId;
        if (event.pid !== undefined) this.#activePid = event.pid;
        if (event.appName !== undefined) this.#activeAppName = event.appName;
        if (event.bundleId !== undefined) this.#activeBundleId = event.bundleId;
        if (event.activeDocumentPath !== undefined) {
          this.#activeDocumentPath = event.activeDocumentPath ?? undefined;
        } else if (event.windowId !== prevWindowId) {
          this.#activeDocumentPath = undefined;
        }
        if (event.shownArea !== undefined) {
          this.#shownArea = { ...event.shownArea };
          this.#callbacks.onStageLayoutUpdated?.(owner.deviceId, owner.sessionId, this.#shownArea);
        }
        if (event.originalFrame !== undefined && event.pid !== undefined) {
          void this.#ledger.recordBeforeStage({
            windowId: event.windowId,
            pid: event.pid,
            appName: event.appName ?? this.#activeAppName ?? "",
            ...(event.bundleId !== undefined
              ? { bundleId: event.bundleId }
              : this.#activeBundleId !== undefined
                ? { bundleId: this.#activeBundleId }
                : {}),
            originalFrame: event.originalFrame,
            ...(event.wasMinimized !== undefined ? { wasMinimized: event.wasMinimized } : {}),
            ...(event.wasFullScreen !== undefined ? { wasFullScreen: event.wasFullScreen } : {}),
          }).catch(() => {});
        }
        if (event.pid !== undefined) {
          this.#pushRecentWindow({
            windowId: event.windowId,
            pid: event.pid,
            appName: event.appName ?? this.#activeAppName ?? "",
            ...(event.bundleId !== undefined ? { bundleId: event.bundleId } : {}),
          });
        }
      }
      this.#callbacks.sendStageEvent(owner.deviceId, {
        type: "host.desktop.stage.event",
        sessionId: owner.sessionId,
        eventKind: "focus_changed",
        ...(event.windowId !== undefined ? { windowId: event.windowId } : {}),
        ...(event.pid !== undefined ? { pid: event.pid } : {}),
        ...(event.appName !== undefined ? { appName: event.appName } : {}),
        ...(event.bundleId !== undefined ? { bundleId: event.bundleId } : {}),
        ...(event.activeDocumentPath !== undefined
          ? { activeDocumentPath: event.activeDocumentPath }
          : this.#activeDocumentPath === undefined
            ? { activeDocumentPath: null }
            : {}),
        ...(event.shownArea !== undefined ? { shownArea: event.shownArea } : {}),
      });
      this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
      this.#notifyPluginFocus("focus_changed");
      if (helperAdoptedMatch && this.#pendingWaiters.size > 0) {
        this.#notifyPendingWaiters(helperAdoptedMatch);
      }
      return;
    }

    if (event.eventKind === "window_closed") {
      const closedId = event.windowId ?? this.#activeWindowId ?? undefined;
      if (closedId !== undefined && closedId === this.#secondaryWindowId) {
        this.#secondaryWindowId = null;
        this.#secondaryPid = undefined;
        this.#secondaryAppName = undefined;
        this.#splitRatio = undefined;
        this.#windowCache.delete(closedId);
        void this.#ledger.remove(closedId).catch(() => {});
        this.#callbacks.sendStageEvent(owner.deviceId, {
          type: "host.desktop.stage.event",
          sessionId: owner.sessionId,
          eventKind: "window_closed",
          windowId: closedId,
          secondaryWindowId: null,
        });
        this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
        return;
      }
      if (closedId !== undefined) {
        this.#removeRecentWindow(closedId);
        this.#windowCache.delete(closedId);
        void this.#ledger.remove(closedId).catch(() => {});
      }
      this.#callbacks.sendStageEvent(owner.deviceId, {
        type: "host.desktop.stage.event",
        sessionId: owner.sessionId,
        eventKind: "window_closed",
        ...(closedId !== undefined ? { windowId: closedId } : {}),
        ...(event.pid !== undefined ? { pid: event.pid } : {}),
        ...(event.appName !== undefined ? { appName: event.appName } : {}),
        ...(event.bundleId !== undefined ? { bundleId: event.bundleId } : {}),
      });
      if (closedId === undefined || closedId === this.#activeWindowId) {
        const gen = this.#bumpGeneration();
        void this.#fallbackAfterActiveWindowClosed(owner, gen);
      }
    }
  }

  async handleSessionStopped(deviceId: string, sessionId?: string): Promise<void> {
    const matchesOwner =
      this.#owner?.deviceId === deviceId &&
      (sessionId === undefined || this.#owner.sessionId === sessionId);
    const matchesInFlight =
      this.#inFlightStageTarget?.deviceId === deviceId &&
      (sessionId === undefined || this.#inFlightStageTarget.sessionId === sessionId);
    if (!matchesOwner && !matchesInFlight) return;
    this.#bumpGeneration();
    await this.#enqueueLifecycle(async () => {
      if (!this.#owner || this.#owner.deviceId !== deviceId) return;
      if (sessionId !== undefined && this.#owner.sessionId !== sessionId) return;
      this.#bumpGeneration();
      await this.#recoverAndResetToDesktop();
    });
  }

  async handleDeviceDisconnected(deviceId: string): Promise<void> {
    if (this.#owner?.deviceId !== deviceId && this.#inFlightStageTarget?.deviceId !== deviceId) return;
    this.#bumpGeneration();
    await this.#enqueueLifecycle(async () => {
      if (!this.#owner || this.#owner.deviceId !== deviceId) return;
      this.#bumpGeneration();
      await this.#recoverAndResetToDesktop();
    });
  }

  async handleAllSessionsStopped(): Promise<void> {
    const gen = this.#bumpGeneration();
    await this.#enqueueLifecycle(async () => {
      if (gen !== this.#stageGeneration) return;
      if (
        this.#mode === "stage" ||
        this.#owner !== undefined ||
        this.#privacyCoverActive ||
        this.#privacyCoverRequested ||
        this.#ledger.list().length > 0
      ) {
        await this.#recoverAndResetToDesktop();
      }
    });
  }

  handleHelperUnexpectedExit(): void {
    this.#bumpGeneration();
    this.#resetInMemoryState();
    // Best-effort auto-recovery of staged windows after a helper crash (ADR-0139 §4.7).
    if (this.#ledger.list().length > 0) {
      const recovery: Promise<void> = this.#ledger
        .recoverAll((entry) => this.#restoreLedgerEntry(entry))
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.#crashRecoveryPromise === recovery) {
            this.#crashRecoveryPromise = undefined;
          }
        });
      this.#crashRecoveryPromise = recovery;
    }
  }

  async close(): Promise<void> {
    const gen = this.#bumpGeneration();
    await this.#enqueueLifecycle(async () => {
      if (gen !== this.#stageGeneration) return;
      if (
        this.#mode === "stage" ||
        this.#owner !== undefined ||
        this.#privacyCoverActive ||
        this.#privacyCoverRequested ||
        this.#ledger.list().length > 0
      ) {
        await this.#recoverAndResetToDesktop();
      }
    });
  }

  // ── Internal Action Helpers ──

  async #handleFocusAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    if (!request.windowId && !request.pid) {
      return this.#actionError(request, "focus_requires_window_id");
    }
    if (request.windowId) {
      await this.#recordCachedWindowBeforeStage(request.windowId);
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
    }
    try {
      const focusVp = this.#viewportPoints ? { ...this.#viewportPoints } : undefined;
      const res = await this.#helper.stageWindowAction!({
        action: "focus",
        ...(request.windowId !== undefined ? { windowId: request.windowId } : {}),
        ...(request.pid !== undefined ? { pid: request.pid } : {}),
        ...(request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
        ...(request.appName !== undefined ? { appName: request.appName } : {}),
        ...(focusVp !== undefined ? { viewportPoints: focusVp } : {}),
      });
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!res.ok) {
        return this.#actionError(request, res.error ?? "focus_failed");
      }
      await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
        windowId: res.windowId ?? request.windowId,
        pid: res.pid ?? request.pid,
        appName: res.appName ?? request.appName,
        bundleId: res.bundleId ?? request.bundleId,
        activeDocumentPath: res.activeDocumentPath,
        secondaryWindowId: res.secondaryWindowId,
        secondaryPid: res.secondaryPid,
        secondaryAppName: res.secondaryAppName,
        splitRatio: res.splitRatio,
        dpiScalePercent: res.dpiScalePercent,
        refreshRate: res.refreshRate,
        nativeTouch: res.nativeTouch,
        displayId: res.displayId,
        shownArea: res.shownArea,
        originalFrame: res.originalFrame,
        wasMinimized: res.wasMinimized,
        wasFullScreen: res.wasFullScreen,
        restoredWindowIds: res.restoredWindowIds,
      }, gen);
      await this.#reconcileViewportIfChangedDuringOpenApp(deviceId, request.sessionId, focusVp, gen);
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: "focus",
        ...(this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
        ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleOpenAppAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    this.#inFlightOpenAppGen = gen;
    try {
      return await this.#runOpenAppAction(deviceId, request, gen);
    } finally {
      if (this.#inFlightOpenAppGen === gen) {
        this.#inFlightOpenAppGen = undefined;
      }
    }
  }

  async #reconcileViewportIfChangedDuringOpenApp(
    deviceId: string,
    sessionId: string,
    usedViewport: RemoteDesktopStageViewport | undefined,
    gen: number,
  ): Promise<void> {
    const latest = this.#viewportPoints;
    if (
      gen !== this.#stageGeneration ||
      !this.#activeWindowId ||
      !latest ||
      (usedViewport !== undefined &&
        Math.abs(latest.width - usedViewport.width) <= 1 &&
        Math.abs(latest.height - usedViewport.height) <= 1 &&
        Math.abs(latest.scale - usedViewport.scale) <= 0.05)
    ) {
      return;
    }
    try {
      const cfg = await this.#helper.stageConfigure?.({
        stageMode: "stage",
        viewportPoints: latest,
        targetWindowId: this.#activeWindowId,
        ...(this.#activePid !== undefined ? { targetPid: this.#activePid } : {}),
        privacyCover: this.#privacyCoverRequested,
      });
      if (gen !== this.#stageGeneration || !cfg?.ok) return;
      if (cfg.displayId !== undefined) {
        this.#virtualDisplayId = cfg.displayId;
      }
      if (cfg.dpiScalePercent !== undefined) this.#dpiScalePercent = cfg.dpiScalePercent;
      if (cfg.refreshRate !== undefined) this.#refreshRate = cfg.refreshRate;
      if (cfg.nativeTouch !== undefined) this.#nativeTouch = cfg.nativeTouch;
      if (cfg.shownArea) {
        this.#shownArea = { ...cfg.shownArea };
      }
      this.#callbacks.onStageLayoutUpdated?.(deviceId, sessionId, this.#shownArea);
      this.#callbacks.sendDesktopState(deviceId, sessionId);
    } catch {
      // Best-effort post-launch viewport sync.
    }
  }

  async #runOpenAppAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    // Step 1: Check existing windows for (bundleId / appName / pid / appId) first.
    const existing = await this.#findExistingWindowForApp(request, gen);
    if (gen !== this.#stageGeneration) {
      return this.#actionError(request, "superseded");
    }
    if (existing) {
      await this.#recordLauncherWindowBeforeStage(existing);
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      try {
        const focusVp = this.#viewportPoints ? { ...this.#viewportPoints } : undefined;
        const res = await this.#helper.stageWindowAction!({
          action: "focus",
          windowId: existing.windowId,
          pid: existing.pid,
          ...(existing.bundleId !== undefined ? { bundleId: existing.bundleId } : {}),
          appName: existing.appName,
          ...(focusVp !== undefined ? { viewportPoints: focusVp } : {}),
        });
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
        if (res.ok) {
          await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
            windowId: res.windowId ?? existing.windowId,
            pid: res.pid ?? existing.pid,
            appName: res.appName ?? existing.appName,
            bundleId: res.bundleId ?? existing.bundleId,
            activeDocumentPath: res.activeDocumentPath,
            displayId: res.displayId,
            shownArea: res.shownArea,
            originalFrame: res.originalFrame ?? existing.bounds,
            wasMinimized: res.wasMinimized ?? existing.isMinimized,
            wasFullScreen: res.wasFullScreen,
            restoredWindowIds: res.restoredWindowIds,
          }, gen);
          await this.#reconcileViewportIfChangedDuringOpenApp(deviceId, request.sessionId, focusVp, gen);
          if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
          return {
            type: "host.desktop.stage.window.action.result",
            requestId: request.requestId,
            sessionId: request.sessionId,
            ok: true,
            action: "open_app",
            ...(this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
            ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
          };
        }
      } catch {
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      }
      // Cached window disappeared or rejected focus; evict stale cache entry and fall through to `open_app` reopen.
      this.#windowCache.delete(existing.windowId);
      this.#removeRecentWindow(existing.windowId);
      await this.#ledger.remove(existing.windowId).catch(() => {});
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
    }

    // Step 2: No existing standard window found -> launch the app and wait boundedly (cancellable).
    const preLaunchActiveWindowId = this.#activeWindowId;
    const preLaunchWindowIds = new Set(this.#windowCache.keys());
    let earlyAdoptedMatch: PendingWindowMatch | undefined;
    const earlyWaiter: PendingWindowWaiter = {
      matches: (candidate) =>
        Boolean(
          candidate.adoptedByHelperEvent &&
            helperAdoptedEventMatchesOpenApp(
              candidate,
              request,
              preLaunchWindowIds,
              preLaunchActiveWindowId,
            ),
        ),
      resolve: (match) => {
        if (match && !earlyAdoptedMatch) {
          earlyAdoptedMatch = match;
        }
      },
    };
    this.#pendingWaiters.add(earlyWaiter);
    try {
      const launchVp = this.#viewportPoints ? { ...this.#viewportPoints } : undefined;
      let launchRes: Awaited<ReturnType<NonNullable<DesktopHelperDriver["stageWindowAction"]>>>;
      try {
        launchRes = await this.#helper.stageWindowAction!({
          action: "open_app",
          ...(request.pid !== undefined ? { pid: request.pid } : {}),
          ...(request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
          ...(request.appId !== undefined ? { appId: request.appId } : {}),
          ...(request.appName !== undefined ? { appName: request.appName } : {}),
          ...(launchVp !== undefined ? { viewportPoints: launchVp } : {}),
        });
      } finally {
        this.#pendingWaiters.delete(earlyWaiter);
      }
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!launchRes.ok) {
        return this.#actionError(request, launchRes.error ?? "open_app_failed");
      }

      if (launchRes.windowId) {
        await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
          windowId: launchRes.windowId,
          pid: launchRes.pid ?? request.pid,
          appName: launchRes.appName ?? request.appName,
          bundleId: launchRes.bundleId ?? request.bundleId,
          activeDocumentPath: launchRes.activeDocumentPath,
          backend: launchRes.backend,
          secondaryWindowId: launchRes.secondaryWindowId,
          secondaryPid: launchRes.secondaryPid,
          secondaryAppName: launchRes.secondaryAppName,
          splitRatio: launchRes.splitRatio,
          dpiScalePercent: launchRes.dpiScalePercent,
          refreshRate: launchRes.refreshRate,
          nativeTouch: launchRes.nativeTouch,
          displayId: launchRes.displayId,
          shownArea: launchRes.shownArea,
          originalFrame: launchRes.originalFrame,
          wasMinimized: launchRes.wasMinimized,
          wasFullScreen: launchRes.wasFullScreen,
          restoredWindowIds: launchRes.restoredWindowIds,
        }, gen);
        await this.#reconcileViewportIfChangedDuringOpenApp(deviceId, request.sessionId, launchVp, gen);
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
        return {
          type: "host.desktop.stage.window.action.result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ok: true,
          action: "open_app",
          ...(this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
          ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
        };
      }

      const matchQuery = {
        ...(launchRes.pid !== undefined ? { pid: launchRes.pid } : request.pid !== undefined ? { pid: request.pid } : {}),
        ...(launchRes.bundleId !== undefined ? { bundleId: launchRes.bundleId } : request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
        ...(request.appId !== undefined ? { appId: request.appId } : {}),
        ...(launchRes.appName !== undefined ? { appName: launchRes.appName } : request.appName !== undefined ? { appName: request.appName } : {}),
      };
      const appeared =
        earlyAdoptedMatch ??
        (await this.#waitForAppWindow(matchQuery, gen, preLaunchWindowIds, preLaunchActiveWindowId));
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!appeared) {
        return this.#actionError(request, "open_app_window_timeout");
      }

      if (appeared.originalFrame && appeared.pid) {
        await this.#ledger.recordBeforeStage({
          windowId: appeared.windowId,
          pid: appeared.pid,
          appName: appeared.appName ?? request.appName ?? "",
          ...(appeared.bundleId !== undefined ? { bundleId: appeared.bundleId } : {}),
          originalFrame: appeared.originalFrame,
          ...(appeared.wasMinimized !== undefined ? { wasMinimized: appeared.wasMinimized } : {}),
          ...(appeared.wasFullScreen !== undefined ? { wasFullScreen: appeared.wasFullScreen } : {}),
        });
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      }

      // Authoritative Helper `focus_changed`: Native Helper already staged and focused `windowId`
      // on the virtual display — commit state directly without a redundant second `focus` IPC call.
      if (appeared.adoptedByHelperEvent) {
        const alreadyAppliedForSession =
          this.#mode === "stage" &&
          this.#owner?.deviceId === deviceId &&
          this.#owner.sessionId === request.sessionId &&
          this.#activeWindowId === appeared.windowId;
        if (!alreadyAppliedForSession) {
          await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
            windowId: appeared.windowId,
            pid: appeared.pid ?? launchRes.pid ?? request.pid,
            appName: appeared.appName ?? launchRes.appName ?? request.appName,
            bundleId: appeared.bundleId ?? launchRes.bundleId ?? request.bundleId,
            activeDocumentPath: appeared.activeDocumentPath,
            backend: launchRes.backend,
            secondaryWindowId: appeared.secondaryWindowId,
            secondaryPid: appeared.secondaryPid,
            secondaryAppName: appeared.secondaryAppName,
            splitRatio: appeared.splitRatio,
            dpiScalePercent: launchRes.dpiScalePercent,
            refreshRate: launchRes.refreshRate,
            nativeTouch: launchRes.nativeTouch,
            displayId: launchRes.displayId,
            shownArea: appeared.shownArea ?? launchRes.shownArea,
            originalFrame: appeared.originalFrame,
            wasMinimized: appeared.wasMinimized,
            wasFullScreen: appeared.wasFullScreen,
            restoredWindowIds: appeared.restoredWindowIds,
          }, gen);
        } else if (launchRes.displayId !== undefined && this.#virtualDisplayId === undefined) {
          this.#virtualDisplayId = launchRes.displayId;
        }
        await this.#reconcileViewportIfChangedDuringOpenApp(deviceId, request.sessionId, launchVp, gen);
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
        return {
          type: "host.desktop.stage.window.action.result",
          requestId: request.requestId,
          sessionId: request.sessionId,
          ok: true,
          action: "open_app",
          ...(this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
          ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
        };
      }

      const focusVp = this.#viewportPoints ? { ...this.#viewportPoints } : undefined;
      const focusRes = await this.#helper.stageWindowAction!({
        action: "focus",
        windowId: appeared.windowId,
        ...(appeared.pid !== undefined ? { pid: appeared.pid } : {}),
        ...(appeared.bundleId !== undefined ? { bundleId: appeared.bundleId } : {}),
        ...(appeared.appName !== undefined ? { appName: appeared.appName } : {}),
        ...(focusVp !== undefined ? { viewportPoints: focusVp } : {}),
      });
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!focusRes.ok) {
        return this.#actionError(request, focusRes.error ?? "focus_failed");
      }
      await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
        windowId: focusRes.windowId ?? appeared.windowId,
        pid: focusRes.pid ?? appeared.pid,
        appName: focusRes.appName ?? appeared.appName ?? request.appName,
        bundleId: focusRes.bundleId ?? appeared.bundleId ?? request.bundleId,
        activeDocumentPath: focusRes.activeDocumentPath,
        displayId: focusRes.displayId,
        shownArea: focusRes.shownArea,
        originalFrame: focusRes.originalFrame ?? appeared.originalFrame,
        wasMinimized: focusRes.wasMinimized ?? appeared.wasMinimized,
        wasFullScreen: focusRes.wasFullScreen,
        restoredWindowIds: focusRes.restoredWindowIds,
      }, gen);
      await this.#reconcileViewportIfChangedDuringOpenApp(deviceId, request.sessionId, focusVp, gen);
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: "open_app",
        ...(this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
        ...(this.#activePid !== undefined ? { pid: this.#activePid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleNewWindowAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    try {
      const res = await this.#helper.stageWindowAction!({
        action: "new_window",
        ...(request.windowId !== undefined ? { windowId: request.windowId } : {}),
        ...(request.pid !== undefined ? { pid: request.pid } : {}),
        ...(request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
        ...(request.appId !== undefined ? { appId: request.appId } : {}),
        ...(request.appName !== undefined ? { appName: request.appName } : {}),
        ...(this.#viewportPoints !== undefined ? { viewportPoints: this.#viewportPoints } : {}),
      });
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!res.ok) {
        return this.#actionError(request, res.error ?? "new_window_failed");
      }
      if (res.windowId) {
        await this.#applyFocusedWindowResult(deviceId, request.sessionId, {
          windowId: res.windowId,
          pid: res.pid ?? request.pid,
          appName: res.appName ?? request.appName,
          bundleId: res.bundleId ?? request.bundleId,
          activeDocumentPath: res.activeDocumentPath,
          displayId: res.displayId,
          shownArea: res.shownArea,
          originalFrame: res.originalFrame,
          wasMinimized: res.wasMinimized,
          wasFullScreen: res.wasFullScreen,
          restoredWindowIds: res.restoredWindowIds,
        }, gen);
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      }
      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: "new_window",
        ...(res.windowId !== undefined ? { windowId: res.windowId } : {}),
        ...(res.pid !== undefined ? { pid: res.pid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleCloseAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    const targetWindowId = request.windowId ?? this.#activeWindowId ?? undefined;
    if (!targetWindowId && !request.pid) {
      return this.#actionError(request, "close_requires_window_id");
    }

    if (targetWindowId) {
      const ledgerEntry = this.#ledger.get(targetWindowId);
      if (ledgerEntry) {
        await this.#restoreLedgerEntry(ledgerEntry).catch(() => {});
        await this.#ledger.remove(targetWindowId).catch(() => {});
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      }
    }

    try {
      const res = await this.#helper.stageWindowAction!({
        action: "close",
        ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
        ...(request.pid !== undefined ? { pid: request.pid } : {}),
        ...(request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
        ...(request.appName !== undefined ? { appName: request.appName } : {}),
      });
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!res.ok) {
        return this.#actionError(request, res.error ?? "close_failed");
      }
      if (targetWindowId) {
        this.#removeRecentWindow(targetWindowId);
        this.#windowCache.delete(targetWindowId);
        if (targetWindowId === this.#secondaryWindowId) {
          this.#secondaryWindowId = null;
          this.#secondaryPid = undefined;
          this.#secondaryAppName = undefined;
          this.#splitRatio = undefined;
          if (res.shownArea) {
            this.#shownArea = { ...res.shownArea };
          }
          const owner = this.#owner ?? { deviceId, sessionId: request.sessionId };
          this.#callbacks.onStageLayoutUpdated?.(owner.deviceId, owner.sessionId, this.#shownArea);
          this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
        } else if (targetWindowId === this.#activeWindowId) {
          const owner = this.#owner ?? { deviceId, sessionId: request.sessionId };
          await this.#fallbackAfterActiveWindowClosed(owner, gen);
          if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
        }
      }
      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: "close",
        ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
        ...(res.pid !== undefined ? { pid: res.pid } : request.pid !== undefined ? { pid: request.pid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleQuitAppAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    const hasExplicitTarget =
      request.windowId !== undefined ||
      request.pid !== undefined ||
      request.bundleId !== undefined ||
      request.appId !== undefined ||
      request.appName !== undefined;

    const targetWindowId = request.windowId ?? (!hasExplicitTarget ? (this.#activeWindowId ?? undefined) : undefined);
    const cachedWin = targetWindowId ? this.#windowCache.get(targetWindowId) : undefined;
    const ledgerWin = targetWindowId ? this.#ledger.get(targetWindowId) : undefined;

    const targetPid =
      request.pid ??
      cachedWin?.pid ??
      ledgerWin?.pid ??
      (!hasExplicitTarget ? this.#activePid : undefined);
    const targetBundleId =
      request.bundleId ??
      cachedWin?.bundleId ??
      ledgerWin?.bundleId ??
      (!hasExplicitTarget ? this.#activeBundleId : undefined);
    const targetAppId = request.appId ?? targetBundleId;
    const targetAppName =
      request.appName ??
      cachedWin?.appName ??
      ledgerWin?.appName ??
      (!hasExplicitTarget ? this.#activeAppName : undefined);

    if (
      targetWindowId === undefined &&
      targetPid === undefined &&
      targetBundleId === undefined &&
      targetAppId === undefined &&
      targetAppName === undefined
    ) {
      return this.#actionError(request, "quit_app_requires_target");
    }

    try {
      const res = await this.#helper.stageWindowAction!({
        action: "quit_app",
        ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        ...(targetBundleId !== undefined ? { bundleId: targetBundleId } : {}),
        ...(targetAppId !== undefined ? { appId: targetAppId } : {}),
        ...(targetAppName !== undefined ? { appName: targetAppName } : {}),
      });
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }
      if (!res.ok) {
        return this.#actionError(request, res.error ?? "quit_app_failed");
      }

      const resolvedPid = res.pid ?? targetPid;
      const appQuery = {
        ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
        ...((res.bundleId ?? targetBundleId) !== undefined ? { bundleId: res.bundleId ?? targetBundleId } : {}),
        ...(targetAppId !== undefined ? { appId: targetAppId } : {}),
        ...((res.appName ?? targetAppName) !== undefined ? { appName: res.appName ?? targetAppName } : {}),
      };

      for (const [wid, win] of [...this.#windowCache.entries()]) {
        if (wid === targetWindowId || matchesAppIdentity(win, appQuery)) {
          this.#windowCache.delete(wid);
          this.#removeRecentWindow(wid);
        }
      }
      for (const recent of [...this.#recentWindows]) {
        if (recent.windowId === targetWindowId || matchesAppIdentity(recent, appQuery)) {
          this.#removeRecentWindow(recent.windowId);
        }
      }
      for (const entry of this.#ledger.list()) {
        if (entry.windowId === targetWindowId || matchesAppIdentity(entry, appQuery)) {
          await this.#ledger.remove(entry.windowId).catch(() => {});
        }
      }
      if (gen !== this.#stageGeneration) {
        return this.#actionError(request, "superseded");
      }

      const killedSecondary =
        this.#secondaryWindowId !== null &&
        ((targetWindowId !== undefined && this.#secondaryWindowId === targetWindowId) ||
          matchesAppIdentity(
            { pid: this.#secondaryPid, appName: this.#secondaryAppName },
            appQuery,
          ));
      if (killedSecondary) {
        this.#secondaryWindowId = null;
        this.#secondaryPid = undefined;
        this.#secondaryAppName = undefined;
        this.#splitRatio = undefined;
      }

      const killedPrimary =
        this.#activeWindowId !== null &&
        ((targetWindowId !== undefined && this.#activeWindowId === targetWindowId) ||
          matchesAppIdentity(
            {
              pid: this.#activePid,
              bundleId: this.#activeBundleId,
              appName: this.#activeAppName,
            },
            appQuery,
          ));

      const owner = this.#owner ?? { deviceId, sessionId: request.sessionId };
      if (killedPrimary) {
        await this.#fallbackAfterActiveWindowClosed(owner, gen);
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      } else if (killedSecondary) {
        if (res.shownArea) {
          this.#shownArea = { ...res.shownArea };
        }
        this.#callbacks.onStageLayoutUpdated?.(owner.deviceId, owner.sessionId, this.#shownArea);
        this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
      }

      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: "quit_app",
        ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
        ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #handleSnapSecondaryAction(
    deviceId: string,
    request: HostDesktopStageWindowActionRequest,
    gen: number,
  ): Promise<HostDesktopStageWindowActionResultMessage> {
    if (request.action === "snap_secondary" && request.windowId) {
      await this.#recordCachedWindowBeforeStage(request.windowId);
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
    }
    const prevSecondaryId = this.#secondaryWindowId;
    try {
      const res = await this.#helper.stageWindowAction!({
        action: request.action,
        ...(request.windowId !== undefined ? { windowId: request.windowId } : {}),
        ...(request.pid !== undefined ? { pid: request.pid } : {}),
        ...(request.bundleId !== undefined ? { bundleId: request.bundleId } : {}),
        ...(request.appId !== undefined ? { appId: request.appId } : {}),
        ...(request.appName !== undefined ? { appName: request.appName } : {}),
        ...(request.splitRatio !== undefined ? { splitRatio: request.splitRatio } : {}),
        ...(this.#viewportPoints !== undefined ? { viewportPoints: this.#viewportPoints } : {}),
      });
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      if (!res.ok) {
        return this.#actionError(request, res.error ?? "snap_secondary_failed");
      }
      if (res.restoredWindowIds && res.restoredWindowIds.length > 0) {
        await this.#removeRestoredWindowsFromLedger(res.restoredWindowIds);
        if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      }
      if (request.action === "snap_secondary") {
        const secId = res.secondaryWindowId ?? request.windowId ?? null;
        this.#secondaryWindowId = secId;
        this.#secondaryPid = res.secondaryPid ?? request.pid;
        this.#secondaryAppName = res.secondaryAppName ?? request.appName;
        this.#splitRatio = res.splitRatio ?? request.splitRatio ?? 0.5;
        if (secId && res.originalFrame && (res.secondaryPid ?? request.pid)) {
          await this.#ledger.recordBeforeStage({
            windowId: secId,
            pid: (res.secondaryPid ?? request.pid)!,
            appName: this.#secondaryAppName ?? "",
            originalFrame: res.originalFrame,
            ...(res.wasMinimized !== undefined ? { wasMinimized: res.wasMinimized } : {}),
            ...(res.wasFullScreen !== undefined ? { wasFullScreen: res.wasFullScreen } : {}),
          });
          if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
        }
      } else {
        if (prevSecondaryId) {
          const entry = this.#ledger.get(prevSecondaryId);
          if (entry && prevSecondaryId !== this.#activeWindowId) {
            await this.#restoreLedgerEntry(entry).catch(() => {});
            await this.#ledger.remove(prevSecondaryId).catch(() => {});
            if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
          }
        }
        this.#secondaryWindowId = null;
        this.#secondaryPid = undefined;
        this.#secondaryAppName = undefined;
        this.#splitRatio = undefined;
      }
      if (res.shownArea) {
        this.#shownArea = { ...res.shownArea };
      }
      this.#callbacks.onStageLayoutUpdated?.(deviceId, request.sessionId, this.#shownArea);
      this.#callbacks.sendDesktopState(deviceId, request.sessionId);
      return {
        type: "host.desktop.stage.window.action.result",
        requestId: request.requestId,
        sessionId: request.sessionId,
        ok: true,
        action: request.action,
        ...(this.#secondaryWindowId ? { windowId: this.#secondaryWindowId } : this.#activeWindowId ? { windowId: this.#activeWindowId } : {}),
        ...(this.#secondaryPid !== undefined ? { pid: this.#secondaryPid } : this.#activePid !== undefined ? { pid: this.#activePid } : {}),
      };
    } catch (err) {
      if (gen !== this.#stageGeneration) return this.#actionError(request, "superseded");
      return this.#actionError(request, (err instanceof Error ? err.message : String(err)).slice(0, 512));
    }
  }

  async #applyFocusedWindowResult(
    deviceId: string,
    sessionId: string,
    result: {
      windowId?: string | undefined;
      pid?: number | undefined;
      appName?: string | undefined;
      bundleId?: string | undefined;
      activeDocumentPath?: string | null | undefined;
      backend?: RemoteDesktopStageBackend | undefined;
      secondaryWindowId?: string | null | undefined;
      secondaryPid?: number | undefined;
      secondaryAppName?: string | undefined;
      splitRatio?: number | undefined;
      dpiScalePercent?: number | undefined;
      refreshRate?: number | undefined;
      nativeTouch?: boolean | undefined;
      displayId?: string | undefined;
      shownArea?: RemoteDesktopStageRect | undefined;
      originalFrame?: RemoteDesktopStageRect | undefined;
      wasMinimized?: boolean | undefined;
      wasFullScreen?: boolean | undefined;
      restoredWindowIds?: string[] | undefined;
    },
    gen: number,
  ): Promise<void> {
    if (gen !== this.#stageGeneration) return;
    await this.#removeRestoredWindowsFromLedger(result.restoredWindowIds);
    if (gen !== this.#stageGeneration) return;
    this.#owner = { deviceId, sessionId };
    this.#mode = "stage";
    this.#notifyStageOwnerIfChanged();
    if (result.backend && result.backend !== "desktop") {
      this.#backend = result.backend;
    } else if (this.#backend === "desktop") {
      this.#backend = this.#platform === "win32" ? "win_idd_virtual_display" : "cg_virtual_display";
    }
    if (result.displayId !== undefined) {
      this.#virtualDisplayId = result.displayId;
    }
    this.#activeWindowId = result.windowId ?? null;
    this.#activePid = result.pid;
    this.#activeAppName = result.appName;
    this.#activeBundleId = result.bundleId;
    this.#activeDocumentPath = result.activeDocumentPath ?? undefined;
    if (result.secondaryWindowId !== undefined) {
      this.#secondaryWindowId = result.secondaryWindowId;
      this.#secondaryPid = result.secondaryWindowId === null ? undefined : result.secondaryPid;
      this.#secondaryAppName = result.secondaryWindowId === null ? undefined : result.secondaryAppName;
      this.#splitRatio = result.secondaryWindowId === null ? undefined : result.splitRatio;
    }
    if (result.dpiScalePercent !== undefined) this.#dpiScalePercent = result.dpiScalePercent;
    if (result.refreshRate !== undefined) this.#refreshRate = result.refreshRate;
    if (result.nativeTouch !== undefined) this.#nativeTouch = result.nativeTouch;
    this.#shownArea = result.shownArea ? { ...result.shownArea } : undefined;

    if (result.windowId && result.originalFrame && result.pid) {
      await this.#ledger.recordBeforeStage({
        windowId: result.windowId,
        pid: result.pid,
        appName: result.appName ?? "",
        ...(result.bundleId !== undefined ? { bundleId: result.bundleId } : {}),
        originalFrame: result.originalFrame,
        ...(result.wasMinimized !== undefined ? { wasMinimized: result.wasMinimized } : {}),
        ...(result.wasFullScreen !== undefined ? { wasFullScreen: result.wasFullScreen } : {}),
      });
      if (gen !== this.#stageGeneration) return;
    }

    if (result.windowId && result.pid) {
      this.#pushRecentWindow({
        windowId: result.windowId,
        pid: result.pid,
        appName: result.appName ?? "",
        ...(result.bundleId !== undefined ? { bundleId: result.bundleId } : {}),
      });
    }

    this.#callbacks.onStageLayoutUpdated?.(deviceId, sessionId, this.#shownArea);
    this.#callbacks.sendDesktopState(deviceId, sessionId);
    this.#notifyPluginFocus("focus_changed");
  }

  async #fallbackAfterActiveWindowClosed(owner: StageOwner, gen: number): Promise<void> {
    if (this.#secondaryWindowId) {
      const promotedId = this.#secondaryWindowId;
      const promotedPid = this.#secondaryPid;
      const promotedApp = this.#secondaryAppName;
      this.#secondaryWindowId = null;
      this.#secondaryPid = undefined;
      this.#secondaryAppName = undefined;
      this.#splitRatio = undefined;
      if (promotedPid !== undefined) {
        this.#pushRecentWindow({
          windowId: promotedId,
          pid: promotedPid,
          appName: promotedApp ?? "",
        });
      } else {
        this.#removeRecentWindow(promotedId);
        this.#recentWindows.unshift({
          windowId: promotedId,
          pid: 0,
          appName: promotedApp ?? "",
        });
      }
    }

    while (this.#recentWindows.length > 0) {
      if (gen !== this.#stageGeneration || this.#mode !== "stage") return;
      const next = this.#recentWindows[0]!;
      try {
        const res = await this.#helper.stageWindowAction?.({
          action: "focus",
          windowId: next.windowId,
          ...(next.pid > 0 ? { pid: next.pid } : {}),
          ...(next.bundleId !== undefined ? { bundleId: next.bundleId } : {}),
          appName: next.appName,
          ...(this.#viewportPoints !== undefined ? { viewportPoints: this.#viewportPoints } : {}),
        });
        if (gen !== this.#stageGeneration || this.#mode !== "stage") return;
        if (res?.ok) {
          await this.#applyFocusedWindowResult(owner.deviceId, owner.sessionId, {
            windowId: res.windowId ?? next.windowId,
            pid: res.pid ?? (next.pid > 0 ? next.pid : undefined),
            appName: res.appName ?? next.appName,
            bundleId: res.bundleId ?? next.bundleId,
            activeDocumentPath: res.activeDocumentPath,
            secondaryWindowId: res.secondaryWindowId ?? null,
            secondaryPid: res.secondaryPid,
            secondaryAppName: res.secondaryAppName,
            splitRatio: res.splitRatio,
            displayId: res.displayId,
            shownArea: res.shownArea,
            originalFrame: res.originalFrame,
            wasMinimized: res.wasMinimized,
            wasFullScreen: res.wasFullScreen,
            restoredWindowIds: res.restoredWindowIds,
          }, gen);
          return;
        }
      } catch {
        if (gen !== this.#stageGeneration || this.#mode !== "stage") return;
      }
      // Candidate failed or no longer exists; drop it and try the next recent window.
      this.#removeRecentWindow(next.windowId);
    }

    if (gen !== this.#stageGeneration || this.#mode !== "stage") return;
    this.#activeWindowId = null;
    this.#activePid = undefined;
    this.#activeAppName = undefined;
    this.#activeBundleId = undefined;
    this.#activeDocumentPath = undefined;
    this.#shownArea = undefined;
    this.#callbacks.sendDesktopState(owner.deviceId, owner.sessionId);
    this.#notifyPluginFocus("focus_changed");
  }

  async #findExistingWindowForApp(
    query: { pid?: number | undefined; bundleId?: string | undefined; appId?: string | undefined; appName?: string | undefined },
    gen: number,
  ): Promise<StageLauncherWindow | undefined> {
    let candidates: StageLauncherWindow[] = [...this.#windowCache.values()];
    if (this.#helper.stageLauncherList) {
      try {
        const listed = await this.#helper.stageLauncherList({ includeThumbnails: false, includeApps: false });
        if (gen !== this.#stageGeneration) return undefined;
        this.#updateWindowCache(listed.windows);
        candidates = listed.windows;
      } catch {
        // Fall back to cached windows if launcher listing is temporarily unavailable.
      }
    }
    const matching = candidates.filter((win) => matchesAppIdentity(win, query));
    if (matching.length === 0) return undefined;
    const exactPidMatch =
      query.pid !== undefined
        ? (matching.find((win) => win.pid === query.pid && !win.isMinimized) ??
          matching.find((win) => win.pid === query.pid))
        : undefined;
    return (
      exactPidMatch ??
      matching.find((win) => win.isFocused && !win.isMinimized) ??
      matching.find((win) => !win.isMinimized) ??
      matching[0]
    );
  }

  #waitForAppWindow(
    query: { pid?: number | undefined; bundleId?: string | undefined; appId?: string | undefined; appName?: string | undefined },
    gen: number,
    preLaunchWindowIds: ReadonlySet<string>,
    preLaunchActiveWindowId: string | null,
  ): Promise<PendingWindowMatch | undefined> {
    return new Promise<PendingWindowMatch | undefined>((resolve) => {
      if (gen !== this.#stageGeneration) {
        resolve(undefined);
        return;
      }

      let settled = false;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let recheckTimer: ReturnType<typeof setTimeout> | undefined;
      const deadlineAt = this.#now() + this.#openAppTimeoutMs;

      const finish = (match: PendingWindowMatch | undefined) => {
        if (settled) return;
        settled = true;
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        if (recheckTimer !== undefined) clearTimeout(recheckTimer);
        this.#pendingWaiters.delete(waiter);
        resolve(match);
      };

      const waiter: PendingWindowWaiter = {
        matches: (candidate) =>
          candidate.adoptedByHelperEvent
            ? helperAdoptedEventMatchesOpenApp(
                candidate,
                query,
                preLaunchWindowIds,
                preLaunchActiveWindowId,
              )
            : matchesAppIdentity(candidate, query, {
                allowShortcutTitleMatch: !preLaunchWindowIds.has(candidate.windowId),
              }),
        resolve: finish,
      };
      this.#pendingWaiters.add(waiter);

      deadlineTimer = setTimeout(() => finish(undefined), this.#openAppTimeoutMs);
      deadlineTimer.unref?.();

      // Bounded recheck ONLY during this single `open_app` launch window in case the app opens
      // its first window on a physical screen before AX focus moves onto the virtual display.
      const scheduleRecheck = () => {
        if (settled || gen !== this.#stageGeneration || !this.#helper.stageLauncherList) return;
        const remaining = deadlineAt - this.#now();
        if (remaining <= 0) {
          finish(undefined);
          return;
        }
        const delay = Math.min(this.#openAppRecheckIntervalMs, remaining);
        recheckTimer = setTimeout(async () => {
          recheckTimer = undefined;
          if (settled || gen !== this.#stageGeneration) {
            finish(undefined);
            return;
          }
          try {
            const listed = await this.#helper.stageLauncherList!({ includeThumbnails: false, includeApps: false });
            if (settled || gen !== this.#stageGeneration) {
              finish(undefined);
              return;
            }
            this.#updateWindowCache(listed.windows);
            const found = listed.windows.find((w) =>
              matchesAppIdentity(w, query, {
                allowShortcutTitleMatch: !preLaunchWindowIds.has(w.windowId),
              }),
            );
            if (found) {
              finish({
                windowId: found.windowId,
                pid: found.pid,
                appName: found.appName,
                ...(found.bundleId !== undefined ? { bundleId: found.bundleId } : {}),
                originalFrame: found.bounds,
                wasMinimized: found.isMinimized,
              });
              return;
            }
          } catch {
            // Continue waiting until deadline or event arrival.
          }
          scheduleRecheck();
        }, delay);
        recheckTimer.unref?.();
      };

      scheduleRecheck();
    });
  }

  async #removeRestoredWindowsFromLedger(restoredWindowIds: readonly string[] | undefined): Promise<void> {
    if (!restoredWindowIds || restoredWindowIds.length === 0) return;
    for (const winId of restoredWindowIds) {
      if (!winId) continue;
      this.#removeRecentWindow(winId);
      await this.#ledger.remove(winId).catch(() => {});
    }
  }

  async #recoverAndResetToDesktop(): Promise<void> {
    await this.#callbacks.onBeforeStageExit?.().catch(() => {});
    this.#resetInMemoryState();
    await this.#ledger.recoverAll((entry) => this.#restoreLedgerEntry(entry)).catch((err) => {
      this.#log?.(`Stage ledger recoverAll failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    await this.#helper.stageConfigure?.({ stageMode: "desktop" }).catch(() => {});
  }

  async #transitionToDesktopWithPrivacyCover(
    gen: number,
    owner: StageOwner,
  ): Promise<StageConfigureOutcome> {
    await this.#callbacks.onBeforeStageExit?.().catch(() => {});
    this.#resetStageWindowStateOnly();
    if (this.#ledger.list().length > 0) {
      await this.#ledger.recoverAll((entry) => this.#restoreLedgerEntry(entry)).catch((err) => {
        this.#log?.(`Stage ledger recoverAll failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    try {
      const result = await this.#helper.stageConfigure!({
        stageMode: "desktop",
        privacyCover: true,
      });
      const coverActive = Boolean(result.ok && (result.privacyCoverActive ?? true));
      if (coverActive) {
        this.#owner = { ...owner };
        this.#mode = "desktop";
        this.#backend = "desktop";
        this.#privacyCoverRequested = true;
        this.#privacyCoverActive = true;
      } else {
        this.#resetInMemoryState();
      }
      if (gen !== this.#stageGeneration) {
        return { state: this.getStageStateForSession(owner.deviceId, owner.sessionId), superseded: true };
      }
      return {
        state: this.getStageStateForSession(owner.deviceId, owner.sessionId),
        ...(!result.ok && result.error !== undefined ? { error: result.error } : {}),
      };
    } catch (err) {
      this.#resetInMemoryState();
      if (gen !== this.#stageGeneration) {
        return { state: this.getStageStateForSession(owner.deviceId, owner.sessionId), superseded: true };
      }
      return {
        state: desktopStageState(),
        error: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      };
    }
  }

  async #restoreLedgerEntry(entry: StageLedgerEntry): Promise<void> {
    if (this.#helper.stageWindowAction) {
      try {
        const res = await this.#helper.stageWindowAction({
          action: "restore",
          windowId: entry.windowId,
          pid: entry.pid,
          ...(entry.bundleId !== undefined ? { bundleId: entry.bundleId } : {}),
          appName: entry.appName,
          originalFrame: entry.originalFrame,
          ...(entry.wasMinimized !== undefined ? { wasMinimized: entry.wasMinimized } : {}),
          ...(entry.wasFullScreen !== undefined ? { wasFullScreen: entry.wasFullScreen } : {}),
        });
        if (res.ok) return;
      } catch {
        // Fall back to generic `windows` move_resize / minimize below when helper lacks `restore`.
      }
    }

    if (this.#helper.windows) {
      await this.#helper.windows({
        action: "move_resize",
        windowId: entry.windowId,
        pid: entry.pid,
        bounds: { ...entry.originalFrame },
      });
      if (entry.wasMinimized) {
        await this.#helper.windows({
          action: "minimize",
          windowId: entry.windowId,
          pid: entry.pid,
        });
      }
    }
  }

  async #recordCachedWindowBeforeStage(windowId: string): Promise<void> {
    if (this.#ledger.get(windowId)) return;
    const cached = this.#windowCache.get(windowId);
    if (!cached) return;
    await this.#recordLauncherWindowBeforeStage(cached);
  }

  async #recordLauncherWindowBeforeStage(win: StageLauncherWindow): Promise<void> {
    await this.#ledger.recordBeforeStage({
      windowId: win.windowId,
      pid: win.pid,
      appName: win.appName,
      ...(win.bundleId !== undefined ? { bundleId: win.bundleId } : {}),
      originalFrame: { ...win.bounds },
      ...(win.isMinimized ? { wasMinimized: true } : {}),
    });
  }

  #updateWindowCache(windows: readonly StageLauncherWindow[]): void {
    this.#windowCache.clear();
    for (const win of windows) {
      this.#windowCache.set(win.windowId, win);
    }
  }

  #pushRecentWindow(win: RecentStageWindow): void {
    this.#removeRecentWindow(win.windowId);
    this.#recentWindows.unshift(win);
    if (this.#recentWindows.length > MAX_RECENT_WINDOWS) {
      this.#recentWindows.length = MAX_RECENT_WINDOWS;
    }
  }

  #removeRecentWindow(windowId: string): void {
    const idx = this.#recentWindows.findIndex((item) => item.windowId === windowId);
    if (idx >= 0) {
      this.#recentWindows.splice(idx, 1);
    }
  }

  #bumpGeneration(): number {
    this.#stageGeneration += 1;
    this.#cancelPendingWaiters();
    return this.#stageGeneration;
  }

  #cancelPendingWaiters(): void {
    for (const waiter of [...this.#pendingWaiters]) {
      waiter.resolve(undefined);
    }
    this.#pendingWaiters.clear();
  }

  #toHelperAdoptedMatch(event: DesktopHelperStageEvent): PendingWindowMatch | undefined {
    if (event.windowId === undefined) return undefined;
    return {
      windowId: event.windowId,
      adoptedByHelperEvent: true,
      ...(event.pid !== undefined ? { pid: event.pid } : {}),
      ...(event.appName !== undefined ? { appName: event.appName } : {}),
      ...(event.bundleId !== undefined ? { bundleId: event.bundleId } : {}),
      ...(event.activeDocumentPath !== undefined ? { activeDocumentPath: event.activeDocumentPath } : {}),
      ...(event.secondaryWindowId !== undefined ? { secondaryWindowId: event.secondaryWindowId } : {}),
      ...(event.secondaryPid !== undefined ? { secondaryPid: event.secondaryPid } : {}),
      ...(event.secondaryAppName !== undefined ? { secondaryAppName: event.secondaryAppName } : {}),
      ...(event.splitRatio !== undefined ? { splitRatio: event.splitRatio } : {}),
      ...(event.shownArea !== undefined ? { shownArea: { ...event.shownArea } } : {}),
      ...(event.originalFrame !== undefined ? { originalFrame: { ...event.originalFrame } } : {}),
      ...(event.wasMinimized !== undefined ? { wasMinimized: event.wasMinimized } : {}),
      ...(event.wasFullScreen !== undefined ? { wasFullScreen: event.wasFullScreen } : {}),
      ...(event.restoredWindowIds !== undefined ? { restoredWindowIds: [...event.restoredWindowIds] } : {}),
    };
  }

  #notifyPendingWaiters(candidate: PendingWindowMatch): void {
    for (const waiter of [...this.#pendingWaiters]) {
      if (waiter.matches(candidate)) {
        waiter.resolve(candidate);
      }
    }
  }

  #notifyStageOwnerIfChanged(): void {
    const current = this.#mode === "stage" && this.#owner ? this.#owner : undefined;
    const prev = this.#reportedStageOwner;
    if (prev?.deviceId === current?.deviceId && prev?.sessionId === current?.sessionId) {
      return;
    }
    this.#reportedStageOwner = current ? { ...current } : undefined;
    this.#callbacks.onStageOwnerChanged?.(
      this.#reportedStageOwner ? { ...this.#reportedStageOwner } : undefined,
    );
  }

  #resetStageWindowStateOnly(): void {
    this.#mode = "desktop";
    this.#backend = "desktop";
    this.#notifyStageOwnerIfChanged();
    this.#virtualDisplayId = undefined;
    this.#activeWindowId = null;
    this.#activePid = undefined;
    this.#activeAppName = undefined;
    this.#activeBundleId = undefined;
    this.#activeDocumentPath = undefined;
    this.#secondaryWindowId = null;
    this.#secondaryPid = undefined;
    this.#secondaryAppName = undefined;
    this.#splitRatio = undefined;
    this.#dpiScalePercent = undefined;
    this.#refreshRate = undefined;
    this.#nativeTouch = undefined;
    this.#shownArea = undefined;
    this.#recentWindows.length = 0;
    this.#notifyPluginFocus("stage_exited");
  }

  #resetInMemoryState(): void {
    this.#owner = undefined;
    this.#resetStageWindowStateOnly();
    this.#privacyCoverRequested = false;
    this.#privacyCoverActive = false;
  }

  #actionError(
    request: HostDesktopStageWindowActionRequest,
    error: string,
  ): HostDesktopStageWindowActionResultMessage {
    return {
      type: "host.desktop.stage.window.action.result",
      requestId: request.requestId,
      sessionId: request.sessionId,
      ok: false,
      action: request.action,
      error,
    };
  }
}
