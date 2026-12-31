import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  BLENDER_STUDIO_STARTER_PACK,
  ensureBlenderStartupHookInstalled,
} from "./blender-stdio-pack.js";
import {
  DAVINCI_STUDIO_STARTER_PACK,
  FINALCUT_PRO_STARTER_PACK,
  JIANYING_CUT_STARTER_PACK,
  PREMIERE_STUDIO_STARTER_PACK,
  RETIRED_STARTER_STAGE_PLUGIN_IDS,
  type StarterPackFileMap,
} from "./nle-declarative-packs.js";

export const OFFICIAL_STARTER_STAGE_PLUGIN_PACKS: readonly StarterPackFileMap[] = [
  JIANYING_CUT_STARTER_PACK,
  FINALCUT_PRO_STARTER_PACK,
  DAVINCI_STUDIO_STARTER_PACK,
  PREMIERE_STUDIO_STARTER_PACK,
  BLENDER_STUDIO_STARTER_PACK,
];

const STARTER_META_FILENAME = ".orbis-starter.json";
const STARTER_PACK_GENERATION = 2;

interface StarterMetaRecord {
  generation: number;
  hashes: Record<string, string>;
}

const StagePluginTrustLedgerSchema = z
  .object({
    trustedStdioPluginIds: z.array(z.string()).optional(),
    disabledPluginIds: z.array(z.string()).optional(),
  })
  .passthrough();

export interface LoadedStagePluginTrustLedger {
  trustedStdioIds: Set<string>;
  disabledIds: Set<string>;
  corrupted: boolean;
}

function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

const OFFICIAL_TRUSTED_STDIO_HASHES: ReadonlyMap<
  string,
  Readonly<Record<string, string>>
> = new Map(
  OFFICIAL_STARTER_STAGE_PLUGIN_PACKS.filter((p) => p.trustedStdio).map((pack) => [
    pack.id,
    Object.fromEntries(
      Object.entries(pack.files).map(([relName, content]) => [relName, sha256Text(content)]),
    ),
  ]),
);

/**
 * Returns true iff `pluginId` is an official starter `stdio` pack and every file in `packDir`
 * matches the exact unmodified official starter SHA-256 hashes. If a user or community fork
 * modifies `plugin.json` or `worker.mjs`, automatic starter trust no longer applies and explicit
 * user approval in `stage-plugins-trust.json` (`trustedStdioPluginIds`) is required.
 */
