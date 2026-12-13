/** Local CLI discovery and invocation. Keep launchers stable across native/package-manager updates. */
import { execFile, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { agentInstallRoot } from "./agent-root.js";

export type ExternalAgentKind = "pi" | "codex" | "dsh" | "claude" | "hermes" | "kimi" | "opencode" | "openclaw";
export type AgentCommand = {
  command: string;
  prefixArgs: string[];
  /** Package bin used for protocol imports; it is not necessarily the command being executed. */
  packageEntry?: string;
};
export const AGENT_LAUNCH_ENV_KEYS = ["PATH", "PI_CODING_AGENT_DIR", "PI_MANAGED_INSTALL_ROOT", "CODEX_HOME", "DSH_HOME",
  "VOLTA_HOME", "PNPM_HOME", "BUN_INSTALL", "NVM_DIR", "FNM_DIR", "FNM_MULTISHELL_PATH", "NVM_SYMLINK"] as const;

/** QA-ACT-02: Terminal.app starts from its own login environment; restore only the specified roots. */
export function agentTerminalEnvironment(env: NodeJS.ProcessEnv, additionalKeys: readonly string[] = []): Record<string, string> {
  const keys = new Set<string>([...AGENT_LAUNCH_ENV_KEYS, ...additionalKeys]);
  if (env.ORBIS_QA_HOME) for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
    "ORBIS_QA_HOME", "ORBIS_NO_KEYCHAIN", "TERM", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP"]) keys.add(key);
  const result = Object.fromEntries([...keys].flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
  if (env.ORBIS_QA_HOME && !result.TERM) result.TERM = "xterm-256color";
  return result;
}
const packages: Record<ExternalAgentKind, string[]> = {
  pi: ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"],
  codex: ["@openai/codex"], dsh: ["@deepseek-ai/dsh"], claude: ["@anthropic-ai/claude-code"], hermes: [], kimi: ["@moonshot-ai/kimi-code"],
  opencode: ["@opencode/cli"], openclaw: ["openclaw"],
};
const legacyBins: Record<ExternalAgentKind, string> = { pi: "dist/bundle/cli.js", codex: "bin/codex.js", dsh: "lib/bin.js", claude: "cli.js", hermes: "", kimi: "dist/main.mjs", opencode: "bin/opencode.exe", openclaw: "openclaw.mjs" };
const execute = promisify(execFile);

export function cliPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  return (env.PATH ?? env.Path ?? env.path ?? "").split(platform === "win32" ? ";" : ":")
    .map(value => value.trim().replace(/^"(.*)"$/u, "$1")).filter(Boolean);
}

function homePath(value: string, home: string): string {
  return value === "~" ? home : /^~[/\\]/u.test(value) ? join(home, value.slice(2)) : value;
}

export const CLI_DISCOVERY_ENV_KEYS = ["CODEX_INSTALL_DIR", "HOMEBREW_PREFIX", "npm_config_prefix", "NPM_CONFIG_PREFIX",
  "XDG_DATA_HOME", "PIPX_BIN_DIR", "CARGO_HOME", "GOBIN", "GOPATH", "SCOOP", "SCOOP_GLOBAL", "ChocolateyInstall", "KIMI_INSTALL_DIR"] as const;

/** HOST-CLI-DISCOVERY-01: mirror the user's PATH before checking stable installer locations. */
export function cliSearchDirs(kind: ExternalAgentKind, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  const roots = cliPathDirs(env, platform);
  const add = (value: string | undefined, ...parts: string[]) => {
    if (value?.trim()) roots.push(join(homePath(value.trim().replace(/^"(.*)"$/u, "$1"), home), ...parts));
  };
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  if (kind === "pi") {
    add(env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), "bin");
    if (env.PI_MANAGED_INSTALL_ROOT) add(dirname(homePath(env.PI_MANAGED_INSTALL_ROOT, home)), "bin");
  }
  if (kind === "codex") {
    add(env.CODEX_INSTALL_DIR);
    if (platform === "win32") add(local, "Programs", "OpenAI", "Codex", "bin");
  }
  add(home, ".local", "bin");
  add(home, "bin");
  if (kind === "codex") {
    const codexHome = env.CODEX_HOME || join(home, ".codex");
    add(codexHome, "packages", "standalone", "current", "bin");
    add(codexHome, "packages", "standalone", "current");
  }
  if (kind === "claude") add(home, ".claude", "local");
  if (kind === "kimi") add(env.KIMI_INSTALL_DIR || join(home, ".kimi-code"), "bin");
  if (kind === "opencode") add(home, ".opencode", "bin");
  for (const dir of [env.PNPM_HOME, env.NVM_SYMLINK, env.FNM_MULTISHELL_PATH, env.PIPX_BIN_DIR, env.GOBIN]) add(dir);
  add(env.VOLTA_HOME || join(home, ".volta"), "bin");
  add(env.BUN_INSTALL || join(home, ".bun"), "bin");
  add(env.CARGO_HOME || join(home, ".cargo"), "bin");
  for (const dir of cliPathDirs({ PATH: env.GOPATH || join(home, "go") }, platform)) add(dir, "bin");
  add(env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX, ...(platform === "win32" ? [] : ["bin"]));
  add(env.HOMEBREW_PREFIX, "bin");
  if (platform === "win32") {
    add(env.APPDATA || join(home, "AppData", "Roaming"), "npm");
    add(local, "pnpm");
    add(local, "Microsoft", "WinGet", "Links");
    add(local, "Microsoft", "WindowsApps");
    add(env.SCOOP || join(home, "scoop"), "shims");
    add(env.SCOOP_GLOBAL || (env.ProgramData && join(env.ProgramData, "scoop")), "shims");
    add(env.ChocolateyInstall || (env.ProgramData && join(env.ProgramData, "chocolatey")), "bin");
  } else {
    if (platform === "darwin") add(home, "Library", "pnpm");
    else add(env.XDG_DATA_HOME || join(home, ".local", "share"), "pnpm");
    if (!env.ORBIS_QA_HOME) {
      if (platform === "darwin") roots.push("/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin");
      else if (platform === "linux") roots.push("/home/linuxbrew/.linuxbrew/bin", join(home, ".linuxbrew", "bin"), "/usr/local/bin", "/snap/bin");
      roots.push("/usr/bin", "/bin");
    }
  }
  const unique = new Map<string, string>();
  for (const root of roots) {
    const path = homePath(root, home);
    if (!isAbsolute(path)) continue; // No implicit workspace-relative executable lookup.
    const key = platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    if (!unique.has(key)) unique.set(key, path);
  }
  return [...unique.values()];
}

