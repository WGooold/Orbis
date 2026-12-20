import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { buildBotForemanSystemPrompt } from "./bot-preamble.js";
import {
  extractGuideHeadings,
  loadProjectGuidesForDirs,
  renderProjectGuidesSection,
  syncIgnoredProjectGuidesToWorktree,
} from "./bot-project-guides.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("bot-project-guides", () => {
  it("extracts markdown headings while ignoring fenced code blocks", () => {
    const md = [
      "# Title",
      "## 工作树",
      "```md",
      "## Not A Heading",
      "```",
      "### 测试入口",
      "## 产品基线",
    ].join("\n");
    expect(extractGuideHeadings(md)).toEqual(["工作树", "测试入口", "产品基线"]);
  });

  it("deduplicates symlinked CLAUDE.md and identical copies while rejecting symlink escapes outside projectDir", async () => {
    const root = await makeTempDir("orbis-guides-");
    const repo = join(root, "orbis");
    const outside = join(root, "secret.md");
    await mkdir(repo, { recursive: true });
    await writeFile(outside, "# Secret outside repo\n", "utf8");
    await writeFile(join(repo, "AGENTS.md"), "# Orbis\n\n## 工作树\n- 用独立 worktree\n", "utf8");
    await symlink("AGENTS.md", join(repo, "CLAUDE.md"));
    await writeFile(join(repo, "AGENTS.override.md"), "# Local\n\n## 本机路径\n- WD1TB\n", "utf8");
    await symlink(outside, join(repo, "CLAUDE.local.md"));

    const entries = await loadProjectGuidesForDirs([repo, repo]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.repoName).toBe("orbis");
    expect(entries[0]!.files.map((f) => f.fileName)).toEqual(["AGENTS.md", "AGENTS.override.md"]);
    expect(entries[0]!.files[0]!.headings).toEqual(["工作树"]);
    expect(entries[0]!.files[1]!.headings).toEqual(["本机路径"]);
  });

  it("inlines a compact single-repo guide in Layer 2 ahead of dynamic runtime state, and switches to index mode for multi-repo or oversized guides", async () => {
    const root = await makeTempDir("orbis-guides-render-");
    const repoA = join(root, "api-server");
    const repoB = join(root, "web-app");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    await writeFile(join(repoA, "AGENTS.md"), "# API\n\n## 构建\n- npm test\n", "utf8");
    await writeFile(join(repoB, "AGENTS.md"), "# Web\n\n## UI\n- pnpm build\n", "utf8");

    const single = await loadProjectGuidesForDirs([repoA]);
    const promptSingle = buildBotForemanSystemPrompt({
      botId: "proj",
      name: "Project Bot",
      homeDir: "/bot",
      worktreeRoot: null,
      allowApprovalDelegation: false,
      availableAgents: ["codex"],
      soul: "简短回复",
      memory: "- 2026-12-18 Rule: 测试",
      projectDirs: [repoA],
      projectGuides: single,
    });
    expect(promptSingle).toContain("## 项目规范（api-server）");
    expect(promptSingle).toContain("### api-server/AGENTS.md");
    expect(promptSingle).toContain("npm test");
    expect(promptSingle.indexOf("## 项目规范（api-server）")).toBeGreaterThan(promptSingle.indexOf("## MEMORY.md"));
    expect(promptSingle.indexOf("## 项目规范（api-server）")).toBeLessThan(promptSingle.indexOf("## 当前环境与授权"));

    const multi = await loadProjectGuidesForDirs([repoA, repoB]);
    const indexLines = renderProjectGuidesSection(multi).join("\n");
    expect(indexLines).toContain("## 项目规范索引");
    expect(indexLines).toContain("read_project_guide");
    expect(indexLines).toContain("`api-server`");
    expect(indexLines).toContain("`web-app`");
    expect(indexLines).not.toContain("pnpm build");

    const oversizedLines = renderProjectGuidesSection(single, { maxInlineBytes: 10 }).join("\n");
    expect(oversizedLines).toContain("## 项目规范索引");
    expect(oversizedLines).toContain("read_project_guide");
  });

  it("syncs only git-ignored root guide files into newly created worktrees without dirtying git status", async () => {
    const root = await makeTempDir("orbis-guides-wt-");
    const repo = join(root, "repo");
    const wt = join(root, "wt-feat");
    await mkdir(repo, { recursive: true });

    await execFileAsync("git", ["-C", repo, "init"]);
    await execFileAsync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repo, "config", "user.name", "Test User"]);
    await writeFile(join(repo, "AGENTS.md"), "# Tracked Repo Guide\n", "utf8");
    await writeFile(join(repo, ".git", "info", "exclude"), "/AGENTS.override.md\n/CLAUDE.local.md\n", "utf8");
    await execFileAsync("git", ["-C", repo, "add", "AGENTS.md"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "init"]);

    // Ignored local override + symlink should be synced; untracked non-ignored CLAUDE.md must NOT be synced.
    await writeFile(join(repo, "AGENTS.override.md"), "# Local Override\n", "utf8");
    await symlink("AGENTS.override.md", join(repo, "CLAUDE.local.md"));
    await writeFile(join(repo, "CLAUDE.md"), "# Untracked Non-Ignored\n", "utf8");

    await execFileAsync("git", ["-C", repo, "worktree", "add", "-b", "feat/test-sync", wt]);
    const synced = await syncIgnoredProjectGuidesToWorktree(repo, wt);

    expect(synced).toEqual(["AGENTS.override.md", "CLAUDE.local.md"]);
    expect((await lstat(join(wt, "AGENTS.override.md"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(wt, "AGENTS.override.md"), "utf8")).toBe("# Local Override\n");
    await expect(lstat(join(wt, "CLAUDE.md"))).rejects.toThrow();

    const { stdout: statusOut } = await execFileAsync("git", ["-C", wt, "status", "--short"]);
    expect(statusOut.trim()).toBe("");

    // Loading guides directly from the linked worktree must resolve the synced override symlink
    // pointing back to its owning main repo, while still deduplicating CLAUDE.local.md.
    const wtGuides = await loadProjectGuidesForDirs([wt]);
    expect(wtGuides).toHaveLength(1);
    expect(wtGuides[0]!.files.map((f) => f.fileName)).toEqual(["AGENTS.md", "AGENTS.override.md"]);
  });
});
