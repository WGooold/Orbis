import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { BotConnectorId, BotConnectorSecretPatch } from "@orbis/protocol";
import type { StoredConnectorSecrets } from "./types.js";

const SECRETS_FILENAME = "connector-secrets.json";

const SECRET_KEYS = [
  "appSecret",
  "botSecret",
  "clientSecret",
  "password",
  "oauthAccessToken",
  "appToken",
  "botToken",
  "signingSecret",
] as const satisfies readonly (keyof StoredConnectorSecrets)[];

type SecretKey = (typeof SECRET_KEYS)[number];

interface PersistedSecretsDocument {
  version: 1;
  connectors: Record<string, StoredConnectorSecrets>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeStoredSecrets(raw: unknown): StoredConnectorSecrets {
  if (!isPlainObject(raw)) return {};
  const out: StoredConnectorSecrets = {};
  for (const key of SECRET_KEYS) {
    const val = raw[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

export function listConfiguredSecretKeys(secrets: StoredConnectorSecrets | undefined): SecretKey[] {
  if (!secrets) return [];
  const keys: SecretKey[] = [];
  for (const key of SECRET_KEYS) {
    const val = secrets[key];
    if (typeof val === "string" && val.length > 0) {
      keys.push(key);
    }
  }
  return keys;
}

export function mergeConnectorSecretPatch(
  existing: StoredConnectorSecrets | undefined,
  patch: BotConnectorSecretPatch | undefined,
): StoredConnectorSecrets {
  const next: StoredConnectorSecrets = { ...(existing ?? {}) };
  if (!patch) return next;
  for (const key of SECRET_KEYS) {
    const val = patch[key];
    if (val === undefined) continue;
    if (val === null || val.trim().length === 0) {
      delete next[key];
    } else {
      next[key] = val.trim();
    }
  }
  return next;
}

export function generateWebhookSigningSecret(): string {
  return `whsec_${randomBytes(24).toString("base64url")}`;
}

export function collectRedactableSecrets(allSecrets: Iterable<StoredConnectorSecrets>): string[] {
  const out = new Set<string>();
  for (const entry of allSecrets) {
    for (const key of SECRET_KEYS) {
      const val = entry[key];
      if (typeof val === "string" && val.length >= 6) {
        out.add(val);
      }
    }
  }
  return [...out];
}

export function redactConnectorSecrets(text: string, secretValues: readonly string[]): string {
  if (!text || secretValues.length === 0) return text;
  let result = text;
  for (const secret of secretValues) {
    if (secret.length >= 6 && result.includes(secret)) {
      result = result.split(secret).join("[REDACTED_CONNECTOR_SECRET]");
    }
  }
  return result;
}

/**
 * Per-bot isolated file vault (`0o600` file inside `0o700` bot home directory).
 * Kept strictly separate from `orbis-bot.json`, `MEMORY.md`, and wire snapshots.
 */
export class BotConnectorSecretVault {
  readonly #filePath: string;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(botHomeDir: string) {
    this.#filePath = join(botHomeDir, SECRETS_FILENAME);
  }

  get filePath(): string {
    return this.#filePath;
  }

  async readAll(): Promise<Record<string, StoredConnectorSecrets>> {
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed) || !isPlainObject(parsed.connectors)) {
        return {};
      }
      const out: Record<string, StoredConnectorSecrets> = {};
      for (const [id, entry] of Object.entries(parsed.connectors)) {
        const cleaned = sanitizeStoredSecrets(entry);
        if (Object.keys(cleaned).length > 0) {
          out[id] = cleaned;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  async get(connectorId: BotConnectorId): Promise<StoredConnectorSecrets> {
    const all = await this.readAll();
    return all[connectorId] ?? {};
  }

  async applyPatch(
    connectorId: BotConnectorId,
    patch: BotConnectorSecretPatch | undefined,
  ): Promise<StoredConnectorSecrets> {
    return this.#enqueue(async () => {
      const all = await this.readAll();
      const merged = mergeConnectorSecretPatch(all[connectorId], patch);
      if (Object.keys(merged).length > 0) {
        all[connectorId] = merged;
      } else {
        delete all[connectorId];
      }
      await this.#writeAtomic({ version: 1, connectors: all });
      return merged;
    });
  }

  async remove(connectorId: BotConnectorId): Promise<void> {
    await this.#enqueue(async () => {
      const all = await this.readAll();
      if (!(connectorId in all)) return;
      delete all[connectorId];
      await this.#writeAtomic({ version: 1, connectors: all });
    });
  }

  async #writeAtomic(doc: PersistedSecretsDocument): Promise<void> {
    const dir = dirname(this.#filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.#filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => undefined);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, this.#filePath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (
          process.platform === "win32" &&
          (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
          attempt < 5
        ) {
          await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
          continue;
        }
        await rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    await chmod(this.#filePath, 0o600).catch(() => undefined);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writeChain.then(fn, fn);
    this.#writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
