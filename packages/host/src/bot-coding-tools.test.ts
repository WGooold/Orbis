import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildIsolatedBotToolEnv, createBotCodingTools } from "./bot-coding-tools.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("createBotCodingTools (isolated built-in tools)", () => {
  it("exposes all 7 coding tools and executes read/write/edit/grep/find/ls/bash in bound projectDir", async () => {
    const botHome = await makeTempDir("orbis-bot-home-");
    const projectDir = await makeTempDir("orbis-bot-proj-");

    const tools = createBotCodingTools({
      botHomeDir: botHome,
      getProjectDirs: () => [projectDir],
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "read", "write"]);

    await byName.get("write")!.execute("c1", { path: "src/hello.txt", content: "alpha\nbeta\ndelta\n" });
    const readRes = await byName.get("read")!.execute("c2", { path: "src/hello.txt" });
    const readText = readRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
    expect(readText).toContain("alpha");

    await byName.get("edit")!.execute("c3", {
      path: "src/hello.txt",
      edits: [{ oldText: "beta", newText: "gamma" }],
    });
    await byName.get("edit")!.execute("c3b", {
      path: "src/hello.txt",
      oldText: "delta",
      newText: "omega",
    });
    const updated = await fs.readFile(path.join(projectDir, "src/hello.txt"), "utf8");
    expect(updated).toBe("alpha\ngamma\nomega\n");

    const lsRes = await byName.get("ls")!.execute("c4", {});
    const lsText = lsRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
    expect(lsText).toContain("src/");

    const grepRes = await byName.get("grep")!.execute("c4b", { pattern: "gamma" });
    const grepText = grepRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
    expect(grepText).toContain("src/hello.txt:2:gamma");

    const findRes = await byName.get("find")!.execute("c4c", { pattern: "*.txt" });
    const findText = findRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
    expect(findText).toContain("src/hello.txt");

    const bashRes = await byName.get("bash")!.execute("c5", { command: "pwd && cat src/hello.txt" });
    const bashText = bashRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
    expect(bashText).toContain("gamma");
    expect(bashText).toContain("omega");
  });

  it("enforces ADR-0111 projectDirs boundary on file tools when projectDirs is non-empty", async () => {
    const botHome = await makeTempDir("orbis-bot-home-");
    const projectDir = await makeTempDir("orbis-bot-proj-");
    const outsideDir = await makeTempDir("orbis-bot-outside-");
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "nope\n", "utf8");

    const tools = createBotCodingTools({
      botHomeDir: botHome,
      getProjectDirs: () => [projectDir],
    });
    const readTool = tools.find((t) => t.name === "read")!;
    const writeTool = tools.find((t) => t.name === "write")!;
    const grepTool = tools.find((t) => t.name === "grep")!;
    const findTool = tools.find((t) => t.name === "find")!;

    await expect(readTool.execute("c1", { path: path.join(outsideDir, "secret.txt") })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
    await expect(writeTool.execute("c2", { path: path.join(outsideDir, "nested/new.txt"), content: "x" })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
    await expect(grepTool.execute("c3", { pattern: "nope", path: outsideDir })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
    await expect(findTool.execute("c4", { pattern: "*.txt", path: outsideDir })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );

    const escapeLink = path.join(projectDir, "escape-link.txt");
    await fs.symlink(path.join(outsideDir, "secret.txt"), escapeLink);
    await expect(readTool.execute("c5", { path: "escape-link.txt" })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
  });

  it("allows read and bash(cwd) inside extra authorized worktree roots while still blocking unrelated directories", async () => {
    const botHome = await makeTempDir("orbis-bot-home-");
    const projectDir = await makeTempDir("orbis-bot-proj-");
    const worktreeDir = await makeTempDir("orbis-bot-wt-");
    const unrelatedDir = await makeTempDir("orbis-bot-other-");
    await fs.writeFile(path.join(worktreeDir, "diff.txt"), "worktree-change\n", "utf8");
    await fs.writeFile(path.join(unrelatedDir, "secret.txt"), "secret\n", "utf8");

    const tools = createBotCodingTools({
      botHomeDir: botHome,
      getProjectDirs: () => [projectDir],
      getExtraAllowedRoots: () => [worktreeDir],
    });
    const readTool = tools.find((t) => t.name === "read")!;
    const bashTool = tools.find((t) => t.name === "bash")!;

    const readRes = await readTool.execute("wt-read", { path: path.join(worktreeDir, "diff.txt") });
    expect(readRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("")).toContain("worktree-change");

    const bashRes = await bashTool.execute("wt-bash", { command: "cat diff.txt", cwd: worktreeDir });
    expect(bashRes.content.map((c: { type: string; text?: string }) => c.text ?? "").join("")).toContain("worktree-change");

    await expect(bashTool.execute("bad-bash", { command: "pwd", cwd: unrelatedDir })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
    await expect(readTool.execute("bad-read", { path: path.join(unrelatedDir, "secret.txt") })).rejects.toThrow(
      /超出当前项目 Bot 的管辖目录边界/,
    );
  });

  // BOT-LONG-01: explicit tool budgets must not silently shrink to 30 minutes.
  it("uses the requested bash timeout even for long commands", async () => {
    const dir = await makeTempDir("orbis-bot-timeout-");
    const bash = createBotCodingTools({ botHomeDir: dir, getProjectDirs: () => [dir] }).find(t => t.name === "bash")!;
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      await bash.execute("long", { command: "echo done", timeout: 7200 });
      expect(schedule).toHaveBeenCalledWith(expect.any(Function), 7_200_000);
    } finally { schedule.mockRestore(); }
  });

  it("isolates bash environment from Pi CLI state and ~/.pi/agent/bin", async () => {
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevPiSession = process.env.PI_SESSION_ID;
    const prevPath = process.env.PATH;
    const fakePiDir = path.join(os.homedir(), ".pi", "agent");
    const fakePiBin = path.join(fakePiDir, "bin");
    try {
      process.env.PI_CODING_AGENT_DIR = "/tmp/custom-pi-agent";
      process.env.PI_SESSION_ID = "pi-session-123";
      process.env.PATH = [fakePiBin, "/tmp/custom-pi-agent/bin", prevPath ?? ""].filter(Boolean).join(path.delimiter);

      const isolated = buildIsolatedBotToolEnv(["/tmp/project-a"]);
      expect(isolated.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(isolated.PI_SESSION_ID).toBeUndefined();
      expect(isolated.ORBIS_BOT_PROJECT_DIRS).toBe("/tmp/project-a");
      const pathEntries = (isolated.PATH ?? "").split(path.delimiter);
      expect(pathEntries).not.toContain(fakePiBin);
      expect(pathEntries).not.toContain("/tmp/custom-pi-agent/bin");

      const botHome = await makeTempDir("orbis-bot-home-");
      const projectDir = await makeTempDir("orbis-bot-proj-");
      const tools = createBotCodingTools({
        botHomeDir: botHome,
        getProjectDirs: () => [projectDir],
      });
      const bashTool = tools.find((t) => t.name === "bash")!;
      const res = await bashTool.execute("c1", {
        command: 'printf "DIR=%s|SID=%s|PROJ=%s" "$PI_CODING_AGENT_DIR" "$PI_SESSION_ID" "$ORBIS_BOT_PROJECT_DIRS"',
      });
      const out = res.content.map((c: { type: string; text?: string }) => c.text ?? "").join("");
      expect(out).toBe(`DIR=|SID=|PROJ=${projectDir}`);
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      if (prevPiSession === undefined) delete process.env.PI_SESSION_ID;
      else process.env.PI_SESSION_ID = prevPiSession;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});
