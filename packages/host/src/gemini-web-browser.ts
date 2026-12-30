import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GeminiWebBrowserKind = "chrome" | "edge" | "arc" | "brave" | "chromium";

export type GeminiWebBrowserDescriptor = {
  readonly kind: GeminiWebBrowserKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly extensionsUrl: string;
};

export type GeminiWebBrowserDetection = {
  readonly preferredBrowser: GeminiWebBrowserKind;
  readonly defaultBrowser?: GeminiWebBrowserKind | undefined;
  readonly browsers: readonly GeminiWebBrowserDescriptor[];
};

export const GEMINI_WEB_BROWSER_CATALOG: Readonly<Record<GeminiWebBrowserKind, GeminiWebBrowserDescriptor>> = {
  chrome: {
    kind: "chrome",
    label: "Google Chrome",
    shortLabel: "Chrome",
    extensionsUrl: "chrome://extensions",
  },
  edge: {
    kind: "edge",
    label: "Microsoft Edge",
    shortLabel: "Edge",
    extensionsUrl: "edge://extensions",
  },
  arc: {
    kind: "arc",
    label: "Arc",
    shortLabel: "Arc",
    extensionsUrl: "arc://extensions",
  },
  brave: {
    kind: "brave",
    label: "Brave",
    shortLabel: "Brave",
    extensionsUrl: "brave://extensions",
  },
  chromium: {
    kind: "chromium",
    label: "Chromium",
    shortLabel: "Chromium",
    extensionsUrl: "chrome://extensions",
  },
} as const;

const BROWSER_PRIORITY: readonly GeminiWebBrowserKind[] = ["chrome", "edge", "arc", "brave", "chromium"];

export function isGeminiWebBrowserKind(value: unknown): value is GeminiWebBrowserKind {
  return value === "chrome" || value === "edge" || value === "arc" || value === "brave" || value === "chromium";
}

export function geminiWebBrowserDescriptor(kind: GeminiWebBrowserKind | undefined): GeminiWebBrowserDescriptor {
  return GEMINI_WEB_BROWSER_CATALOG[kind && isGeminiWebBrowserKind(kind) ? kind : "chrome"];
}

export function parseGeminiWebBrowserKind(raw: unknown, userAgent?: string | undefined): GeminiWebBrowserKind | undefined {
  if (typeof raw === "string") {
    const cleaned = raw.trim().toLowerCase();
    if (isGeminiWebBrowserKind(cleaned)) return cleaned;
  }
  if (typeof userAgent === "string" && userAgent.trim()) {
    if (/\bEdg\//iu.test(userAgent)) return "edge";
    if (/\bBrave\//iu.test(userAgent)) return "brave";
    if (/\bArc\//iu.test(userAgent)) return "arc";
    if (/\bChromium\//iu.test(userAgent)) return "chromium";
    if (/\bChrome\//iu.test(userAgent)) return "chrome";
  }
  return undefined;
}

export type BrowserLaunchOptions = {
  readonly timeout: number;
  readonly windowsHide?: boolean;
  readonly detached?: boolean;
};

export type BrowserEnvironmentDeps = {
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDir?: string | undefined;
  readonly pathExists?: ((candidate: string) => Promise<boolean>) | undefined;
  readonly listDir?: ((directory: string) => Promise<readonly string[]>) | undefined;
  readonly readTextFile?: ((filePath: string) => Promise<string | undefined>) | undefined;
  readonly runCommand?: ((file: string, args: readonly string[], timeoutMs: number) => Promise<string>) | undefined;
  readonly execLauncher?: ((file: string, args: readonly string[], options: BrowserLaunchOptions) => Promise<void>) | undefined;
};

export type RegisteredGeminiWebExtensionInfo = {
  readonly browserKind: GeminiWebBrowserKind;
  readonly registeredVersion: string;
};

type ResolvedBrowserTarget = {
  readonly kind: GeminiWebBrowserKind;
  readonly executable: string;
};

async function defaultPathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultListDir(directory: string): Promise<readonly string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

async function defaultRunCommand(file: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 512 * 1024,
  });
  return typeof stdout === "string" ? stdout : String(stdout ?? "");
}

export async function spawnDetachedGuiProcess(
  file: string,
  args: readonly string[],
  options: BrowserLaunchOptions,
  spawnImpl: typeof spawn = spawn,
): Promise<void> {
  const probeMs = Math.min(250, Math.max(25, options.timeout));
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    const spawnGuardTimer = setTimeout(() => {
      finishErr(new Error(`browser spawn timed out after ${options.timeout}ms`));
    }, options.timeout);
    spawnGuardTimer.unref?.();

    const child = spawnImpl(file, [...args], {
      detached: true,
      stdio: "ignore",
      windowsHide: options.windowsHide ?? false,
    });

    const cleanupTimers = (): void => {
      clearTimeout(spawnGuardTimer);
      if (probeTimer !== undefined) clearTimeout(probeTimer);
    };
    const finishOk = (): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      child.unref();
      resolve();
    };
    const finishErr = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    child.once("error", finishErr);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        finishOk();
      } else {
        finishErr(new Error(`browser exited early (code=${String(code)}, signal=${String(signal)})`));
      }
    });
    child.once("spawn", () => {
      clearTimeout(spawnGuardTimer);
      probeTimer = setTimeout(finishOk, probeMs);
      probeTimer.unref?.();
    });
  });
}

