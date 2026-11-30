import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_SITE_URL = "https://orbising.com/v1/site";
const FALLBACK_HOST_VERSION = "0.1.30";

export interface SiteReleaseArtifact {
  name: string;
  url: string;
  checksumUrl: string;
  sha256?: string;
  bytes?: number;
}

export interface CliUpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  artifactUrl: string | null;
  checksumUrl: string | null;
  artifactName: string | null;
  packagedBundleDir: string | null;
}

export function normalizeSemver(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/iu, "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(left: string, right: string): number {
  const a = normalizeSemver(left);
  const b = normalizeSemver(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]! ? 1 : -1;
  }
  return 0;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 检测当前 CLI 是否运行于 `package-linux-host.sh` 生成的独立归档目录：
 * `<bundle>/orbis` + `<bundle>/VERSION` + `<bundle>/runtime/packages/host/dist/cli.js`。
 */
export async function resolvePackagedCliBundleDir(moduleDir = dirname(fileURLToPath(import.meta.url))): Promise<string | null> {
  const candidate = resolve(moduleDir, "../../../..");
  if (
    await fileExists(join(candidate, "VERSION")) &&
    await fileExists(join(candidate, "orbis")) &&
    await dirExists(join(candidate, "runtime"))
  ) {
    return candidate;
  }
  return null;
}

export async function readCurrentCliVersion(moduleDir = dirname(fileURLToPath(import.meta.url))): Promise<string> {
  const envOverride = process.env.ORBIS_CLI_VERSION?.trim();
  if (envOverride && normalizeSemver(envOverride)) return envOverride.replace(/^v/iu, "");

  const bundleDir = await resolvePackagedCliBundleDir(moduleDir);
  if (bundleDir) {
    const raw = (await readFile(join(bundleDir, "VERSION"), "utf8").catch(() => "")).trim();
    if (normalizeSemver(raw)) return raw.replace(/^v/iu, "");
  }

  const cmakePath = resolve(moduleDir, "../../../windows-host/CMakeLists.txt");
  const cmakeText = await readFile(cmakePath, "utf8").catch(() => "");
  const cmakeMatch = /project\(OrbisHost\s+VERSION\s+(\d+\.\d+\.\d+)/u.exec(cmakeText);
  if (cmakeMatch?.[1]) return cmakeMatch[1];

  return FALLBACK_HOST_VERSION;
}

function selectReleaseArtifact(
  site: Record<string, unknown>,
  platform: NodeJS.Platform,
  arch: string,
): { latestVersion: string | null; artifact: SiteReleaseArtifact | null } {
  const parseList = (key: string): SiteReleaseArtifact[] => {
    const raw = site[key];
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is SiteReleaseArtifact => (
      typeof item === "object" && item !== null &&
      typeof (item as Record<string, unknown>).name === "string" &&
      typeof (item as Record<string, unknown>).url === "string" &&
      typeof (item as Record<string, unknown>).checksumUrl === "string"
    ));
  };

  if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
    const suffix = `-linux-${arch}-cli.tar.gz`;
    let bestVersion: string | null = null;
    let bestArtifact: SiteReleaseArtifact | null = null;
    for (const entry of parseList("linux")) {
      if (!entry.name.startsWith("OrbisHost-") || !entry.name.endsWith(suffix)) continue;
      const version = entry.name.slice("OrbisHost-".length, entry.name.length - suffix.length);
      if (!normalizeSemver(version)) continue;
      if (bestVersion === null || compareSemver(version, bestVersion) > 0) {
        bestVersion = version;
        bestArtifact = entry;
      }
    }
    return { latestVersion: bestVersion, artifact: bestArtifact };
  }

  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    const suffix = `-macos-${arch}.dmg`;
    let bestVersion: string | null = null;
    let bestArtifact: SiteReleaseArtifact | null = null;
    for (const entry of parseList("macos")) {
      if (!entry.name.startsWith("OrbisHost-") || !entry.name.endsWith(suffix)) continue;
      const version = entry.name.slice("OrbisHost-".length, entry.name.length - suffix.length);
      if (!normalizeSemver(version)) continue;
      if (bestVersion === null || compareSemver(version, bestVersion) > 0) {
        bestVersion = version;
        bestArtifact = entry;
      }
    }
    return { latestVersion: bestVersion, artifact: bestArtifact };
  }

  if (platform === "win32") {
    const rawVersion = typeof site.version === "string" ? site.version.replace(/^v/iu, "") : "";
    if (!normalizeSemver(rawVersion)) return { latestVersion: null, artifact: null };
    const expected = `OrbisHost-${rawVersion}-windows-x64-setup.exe`;
    const match = parseList("windows").find(item => item.name === expected) ?? null;
    return { latestVersion: rawVersion, artifact: match };
  }

  return { latestVersion: null, artifact: null };
}

