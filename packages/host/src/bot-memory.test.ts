import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotManager } from "./bot-manager.js";
import {
  addBotMemoryFact,
  BotMemoryHistoryStore,
  capBotMemoryIndex,
  computeUndoMemory,
  extractTopicTriggerDescription,
  formatMemoryLineRefs,
  memorySnapshot,
  readTopicSummaries,
  renderTopicIndexSection,
  searchBotMemory,
} from "./bot-memory.js";
import {
  applyTidyUpOps,
  checkTidyUpOps,
  parseTidyUpOps,
  statusMigrationPlan,
  tidyUpOpsPrompt,
} from "./bot-memory-tidy-up.js";
import { BotModelResolver } from "./bot-model-resolver.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("bot-memory experience-focused Orca alignment", () => {
  it("inserts newest-first with dedup, preserves top 200 lines, and renders accurate topic index", () => {
    const renderedTopics = renderTopicIndexSection([
      { topic: "ios", fileName: "ios.md", lineCount: 12, sha256: "abc123", preview: "iOS 规范" },
    ]).join("\n");
    expect(renderedTopics).toContain("memory/ios.md");
    expect(renderedTopics).not.toContain("./bin/orbis-bot memory search");

    const base = "# 记忆\n- 2026-12-01 旧条目\n";
    const added1 = addBotMemoryFact(base, "统一使用 pnpm", "2026-12-13", { kind: "rule" });
    expect(added1.added).toBe(true);
    expect(added1.text.indexOf("Rule: 统一使用 pnpm")).toBeLessThan(added1.text.indexOf("旧条目"));

    const addedDup = addBotMemoryFact(added1.text, "Rule: 统一使用 pnpm", "2026-12-13");
    expect(addedDup.added).toBe(false);

    const many = Array.from({ length: 205 }, (_, i) => `- 2026-12-01 条目 ${i + 1}`).join("\n");
    const capped = capBotMemoryIndex(many);
    expect(capped).toContain("条目 1");
    expect(capped).toContain("条目 200");
    expect(capped).not.toContain("条目 201");
    expect(capped).toContain("另有 5 行较早记录未自动载入");
  });

  it("runs Phase 1 zero-LLM status migration and Phase 2 tool-free JSON ops Tidy-up with [keep] protection and Undo", async () => {
    const root = await makeTempDir("orbis-mem-tidy-");
    const homeDir = join(root, "home");
    const history = new BotMemoryHistoryStore(join(homeDir, "memory", "history.json"));

    const memory = [
      "- 严禁在主分支直接修改",
      "- 2026-12-01 Rule: 硬性要求必须先建独立 worktree",
      "- 2026-12-01 Prefers: 回答简洁克制",
      "- 2026-12-01 Decided: Android 真机优先发布 Release 包",
      "- 2026-12-02 PR #412 round 2 CI green head a1b2c3d4",
      "- 2026-12-03 Lesson: 排查日志先看最后 50 行",
      "- 2026-12-04 Lesson: 看日志先检查尾部 50 行",
      "- 2026-12-05 某次临时测试时端口 8081 被占用的偶发 case",
      "- 2026-12-06 iOS 模拟器需要提前检查内存池和 UDID 列表",
      "- 2026-12-07 另一条陈旧实验标记 gamma-old",
      "",
    ].join("\n");

    const migration = statusMigrationPlan(memory, "2026-12-13");
    expect(migration?.removedLines).toEqual(["- 2026-12-02 PR #412 round 2 CI green head a1b2c3d4"]);

    const afterMig = memory
      .split("\n")
      .filter((l) => !l.includes("PR #412"))
      .join("\n");
    const snap = memorySnapshot(afterMig);
    const prompt = tidyUpOpsPrompt({
      memory: afterMig,
      files: [],
      chats: [],
      soul: "回答简洁克制",
      skills: [{ directory: "orbis-release", name: "Orbis Release", description: "发版与签名流程" }],
    });
    expect(prompt.userPrompt).toContain("[keep]");
    expect(prompt.userPrompt).toContain("尽量精简、尽量不留零散 case");
    expect(prompt.userPrompt).toContain("SOUL.md（只读参考");
    expect(prompt.userPrompt).toContain("已安装技能（只读参考数据");
    expect(prompt.userPrompt).toContain("orbis-release");

    const refOf = (needle: string) => snap.find((l) => l.raw.includes(needle))!.ref;
    const opsReply = JSON.stringify([
      // Protected [keep] lines are skipped individually without aborting valid ops
      { op: "retire", line: refOf("严禁在主分支直接修改"), reason: "stale" },
      { op: "retire", line: refOf("硬性要求必须先建独立 worktree"), reason: "stale" },
      { op: "retire", line: refOf("Android 真机优先"), reason: "done" },
      // Valid ops: merge duplicate lessons, retire one-off case (2/9 <= 25%), demote project detail
      { op: "merge", lines: [refOf("排查日志先看最后 50 行"), refOf("看日志先检查尾部 50 行")], keep: refOf("排查日志先看最后 50 行") },
      { op: "retire", line: refOf("偶发 case"), reason: "not-a-lesson" },
      { op: "demote", lines: [refOf("iOS 模拟器")], topic: "ios" },
    ]);
    expect(parseTidyUpOps(opsReply)).toHaveLength(6);
    expect(checkTidyUpOps(afterMig, JSON.parse(opsReply)).skipped).toHaveLength(3);

    const applied = await applyTidyUpOps({
      homeDir,
      history,
      originalMemory: memory,
      memoryAfterMigration: afterMig,
      reply: opsReply,
      migration,
      today: "2026-12-13",
    });
    expect(applied).toEqual({
      ok: true,
      migrated: 1,
      merged: 1,
      retired: 1,
      demoted: 1,
      skipped: expect.any(Array),
    });

    const finalMem = await readFile(join(homeDir, "MEMORY.md"), "utf8");
    expect(finalMem).toContain("严禁在主分支直接修改");
    expect(finalMem).toContain("硬性要求必须先建独立 worktree");
    expect(finalMem).toContain("回答简洁克制");
    expect(finalMem).toContain("Android 真机优先发布 Release 包");
    expect(finalMem).toContain("排查日志先看最后 50 行");
    expect(finalMem).not.toContain("PR #412");
    expect(finalMem).not.toContain("看日志先检查尾部 50 行");
    expect(finalMem).not.toContain("偶发 case");
    expect(finalMem).not.toContain("iOS 模拟器");

    expect(await readFile(join(homeDir, "memory", "journal", "2026-12.md"), "utf8")).toContain("PR #412");
    expect(await readFile(join(homeDir, "memory", "ios.md"), "utf8")).toContain("iOS 模拟器");
    const archiveText = await readFile(join(homeDir, "memory", "archive.md"), "utf8");
    expect(archiveText).toContain("merged");
    expect(archiveText).toContain("retired (not-a-lesson)");

    // Single-row Undo restores everything moved by Tidy-up
    const rows = await history.list();
    const undo = computeUndoMemory(finalMem, rows, rows[0]!.id);
    expect(undo.nextMemory).toContain("PR #412");
    expect(undo.nextMemory).toContain("偶发 case");
    expect(undo.nextMemory).toContain("iOS 模拟器");

    // Multi-word search falls back to distinctive keyword matching across topics & journal
    const found = await searchBotMemory(homeDir, "PR 412 不存在词");
    expect(found.hits.some((h) => h.file.includes("journal/2026-12.md"))).toBe(true);

    // ADR-0116: CJK bigram fallback recall when query has no spaces
    const cjkFound = await searchBotMemory(homeDir, "模拟器内存池列表");
    expect(cjkFound.hits.some((h) => h.file.includes("memory/ios.md"))).toBe(true);

    // ADR-0116: Topic trigger description extraction (frontmatter + inline header + fallback)
    await writeFile(
      join(homeDir, "memory", "release.md"),
      "---\ndescription: 当执行 Windows/macOS Host 签名打包或发版核验时读取\n---\n# Release Notes\n- step 1\n",
      "utf8",
    );
    expect(extractTopicTriggerDescription("# Title\n适用场景：排查安卓打包问题\n- detail").trigger).toBe("排查安卓打包问题");
    const summaries = await readTopicSummaries(homeDir);
    const rel = summaries.find((t) => t.topic === "release");
    expect(rel?.preview).toBe("当执行 Windows/macOS Host 签名打包或发版核验时读取");
    expect(rel?.trigger).toBe("当执行 Windows/macOS Host 签名打包或发版核验时读取");
  });

  it("wires BotManager memory tools (ref-safe forget, atomic replaceRef, undo, and tool-free tidyMemoryNow)", async () => {
    const root = await makeTempDir("orbis-mem-mgr-");
    const faux = fauxProvider({
      provider: "faux-orbis",
      models: [{ id: "pi-foreman-v2", name: "Pi Foreman v2" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const resolver = new BotModelResolver({
      modelsFactory: () => models,
      preferredModelId: "faux-orbis/pi-foreman-v2",
    });
    const manager = new BotManager(root, { modelResolver: resolver });
    try {
      await manager.configure({
        memory: [
          "- 2026-12-01 Fact: 测试环境使用端口 3001",
          "- 2026-12-02 Fact: 测试账号统一前缀 qa_",
          "- 2026-12-03 PR #88 round 1 pending head deadbeef",
          "- 2026-12-04 偶发一次性排查 case",
          "",
        ].join("\n"),
      });

      const initialRefs = formatMemoryLineRefs((await manager.read()).memory);
      const portRef = initialRefs.split("\n").find((l) => l.includes("3001"))!.split(":")[0]!;

      // Ambiguous substring forget is refused; atomic replaceRef updates port and archives old line
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("memory_forget", { entry: "测试" }),
          fauxToolCall("memory_update", {
            target: "memory",
            replaceRef: portRef,
            kind: "fact",
            entry: "测试环境改用端口 3002",
          }),
        ]),
        fauxAssistantMessage([fauxText("已完成记忆更新。")]),
      ]);
      await manager.open({ prompt: "把测试端口改成 3002" });
      await vi.waitFor(async () => {
        expect((await manager.read()).memory).toContain("Fact: 测试环境改用端口 3002");
      }, { timeout: 5_000 });
      const memAfterReplace = (await manager.read()).memory;
      expect(memAfterReplace).toContain("测试账号统一前缀 qa_");
      expect(memAfterReplace).toContain("Fact: 测试环境改用端口 3002");
      expect(memAfterReplace).not.toContain("3001");
      expect(await readFile(join(manager.homeDir, "memory", "archive.md"), "utf8")).toContain("replaced");

      // Tool-free two-phase tidyMemoryNow()
      const postMigSnap = memorySnapshot(
        memAfterReplace.split("\n").filter((l) => !l.includes("PR #88")).join("\n"),
      );
      const caseRef = postMigSnap.find((l) => l.raw.includes("偶发一次性排查"))!.ref;
      faux.setResponses([
        fauxAssistantMessage([
          fauxText(JSON.stringify([{ op: "retire", line: caseRef, reason: "not-a-lesson" }])),
        ]),
      ]);
      const tidyRes = await manager.tidyMemoryNow();
      expect(tidyRes.ok).toBe(true);
      if (tidyRes.ok) {
        expect(tidyRes.migrated).toBe(1);
        expect(tidyRes.retired).toBe(1);
      }
      const memAfterTidy = (await manager.read()).memory;
      expect(memAfterTidy).not.toContain("PR #88");
      expect(memAfterTidy).not.toContain("偶发一次性排查");

      // Undo via manager.undoMemoryChange()
      const historyRows = await manager.readMemoryHistory();
      const tidyHistoryRow = historyRows.find((r) => r.by === "tidy-up")!;
      const undo = await manager.undoMemoryChange(tidyHistoryRow.id);
      expect(undo.ok).toBe(true);
      expect((await manager.read()).memory).toContain("偶发一次性排查");
    } finally {
      manager.dispose();
    }
  });

  it("supports memoryTopics CRUD, fuzzy owner tombstone clearing, and oversized truncation guard", async () => {
    const stateDir = await makeTempDir("orbis-bot-mem-edit-");
    const faux = fauxProvider({
      provider: "faux-edit-model",
      models: [{ id: "faux-edit-1", name: "Faux Edit 1" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const resolver = new BotModelResolver({
      modelsFactory: () => models,
      preferredModelId: "faux-edit-model/faux-edit-1",
    });
    const manager = new BotManager(stateDir, { modelResolver: resolver });

    try {
      await manager.ensureHome();

      // 1. memoryTopics create, read, edit, and delete
      let snap = await manager.read();
      expect(snap.memoryTopics).toEqual([]);

      const createTopicRes = await manager.configure(
        {
          expectedRevision: snap.revision,
          memoryTopics: [{ topic: "orbis", content: "- 2026-12-13 Rule: keep edits minimal\n" }],
        },
        { actor: "owner" },
      );
      expect(createTopicRes.status).toBe("applied");
      expect(createTopicRes.snapshot.memoryTopics).toEqual([
        { topic: "orbis", content: "- 2026-12-13 Rule: keep edits minimal\n" },
      ]);

      const deleteTopicRes = await manager.configure(
        {
          expectedRevision: createTopicRes.snapshot.revision,
          memoryTopics: [{ topic: "orbis", content: null }],
        },
        { actor: "owner" },
      );
      expect(deleteTopicRes.status).toBe("applied");
      expect(deleteTopicRes.snapshot.memoryTopics).toEqual([]);

      // 2. Owner re-adding a forgotten fact with slight wording change clears the 14-day tombstone
      snap = deleteTopicRes.snapshot;
      const seedRes = await manager.configure(
        {
          expectedRevision: snap.revision,
          memory: "# 记忆\n- 2026-12-13 Rule: 所有任务先在独立 worktree 开发验证\n",
        },
        { actor: "owner" },
      );
      const removeRes = await manager.configure(
        {
          expectedRevision: seedRes.snapshot.revision,
          memory: "# 记忆\n",
        },
        { actor: "owner" },
      );
      // Owner manually re-adds with slight wording tweak (similarity >= 0.8)
      const readdRes = await manager.configure(
        {
          expectedRevision: removeRes.snapshot.revision,
          memory: "# 记忆\n- 2026-12-13 Rule: 所有任务都先在独立 worktree 开发验证\n",
        },
        { actor: "owner" },
      );
      expect(readdRes.status).toBe("applied");
      // Next bot turn must NOT strip the owner's edited line via applyReaddGuard
      faux.setResponses([fauxAssistantMessage([fauxText("好的，收到。")])]);
      await manager.open({ prompt: "确认下记忆" });
      expect((await manager.read()).memory).toContain("所有任务都先在独立 worktree 开发验证");

      // 3. Oversized SOUL.md / MEMORY.md truncation guard: submitting truncated snapshot copy does not overwrite disk
      const bigSoul = `${"A".repeat(33_000)}TAIL_MARKER`;
      await writeFile(join(manager.homeDir, "SOUL.md"), bigSoul, "utf8");
      const snapBig = await manager.read();
      expect(snapBig.soul.length).toBe(32_768);
      const noopRes = await manager.configure(
        { expectedRevision: snapBig.revision, soul: snapBig.soul },
        { actor: "owner" },
      );
      expect(noopRes.status).toBe("unchanged");
      expect(await readFile(join(manager.homeDir, "SOUL.md"), "utf8")).toBe(bigSoul);
    } finally {
      manager.dispose();
    }
  });
});