function cliNames(kind: ExternalAgentKind, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return kind === "opencode" ? ["opencode", "opencode2"] : [kind];
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").map(value => value.trim())
    .filter(value => [".com", ".exe", ".bat", ".cmd", ".ps1"].includes(value));
  const commandNames = kind === "opencode" ? ["opencode", "opencode2"] : [kind];
  return commandNames.flatMap(name => [...new Set([...extensions, ".exe", ".cmd", ".bat", ".ps1"])].map(extension => name + extension));
}

async function header(path: string): Promise<string> {
  try {
    if (!(await stat(path)).isFile()) return "";
    const file = await open(path, "r");
    try { const buffer = Buffer.alloc(16_384); const { bytesRead } = await file.read(buffer); return buffer.toString("utf8", 0, bytesRead); }
    finally { await file.close(); }
  } catch { return ""; }
}

export async function isOrbisPiCommand(path: string): Promise<boolean> {
  return (await header(path.trim().replace(/^"(.*)"$/u, "$1"))).includes("orbis-pi-command");
}

export async function isAgentForwarder(kind: ExternalAgentKind, entry: string): Promise<boolean> {
  if (kind === "pi") return isOrbisPiCommand(entry);
  return kind === "codex" && /(?:^|[\\/])codex\.(?:cmd|bat|ps1)$/iu.test(entry)
    && (await header(entry)).includes("ORBIS_CODEX_RUNTIME=");
}