export async function checkCliUpdate(options: {
  siteUrl?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  currentVersion?: string | undefined;
  bundleDir?: string | null | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
} = {}): Promise<CliUpdateCheckResult> {
  const siteUrl = options.siteUrl ?? process.env.ORBIS_SITE_URL ?? DEFAULT_SITE_URL;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const currentVersion = options.currentVersion ?? await readCurrentCliVersion();
  const packagedBundleDir = options.bundleDir !== undefined ? options.bundleDir : await resolvePackagedCliBundleDir();
  const fetchFn = options.fetchImpl ?? fetch;

  const response = await fetchFn(siteUrl, {
    headers: { "user-agent": `OrbisCLI/${currentVersion}` },
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  if (!response.ok) {
    throw new Error(`获取版本信息失败（HTTP ${response.status}）`);
  }
  const site = await response.json() as Record<string, unknown>;
  const { latestVersion, artifact } = selectReleaseArtifact(site, platform, arch);
  const baseUrl = new URL("./", siteUrl);
  const resolvedArtifactUrl = artifact ? new URL(artifact.url, baseUrl).toString() : null;
  const resolvedChecksumUrl = artifact ? new URL(artifact.checksumUrl, baseUrl).toString() : null;
  const updateAvailable = latestVersion !== null && compareSemver(latestVersion, currentVersion) > 0;

  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    artifactUrl: resolvedArtifactUrl,
    checksumUrl: resolvedChecksumUrl,
    artifactName: artifact?.name ?? null,
    packagedBundleDir,
  };
}

export interface PerformCliUpdateOptions {
  siteUrl?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  currentVersion?: string | undefined;
  bundleDir?: string | null | undefined;
  checkOnly?: boolean | undefined;
  fetchImpl?: typeof fetch | undefined;
  log?: ((message: string) => void) | undefined;
}

export interface PerformCliUpdateResult {
  status: "up_to_date" | "update_available" | "updated";
  currentVersion: string;
  latestVersion: string | null;
  artifactUrl: string | null;
}

export async function performCliUpdate(options: PerformCliUpdateOptions = {}): Promise<PerformCliUpdateResult> {
  const log = options.log ?? ((message: string) => console.log(message));
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const info = await checkCliUpdate({
    siteUrl: options.siteUrl,
    platform,
    arch,
    currentVersion: options.currentVersion,
    bundleDir: options.bundleDir,
    fetchImpl: options.fetchImpl,
    timeoutMs: 15_000,
  });

  if (!info.updateAvailable || !info.latestVersion) {
    log(`当前已是最新版本 v${info.currentVersion}`);
    return {
      status: "up_to_date",
      currentVersion: info.currentVersion,
      latestVersion: info.latestVersion,
      artifactUrl: info.artifactUrl,
    };
  }

  if (options.checkOnly || !info.packagedBundleDir || platform !== "linux" || !info.artifactUrl || !info.checksumUrl || !info.artifactName) {
    if (options.checkOnly) {
      log(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），运行 \`orbis update\` 一键升级`);
    } else if (platform !== "linux") {
      log(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），请在桌面端客户端内点击“立即升级”或前往 https://orbising.com 下载安装包`);
    } else {
      log(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），当前为源码或非独立归档运行，请拉取最新源码重新构建或下载独立安装包：${info.artifactUrl ?? "https://orbising.com"}`);
    }
    return {
      status: "update_available",
      currentVersion: info.currentVersion,
      latestVersion: info.latestVersion,
      artifactUrl: info.artifactUrl,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  log(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}），正在下载 ${info.artifactName}…`);
  const [archiveRes, checksumRes] = await Promise.all([
    fetchFn(info.artifactUrl, {
      headers: { "user-agent": `OrbisCLI/${info.currentVersion}` },
      signal: AbortSignal.timeout(120_000),
    }),
    fetchFn(info.checksumUrl, {
      headers: { "user-agent": `OrbisCLI/${info.currentVersion}` },
      signal: AbortSignal.timeout(15_000),
    }),
  ]);
  if (!archiveRes.ok) throw new Error(`下载更新包失败（HTTP ${archiveRes.status}）`);
  if (!checksumRes.ok) throw new Error(`下载校验文件失败（HTTP ${checksumRes.status}）`);

  const archiveBytes = Buffer.from(await archiveRes.arrayBuffer());
  const checksumText = (await checksumRes.text()).trim();
  const expectedHash = checksumText.split(/\s+/u)[0]?.toLowerCase() ?? "";
  if (!/^[a-f0-9]{64}$/u.test(expectedHash)) {
    throw new Error("更新校验文件格式无效，已取消升级");
  }
  const actualHash = createHash("sha256").update(archiveBytes).digest("hex").toLowerCase();
  if (actualHash !== expectedHash) {
    throw new Error("更新包 SHA-256 校验失败，已取消升级");
  }

  const bundleDir = info.packagedBundleDir;
  const stageDir = await mkdtemp(join(bundleDir, ".orbis-update-"));
  let runtimeBackup: string | undefined;
  let launcherBackup: string | undefined;
  let versionBackup: string | undefined;
  try {
    const archivePath = join(stageDir, info.artifactName);
    await writeFile(archivePath, archiveBytes);
    await execFileAsync("tar", ["-xzf", archivePath, "-C", stageDir]);

    const extractedFolderName = info.artifactName.replace(/\.tar\.gz$/u, "");
    const extractedDir = join(stageDir, extractedFolderName);
    const nextVersionPath = join(extractedDir, "VERSION");
    const nextLauncherPath = join(extractedDir, "orbis");
    const nextRuntimePath = join(extractedDir, "runtime");

    await Promise.all([
      access(nextVersionPath),
      access(nextLauncherPath),
      access(join(nextRuntimePath, "packages/host/dist/cli.js")),
    ]);
    await chmod(nextLauncherPath, 0o755);

    const backupSuffix = `.bak-${Date.now()}`;
    const targetRuntime = join(bundleDir, "runtime");
    const targetLauncher = join(bundleDir, "orbis");
    const targetVersion = join(bundleDir, "VERSION");

    runtimeBackup = `${targetRuntime}${backupSuffix}`;
    launcherBackup = `${targetLauncher}${backupSuffix}`;
    versionBackup = `${targetVersion}${backupSuffix}`;

    await rename(targetRuntime, runtimeBackup);
    await rename(nextRuntimePath, targetRuntime);
    await rename(targetLauncher, launcherBackup);
    await rename(nextLauncherPath, targetLauncher);
    await rename(targetVersion, versionBackup);
    await rename(nextVersionPath, targetVersion);

    await Promise.all([
      rm(runtimeBackup, { recursive: true, force: true }),
      rm(launcherBackup, { force: true }),
      rm(versionBackup, { force: true }),
    ]);
    runtimeBackup = undefined;
    launcherBackup = undefined;
    versionBackup = undefined;
  } catch (error) {
    if (versionBackup && await fileExists(versionBackup)) {
      await rm(join(bundleDir, "VERSION"), { force: true }).catch(() => {});
      await rename(versionBackup, join(bundleDir, "VERSION")).catch(() => {});
    }
    if (launcherBackup && await fileExists(launcherBackup)) {
      await rm(join(bundleDir, "orbis"), { force: true }).catch(() => {});
      await rename(launcherBackup, join(bundleDir, "orbis")).catch(() => {});
    }
    if (runtimeBackup && await dirExists(runtimeBackup)) {
      await rm(join(bundleDir, "runtime"), { recursive: true, force: true }).catch(() => {});
      await rename(runtimeBackup, join(bundleDir, "runtime")).catch(() => {});
    }
    throw error;
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }

  log(`已升级到 Orbis CLI v${info.latestVersion}`);
  return {
    status: "updated",
    currentVersion: info.currentVersion,
    latestVersion: info.latestVersion,
    artifactUrl: info.artifactUrl,
  };
}
