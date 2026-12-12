import { appendFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { uuidv7 } from "@earendil-works/pi-ai";
import { type BotCompaction, rebaseCompaction } from "./bot-compaction.js";

// Pi 1.x no longer exports JsonlSessionRepo. Keep the linear v4 message log used by
// Orbis Bot, including its cwd-based directory, without loading the Pi CLI or its state.
function directory(root: string, cwd: string): string {
  return join(root, `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

export class BotSessionStore {
  private seq = 0;
  private parentId: string | null = null;
  private needsNewline = false;
  private validPrefix: string | undefined;

  private constructor(
    readonly id: string,
    private readonly file: string,
  ) {}

  static async create(root: string, cwd: string): Promise<BotSessionStore> {
    const dir = directory(root, cwd);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const id = uuidv7();
    const createdAt = Date.now();
    const file = join(dir, `${new Date(createdAt).toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
    const header = { kind: "header", version: 4, id, createdAt, cwd: resolve(cwd), metadata: { role: "orbis-bot-foreman" } };
    await writeFile(file, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
    return new BotSessionStore(id, file);
  }

  static async latest(root: string, cwd: string) {
    const dir = directory(root, cwd);
    const files = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const candidates = await Promise.all(files.filter((f) => f.isFile() && f.name.endsWith(".jsonl")).map(async (f) => {
      const file = join(dir, f.name);
      return { file, modifiedAt: (await stat(file)).mtimeMs };
    }));
    for (const { file } of candidates.sort((a, b) => b.modifiedAt - a.modifiedAt || b.file.localeCompare(a.file))) {
      const text = await readFile(file, "utf8");
      const lines = text.split("\n");
      if (lines.at(-1) === "") lines.pop();
      let header;
      try { header = JSON.parse(lines[0] ?? ""); } catch { continue; }
      if (header?.kind !== "header" || header.version !== 4 || typeof header.id !== "string" || header.cwd !== resolve(cwd)) continue;
      const session = new BotSessionStore(header.id, file);
      session.needsNewline = !text.endsWith("\n");
      const messages: AgentMessage[] = [];
      let archived = 0;
      let compaction: BotCompaction | undefined;
      for (let i = 1; i < lines.length; i++) {
        let entry;
        try {
          entry = JSON.parse(lines[i]!);
        } catch (error) {
          // Like Pi v4, tolerate a torn last write, never a gap in the middle. Reading
          // history stays read-only; publish the recovered prefix on the next append.
          if (i !== lines.length - 1 || !(error instanceof SyntaxError)) throw error;
          session.validPrefix = lines.slice(0, i).join("\n") + "\n";
          break;
        }
        if (entry?.kind !== "entry" || typeof entry.id !== "string" ||
            entry.seq !== session.seq + 1 || entry.parentId !== session.parentId) {
          throw new Error(`Invalid Bot session entry in ${file}`);
        }
        session.seq = entry.seq;
        session.parentId = entry.id;
        if (entry.type === "message" && entry.message?.role) {
          if (entry.message.role !== "system") messages.push(entry.message);
        } else if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim() &&
            Number.isSafeInteger(entry.firstKept) && entry.firstKept > 0 && Number.isSafeInteger(entry.through) &&
            entry.firstKept <= entry.through && entry.through <= messages.length - archived &&
            messages[archived + entry.firstKept]?.role !== "toolResult") {
          // Each checkpoint is relative to the previous live suffix, not to seq (which counts markers too).
          archived += entry.firstKept;
          compaction = rebaseCompaction(entry);
        } else {
          throw new Error(`Invalid Bot session entry in ${file}`);
        }
      }
      return { session, archived: messages.slice(0, archived), messages: messages.slice(archived), compaction };
    }
    return undefined;
  }

  async append(messages: readonly AgentMessage[], compaction?: BotCompaction): Promise<void> {
    let parentId = this.parentId;
    let seq = this.seq;
    const lines: string[] = [];
    const appendEntry = (entry: { type: "message"; message: AgentMessage } | ({ type: "compaction" } & BotCompaction)) => {
      const id = uuidv7();
      lines.push(JSON.stringify({ kind: "entry", lane: "main", ...entry, id, parentId, seq: ++seq, timestamp: Date.now() }));
      parentId = id;
    };
    for (const message of messages) {
      // System prompts and tool declarations are regenerated by the Host, not replayed from disk.
      if (message.role !== "system") appendEntry({ type: "message", message });
    }
    // Write the marker last so a torn append can only lose the projection, not its source messages.
    if (compaction?.firstKept) appendEntry({ type: "compaction", ...compaction });
    if (!lines.length) return;
    const data = lines.join("\n") + "\n";
    if (this.validPrefix !== undefined) {
      const temp = `${this.file}.${uuidv7()}.tmp`;
      await writeFile(temp, this.validPrefix + data, { flag: "wx", mode: 0o600 });
      await rename(temp, this.file);
      this.validPrefix = undefined;
    } else {
      await appendFile(this.file, (this.needsNewline ? "\n" : "") + data, { mode: 0o600 });
    }
    this.needsNewline = false;
    this.parentId = parentId;
    this.seq = seq;
  }
}
