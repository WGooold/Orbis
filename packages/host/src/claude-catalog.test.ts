import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readFileExchange } from "./bot-session-exchange.js";
import { ClaudeArchiveStore, ClaudeSessionCatalog } from "./claude-catalog.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function temp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orbis-claude-catalog-"));
  roots.push(root);
  return root;
}
const rows = (...items: unknown[]) => items.map(item => JSON.stringify(item)).join("\n") + "\n";

describe("ClaudeSessionCatalog", () => {
  // BOT-SUGGEST-01: ignore metadata, thinking and tool results; never fall back
  // to an old success after a new request, a pending tool or a failed turn.
  it("reads only the last complete native Claude exchange for idle review", async () => {
    const config = await temp();
    const project = join(config, "projects", "-demo");
    await mkdir(project, { recursive: true });
    const path = join(project, "chat.jsonl");
    const catalog = new ClaudeSessionCatalog();
    const user = { type: "user", cwd: "/demo", message: { role: "user", content: "修复并测试" } };
    const done = { type: "assistant", cwd: "/demo", message: { role: "assistant", stop_reason: "end_turn",
      content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "测试通过" }] } };
    const read = async (...tail: unknown[]) => {
      await writeFile(path, rows(user, done, { type: "ai-title", aiTitle: "归档全部" }, ...tail));
      const [file] = await catalog.scan([config], "chat");
      return readFileExchange(file!.path, [config], file!.modifiedAt);
    };
    expect(await read()).toEqual({ request: "修复并测试", result: "测试通过" });
    expect(await read(user)).toBeUndefined();
    expect(await read(user, { ...done, message: { ...done.message, stop_reason: "tool_use" } })).toBeUndefined();
    expect(await read(user, { ...done, isSidechain: true })).toBeUndefined();
  });

  it("lists main Sessions newest first with directory, title and first prompt", async () => {
    const config = await temp();
    const project = join(config, "projects", "-repo");
    await mkdir(join(project, "older", "subagents"), { recursive: true });
    await writeFile(join(project, "older.jsonl"), rows(
      { type: "permission-mode", permissionMode: "default", sessionId: "older" },
      { type: "user", uuid: "u", isMeta: true, cwd: "/repo", timestamp: "2026-10-01T00:00:00.000Z", message: { content: "<local-command-caveat>" } },
      { type: "user", uuid: "u2", cwd: "/repo", timestamp: "2026-10-01T00:00:01.000Z", message: { content: "<command-name>/init</command-name><command-args></command-args>" } },
      { type: "ai-title", aiTitle: "Init the repo", sessionId: "older" },
    ));
    await writeFile(join(project, "older", "subagents", "agent-1.jsonl"), rows({ type: "user", cwd: "/repo", message: { content: "x" } }));
    await writeFile(join(project, "newer.jsonl"), rows(
      { type: "user", uuid: "u", cwd: "/repo/app", timestamp: "2026-10-02T00:00:00.000Z", message: { content: [{ type: "text", text: "  修复登录  " }] } },
      { type: "assistant", uuid: "a", cwd: "/repo/app", message: { content: [] } },
      { type: "custom-title", customTitle: "登录修复", sessionId: "newer" },
      { type: "ai-title", aiTitle: "Fix login", sessionId: "newer" },
    ));
    // Metadata alone is not a conversation.
    await writeFile(join(project, "empty.jsonl"), rows({ type: "permission-mode", permissionMode: "default", cwd: "/repo" }));
    await writeFile(join(project, "notes.txt"), "not a transcript");
    await utimes(join(project, "older.jsonl"), new Date(1_000_000), new Date(1_000_000));

    const sessions = await new ClaudeSessionCatalog().scan([config, join(config, "missing")]);
    expect(sessions).toEqual([
      expect.objectContaining({ sessionId: "newer", cwd: "/repo/app", name: "登录修复", firstMessage: "修复登录", createdAt: Date.parse("2026-10-02T00:00:00.000Z") }),
      expect.objectContaining({ sessionId: "older", cwd: "/repo", name: "Init the repo", firstMessage: "/init", modifiedAt: 1_000_000 }),
    ]);
    expect(sessions.every(session => Number.isInteger(session.modifiedAt))).toBe(true);
  });

  it("reads a large transcript's title from its tail and re-reads only changed files", async () => {
    const config = await temp();
    const project = join(config, "projects", "-big");
    await mkdir(project, { recursive: true });
    const path = join(project, "big.jsonl");
    const padding = { type: "assistant", uuid: "pad", cwd: "/big", message: { content: [{ type: "text", text: "x".repeat(70_000) }] } };
    await writeFile(path, rows({ type: "user", uuid: "u", cwd: "/big", message: { content: "start" } }, padding, { type: "ai-title", aiTitle: "Tail title" }));
    const catalog = new ClaudeSessionCatalog();
    expect(await catalog.find("big", [config])).toMatchObject({ name: "Tail title", firstMessage: "start" });
    await writeFile(path, rows({ type: "user", uuid: "u", cwd: "/big", message: { content: "start" } }, padding, { type: "custom-title", customTitle: "Renamed" }));
    expect(await catalog.find("big", [config])).toMatchObject({ name: "Renamed" });
  });
});

describe("ClaudeArchiveStore", () => {
  // BOT-ARCHIVE-01: a failed commit must not become a false success on catalog readback or retry.
  it("keeps the previous archive index after a failed write and serializes retries", async () => {
    const path = join(await temp(), "claude-archive.json");
    const store = new ClaudeArchiveStore(path);
    await store.set("a", true);
    const blocked = `${path}.${process.pid}.tmp`;
    await mkdir(blocked);
    await expect(store.set("b", true)).rejects.toThrow();
    expect([...await store.archived()]).toEqual(["a"]);
    await rm(blocked, { recursive: true });
    await Promise.all([store.set("b", true), store.set("a", false)]);
    expect([...await new ClaudeArchiveStore(path).archived()]).toEqual(["b"]);
  });

  it("does not overwrite an unreadable index using an earlier snapshot", async () => {
    const path = join(await temp(), "claude-archive.json");
    const store = new ClaudeArchiveStore(path);
    await store.set("a", true);
    await writeFile(path, "invalid");
    await expect(store.set("b", true)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("invalid");
  });

  it("persists archived Session ids without touching transcripts", async () => {
    const dir = await temp();
    const path = join(dir, "state", "claude-archive.json");
    const store = new ClaudeArchiveStore(path);
    expect([...await store.archived()]).toEqual([]);
    await store.set("b-session", true);
    await store.set("a-session", true);
    await store.set("b-session", false);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, sessionIds: ["a-session"] });
    expect([...await new ClaudeArchiveStore(path).archived()]).toEqual(["a-session"]);
  });
});