async function defaultExecLauncher(
  file: string,
  args: readonly string[],
  options: BrowserLaunchOptions,
): Promise<void> {
  if (options.detached) {
    await spawnDetachedGuiProcess(file, args, options);
    return;
  }
  await execFileAsync(file, [...args], options);
}

const MAC_APP_NAMES: Readonly<Record<GeminiWebBrowserKind, readonly string[]>> = {
  chrome: ["Google Chrome.app"],
  edge: ["Microsoft Edge.app"],
  arc: ["Arc.app"],
  brave: ["Brave Browser.app"],
  chromium: ["Chromium.app"],
};

const LINUX_BINARIES: Readonly<Record<GeminiWebBrowserKind, readonly string[]>> = {
  chrome: ["google-chrome", "google-chrome-stable"],
  edge: ["microsoft-edge", "microsoft-edge-stable"],
  arc: [],
  brave: ["brave-browser", "brave"],
  chromium: ["chromium", "chromium-browser"],
};

async function resolveMacTargets(
  home: string,
  exists: (candidate: string) => Promise<boolean>,
): Promise<Map<GeminiWebBrowserKind, ResolvedBrowserTarget>> {
  const found = new Map<GeminiWebBrowserKind, ResolvedBrowserTarget>();
  const roots = ["/Applications", posixPath.join(home, "Applications")];
  for (const kind of BROWSER_PRIORITY) {
    for (const root of roots) {
      for (const bundle of MAC_APP_NAMES[kind]) {
        const candidate = posixPath.join(root, bundle);
        if (await exists(candidate)) {
          found.set(kind, { kind, executable: candidate });
          break;
        }
      }
      if (found.has(kind)) break;
    }
  }
  return found;
}

async function detectMacDefaultBrowser(
  home: string,
  exists: (candidate: string) => Promise<boolean>,
  run: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>,
): Promise<GeminiWebBrowserKind | undefined> {
  const plist = posixPath.join(
    home,
    "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
  );
  if (!await exists(plist)) return undefined;
  try {
    const raw = await run("plutil", ["-convert", "json", "-o", "-", plist], 1500);
    const parsed = JSON.parse(raw) as { LSHandlers?: Array<Record<string, unknown>> };
    const handlers = Array.isArray(parsed.LSHandlers) ? parsed.LSHandlers : [];
    for (const entry of handlers) {
      const scheme = typeof entry.LSHandlerURLScheme === "string" ? entry.LSHandlerURLScheme.toLowerCase() : "";
      if (scheme !== "https" && scheme !== "http") continue;
      const role = typeof entry.LSHandlerRoleAll === "string" ? entry.LSHandlerRoleAll.toLowerCase() : "";
      if (role === "com.google.chrome") return "chrome";
      if (role === "com.microsoft.edgemac") return "edge";
      if (role === "company.thebrowser.browser") return "arc";
      if (role === "com.brave.browser") return "brave";
      if (role === "org.chromium.chromium") return "chromium";
    }
  } catch {
    // Non-fatal: fall back to installed priority order.
  }
  return undefined;
}

