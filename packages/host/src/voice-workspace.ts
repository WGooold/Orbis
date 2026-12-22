import { execFile } from "node:child_process";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { PROTOCOL_VERSION } from "@orbis/protocol";

const execFileAsync = promisify(execFile);

export const HOST_FEATURE_VOICE_WORKSPACE = "voice.workspace.v1";

export type VoicePackageManager = "pnpm" | "yarn" | "bun" | "npm";

export type VoiceWorkspaceContext = {
  files: string[];
  branches: string[];
  packageManager: VoicePackageManager | null;
};

export type VoiceWorkspaceRequest = {
  type: "voice.workspace.request";
  protocolVersion: number;
  requestId: string;
  runtimeId?: string;
};

const MAX_FILES = 40;
const MAX_BRANCHES = 24;
const CACHE_TTL_MS = 15_000;

const SENSITIVE_NAME_RE = /(?:^\.env(?:\..+)?$|secret|token|password|passwd|credential|apikey|api_key|private[_-]?key|keychain|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|\.(?:pem|key|p12|pfx|kdbx|jks|keystore)$)/iu;

const HIGH_SIGNAL_EXT_RE = /\.(?:swift|kt|kts|ts|tsx|js|jsx|mjs|cjs|json|toml|yaml|yml|md|py|rs|go|c|cc|cpp|h|hpp|qml|cmake|sh|ps1|sql|graphql|proto|css|scss|html|vue|svelte)$/iu;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".build",
  "build",
  "dist",
  "out",
  "target",
  ".next",
  ".turbo",
  ".artifacts",
  "Pods",
  "DerivedData",
]);

type CacheEntry = {
  expiresAt: number;
  value: VoiceWorkspaceContext;
};

const workspaceCache = new Map<string, CacheEntry>();

export function parseVoiceWorkspaceRequest(value: unknown): VoiceWorkspaceRequest | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.type !== "voice.workspace.request" || row.protocolVersion !== PROTOCOL_VERSION) return undefined;
  const allowed = new Set(["type", "protocolVersion", "requestId", "runtimeId"]);
  if (Object.keys(row).some((key) => !allowed.has(key))) return undefined;
  const validId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 128;
  if (!validId(row.requestId)) return undefined;
  if (row.runtimeId !== undefined && !validId(row.runtimeId)) return undefined;
  return {
    type: "voice.workspace.request",
    protocolVersion: PROTOCOL_VERSION,
    requestId: row.requestId,
    ...(row.runtimeId !== undefined ? { runtimeId: row.runtimeId } : {}),
  };
}

/** Strict privacy boundary (ADR-0124): never expose secret-like filenames or dotfiles containing credentials. */
export function isSafeVoiceContextPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/gu, "/").trim();
  if (!normalized || normalized.length > 240) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (IGNORED_DIRS.has(seg)) return false;
    if (SENSITIVE_NAME_RE.test(seg)) return false;
  }
  const base = segments[segments.length - 1]!;
  if (base.startsWith(".") && base !== ".gitignore") return false;
  if (base.length < 2 || base.length > 64) return false;
  return HIGH_SIGNAL_EXT_RE.test(base) || base === "Makefile" || base === "Dockerfile";
}

function rankCandidateFiles(relPaths: string[], limit = MAX_FILES): string[] {
  const bestDepthByBase = new Map<string, number>();
  for (const raw of relPaths) {
    if (!isSafeVoiceContextPath(raw)) continue;
    const parts = raw.replace(/\\/gu, "/").split("/").filter(Boolean);
    const base = parts[parts.length - 1]!;
    const depth = parts.length;
    const prev = bestDepthByBase.get(base);
    if (prev === undefined || depth < prev) {
      bestDepthByBase.set(base, depth);
    }
  }
  return [...bestDepthByBase.entries()]
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([base]) => base);
}

async function detectPackageManager(cwd: string): Promise<VoicePackageManager | null> {
  const probes: Array<[string, VoicePackageManager]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ];
  for (const [file, manager] of probes) {
    try {
      await access(path.join(cwd, file));
      return manager;
    } catch {
      // continue
    }
  }
  return null;
}

async function fallbackShallowFiles(cwd: string): Promise<string[]> {
  const collected: string[] = [];
  try {
    const rootEntries = await readdir(cwd, { withFileTypes: true });
    for (const entry of rootEntries.slice(0, 120)) {
      if (entry.isFile()) {
        collected.push(entry.name);
      } else if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
        try {
          const sub = await readdir(path.join(cwd, entry.name), { withFileTypes: true });
          for (const child of sub.slice(0, 60)) {
            if (child.isFile()) collected.push(`${entry.name}/${child.name}`);
          }
        } catch {
          // ignore unreadable subdir
        }
      }
    }
  } catch {
    // non-existent or inaccessible cwd
  }
  return collected;
}

export async function readVoiceWorkspaceContext(cwd: string, useCache = true): Promise<VoiceWorkspaceContext> {
  const trimmed = cwd.trim();
  if (!trimmed) return { files: [], branches: [], packageManager: null };

  const now = Date.now();
  if (useCache) {
    const hit = workspaceCache.get(trimmed);
    if (hit && hit.expiresAt > now) return hit.value;
  }

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const gitOpts = { cwd: trimmed, env, windowsHide: true, timeout: 1_500, maxBuffer: 512 * 1024 };

  const [filesRaw, branchesRaw, packageManager] = await Promise.all([
    execFileAsync("git", ["ls-files"], gitOpts)
      .then(({ stdout }) => stdout.split(/\r?\n/u).filter(Boolean))
      .catch(() => fallbackShallowFiles(trimmed)),
    execFileAsync("git", ["for-each-ref", "--count=32", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"], gitOpts)
      .then(({ stdout }) =>
        stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((b) => b.length > 0 && b.length <= 96 && !SENSITIVE_NAME_RE.test(b))
          .slice(0, MAX_BRANCHES),
      )
      .catch(() => [] as string[]),
    detectPackageManager(trimmed),
  ]);

  const value: VoiceWorkspaceContext = {
    files: rankCandidateFiles(filesRaw, MAX_FILES),
    branches: branchesRaw,
    packageManager,
  };
  workspaceCache.set(trimmed, { expiresAt: now + CACHE_TTL_MS, value });
  if (workspaceCache.size > 32) {
    const oldestKey = workspaceCache.keys().next().value;
    if (oldestKey !== undefined) workspaceCache.delete(oldestKey);
  }
  return value;
}

export async function aggregateVoiceWorkspaceContexts(cwds: string[]): Promise<VoiceWorkspaceContext> {
  const unique = [...new Set(cwds.map((c) => c.trim()).filter(Boolean))].slice(0, 3);
  if (unique.length === 0) return { files: [], branches: [], packageManager: null };
  const contexts = await Promise.all(unique.map((c) => readVoiceWorkspaceContext(c)));
  const files = [...new Set(contexts.flatMap((c) => c.files))].slice(0, MAX_FILES);
  const branches = [...new Set(contexts.flatMap((c) => c.branches))].slice(0, MAX_BRANCHES);
  const packageManager = contexts.find((c) => c.packageManager !== null)?.packageManager ?? null;
  return { files, branches, packageManager };
}
