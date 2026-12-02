import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { cliPathDirs } from "./agent-command.js";
import { githubCliEnvironment } from "./login-shell-env.js";

export const ORBIS_GITHUB_REPO = "WGooold/Orbis";
const STAR_GH_TIMEOUT_MS = 15_000;
const execFileAsync = promisify(execFile);

export type GitHubCliExecResult = {
  stdout: string;
  stderr: string;
};

export type GitHubCliExecutor = (
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string; timeoutMs?: number },
) => Promise<GitHubCliExecResult>;

let inFlightStarCheck: { exec: GitHubCliExecutor; promise: Promise<boolean | null> } | null = null;

async function isExecutableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function homePath(value: string, home: string): string {
  return value === "~" ? home : /^~[/\\]/u.test(value) ? join(home, value.slice(2)) : value;
}

export async function findGitHubCliBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = platform === "win32" ? env.USERPROFILE || homedir() : env.HOME || homedir(),
): Promise<string | null> {
  const dirs = cliPathDirs(env, platform).map(dir => homePath(dir, home)).filter(dir => isAbsolute(dir));
  const candidates: string[] = [];

  if (platform === "win32") {
    const names = ["gh.exe", "gh.cmd", "gh.bat"];
    for (const dir of dirs) {
      for (const name of names) candidates.push(join(dir, name));
    }
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    const programData = env.ProgramData || "C:\\ProgramData";
    candidates.push(
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
      join(localAppData, "Programs", "GitHub CLI", "gh.exe"),
      join(localAppData, "Microsoft", "WinGet", "Links", "gh.exe"),
      join(env.SCOOP || join(home, "scoop"), "shims", "gh.exe"),
      join(env.ChocolateyInstall || join(programData, "chocolatey"), "bin", "gh.exe"),
    );
  } else {
    for (const dir of dirs) candidates.push(join(dir, "gh"));
    candidates.push(
      join(home, ".local", "bin", "gh"),
      join(home, "bin", "gh"),
      join(home, ".nix-profile", "bin", "gh"),
    );
    if (env.HOMEBREW_PREFIX) candidates.push(join(homePath(env.HOMEBREW_PREFIX, home), "bin", "gh"));
    if (!env.ORBIS_QA_HOME) {
      if (platform === "darwin") {
        candidates.push("/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/opt/local/bin/gh");
      } else {
        candidates.push(
          "/home/linuxbrew/.linuxbrew/bin/gh",
          join(home, ".linuxbrew", "bin", "gh"),
          "/run/current-system/sw/bin/gh",
          "/snap/bin/gh",
          "/usr/local/bin/gh",
        );
      }
      candidates.push("/usr/bin/gh");
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue;
    const key = platform === "win32" ? resolve(candidate).toLowerCase() : resolve(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

function quotePosixShell(arg: string): string {
  return `'${arg.replace(/'/gu, "'\\''")}'`;
}

export const defaultGitHubCliExecutor: GitHubCliExecutor = async (args, options = {}) => {
  const platform = options.platform ?? process.platform;
  const env = githubCliEnvironment(options.env ?? process.env);
  const timeout = options.timeoutMs ?? STAR_GH_TIMEOUT_MS;
  const binary = await findGitHubCliBinary(env, platform, options.home);

  if (binary) {
    const { stdout, stderr } = await execFileAsync(binary, [...args], {
      env,
      timeout,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      encoding: "utf8",
    });
    return { stdout: stdout ?? "", stderr: stderr ?? "" };
  }

  // Match Orca's Windows fallback: global gh calls without a native Windows binary try the default WSL distro.
  if (platform === "win32" && !env.ORBIS_QA_HOME) {
    const wslExe = join(env.SystemRoot || "C:\\Windows", "System32", "wsl.exe");
    if (await isExecutableFile(wslExe, "win32")) {
      const cmd = `GH_PROMPT_DISABLED=1 GH_TELEMETRY=false gh ${args.map(quotePosixShell).join(" ")}`;
      const { stdout, stderr } = await execFileAsync(wslExe, ["--exec", "sh", "-lc", cmd], {
        env,
        timeout,
        windowsHide: true,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
      });
      return { stdout: stdout ?? "", stderr: stderr ?? "" };
    }
  }

  const missing = new Error("GitHub CLI (gh) not found") as Error & { code?: string };
  missing.code = "ENOENT";
  throw missing;
};

function extractErrorOutput(err: unknown): string {
  if (!err || typeof err !== "object") return String(err);
  const record = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof record.stdout === "string" && record.stdout) parts.push(record.stdout);
  if (typeof record.stderr === "string" && record.stderr) parts.push(record.stderr);
  if (typeof record.message === "string" && record.message) parts.push(record.message);
  return parts.join("\n");
}

export async function runOrbisStarredCheck(
  execGh: GitHubCliExecutor = defaultGitHubCliExecutor,
  repo: string = ORBIS_GITHUB_REPO,
): Promise<boolean | null> {
  try {
    const { stdout, stderr } = await execGh(["api", "--include", `user/starred/${repo}`]);
    const response = `${stdout}\n${stderr}`;
    if (/HTTP\/\S+\s+(?:200|204)\b/u.test(response)) {
      return true;
    }
    return null;
  } catch (err) {
    const output = extractErrorOutput(err);
    // Only a confirmed HTTP 404 establishes that the authenticated user has not starred the repository yet.
    if (/HTTP(?:\/\S+)?\s+404\b/u.test(output)) {
      return false;
    }
    return null;
  }
}

/** Shared in-flight probe matching Orca's checkOrcaStarred(). null means gh is unavailable or unauthenticated. */
export function checkOrbisStarred(execGh: GitHubCliExecutor = defaultGitHubCliExecutor): Promise<boolean | null> {
  if (inFlightStarCheck?.exec === execGh) {
    return inFlightStarCheck.promise;
  }
  const promise = runOrbisStarredCheck(execGh).finally(() => {
    if (inFlightStarCheck?.promise === promise) {
      inFlightStarCheck = null;
    }
  });
  inFlightStarCheck = { exec: execGh, promise };
  return promise;
}

export async function starOrbisRepo(
  execGh: GitHubCliExecutor = defaultGitHubCliExecutor,
  repo: string = ORBIS_GITHUB_REPO,
): Promise<boolean> {
  try {
    await execGh(["api", "-X", "PUT", `user/starred/${repo}`]);
    return true;
  } catch {
    return false;
  }
}