export function isVerifiedOfficialStarterStdioPack(
  pluginId: string,
  packDir: string,
): boolean {
  const expected = OFFICIAL_TRUSTED_STDIO_HASHES.get(pluginId);
  if (!expected) return false;
  try {
    for (const [relName, expectedHash] of Object.entries(expected)) {
      const targetPath = join(packDir, relName);
      if (!existsSync(targetPath)) return false;
      const actualHash = sha256Text(readFileSync(targetPath, "utf8"));
      if (actualHash !== expectedHash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function readStagePluginTrustLedger(
  stateDir: string | undefined,
  log?: ((line: string) => void) | undefined,
): LoadedStagePluginTrustLedger {
  const trustedStdioIds = new Set<string>();
  const disabledIds = new Set<string>();
  if (!stateDir) return { trustedStdioIds, disabledIds, corrupted: false };
  const trustFile = join(stateDir, "stage-plugins-trust.json");
  if (!existsSync(trustFile)) {
    return { trustedStdioIds, disabledIds, corrupted: false };
  }
  try {
    const raw = JSON.parse(readFileSync(trustFile, "utf8"));
    const parsed = StagePluginTrustLedgerSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
    }
    for (const id of parsed.data.trustedStdioPluginIds ?? []) {
      trustedStdioIds.add(id);
    }
    for (const id of parsed.data.disabledPluginIds ?? []) {
      disabledIds.add(id);
    }
    return { trustedStdioIds, disabledIds, corrupted: false };
  } catch (err) {
    log?.(
      `StagePluginManager failed closed on invalid trust ledger ${trustFile}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { trustedStdioIds: new Set(), disabledIds: new Set(), corrupted: true };
  }
}

/**
 * Returns true iff `packDir` is a seeded starter pack directory whose tracked payload files ALL
 * exist and match their `.orbis-starter.json` SHA-256 hashes (ignoring benign OS metadata such as
 * `.DS_Store` or unrelated user notes placed alongside the manifest).
 */
export function isUnmodifiedStarterPackPayload(packDir: string): boolean {
  const metaPath = join(packDir, STARTER_META_FILENAME);
  if (!existsSync(metaPath)) return false;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as StarterMetaRecord;
    const hashes = meta?.hashes;
    if (!hashes || typeof hashes !== "object") return false;
    const trackedEntries = Object.entries(hashes);
    if (trackedEntries.length === 0) return false;
    for (const [rel, expectedHash] of trackedEntries) {
      if (typeof expectedHash !== "string") return false;
      const p = join(packDir, rel);
      if (!existsSync(p) || !statSync(p).isFile()) return false;
      if (sha256Text(readFileSync(p, "utf8")) !== expectedHash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

/**
 * Seeds official starter Stage plugins (`jianying-cut`, `finalcut-pro`, `davinci-studio`,
 * `premiere-studio`, `blender-studio`) as standard standalone plugin directories inside
 * `<stateDir>/stage-plugins/<id>/` so they run 100% through the same open `declarative`
 * and `stdio` plugin engines as third-party plugins.
 *
 * Non-clobbering guarantee: if a user edits `<stateDir>/stage-plugins/<id>/plugin.json`, its SHA-256
 * diverges from `.orbis-starter.json` and is never overwritten on subsequent startups.
 */
export function seedStarterStagePluginPacks(options: {
  stateDir: string;
  platform?: NodeJS.Platform | undefined;
  provisionBlenderHook?: boolean | undefined;
  log?: ((line: string) => void) | undefined;
}): void {
  const pluginsRoot = join(options.stateDir, "stage-plugins");
  mkdirSync(pluginsRoot, { recursive: true });

  const { trustedStdioIds, disabledIds, corrupted: trustLedgerCorrupted } =
    readStagePluginTrustLedger(options.stateDir, options.log);

  // Cleanly retire superseded starter packs (e.g. legacy combined `video-cut` split into
  // `jianying-cut` + `finalcut-pro`) ONLY if every tracked payload file matches untouched starter
  // hashes. Never recursively delete user files: unlink only verified starter files (plus solitary
  // `.DS_Store`), leaving any user-added files intact in the directory while retiring the old manifest.
  for (const retiredId of RETIRED_STARTER_STAGE_PLUGIN_IDS) {
    const retiredDir = join(pluginsRoot, retiredId);
    if (!isUnmodifiedStarterPackPayload(retiredDir)) continue;
    try {
      const retiredMetaPath = join(retiredDir, STARTER_META_FILENAME);
      const meta = JSON.parse(readFileSync(retiredMetaPath, "utf8")) as StarterMetaRecord;
      for (const rel of Object.keys(meta.hashes ?? {})) {
        unlinkSync(join(retiredDir, rel));
      }
      unlinkSync(retiredMetaPath);
      const remaining = readdirSync(retiredDir);
      if (remaining.length === 1 && remaining[0] === ".DS_Store") {
        try {
          unlinkSync(join(retiredDir, ".DS_Store"));
        } catch {
          // Ignore unreadable OS metadata file.
        }
      }
      try {
        rmdirSync(retiredDir);
      } catch {
        // Directory still holds user-added files (e.g. backup notes); leave them untouched.
      }
    } catch {
      // Never force-remove a directory on unexpected FS errors.
    }
  }

  for (const pack of OFFICIAL_STARTER_STAGE_PLUGIN_PACKS) {
    const packDir = join(pluginsRoot, pack.id);
    const metaPath = join(packDir, STARTER_META_FILENAME);
    let prevMeta: StarterMetaRecord | null = null;
    if (existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(readFileSync(metaPath, "utf8")) as StarterMetaRecord;
      } catch {
        prevMeta = null;
      }
    }

    // If a user already created a custom plugin folder with this ID (no `.orbis-starter.json`), respect theirs.
    if (existsSync(join(packDir, "plugin.json")) && !prevMeta) {
      continue;
    }

    mkdirSync(packDir, { recursive: true });
    const nextHashes: Record<string, string> = { ...(prevMeta?.hashes ?? {}) };
    let wroteAny = false;

    for (const [relName, content] of Object.entries(pack.files)) {
      const targetPath = join(packDir, relName);
      const targetHash = sha256Text(content);
      if (!existsSync(targetPath)) {
        atomicWriteText(targetPath, content);
        nextHashes[relName] = targetHash;
        wroteAny = true;
        continue;
      }
      const diskContent = readFileSync(targetPath, "utf8");
      const diskHash = sha256Text(diskContent);
      if (diskHash === targetHash) {
        if (nextHashes[relName] !== targetHash) {
          nextHashes[relName] = targetHash;
          wroteAny = true;
        }
        continue;
      }
      // Only upgrade an existing file if it still matches the untouched previous Orbis starter hash.
      if (prevMeta?.hashes?.[relName] && diskHash === prevMeta.hashes[relName]) {
        atomicWriteText(targetPath, content);
        nextHashes[relName] = targetHash;
        wroteAny = true;
      }
    }

    if (wroteAny || !prevMeta || prevMeta.generation !== STARTER_PACK_GENERATION) {
      atomicWriteText(
        metaPath,
        `${JSON.stringify({ generation: STARTER_PACK_GENERATION, hashes: nextHashes }, null, 2)}\n`,
      );
    }
  }

  const blenderPackDir = join(pluginsRoot, "blender-studio");
  const blenderTrusted =
    !trustLedgerCorrupted &&
    !disabledIds.has("blender-studio") &&
    (trustedStdioIds.has("blender-studio") ||
      isVerifiedOfficialStarterStdioPack("blender-studio", blenderPackDir));

  if (options.provisionBlenderHook !== false && blenderTrusted) {
    ensureBlenderStartupHookInstalled({
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
  }
}
