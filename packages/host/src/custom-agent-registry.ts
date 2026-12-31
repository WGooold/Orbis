import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  CustomAgentHexColorSchema,
  EXT_AGENT_SLUG_REGEX,
  ExtAgentSlugSchema,
  makeExtAgentKind,
  type CustomAgentDescriptor,
  type ExtAgentKind,
} from "@orbis/protocol";

const PORCELAIN_PALETTES: readonly { readonly lightHex: string; readonly darkHex: string }[] = [
  { lightHex: "#2B5B84", darkHex: "#8CC4F7" },
  { lightHex: "#2E6B5E", darkHex: "#84D9C5" },
  { lightHex: "#6B4C8C", darkHex: "#C5A8F0" },
  { lightHex: "#8A4F2A", darkHex: "#F0B68C" },
  { lightHex: "#7A3B5E", darkHex: "#ECA3CA" },
  { lightHex: "#3F5E78", darkHex: "#9EC2E0" },
];

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost") return true;
  if (!normalized.startsWith("127.")) return false;
  const parts = normalized.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/u.test(p) && Number(p) <= 255);
}

export function validateAcpWebSocketUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ACP WebSocket URL: ${rawUrl}`);
  }
  if (parsed.protocol === "ws:") {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error("Remote ACP WebSocket endpoints must use wss:// (plaintext ws:// is restricted to loopback)");
    }
    return parsed.toString();
  }
  if (parsed.protocol === "wss:") return parsed.toString();
  throw new Error(`Unsupported ACP WebSocket protocol: ${parsed.protocol}`);
}

export const CustomAgentBrandOverrideSchema = z.strictObject({
  lightHex: CustomAgentHexColorSchema.optional(),
  darkHex: CustomAgentHexColorSchema.optional(),
  monogram: z.string().trim().min(1).max(3).optional(),
  variantBadge: z.enum(["terminal", "web", "desktop"]).nullable().optional(),
});

export const CustomAgentTransportConfigSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("acp-ws"),
    url: z.string().min(1).max(2048).transform(validateAcpWebSocketUrl),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    mode: z.literal("acp-stdio"),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(128).default([]),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.strictObject({
    mode: z.literal("loopback"),
    launchCommand: z.string().min(1).max(4096).optional(),
    launchArgs: z.array(z.string().max(4096)).max(128).default([]),
    listCommand: z.string().min(1).max(4096).optional(),
    listArgs: z.array(z.string().max(4096)).max(128).default([]),
    env: z.record(z.string(), z.string()).optional(),
    viewOnlyClose: z.boolean().optional(),
  }),
]);
export type CustomAgentTransportConfig = z.infer<typeof CustomAgentTransportConfigSchema>;

export const CustomAgentRegistrationSchema = z.strictObject({
  slug: ExtAgentSlugSchema,
  title: z.string().trim().min(1).max(128),
  shortTitle: z.string().trim().min(1).max(32).optional(),
  enabled: z.boolean().default(true),
  brand: CustomAgentBrandOverrideSchema.optional(),
  transport: CustomAgentTransportConfigSchema,
});
export type CustomAgentRegistration = z.infer<typeof CustomAgentRegistrationSchema>;

const CustomAgentRegistryFileSchema = z.strictObject({
  version: z.literal(1),
  agents: z.array(CustomAgentRegistrationSchema).max(64),
});

export function slugifyAgentName(name: string): string {
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 31).replace(/-+$/gu, "");
  if (cleaned && EXT_AGENT_SLUG_REGEX.test(cleaned)) return cleaned;
  return `agent-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

function allocateUniqueSlug(baseSlug: string, usedSlugs: Set<string>): string {
  let slug = baseSlug;
  let suffix = 2;
  while (usedSlugs.has(slug)) slug = `${baseSlug.slice(0, 28).replace(/-+$/gu, "")}-${suffix++}`;
  usedSlugs.add(slug);
  return slug;
}

function extractStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export function deriveMonogram(title: string, slug: string): string {
  const words = title.trim().split(/[\s_-]+/u).filter(Boolean);
  if (words.length >= 2) {
    const pair = `${[...words[0]!][0] ?? ""}${[...words[1]!][0] ?? ""}`.toUpperCase();
    if (pair.length >= 2) return pair.slice(0, 2);
  }
  const alnum = title.replace(/[^A-Za-z0-9]/gu, "").toUpperCase();
  if (alnum.length >= 2) return alnum.slice(0, 2);
  return slug.replace(/[^a-z0-9]/gu, "").slice(0, 2).toUpperCase() || "EX";
}

export function toCustomAgentDescriptor(entry: CustomAgentRegistration): CustomAgentDescriptor {
  const hashByte = createHash("sha256").update(entry.slug).digest()[0] ?? 0;
  const palette = PORCELAIN_PALETTES[hashByte % PORCELAIN_PALETTES.length]!;
  const defaultBadge = entry.transport.mode === "acp-ws" ? "web" : "terminal";
  const viewOnlyClose = entry.transport.mode === "acp-ws"
    ? true
    : entry.transport.mode === "loopback" ? (entry.transport.viewOnlyClose ?? false) : false;
  return {
    kind: makeExtAgentKind(entry.slug),
    slug: entry.slug,
    title: entry.title,
    shortTitle: entry.shortTitle ?? entry.title.slice(0, 32),
    lightHex: entry.brand?.lightHex ?? palette.lightHex,
    darkHex: entry.brand?.darkHex ?? palette.darkHex,
    monogram: entry.brand?.monogram ?? deriveMonogram(entry.title, entry.slug),
    variantBadge: entry.brand?.variantBadge !== undefined ? entry.brand.variantBadge : defaultBadge,
    transport: entry.transport.mode,
    viewOnlyClose,
  };
}

function sameTransportTarget(a: CustomAgentTransportConfig, b: CustomAgentTransportConfig): boolean {
  if (a.mode === "acp-ws" && b.mode === "acp-ws") return a.url === b.url;
  if (a.mode === "acp-stdio" && b.mode === "acp-stdio") {
    return a.command === b.command && JSON.stringify(a.args) === JSON.stringify(b.args);
  }
  return false;
}

export function parseStandardAcpAgentServers(rawConfig: unknown): CustomAgentRegistration[] {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    throw new Error("Expected JSON object containing agent_servers");
  }
  const servers = (rawConfig as Record<string, unknown>).agent_servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw new Error("Missing agent_servers object");
  const usedSlugs = new Set<string>();
  const results: CustomAgentRegistration[] = [];
  for (const [displayName, specRaw] of Object.entries(servers as Record<string, unknown>)) {
    if (!specRaw || typeof specRaw !== "object" || Array.isArray(specRaw)) continue;
    const spec = specRaw as Record<string, unknown>;
    const slug = allocateUniqueSlug(slugifyAgentName(displayName), usedSlugs);
    const title = displayName.trim() || slug;
    if (typeof spec.url === "string" && spec.url.trim()) {
      const headers = extractStringRecord(spec.headers);
      results.push(CustomAgentRegistrationSchema.parse({
        slug,
        title,
        transport: { mode: "acp-ws", url: spec.url.trim(), ...(headers ? { headers } : {}) },
      }));
    } else if (typeof spec.command === "string" && spec.command.trim()) {
      const args = Array.isArray(spec.args) ? spec.args.filter((item): item is string => typeof item === "string") : [];
      const env = extractStringRecord(spec.env);
      results.push(CustomAgentRegistrationSchema.parse({
        slug,
        title,
        transport: { mode: "acp-stdio", command: spec.command.trim(), args, ...(env ? { env } : {}) },
      }));
    }
  }
  return results;
}

const REGISTRY_LOCKS = new Map<string, Promise<void>>();

export class CustomAgentRegistry {
  readonly #filePath: string;

  constructor(stateDir: string) {
    this.#filePath = join(stateDir, "custom-agents.json");
  }