async function executable(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try { await access(path, platform === "win32" ? constants.F_OK : constants.X_OK); return (await stat(path)).isFile(); }
  catch { return false; }
}

type PackageBin = { entry: string; version?: string };
async function packageBin(kind: ExternalAgentKind, root: string): Promise<PackageBin | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (!packages[kind].includes(manifest.name)) return;
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[kind];
    const entry = resolve(root, typeof bin === "string" ? bin : legacyBins[kind]);
    const rel = relative(root, entry);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return;
    return { entry, ...(typeof manifest.version === "string" ? { version: manifest.version } : {}) };
  } catch { return; }
}

/** Only accept the named package's declared bin, never an unrelated nearby node_modules. */
async function owningPackage(kind: ExternalAgentKind, entry: string): Promise<PackageBin | undefined> {
  let actual: string;
  try { actual = await realpath(entry); } catch { return; }
  for (let root = dirname(actual); ; root = dirname(root)) {
    const bin = await packageBin(kind, root);
    if (bin && await realpath(bin.entry).catch(() => undefined) === actual) return { ...bin, entry: actual };
    if (dirname(root) === root) return;
  }
}

export async function resolveAgentPackage(kind: ExternalAgentKind, entry: string, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): Promise<PackageBin | undefined> {
  entry = entry.trim().replace(/^"(.*)"$/u, "$1");
  const direct = await owningPackage(kind, entry);
  if (direct) return direct;
  const text = await header(entry);
  // npm/pnpm wrappers name their target relative to the wrapper. Read literals only;
  // never evaluate a shell script or guess a different installation from PATH.
  for (const match of text.matchAll(/(?:%~dp0|%dp0%|\$\{basedir\}|\$basedir)[/\\]?([^"'\r\n`]+?\.(?:[cm]?js|exe))(?=["'\s]|$)/giu)) {
    if (kind !== "opencode" && /\.exe$/iu.test(match[1]!)) continue;
    const target = resolve(dirname(entry), match[1]!.replaceAll("\\", "/"));
    const found = await owningPackage(kind, target);
    if (found) return found;
  }
  // Volta's native shim has no package path in its contents. Ask the same manager
  // used by the launcher, in the DSH Web service's working directory.
  const home = platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir();
  const volta = join(env.VOLTA_HOME || join(home, ".volta"), "bin");
  if (resolve(dirname(entry)) === resolve(volta)) {
    const manager = join(volta, platform === "win32" ? "volta.exe" : "volta");
    try {
      const { stdout } = await execute(manager, ["which", kind], { env, cwd: home, timeout: 5000, windowsHide: true, maxBuffer: 16_384 });
      if (isAbsolute(stdout.trim())) return await owningPackage(kind, stdout.trim());
    } catch { /* A broken manager must not select an unrelated package. */ }
  }
  return;
}

/** Scan PATH-equivalent launchers first; package-only installs are a fallback, not shell commands. */
export async function findExternalAgentEntries(kind: ExternalAgentKind, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
  home = platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir()): Promise<PackageBin[]> {
  const result: PackageBin[] = []; const seen = new Set<string>();
  const add = async (copy: PackageBin, identity = copy.entry) => {
    const actual = await realpath(identity).catch(() => resolve(identity));
    const key = platform === "win32" ? actual.toLowerCase() : actual;
    if (!seen.has(key)) { seen.add(key); result.push(copy); }
  };
  const directories = cliSearchDirs(kind, env, platform, home);
  const names = cliNames(kind, env, platform);
  const packageDirs: string[] = [];
  const addPackages = async (directory: string) => {
    if (kind === "claude" || !packages[kind].length) return;
    const modules = [join(directory, "node_modules"), ...(platform !== "win32" && basename(directory) === "bin" ? [join(dirname(directory), "lib", "node_modules")] : [])];
    for (const root of modules) for (const name of packages[kind]) {
      const bin = await packageBin(kind, join(root, name));
      if (bin) await add(bin);
      else {
        const entry = join(root, name, legacyBins[kind]);
        if (!await access(join(root, name, "package.json")).then(() => true, () => false)
          && await stat(entry).then(value => value.isFile()).catch(() => false)) await add({ entry });
      }
    }
  };
  const scan = async (directory: string) => {
    let launcher: string | undefined;
    for (const name of names) {
      const candidate = resolve(directory, name);
      const info = await lstat(candidate).catch(() => undefined);
      // Preserve broken launch links as broken defaults. Skip non-executable files and local forwarding shims.
      if (!info) continue;
      const brokenLink = info.isSymbolicLink() && !await stat(candidate).then(() => true, () => false);
      if ((!brokenLink && !await executable(candidate, platform)) || await isAgentForwarder(kind, candidate)) continue;
      launcher = candidate;
      const bin = await resolveAgentPackage(kind, launcher, env, platform);
      // Use the real npm bin on Windows so a persistent server is not owned by a cmd shim.
      const entry = platform === "win32" && bin && ((kind === "codex" || kind === "kimi" || kind === "openclaw") && /\.[cm]?js$/iu.test(bin.entry)
        || kind === "opencode" && /\.exe$/iu.test(bin.entry)) ? bin.entry : launcher;
      await add({ entry, ...(bin?.version === undefined ? {} : { version: bin.version }) }, bin?.entry);
      break;
    }
    if (!launcher || kind === "codex") packageDirs.push(directory);
  };
  const pathDirs = new Set(cliPathDirs(env, platform).map(dir => resolve(homePath(dir, home))));
  const onPath = directories.filter(dir => pathDirs.has(resolve(dir)));
  const fallback = directories.filter(dir => !pathDirs.has(resolve(dir)));
  for (const directory of onPath) await scan(directory);
  // Legacy npm layouts can lack the launcher. Keep them behind real PATH
  // commands but ahead of paths the user did not put on PATH.
  for (const directory of packageDirs.splice(0)) await addPackages(directory);
  for (const directory of fallback) await scan(directory);
  for (const directory of packageDirs) await addPackages(directory);
  return result;
}

/** Managed JS uses the bundled Node; external launchers choose their own runtime. */
export async function agentCommandForEntry(entry: string, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): Promise<AgentCommand> {
  entry = entry.trim().replace(/^"(.*)"$/u, "$1");
  await access(entry);
  if (!/\.[cm]?js$/iu.test(entry)) return { command: entry, prefixArgs: [] };
  const managed = relative(agentInstallRoot(env, platform), resolve(entry));
  if (managed && managed !== ".." && !managed.startsWith(".." + sep) && !isAbsolute(managed))
    return { command: process.execPath, prefixArgs: [entry] };
  const shebang = (await header(entry)).split(/\r?\n/u, 1)[0] ?? "";
  if (platform !== "win32" && shebang.startsWith("#!") && await executable(entry, platform)) return { command: entry, prefixArgs: [] };
  const runtime = /^#!.*\bbun\b/u.test(shebang) ? "bun" : "node";
  const name = runtime + (platform === "win32" ? ".exe" : "");
  const dirs = cliPathDirs(env, platform);
  // An npm prefix can supply its own Node even when the launch shim was removed.
  const normalized = entry.replaceAll("\\", "/");
  const index = normalized.indexOf("/node_modules/");
  if (index >= 0) {
    const prefix = normalized.slice(0, index);
    dirs.unshift(platform !== "win32" && basename(prefix) === "lib" ? join(dirname(prefix), "bin") : prefix);
  }
  for (const dir of dirs) if (await executable(join(dir, name), platform)) return { command: join(dir, name), prefixArgs: [entry] };
  if (runtime === "bun") throw new Error("找不到此 CLI 启动脚本需要的 Bun，请检查启动路径");
  return { command: process.execPath, prefixArgs: [entry] };
}

/** Claude's native entry can also be an explicitly selected npm JS bin. */
export async function claudeCommandForEntry(entry: string, env: NodeJS.ProcessEnv, platform = process.platform): Promise<AgentCommand> {
  return /\.[cm]?js$/iu.test(entry) ? agentCommandForEntry(entry, env, platform) : { command: entry, prefixArgs: [] };
}

/** Convert only local Windows script entries to their interpreter; arguments remain data. */
export function agentInvocation(cli: AgentCommand, args: readonly string[], env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const argv = [...cli.prefixArgs, ...args];
  if (platform !== "win32") return { command: cli.command, args: argv };
  if (/\.ps1$/iu.test(cli.command)) {
    const quote = (value: string) => `'${value.replace(/['\u2018\u2019\u201A\u201B]/gu, "$&$&")}'`;
    const script = `$ErrorActionPreference = 'Stop'; & ${[cli.command, ...argv].map(quote).join(" ")}; exit $LASTEXITCODE`;
    return { command: join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] };
  }
  if (!/\.(?:cmd|bat)$/iu.test(cli.command)) return { command: cli.command, args: argv };
  if ([cli.command, ...argv].some(value => /[\0\r\n]/u.test(value))) throw new Error("Windows CLI 启动参数包含无效换行或空字符");
  // Escape both the cmd parser and the native argv parser behind npm/pnpm's `%*`.
  const meta = /([()\][%!^"`<>&|;, *?])/gu;
  const escape = (value: string) => value.replace(meta, "^$1");
  const quote = (value: string) => {
    // `\"` leaves cmd's quoting state unbalanced — the next argument's `&` or `|` then splits
    // the command — while `""` is a literal quote for cmd and, with the preceding backslashes
    // doubled, is still one quote for CommandLineToArgvW after the batch re-expands `%*`.
    const quoted = '"' + value.replace(/(\\*)"/gu, '$1$1""').replace(/(\\+)$/u, "$1$1") + '"';
    const escaped = escape(quoted);
    return /node_modules[/\\]\.bin[/\\]/iu.test(cli.command) ? escape(escaped) : escaped;
  };
  return { command: env.ComSpec || env.COMSPEC || env.comspec || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", `"${[escape(cli.command), ...argv.map(quote)].join(" ")}"`], windowsVerbatimArguments: true };
}

/** Windows terminals must use exactly the same cmd argv as probes/headless startup.
 * ProcessStartInfo avoids PowerShell re-quoting a cmd /c command line. */
export function agentPowerShellScript(cli: AgentCommand, args: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const invocation = agentInvocation(cli, args, env, "win32");
  const quote = (value: string) => `'${value.replace(/['\u2018\u2019\u201A\u201B]/gu, "$&$&")}'`;
  if (!invocation.windowsVerbatimArguments) return ["&", invocation.command, ...invocation.args]
    .map((value, index) => index === 0 ? value : quote(value)).join(" ");
  return `$orbisStartInfo = New-Object System.Diagnostics.ProcessStartInfo; `
    + `$orbisStartInfo.FileName = ${quote(invocation.command)}; $orbisStartInfo.Arguments = ${quote(invocation.args.join(" "))}; `
    + `$orbisStartInfo.UseShellExecute = $false; $orbisAgentProcess = [System.Diagnostics.Process]::Start($orbisStartInfo); `
    + `$orbisAgentProcess.WaitForExit(); $global:LASTEXITCODE = $orbisAgentProcess.ExitCode`;
}

/** Stop only the owned invocation tree; POSIX callers requesting a tree must spawn detached. */
export async function stopAgentProcess(child: ChildProcess, env: NodeJS.ProcessEnv = process.env, tree = true): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && tree) {
    await execute(join(env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, timeout: 5000, maxBuffer: 16_384 }).catch(() => { child.kill(); });
  } else if (tree && process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  } else child.kill("SIGTERM");
}