function parseWindowsRegDefaultValue(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/iu.exec(rawLine.trim());
    if (match?.[1]) {
      const cleaned = match[1].trim().replace(/^"(.*)"$/u, "$1").trim();
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

async function resolveWindowsTargets(
  env: NodeJS.ProcessEnv,
  home: string,
  exists: (candidate: string) => Promise<boolean>,
  listDir: (directory: string) => Promise<readonly string[]>,
  run: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>,
): Promise<Map<GeminiWebBrowserKind, ResolvedBrowserTarget>> {
  const found = new Map<GeminiWebBrowserKind, ResolvedBrowserTarget>();
  const pf = env.PROGRAMFILES || "C:\\Program Files";
  const pfx86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const localAppData = env.LOCALAPPDATA || win32Path.join(home, "AppData", "Local");

  const staticCandidates: Readonly<Record<GeminiWebBrowserKind, readonly string[]>> = {
    chrome: [
      win32Path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      win32Path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
      win32Path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    ],
    edge: [
      win32Path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32Path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32Path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    ],
    brave: [
      win32Path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      win32Path.join(pfx86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      win32Path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ],
    arc: [
      win32Path.join(localAppData, "Microsoft", "WindowsApps", "Arc.exe"),
      win32Path.join(pf, "Arc", "Application", "Arc.exe"),
    ],
    chromium: [
      win32Path.join(localAppData, "Chromium", "Application", "chrome.exe"),
      win32Path.join(pf, "Chromium", "Application", "chrome.exe"),
    ],
  };

  for (const kind of BROWSER_PRIORITY) {
    for (const candidate of staticCandidates[kind]) {
      if (await exists(candidate)) {
        found.set(kind, { kind, executable: candidate });
        break;
      }
    }
  }

  if (!found.has("arc")) {
    const packagesRoot = win32Path.join(localAppData, "Packages");
    const pkgEntries = await listDir(packagesRoot);
    const arcPkg = pkgEntries.find(entry => entry.startsWith("TheBrowserCompany.Arc_"));
    if (arcPkg) {
      const msixArc = win32Path.join(packagesRoot, arcPkg, "LocalCache", "Local", "Arc", "Application", "Arc.exe");
      if (await exists(msixArc)) found.set("arc", { kind: "arc", executable: msixArc });
    }
  }

  const appPathNames: ReadonlyArray< readonly [GeminiWebBrowserKind, string] > = [
    ["chrome", "chrome.exe"],
    ["edge", "msedge.exe"],
    ["brave", "brave.exe"],
  ];
  for (const [kind, exeName] of appPathNames) {
    if (found.has(kind)) continue;
    for (const hive of ["HKCU", "HKLM"]) {
      try {
        const out = await run(
          "reg.exe",
          ["query", `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, "/ve"],
          1200,
        );
        const value = parseWindowsRegDefaultValue(out);
        if (value && await exists(value)) {
          found.set(kind, { kind, executable: value });
          break;
        }
      } catch {
        // Ignore missing registry key.
      }
    }
  }

  return found;
}

async function detectWindowsDefaultBrowser(
  run: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>,
): Promise<GeminiWebBrowserKind | undefined> {
  try {
    const out = await run(
      "reg.exe",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"],
      1200,
    );
    const progId = (parseWindowsRegDefaultValue(out) ?? "").toLowerCase();
    if (progId.startsWith("msedgehtm")) return "edge";
    if (progId.startsWith("chromehtml")) return "chrome";
    if (progId.startsWith("bravehtml") || progId.startsWith("bravebhtml")) return "brave";
    if (progId.includes("arc")) return "arc";
    if (progId.startsWith("chromiumhtm")) return "chromium";
  } catch {
    // Non-fatal.
  }
  return undefined;
}

async function resolveLinuxTargets(
  env: NodeJS.ProcessEnv,
  exists: (candidate: string) => Promise<boolean>,
): Promise<Map<GeminiWebBrowserKind, ResolvedBrowserTarget>> {
  const found = new Map<GeminiWebBrowserKind, ResolvedBrowserTarget>();
  const rawDirs = (env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/snap/bin").split(":").filter(Boolean);
  const pathDirs = rawDirs.includes("/snap/bin") ? rawDirs : [...rawDirs, "/snap/bin"];
  for (const kind of BROWSER_PRIORITY) {
    for (const bin of LINUX_BINARIES[kind]) {
      for (const dir of pathDirs) {
        const full = posixPath.join(dir, bin);
        if (await exists(full)) {
          found.set(kind, { kind, executable: full });
          break;
        }
      }
      if (found.has(kind)) break;
    }
  }
  return found;
}

async function detectLinuxDefaultBrowser(
  run: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>,
): Promise<GeminiWebBrowserKind | undefined> {
  try {
    const desktop = (await run("xdg-settings", ["get", "default-web-browser"], 1200)).trim().toLowerCase();
    if (desktop.includes("microsoft-edge")) return "edge";
    if (desktop.includes("google-chrome")) return "chrome";
    if (desktop.includes("brave")) return "brave";
    if (desktop.includes("chromium")) return "chromium";
  } catch {
    // Non-fatal.
  }
  return undefined;
}

type DetectionSnapshot = {
  readonly at: number;
  readonly detection: GeminiWebBrowserDetection;
  readonly targets: ReadonlyMap<GeminiWebBrowserKind, ResolvedBrowserTarget>;
};

const CACHE_TTL_MS = 30_000;
let cachedDefaultSnapshot: DetectionSnapshot | undefined;

export function clearGeminiWebBrowserCache(): void {
  cachedDefaultSnapshot = undefined;
}

async function inspectChromiumEnvironment(deps: BrowserEnvironmentDeps = {}): Promise<DetectionSnapshot> {
  const isDefaultDeps =
    deps.platform === undefined &&
    deps.env === undefined &&
    deps.homeDir === undefined &&
    deps.pathExists === undefined &&
    deps.listDir === undefined &&
    deps.runCommand === undefined;

  if (isDefaultDeps && cachedDefaultSnapshot && Date.now() - cachedDefaultSnapshot.at < CACHE_TTL_MS) {
    return cachedDefaultSnapshot;
  }

  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const exists = deps.pathExists ?? defaultPathExists;
  const listDir = deps.listDir ?? defaultListDir;
  const run = deps.runCommand ?? defaultRunCommand;

  let targets: Map<GeminiWebBrowserKind, ResolvedBrowserTarget>;
  let defaultBrowser: GeminiWebBrowserKind | undefined;

  if (platform === "darwin") {
    [targets, defaultBrowser] = await Promise.all([
      resolveMacTargets(home, exists),
      detectMacDefaultBrowser(home, exists, run),
    ]);
  } else if (platform === "win32") {
    [targets, defaultBrowser] = await Promise.all([
      resolveWindowsTargets(env, home, exists, listDir, run),
      detectWindowsDefaultBrowser(run),
    ]);
  } else {
    [targets, defaultBrowser] = await Promise.all([
      resolveLinuxTargets(env, exists),
      detectLinuxDefaultBrowser(run),
    ]);
  }

  const installedKinds = BROWSER_PRIORITY.filter(kind => targets.has(kind));
  const preferredBrowser: GeminiWebBrowserKind =
    (defaultBrowser && targets.has(defaultBrowser) ? defaultBrowser : undefined) ??
    installedKinds[0] ??
    defaultBrowser ??
    (platform === "win32" ? "edge" : "chrome");

  const browsers: GeminiWebBrowserDescriptor[] = installedKinds.length > 0
    ? [
        ...(installedKinds.includes(preferredBrowser) ? [GEMINI_WEB_BROWSER_CATALOG[preferredBrowser]] : []),
        ...installedKinds.filter(kind => kind !== preferredBrowser).map(kind => GEMINI_WEB_BROWSER_CATALOG[kind]),
      ]
    : (platform === "win32"
        ? [GEMINI_WEB_BROWSER_CATALOG.edge, GEMINI_WEB_BROWSER_CATALOG.chrome]
        : [GEMINI_WEB_BROWSER_CATALOG.chrome, GEMINI_WEB_BROWSER_CATALOG.edge]);

  const snapshot: DetectionSnapshot = {
    at: Date.now(),
    detection: {
      preferredBrowser,
      ...(defaultBrowser ? { defaultBrowser } : {}),
      browsers,
    },
    targets,
  };

  if (isDefaultDeps) cachedDefaultSnapshot = snapshot;
  return snapshot;
}

export async function detectInstalledChromiumBrowsers(
  deps: BrowserEnvironmentDeps = {},
): Promise<GeminiWebBrowserDetection> {
  const snapshot = await inspectChromiumEnvironment(deps);
  return snapshot.detection;
}

const MAX_PREFS_FILE_BYTES = 8 * 1024 * 1024;
const PROFILE_CANDIDATES: readonly string[] = [
  "Default",
  "Profile 1",
  "Profile 2",
  "Profile 3",
  "Profile 4",
];

async function defaultReadPrefsFile(filePath: string): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_PREFS_FILE_BYTES) return undefined;
    return await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function normalizeExtensionComparisonPath(rawPath: string, platform: NodeJS.Platform): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/u, "");
  if (!trimmed) return "";
  const normalized = platform === "win32"
    ? trimmed.replace(/\//gu, "\\")
    : posixPath.resolve(trimmed);
  return platform === "win32" || platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

function browserUserDataRoots(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<readonly [GeminiWebBrowserKind, string]> {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || win32Path.join(home, "AppData", "Local");
    return [
      ["chrome", win32Path.join(localAppData, "Google", "Chrome", "User Data")],
      ["edge", win32Path.join(localAppData, "Microsoft", "Edge", "User Data")],
      ["brave", win32Path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data")],
      ["chromium", win32Path.join(localAppData, "Chromium", "User Data")],
    ];
  }
  if (platform === "darwin") {
    const appSupport = posixPath.join(home, "Library", "Application Support");
    return [
      ["chrome", posixPath.join(appSupport, "Google", "Chrome")],
      ["edge", posixPath.join(appSupport, "Microsoft Edge")],
      ["arc", posixPath.join(appSupport, "Arc", "User Data")],
      ["brave", posixPath.join(appSupport, "BraveSoftware", "Brave-Browser")],
      ["chromium", posixPath.join(appSupport, "Chromium")],
    ];
  }
  const configRoot = env.XDG_CONFIG_HOME || posixPath.join(home, ".config");
  return [
    ["chrome", posixPath.join(configRoot, "google-chrome")],
    ["edge", posixPath.join(configRoot, "microsoft-edge")],
    ["brave", posixPath.join(configRoot, "BraveSoftware", "Brave-Browser")],
    ["chromium", posixPath.join(configRoot, "chromium")],
  ];
}

export async function inspectRegisteredGeminiWebExtension(
  extensionDir: string,
  options: {
    readonly preferredBrowser?: GeminiWebBrowserKind | undefined;
    readonly deps?: BrowserEnvironmentDeps | undefined;
  } = {},
): Promise<RegisteredGeminiWebExtensionInfo | undefined> {
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  const env = deps.env ?? process.env;
  const exists = deps.pathExists ?? defaultPathExists;
  const readPrefs = deps.readTextFile ?? defaultReadPrefsFile;
  const wantedPath = normalizeExtensionComparisonPath(extensionDir, platform);
  if (!wantedPath) return undefined;

  const allRoots = browserUserDataRoots(platform, home, env);
  const preferred = options.preferredBrowser;
  const orderedRoots = preferred
    ? [
        ...allRoots.filter(([kind]) => kind === preferred),
        ...allRoots.filter(([kind]) => kind !== preferred),
      ]
    : allRoots;

  const pathMod = platform === "win32" ? win32Path : posixPath;
  for (const [browserKind, userDataRoot] of orderedRoots) {
    if (!await exists(userDataRoot)) continue;
    for (const profileName of PROFILE_CANDIDATES) {
      for (const fileName of ["Secure Preferences", "Preferences"]) {
        const prefsPath = pathMod.join(userDataRoot, profileName, fileName);
        const raw = await readPrefs(prefsPath);
        if (!raw || !raw.includes("chrome-extension")) continue;
        try {
          const parsed = JSON.parse(raw) as {
            extensions?: { settings?: Record<string, Record<string, unknown>> };
          };
          const settings = parsed.extensions?.settings;
          if (!settings || typeof settings !== "object") continue;
          for (const entry of Object.values(settings)) {
            if (!entry || typeof entry !== "object") continue;
            if (entry.state === 0) continue;
            const rawEntryPath = typeof entry.path === "string" ? entry.path : "";
            if (!rawEntryPath) continue;
            if (normalizeExtensionComparisonPath(rawEntryPath, platform) !== wantedPath) continue;
            const swInfo = entry.service_worker_registration_info as Record<string, unknown> | undefined;
            const manifestInfo = entry.manifest as Record<string, unknown> | undefined;
            const swVer = typeof swInfo?.version === "string" ? swInfo.version.trim() : "";
            const manifestVer = typeof manifestInfo?.version === "string" ? manifestInfo.version.trim() : "";
            const registeredVersion = swVer || manifestVer;
            if (registeredVersion) {
              return { browserKind, registeredVersion };
            }
          }
        } catch {
          // Ignore unreadable or partially written browser preference files.
        }
      }
    }
  }
  return undefined;
}

function validateGeminiWebBrowserTargetUrl(rawUrl: string, allowLocalSetupUrl: boolean): string {
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) throw new Error("unsupported_gemini_url");
  if (parsed.protocol === "https:" && parsed.hostname === "gemini.google.com") {
    return parsed.toString();
  }
  if (
    allowLocalSetupUrl &&
    parsed.protocol === "http:" &&
    parsed.hostname === "127.0.0.1" &&
    /^\d+$/u.test(parsed.port) &&
    Number(parsed.port) >= 1 &&
    Number(parsed.port) <= 65535 &&
    parsed.pathname === "/setup"
  ) {
    return parsed.toString();
  }
  throw new Error("unsupported_gemini_url");
}

function urlForBrowserCandidate(safeUrl: string, kind: GeminiWebBrowserKind): string {
  try {
    const parsed = new URL(safeUrl);
    if (
      parsed.protocol === "http:" &&
      parsed.hostname === "127.0.0.1" &&
      parsed.pathname === "/setup" &&
      parsed.searchParams.has("browser")
    ) {
      parsed.searchParams.set("browser", kind);
      return parsed.toString();
    }
  } catch {
    // Keep validated URL unchanged.
  }
  return safeUrl;
}

export async function openChromiumBrowserUrl(
  url: string,
  options: {
    readonly browserKind?: GeminiWebBrowserKind | undefined;
    readonly allowLocalSetupUrl?: boolean | undefined;
    readonly deps?: BrowserEnvironmentDeps | undefined;
  } = {},
): Promise<GeminiWebBrowserKind> {
  const safeUrl = validateGeminiWebBrowserTargetUrl(url, options.allowLocalSetupUrl === true);
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const launch = deps.execLauncher ?? defaultExecLauncher;
  const snapshot = await inspectChromiumEnvironment(deps);

  const requested = options.browserKind && isGeminiWebBrowserKind(options.browserKind)
    ? options.browserKind
    : undefined;
  const candidateOrder: GeminiWebBrowserKind[] = [
    ...(requested ? [requested] : []),
    snapshot.detection.preferredBrowser,
    ...snapshot.detection.browsers.map(item => item.kind),
  ].filter((kind, index, all) => all.indexOf(kind) === index);

  for (const kind of candidateOrder) {
    const target = snapshot.targets.get(kind);
    if (!target) continue;
    const candidateUrl = urlForBrowserCandidate(safeUrl, kind);
    try {
      if (platform === "darwin") {
        await launch("open", ["-a", target.executable, candidateUrl], { timeout: 5000 });
      } else {
        // Cold-started GUI browsers (chrome.exe, msedge.exe, google-chrome, chromium) stay alive as
        // the main browser process instead of exiting, and must not receive windowsHide=true (SW_HIDE).
        await launch(target.executable, [candidateUrl], { timeout: 5000, detached: true, windowsHide: false });
      }
      return kind;
    } catch {
      // Try next detected Chromium browser.
    }
  }

  const chosenKind = requested ?? snapshot.detection.preferredBrowser;
  const fallbackUrl = urlForBrowserCandidate(safeUrl, chosenKind);
  if (platform === "darwin") {
    const appName = MAC_APP_NAMES[chosenKind][0]?.replace(/\.app$/u, "") ?? "Google Chrome";
    try {
      await launch("open", ["-a", appName, fallbackUrl], { timeout: 5000 });
      return chosenKind;
    } catch {
      await launch("open", [fallbackUrl], { timeout: 5000 });
      return chosenKind;
    }
  }
  if (platform === "win32") {
    const winExe = chosenKind === "edge" ? "msedge" : chosenKind === "brave" ? "brave" : "chrome";
    try {
      await launch("cmd", ["/c", "start", "", winExe, fallbackUrl], { timeout: 5000, windowsHide: true });
      return chosenKind;
    } catch {
      await launch("explorer.exe", [fallbackUrl], { timeout: 5000, detached: true, windowsHide: false });
      return chosenKind;
    }
  }
  await launch("xdg-open", [fallbackUrl], { timeout: 5000, detached: true });
  return chosenKind;
}