  async #withLock<T>(fn: () => Promise<T>): Promise<T> {
    const resolved = resolve(this.#filePath);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    const prev = REGISTRY_LOCKS.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const chain = prev.then(() => gate, () => gate);
    REGISTRY_LOCKS.set(key, chain);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (REGISTRY_LOCKS.get(key) === chain) REGISTRY_LOCKS.delete(key);
    }
  }

  async #readUnlocked(): Promise<CustomAgentRegistration[]> {
    let raw: string;
    try {
      raw = await readFile(this.#filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = CustomAgentRegistryFileSchema.parse(JSON.parse(raw));
    const seen = new Set<string>();
    return parsed.agents.filter((entry) => {
      if (seen.has(entry.slug)) return false;
      seen.add(entry.slug);
      return true;
    });
  }

  async #writeUnlocked(entries: readonly CustomAgentRegistration[]): Promise<CustomAgentRegistration[]> {
    const validated = entries.map((item) => CustomAgentRegistrationSchema.parse(item));
    const slugs = new Set<string>();
    for (const entry of validated) {
      if (slugs.has(entry.slug)) throw new Error(`Duplicate custom agent slug: ${entry.slug}`);
      slugs.add(entry.slug);
    }
    const parsedFile = CustomAgentRegistryFileSchema.parse({ version: 1, agents: validated });
    await mkdir(dirname(this.#filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(parsedFile, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      const maxAttempts = process.platform === "win32" ? 6 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          await rename(tmpPath, this.#filePath);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (process.platform !== "win32" || attempt + 1 >= maxAttempts || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
            throw err;
          }
          await delay(15 * (attempt + 1));
        }
      }
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
    return parsedFile.agents;
  }

  async list(): Promise<CustomAgentRegistration[]> { return this.#withLock(() => this.#readUnlocked()); }

  async saveAll(entries: readonly CustomAgentRegistration[]): Promise<CustomAgentRegistration[]> {
    return this.#withLock(() => this.#writeUnlocked(entries));
  }

  async mutate(mutator: (existing: CustomAgentRegistration[]) => CustomAgentRegistration[] | Promise<CustomAgentRegistration[]>): Promise<CustomAgentRegistration[]> {
    return this.#withLock(async () => this.#writeUnlocked(await mutator(await this.#readUnlocked())));
  }

  async create(entry: CustomAgentRegistration): Promise<CustomAgentRegistration[]> {
    const parsed = CustomAgentRegistrationSchema.parse(entry);
    return this.mutate((existing) => {
      if (existing.some((item) => item.slug === parsed.slug)) {
        throw new Error(`扩展标识 ext.${parsed.slug} 已存在，请修改 Slug 或直接编辑现有项`);
      }
      return [...existing, parsed];
    });
  }

  async upsert(entry: CustomAgentRegistration, options: { allowOverwrite?: boolean } = {}): Promise<CustomAgentRegistration[]> {
    if (options.allowOverwrite === false) return this.create(entry);
    const parsed = CustomAgentRegistrationSchema.parse(entry);
    return this.mutate((existing) => {
      const index = existing.findIndex((item) => item.slug === parsed.slug);
      const next = [...existing];
      if (index >= 0) next[index] = parsed;
      else next.push(parsed);
      return next;
    });
  }

  async importRegistrations(imported: readonly CustomAgentRegistration[]): Promise<{ entries: CustomAgentRegistration[]; added: CustomAgentRegistration[] }> {
    const added: CustomAgentRegistration[] = [];
    const entries = await this.mutate((existing) => {
      const next = [...existing];
      const usedSlugs = new Set(next.map((item) => item.slug));
      for (const raw of imported) {
        const candidate = CustomAgentRegistrationSchema.parse(raw);
        const sameSlug = next.find((item) => item.slug === candidate.slug);
        if (sameSlug && sameTransportTarget(sameSlug.transport, candidate.transport)) continue;
        const slug = allocateUniqueSlug(candidate.slug, usedSlugs);
        const finalized = slug === candidate.slug ? candidate : { ...candidate, slug };
        next.push(finalized);
        added.push(finalized);
      }
      return next;
    });
    return { entries, added };
  }

  async remove(slugOrKind: string | ExtAgentKind): Promise<CustomAgentRegistration[]> {
    const slug = slugOrKind.startsWith("ext.") ? slugOrKind.slice(4) : slugOrKind;
    return this.mutate((existing) => existing.filter((item) => item.slug !== slug));
  }
}
