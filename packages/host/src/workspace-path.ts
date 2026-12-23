import { realpathSync } from "node:fs";
import { win32 } from "node:path";

const WINDOWS_ABSOLUTE_DRIVE_RE = /^[a-zA-Z]:[\\/]/u;
const WINDOWS_BARE_DRIVE_RE = /^[a-zA-Z]:$/u;
const WINDOWS_UNC_PATH_RE = /^\\\\[^\\/]+[\\/][^\\/]+/u;

const REALPATH_CACHE_MAX = 2_048;
const REALPATH_CACHE_TTL_MS = 60_000;
const windowsNativeCaseCache = new Map<string, { resolved: string; expiresAt: number }>();

export function clearWorkspacePathCache(): void {
  windowsNativeCaseCache.clear();
}

export function isWindowsWorkspacePath(value: string): boolean {
  return WINDOWS_ABSOLUTE_DRIVE_RE.test(value) || WINDOWS_UNC_PATH_RE.test(value);
}

export function uppercaseWindowsDriveLetter(value: string): string {
  if (/^[a-z]:(?=[\\/]|$)/u.test(value)) {
    return `${value[0]!.toUpperCase()}${value.slice(1)}`;
  }
  return value;
}

function stripWindowsTrailingSeparators(value: string): string {
  if (/^[a-zA-Z]:[\\/]$/u.test(value) || WINDOWS_BARE_DRIVE_RE.test(value)) {
    return uppercaseWindowsDriveLetter(value);
  }
  if (WINDOWS_UNC_PATH_RE.test(value)) {
    return value.replace(/[\\/]+$/u, "");
  }
  const stripped = value.replace(/[\\/]+$/u, "");
  if (WINDOWS_BARE_DRIVE_RE.test(stripped)) {
    const sep = value.includes("\\") ? "\\" : "/";
    return `${stripped.toUpperCase()}${sep}`;
  }
  return uppercaseWindowsDriveLetter(stripped);
}

export function normalizeWindowsPathSyntax(rawPath: string): string {
  if (!rawPath) return rawPath;
  if (WINDOWS_BARE_DRIVE_RE.test(rawPath)) return rawPath.toUpperCase();
  const normalized = uppercaseWindowsDriveLetter(win32.normalize(rawPath.replace(/\//gu, "\\")));
  const root = win32.parse(normalized).root;
  if (normalized === root) return uppercaseWindowsDriveLetter(normalized);
  return stripWindowsTrailingSeparators(normalized);
}

export function workspacePathKey(cwd: string): string {
  if (!cwd) return cwd;
  if (isWindowsWorkspacePath(cwd)) {
    return normalizeWindowsPathSyntax(cwd).toLowerCase();
  }
  return cwd.length > 1 ? cwd.replace(/\/+$/u, "") || "/" : cwd;
}

export function sameWorkspaceCwd(left: unknown, right: unknown): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  if (left === right) return true;
  if (isWindowsWorkspacePath(left) !== isWindowsWorkspacePath(right)) return false;
  return workspacePathKey(left) === workspacePathKey(right);
}

export function isWorkspaceSubpathOrSame(
  candidate: string | undefined,
  parentDir: string | undefined,
): boolean {
  if (!candidate || !parentDir) return false;
  if (isWindowsWorkspacePath(candidate) && isWindowsWorkspacePath(parentDir)) {
    const childKey = workspacePathKey(candidate);
    const parentKey = workspacePathKey(parentDir);
    if (!parentKey) return false;
    if (childKey === parentKey) return true;
    const prefix = parentKey.endsWith("\\") ? parentKey : `${parentKey}\\`;
    return childKey.startsWith(prefix);
  }
  const normalizedParent = parentDir.replace(/[\\/]+$/u, "");
  if (!normalizedParent) {
    return parentDir === "/" && candidate.startsWith("/");
  }
  return (
    candidate === normalizedParent ||
    candidate.startsWith(`${normalizedParent}/`) ||
    candidate.startsWith(`${normalizedParent}\\`)
  );
}

function defaultResolveWindowsNativeCase(candidate: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const now = Date.now();
  const key = normalizeWindowsPathSyntax(candidate).toLowerCase();
  const cached = windowsNativeCaseCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.resolved;
  }
  try {
    const real = normalizeWindowsPathSyntax(realpathSync.native(candidate));
    if (real.toLowerCase() !== key) {
      // Preserve logical symlink/junction paths rather than redirecting to a different target directory.
      return undefined;
    }
    if (windowsNativeCaseCache.size >= REALPATH_CACHE_MAX) {
      const oldest = windowsNativeCaseCache.keys().next().value;
      if (oldest !== undefined) windowsNativeCaseCache.delete(oldest);
    }
    windowsNativeCaseCache.set(key, { resolved: real, expiresAt: now + REALPATH_CACHE_TTL_MS });
    return real;
  } catch {
    return undefined;
  }
}

export interface NormalizeWorkspaceCwdOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly resolveNativeCase?: ((path: string) => string | undefined) | false | undefined;
}

/**
 * Normalizes a workspace `cwd` for Windows drive/path case parity without disturbing POSIX case
 * sensitivity or synthetic forward-slash test paths (`D:/repo`) that do not exist on disk.
 */
export function normalizeWorkspaceCwd(cwd: string, options?: NormalizeWorkspaceCwdOptions): string {
  if (!cwd) return cwd;
  const platform = options?.platform ?? process.platform;
  if (isWindowsWorkspacePath(cwd)) {
    const resolveCase =
      options?.resolveNativeCase === false
        ? undefined
        : (options?.resolveNativeCase ?? (platform === "win32" ? defaultResolveWindowsNativeCase : undefined));
    if (resolveCase) {
      const resolved = resolveCase(cwd);
      if (resolved) {
        const cleaned = normalizeWindowsPathSyntax(resolved);
        if (cleaned.toLowerCase() === normalizeWindowsPathSyntax(cwd).toLowerCase()) {
          return cleaned;
        }
      }
    }
    if (cwd.includes("\\")) {
      return normalizeWindowsPathSyntax(cwd);
    }
    return stripWindowsTrailingSeparators(uppercaseWindowsDriveLetter(cwd));
  }
  if (cwd.length > 1 && cwd.endsWith("/")) {
    return cwd.replace(/\/+$/u, "") || "/";
  }
  return cwd;
}

function windowsCwdStyleScore(cwd: string): number {
  let score = 0;
  if (/^[A-Z]:\\/u.test(cwd)) score += 8;
  else if (/^[A-Z]:\//u.test(cwd)) score += 4;
  else if (cwd.includes("\\")) score += 2;
  const body = cwd.replace(/^[a-zA-Z]:[\\/]?/u, "");
  if (/[A-Z]/u.test(body) && /[a-z]/u.test(body)) score += 2;
  else if (/[A-Z]/u.test(body)) score += 1;
  return score;
}

export function pickPreferredWorkspaceCwd(candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestScore = -1;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!isWindowsWorkspacePath(candidate)) {
      return best ?? candidate;
    }
    const score = windowsCwdStyleScore(candidate);
    if (best === undefined || score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}
