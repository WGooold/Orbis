import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BLENDER_STUDIO_STARTER_PACK,
  ensureBlenderStartupHookInstalled,
} from "./blender-stdio-pack.js";
import {
  DAVINCI_STUDIO_STARTER_PACK,
  PREMIERE_STUDIO_STARTER_PACK,
  VIDEO_CUT_STARTER_PACK,
  type StarterPackFileMap,
} from "./nle-declarative-packs.js";

export const OFFICIAL_STARTER_STAGE_PLUGIN_PACKS: readonly StarterPackFileMap[] = [
  VIDEO_CUT_STARTER_PACK,
  DAVINCI_STUDIO_STARTER_PACK,
  PREMIERE_STUDIO_STARTER_PACK,
  BLENDER_STUDIO_STARTER_PACK,
];

const STARTER_META_FILENAME = ".orbis-starter.json";
const STARTER_PACK_GENERATION = 1;

interface StarterMetaRecord {
  generation: number;
  hashes: Record<string, string>;
}

interface TrustLedgerFile {
  trustedStdioPluginIds: string[];
  disabledPluginIds: string[];
  seededStarterTrustIds?: string[];
}

function sha256Text(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function atomicWriteText(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, targetPath);
}

function readTrustLedger(
  trustFile: string,
  log?: ((line: string) => void) | undefined,
): { ledger: TrustLedgerFile; corrupted: boolean } {
  if (!existsSync(trustFile)) {
    return {
      ledger: {
        trustedStdioPluginIds: [],
        disabledPluginIds: [],
        seededStarterTrustIds: [],
      },
      corrupted: false,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("trust ledger root must be a JSON object");
    }
    return {
      ledger: {
        trustedStdioPluginIds: Array.isArray(raw.trustedStdioPluginIds)
          ? raw.trustedStdioPluginIds.filter((x): x is string => typeof x === "string")
          : [],
        disabledPluginIds: Array.isArray(raw.disabledPluginIds)
          ? raw.disabledPluginIds.filter((x): x is string => typeof x === "string")
          : [],
        seededStarterTrustIds: Array.isArray(raw.seededStarterTrustIds)
          ? raw.seededStarterTrustIds.filter((x): x is string => typeof x === "string")
          : [],
      },
      corrupted: false,
    };
  } catch (err) {
    log?.(
      `StagePluginManager preserved unreadable trust ledger ${trustFile}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {
      ledger: {
        trustedStdioPluginIds: [],
        disabledPluginIds: [],
        seededStarterTrustIds: [],
      },
      corrupted: true,
    };
  }
}

/**
 * Seeds official starter Stage plugins (`video-cut`, `davinci-studio`, `premiere-studio`, `blender-studio`)
 * as standard standalone plugin directories inside `<stateDir>/stage-plugins/<id>/` so they run 100%
 * through the same open `declarative` and `stdio` plugin engines as third-party plugins.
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

  const trustFile = join(options.stateDir, "stage-plugins-trust.json");
  const { ledger, corrupted: trustLedgerCorrupted } = readTrustLedger(trustFile, options.log);
  const trustedSet = new Set(ledger.trustedStdioPluginIds);
  const disabledSet = new Set(ledger.disabledPluginIds);
  const seededTrustSet = new Set(ledger.seededStarterTrustIds ?? []);
  let ledgerDirty = false;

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
    let allFilesVerifiedOfficial = true;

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
      } else {
        allFilesVerifiedOfficial = false;
      }
    }

    if (wroteAny || !prevMeta || prevMeta.generation !== STARTER_PACK_GENERATION) {
      atomicWriteText(
        metaPath,
        `${JSON.stringify({ generation: STARTER_PACK_GENERATION, hashes: nextHashes }, null, 2)}\n`,
      );
    }

    if (
      !trustLedgerCorrupted &&
      allFilesVerifiedOfficial &&
      pack.trustedStdio &&
      !seededTrustSet.has(pack.id)
    ) {
      seededTrustSet.add(pack.id);
      if (!disabledSet.has(pack.id)) {
        trustedSet.add(pack.id);
      }
      ledgerDirty = true;
    }
  }

  if (ledgerDirty && !trustLedgerCorrupted) {
    atomicWriteText(
      trustFile,
      `${JSON.stringify(
        {
          trustedStdioPluginIds: [...trustedSet],
          disabledPluginIds: [...disabledSet],
          seededStarterTrustIds: [...seededTrustSet],
        },
        null,
        2,
      )}\n`,
    );
  }

  if (
    !trustLedgerCorrupted &&
    options.provisionBlenderHook !== false &&
    trustedSet.has("blender-studio") &&
    !disabledSet.has("blender-studio")
  ) {
    ensureBlenderStartupHookInstalled({
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
  }
}
