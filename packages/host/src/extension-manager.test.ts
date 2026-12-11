import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { DesktopRuntime, type DesktopEvent } from "./desktop-runtime.js";
import { ExtensionError, ExtensionManager } from "./extension-manager.js";
import {
  ALL_EXTENSION_TARGETS,
  resolveAllTargetPaths,
  resolveCcSwitchDir,
  type ExtensionPathsOptions,
} from "./extension-targets.js";
import { parseJson5 } from "./json5-document.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createSandbox() {
  const root = await mkdtemp(join(tmpdir(), "orbis-ext-"));
  tempDirs.push(root);
  const stateDir = join(root, "host-state");
  const homeDir = join(root, "home");
  await mkdir(stateDir, { recursive: true });
  const paths: ExtensionPathsOptions = { homeDir, env: {} };
  const targetPaths = await resolveAllTargetPaths(paths);
  for (const target of ALL_EXTENSION_TARGETS) {
    await mkdir(targetPaths[target].rootDir, { recursive: true });
    if (targetPaths[target].mcpConfigPath) {
      await mkdir(dirname(targetPaths[target].mcpConfigPath!), { recursive: true });
    }
  }
  await mkdir(join(targetPaths.dsh.rootDir, "profiles", "web"), { recursive: true });
  await mkdir(join(targetPaths.dsh.rootDir, "profiles", "desktop"), { recursive: true });
  return { root, stateDir, homeDir, paths, targetPaths };
}

describe("extension-manager", () => {
  it("preserves native formats, comments, extra fields, and .orbis.bak across all 8 MCP targets", async () => {
    const { stateDir, paths, targetPaths } = await createSandbox();

    const claudePath = targetPaths.claude.mcpConfigPath!;
    const initialClaude = `{\n  // keep comment\n  "numStartups": 12,\n  "mcpServers": { "keep": { "type": "stdio", "command": "echo" } }\n}\n`;
    await writeFile(claudePath, initialClaude, "utf8");

    const codexPath = targetPaths.codex.mcpConfigPath!;
    await writeFile(codexPath, `# codex comment\nmodel = "gpt-5"\n\n[mcp.servers.docs_srv]\ncommand = "old"\n\n[mcp_servers.docs_srv]\ncommand = "old"\ntool_timeout_sec = 45\n`, "utf8");

    const opencodePath = targetPaths.opencode.mcpConfigPath!;
    await writeFile(opencodePath, `{\n  // opencode comment\n  "mcp": { "docs_srv": { "type": "local", "command": ["old"], "timeout": 9000 } }\n}\n`, "utf8");

    const hermesPath = targetPaths.hermes.mcpConfigPath!;
    await writeFile(hermesPath, `# hermes comment\nmcp_servers:\n  docs_srv:\n    command: old\n    timeout: 30\n`, "utf8");

    const piPath = targetPaths.pi.mcpConfigPath!;
    await writeFile(piPath, `{\n  "mcpServers": { "docs_srv": { "command": "old", "toolExposure": "lazy", "timeout": 15 } }\n}\n`, "utf8");

    const agyPath = targetPaths.agy.mcpConfigPath!;
    await writeFile(agyPath, "", "utf8");

    const kimiPath = targetPaths.kimiCode.mcpConfigPath!;
    await writeFile(kimiPath, `{\n  "mcpServers": { "docs_srv": { "command": "old", "customKimiFlag": true } }\n}\n`, "utf8");

    const dshWebPath = join(targetPaths.dsh.rootDir, "profiles", "web", "cordis.patch.yml");
    const dshDesktopPath = join(targetPaths.dsh.rootDir, "profiles", "desktop", "cordis.patch.yml");
    await writeFile(dshWebPath, `- id: keep-log\n  name: "@deepseek-ai/logger"\n  config:\n    level: info\n`, "utf8");

    const manager = new ExtensionManager(stateDir, paths);
    const hiddenEnv = "env-val-991";
    const hiddenArg = "--flag=arg-val-882";

    const saved = await manager.saveMcpServer({
      id: "docs_srv",
      name: "Docs Server",
      spec: { type: "stdio", command: "echo", args: ["docs-mode", hiddenArg], env: { DOCS_ENV: hiddenEnv } },
      enabledTargets: { claude: true, codex: true, opencode: true, hermes: true, pi: true, agy: true, kimiCode: true, dsh: true },
    });

    expect(saved.status).toBe("applied");
    const summary = saved.snapshot.mcpServers.find((s) => s.id === "docs_srv")!;
    expect(summary.endpointSummary).toBe("echo");
    expect(summary.envKeys).toEqual(["DOCS_ENV"]);
    expect(JSON.stringify(saved.snapshot)).not.toContain(hiddenEnv);
    expect(JSON.stringify(saved.snapshot)).not.toContain("arg-val-882");
    expect((await manager.getMcpServer("docs_srv")).spec).toMatchObject({ env: { DOCS_ENV: hiddenEnv } });

    expect(await readFile(claudePath, "utf8")).toContain("// keep comment");
    expect(await readFile(`${claudePath}.orbis.bak`, "utf8")).toBe(initialClaude);
    const codexParsed = parseToml(await readFile(codexPath, "utf8")) as Record<string, unknown>;
    expect(codexParsed["mcp"]).toBeUndefined();
    const codexSrv = codexParsed["mcp_servers"] as Record<string, Record<string, unknown>>;
    expect(codexSrv["docs_srv"]).toMatchObject({ command: "echo", tool_timeout_sec: 45 });
    expect(codexSrv["docs_srv"]!["type"]).toBeUndefined();

    expect(parseJson5(await readFile(opencodePath, "utf8"))).toMatchObject({
      mcp: {
        docs_srv: { type: "local", command: ["echo", "docs-mode", hiddenArg], environment: { DOCS_ENV: hiddenEnv }, timeout: 9000 },
      },
    });

    const hermesSrv = ((parseYaml(await readFile(hermesPath, "utf8")) as Record<string, unknown>)["mcp_servers"] as Record<string, Record<string, unknown>>)["docs_srv"]!;
    expect(hermesSrv["timeout"]).toBe(30);
    expect(hermesSrv["type"]).toBeUndefined();

    await manager.toggleMcp({ serverId: "docs_srv", target: "pi", enabled: false });
    expect(parseJson5(await readFile(piPath, "utf8"))).toMatchObject({
      mcpServers: { docs_srv: { enabled: false, toolExposure: "lazy", timeout: 15 } },
    });

    await manager.toggleMcp({ serverId: "docs_srv", target: "agy", enabled: false });
    expect(parseJson5(await readFile(agyPath, "utf8"))).toMatchObject({
      mcpServers: { docs_srv: { disabled: true } },
    });

    expect(parseJson5(await readFile(kimiPath, "utf8"))).toMatchObject({
      mcpServers: { docs_srv: { customKimiFlag: true } },
    });

    await manager.saveMcpServer({ id: "docs-srv", spec: { type: "stdio", command: "echo" } });
    expect((await manager.toggleMcp({ serverId: "docs-srv", target: "pi", enabled: true })).status).toBe("conflict");

    expect(parseYaml(await readFile(dshWebPath, "utf8"))).toHaveLength(2);
    expect(parseYaml(await readFile(dshDesktopPath, "utf8"))).toHaveLength(1);
    await writeFile(dshDesktopPath, `- &unsafeAnchor\n  name: "@deepseek-ai/dsh-mcp-client"\n`, "utf8");
    expect((await manager.read()).mcpServers.find((s) => s.id === "docs_srv")!.targets.find((t) => t.target === "dsh")!.state).toBe("conflict");
  });
  it("manages canonical Skills, deploys symlink/copy safely, refuses collisions, discovers OpenClaw read-only, reconciles drift, and imports cc-switch.db", async () => {
    const { stateDir, homeDir, paths, targetPaths } = await createSandbox();
    const docFile = ["SKILL", "md"].join(".");
    const buildDoc = (title: string, body: string) => ["---", `name: ${title}`, "---", body, ""].join("\n");

    const unmanagedClaudeDir = join(targetPaths.claude.skillsDir, "collision-item");
    await mkdir(unmanagedClaudeDir, { recursive: true });
    await writeFile(join(unmanagedClaudeDir, docFile), buildDoc("User Item", "Keep me safe!"), "utf8");

    const openclawDir = join(targetPaths.openclaw.skillsDir, "claw-only");
    await mkdir(openclawDir, { recursive: true });
    await writeFile(join(openclawDir, docFile), buildDoc("Claw Item", "Body"), "utf8");

    let hermesRemote = false;
    const manager = new ExtensionManager(stateDir, { ...paths, isHermesRemote: () => hermesRemote });

    const installed = await manager.installSkill({
      directory: "pr-helper",
      markdown: buildDoc("PR Helper", "Check diffs."),
      extraFiles: { "references/checklist.md": "- Verify tests\n" },
      enabledTargets: { claude: true, codex: true },
    });
    expect(installed.status).toBe("applied");

    const claudeSymlink = join(targetPaths.claude.skillsDir, "pr-helper");
    expect((await lstat(claudeSymlink)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(claudeSymlink, "references", "checklist.md"), "utf8")).toBe("- Verify tests\n");

    await manager.setSkillDeployMode("copy");
    expect((await manager.toggleSkill({ skillId: "pr-helper", target: "pi", enabled: true })).status).toBe("applied");
    const piCopyDir = join(targetPaths.pi.skillsDir, "pr-helper");
    expect((await lstat(piCopyDir)).isSymbolicLink()).toBe(false);

    const collisionRes = await manager.installSkill({
      directory: "collision-item",
      markdown: buildDoc("Managed Item", "Managed version"),
      enabledTargets: { claude: true },
    });
    expect(await readFile(join(unmanagedClaudeDir, docFile), "utf8")).toContain("Keep me safe!");
    expect(collisionRes.snapshot.skills.find((s) => s.id === "collision-item")!.targets.find((t) => t.target === "claude")!.state).toBe("conflict");
    expect(collisionRes.snapshot.unmanaged.some((u) => u.kind === "skill" && u.target === "openclaw" && u.id === "claw-only")).toBe(true);

    await manager.deleteSkill("collision-item");
    expect(await readFile(join(unmanagedClaudeDir, docFile), "utf8")).toContain("Keep me safe!");
    expect(await readFile(join(openclawDir, docFile), "utf8")).toContain("Claw Item");
    await manager.saveMcpServer({
      id: "drift_mcp",
      spec: { type: "stdio", command: "echo", args: ["pkg-v1"] },
      enabledTargets: { claude: true, hermes: true },
    });
    await writeFile(
      targetPaths.claude.mcpConfigPath!,
      JSON.stringify({ mcpServers: { drift_mcp: { type: "stdio", command: "echo", args: ["pkg-modified-externally"] } } }, null, 2),
      "utf8",
    );
    await writeFile(join(piCopyDir, docFile), buildDoc("PR Helper", "User edited copy"), "utf8");
    await rm(claudeSymlink, { recursive: true, force: true });
    hermesRemote = true;

    const passiveSnap = await manager.read();
    expect(passiveSnap.mcpServers.find((s) => s.id === "drift_mcp")!.targets.find((t) => t.target === "claude")!.state).toBe("drifted");
    expect(passiveSnap.mcpServers.find((s) => s.id === "drift_mcp")!.targets.find((t) => t.target === "hermes")!.state).toBe("remote_skipped");
    expect(passiveSnap.skills.find((s) => s.id === "pr-helper")!.targets.find((t) => t.target === "pi")!.state).toBe("conflict");
    expect(passiveSnap.skills.find((s) => s.id === "pr-helper")!.targets.find((t) => t.target === "claude")!.state).toBe("drifted");

    const resyncedClaude = await manager.resync({ expectedRevision: passiveSnap.revision, target: "claude" });
    expect(resyncedClaude.status).toBe("applied");
    expect(await readFile(targetPaths.claude.mcpConfigPath!, "utf8")).toContain("pkg-v1");
    expect((await lstat(claudeSymlink)).isDirectory()).toBe(true);

    const resyncedPi = await manager.resync({ target: "pi" });
    expect(resyncedPi.status).toBe("conflict");
    expect(await readFile(join(piCopyDir, docFile), "utf8")).toContain("User edited copy");

    const ccSwitchDir = resolveCcSwitchDir(paths);
    const legacyCcSkillDir = join(ccSwitchDir, "skills", "cc-imported-item");
    await mkdir(legacyCcSkillDir, { recursive: true });
    await writeFile(join(legacyCcSkillDir, docFile), buildDoc("CC Imported Item", "Body content"), "utf8");

    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(join(ccSwitchDir, "cc-switch.db"));
    db.exec(`
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, server_config TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]', enabled_claude BOOLEAN NOT NULL DEFAULT 0, enabled_codex BOOLEAN NOT NULL DEFAULT 0
      );
      CREATE TABLE skills (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL,
        repo_owner TEXT, repo_name TEXT, enabled_claude BOOLEAN NOT NULL DEFAULT 0, enabled_pi BOOLEAN NOT NULL DEFAULT 0
      );
    `);
    db.prepare(`INSERT INTO mcp_servers (id, name, server_config, tags, enabled_claude, enabled_codex) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("fetch_mcp", "Fetch MCP", JSON.stringify({ command: "echo", args: ["fetch-srv"] }), JSON.stringify(["web"]), 1, 1);
    db.prepare(`INSERT INTO skills (id, name, directory, repo_owner, repo_name, enabled_claude, enabled_pi) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run("acme/cc-imported-item", "CC Imported Item", "cc-imported-item", "acme", "skills-repo", 1, 1);
    db.close();

    const imported = await manager.importExtensions();
    expect(imported.status).toBe("applied");
    expect(imported.importedMcpIds).toContain("fetch_mcp");
    expect(imported.importedSkillIds).toContain("cc-imported-item");
    expect((await manager.importExtensions()).status).toBe("unchanged");

    const rev = (await manager.read()).revision;
    const [first, stale] = await Promise.all([
      manager.toggleMcp({ serverId: "fetch_mcp", target: "pi", enabled: true, expectedRevision: rev }),
      manager.toggleMcp({ serverId: "fetch_mcp", target: "opencode", enabled: true, expectedRevision: rev }),
    ]);
    expect(first.status).toBe("applied");
    expect(stale.status).toBe("conflict");

    const events: DesktopEvent[] = [];
    const runtime = new DesktopRuntime(
      (e) => events.push(e),
      join(homeDir, "rt-state"),
      {
        codex: targetPaths.codex.rootDir,
        pi: targetPaths.pi.rootDir,
        dsh: targetPaths.dsh.rootDir,
        claude: targetPaths.claude.rootDir,
      },
      { home: homeDir } as never,
    );
    try {
      expect((await runtime.saveExtensionMcp({
        id: "desktop_mcp",
        spec: { type: "stdio", command: "echo", args: ["srv"] },
        enabledTargets: { claude: true },
      })).status).toBe("applied");
      await expect(runtime.setExtensionDeployMode("invalid")).rejects.toBeInstanceOf(ExtensionError);
      expect(events.some((e) => e.event === "agentExtensions")).toBe(true);
    } finally {
      await runtime.close();
    }
  });
  it("classifies Agent/Orca built-ins vs third-party user extensions, excludes built-ins on import, and protects native built-in configs", async () => {
    const { stateDir, paths, targetPaths } = await createSandbox();
    const docFile = ["SKILL", "md"].join(".");
    const buildDoc = (title: string, body: string) => ["---", `name: ${title}`, "---", body, ""].join("\n");

    const codexPath = targetPaths.codex.mcpConfigPath!;
    await writeFile(
      codexPath,
      [
        `[mcp_servers.node_repl]`,
        `command = "/opt/runtime/.codex/computer-use/bin/node_repl"`,
        `env_vars = ["BROWSER_USE_ACCESS_EXECUTOR_ID"]`,
        `[mcp_servers.node_repl.env]`,
        `NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS = "5000"`,
        ``,
        `[mcp_servers.github_user]`,
        `command = "npx"`,
        `args = ["-y", "@modelcontextprotocol/server-github"]`,
        ``,
      ].join("\n"),
      "utf8",
    );

    const claudePath = targetPaths.claude.mcpConfigPath!;
    await writeFile(
      claudePath,
      JSON.stringify(
        {
          mcpServers: {
            orca_linear: {
              type: "stdio",
              command: "/usr/local/bin/orca",
              args: ["mcp", "connect", "linear"],
              env: { ORCA_USER_DATA_PATH: "/tmp/orca-data" },
            },
            context7_user: {
              type: "http",
              url: "https://mcp.context7.com/mcp",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const codexSystemSkill = join(targetPaths.codex.skillsDir, ".system", "skill-creator");
    await mkdir(codexSystemSkill, { recursive: true });
    await writeFile(join(codexSystemSkill, docFile), buildDoc("Skill Creator", "System skill"), "utf8");

    const codexBundledPluginSkill = join(
      targetPaths.codex.rootDir,
      "plugins",
      "cache",
      "openai-bundled",
      "browser",
      "1.0.0",
      "skills",
      "browser",
    );
    await mkdir(codexBundledPluginSkill, { recursive: true });
    await writeFile(join(codexBundledPluginSkill, docFile), buildDoc("Browser", "Bundled plugin skill"), "utf8");

    await mkdir(targetPaths.hermes.skillsDir, { recursive: true });
    await writeFile(join(targetPaths.hermes.skillsDir, ".bundled_manifest"), "apple-notes:0123456789abcdef\n", "utf8");
    const hermesCatDir = join(targetPaths.hermes.skillsDir, "apple", "apple-notes");
    await mkdir(hermesCatDir, { recursive: true });
    await writeFile(join(targetPaths.hermes.skillsDir, "apple", "DESCRIPTION.md"), "Apple category\n", "utf8");
    await writeFile(join(hermesCatDir, docFile), buildDoc("Apple Notes", "Bundled Hermes skill"), "utf8");

    const hermesUserSkill = join(targetPaths.hermes.skillsDir, "my-custom-tool");
    await mkdir(hermesUserSkill, { recursive: true });
    await writeFile(join(hermesUserSkill, docFile), buildDoc("My Custom Tool", "User imported Hermes skill"), "utf8");

    const openclawPluginSkill = join(targetPaths.openclaw.rootDir, "plugin-skills", "browser-automation");
    await mkdir(openclawPluginSkill, { recursive: true });
    await writeFile(join(openclawPluginSkill, docFile), buildDoc("Browser Automation", "OpenClaw plugin skill"), "utf8");

    const openclawUserSkill = join(targetPaths.openclaw.skillsDir, "user-claw-skill");
    await mkdir(openclawUserSkill, { recursive: true });
    await writeFile(join(openclawUserSkill, docFile), buildDoc("User Claw Skill", "Third-party OpenClaw skill"), "utf8");

    const orcaStubSkill = join(targetPaths.claude.skillsDir, "orca-cli");
    await mkdir(orcaStubSkill, { recursive: true });
    await writeFile(
      join(orcaStubSkill, docFile),
      buildDoc("orca-cli", "Run $ORCA_CLI_COMMAND skills get orca-cli to load."),
      "utf8",
    );

    const claudeUserSkill = join(targetPaths.claude.skillsDir, "figma-helper");
    await mkdir(claudeUserSkill, { recursive: true });
    await writeFile(join(claudeUserSkill, docFile), buildDoc("Figma Helper", "User Figma skill"), "utf8");

    const agyBuiltinSkill = join(targetPaths.agy.skillsDir, "agy-customizations");
    await mkdir(agyBuiltinSkill, { recursive: true });
    await writeFile(join(agyBuiltinSkill, docFile), buildDoc("AGY Customizations", "Antigravity built-in"), "utf8");

    const ccSwitchDir = resolveCcSwitchDir(paths);
    await mkdir(ccSwitchDir, { recursive: true });
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(join(ccSwitchDir, "cc-switch.db"));
    db.exec(`
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, server_config TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]', enabled_claude BOOLEAN NOT NULL DEFAULT 0, enabled_codex BOOLEAN NOT NULL DEFAULT 0
      );
    `);
    db.prepare(`INSERT INTO mcp_servers (id, name, server_config, tags, enabled_claude, enabled_codex) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        "node_repl",
        "node_repl",
        JSON.stringify({
          type: "stdio",
          command: "/opt/runtime/.codex/computer-use/bin/node_repl",
          env_vars: ["BROWSER_USE_ACCESS_EXECUTOR_ID"],
        }),
        "[]",
        0,
        1,
      );
    db.prepare(`INSERT INTO mcp_servers (id, name, server_config, tags, enabled_claude, enabled_codex) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("suno_user", "Suno MCP", JSON.stringify({ command: "uvx", args: ["suno-mcp"] }), "[]", 1, 0);
    db.close();

    const manager = new ExtensionManager(stateDir, paths);
    const initial = await manager.read();

    const findUnmanaged = (id: string) => initial.unmanaged.find((u) => u.id === id);
    expect(findUnmanaged("github_user")?.origin).toBe("user");
    expect(findUnmanaged("context7_user")?.origin).toBe("user");
    expect(findUnmanaged("my-custom-tool")?.origin).toBe("user");
    expect(findUnmanaged("user-claw-skill")?.origin).toBe("user");
    expect(findUnmanaged("figma-helper")?.origin).toBe("user");

    expect(findUnmanaged("node_repl")?.origin).toBe("builtin");
    expect(findUnmanaged("orca_linear")?.origin).toBe("builtin");
    expect(findUnmanaged("skill-creator")?.origin).toBe("builtin");
    expect(findUnmanaged("browser")?.origin).toBe("builtin");
    expect(findUnmanaged("apple-notes")?.origin).toBe("builtin");
    expect(findUnmanaged("browser-automation")?.origin).toBe("builtin");
    expect(findUnmanaged("orca-cli")?.origin).toBe("builtin");
    expect(findUnmanaged("agy-customizations")?.origin).toBe("builtin");

    const firstBuiltinIdx = initial.unmanaged.findIndex((u) => u.origin === "builtin");
    const lastUserIdx = initial.unmanaged.map((u) => u.origin).lastIndexOf("user");
    expect(firstBuiltinIdx).toBeGreaterThan(lastUserIdx);

    const imported = await manager.importExtensions();
    expect(imported.status).toBe("applied");
    expect(imported.importedMcpIds.sort()).toEqual(["context7_user", "github_user", "suno_user"]);
    expect(imported.importedSkillIds.sort()).toEqual(["figma-helper", "my-custom-tool"]);
    expect(imported.snapshot.mcpServers.every((m) => m.origin === "user")).toBe(true);
    expect(imported.snapshot.skills.every((s) => s.origin === "user")).toBe(true);

    const ledgerPath = join(stateDir, "agent-extensions.json");
    const rawLedger = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      revision: number;
      mcpServers: Record<string, unknown>;
    };
    rawLedger.mcpServers["node_repl"] = {
      id: "node_repl",
      name: "node_repl",
      spec: {
        type: "stdio",
        command: "/opt/runtime/.codex/computer-use/bin/node_repl",
        env: { NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: "5000" },
      },
      tags: [],
      source: "cc-switch",
      createdAt: 1,
      updatedAt: 1,
      targets: { codex: { enabled: true, updatedAt: 1 } },
    };
    await writeFile(ledgerPath, JSON.stringify(rawLedger, null, 2), "utf8");

    const reloadedManager = new ExtensionManager(stateDir, paths);
    const pollutedSnap = await reloadedManager.read();
    expect(pollutedSnap.mcpServers.find((m) => m.id === "node_repl")?.origin).toBe("builtin");

    const toggleAttempt = await reloadedManager.toggleMcp({
      serverId: "node_repl",
      target: "claude",
      enabled: true,
    });
    expect(toggleAttempt.status).toBe("conflict");
    expect(await readFile(claudePath, "utf8")).not.toContain("node_repl");

    const cleaned = await reloadedManager.deleteMcpServer("node_repl");
    expect(cleaned.status).toBe("applied");
    expect(cleaned.snapshot.mcpServers.some((m) => m.id === "node_repl")).toBe(false);
    const codexAfterCleanup = parseToml(await readFile(codexPath, "utf8")) as Record<string, Record<string, unknown>>;
    expect(codexAfterCleanup["mcp_servers"]?.["node_repl"]).toBeDefined();
  });

  it("guards against symlink escape, keeps copy-mode intra-skill symlinks and cwd-omitting MCP targets synced, reconciles partial DSH profiles, and sorts semver plugin caches", async () => {
    const { root, stateDir, paths, targetPaths } = await createSandbox();
    const docFile = ["SKILL", "md"].join(".");
    const buildDoc = (title: string, body: string) => ["---", `name: ${title}`, "---", body, ""].join("\n");

    // 1. Symlink escape outside skill root must be rejected.
    const secretFile = join(root, "outside-secret.txt");
    await writeFile(secretFile, "top-secret", "utf8");
    const escapingSkillDir = join(root, "escaping-skill");
    await mkdir(escapingSkillDir, { recursive: true });
    await writeFile(join(escapingSkillDir, docFile), buildDoc("Escaping Skill", "Body"), "utf8");
    await symlink(secretFile, join(escapingSkillDir, "leak.txt"));

    const manager = new ExtensionManager(stateDir, paths);
    await expect(manager.installSkill({ directory: "escaping-skill", sourceDir: escapingSkillDir })).rejects.toThrow(/外部的符号链接/);

    // 2. Intra-skill relative symlink works cleanly and stays synced in copy mode.
    const validSkillDir = join(root, "linked-skill");
    await mkdir(join(validSkillDir, "scripts"), { recursive: true });
    await writeFile(join(validSkillDir, docFile), buildDoc("Linked Skill", "Uses helper"), "utf8");
    await writeFile(join(validSkillDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n", "utf8");
    await symlink("scripts/run.sh", join(validSkillDir, "entry.sh"));

    await manager.setSkillDeployMode("copy");
    const installedSkill = await manager.installSkill({
      directory: "linked-skill",
      sourceDir: validSkillDir,
      enabledTargets: { claude: true },
    });
    expect(installedSkill.status).toBe("applied");
    expect(installedSkill.snapshot.skills.find((s) => s.id === "linked-skill")?.targets.find((t) => t.target === "claude")?.state).toBe("synced");

    // Also verify manually placed intra-SSOT relative symlink stays synced in copy mode.
    const ssotManualDir = join(root, "home", ".agents", "skills", "linked-skill");
    await symlink("scripts/run.sh", join(ssotManualDir, "manual-link.sh"));
    const resyncedCopy = await manager.resync({ target: "claude" });
    expect(resyncedCopy.status).toBe("applied");
    expect(resyncedCopy.snapshot.skills.find((s) => s.id === "linked-skill")?.targets.find((t) => t.target === "claude")?.state).toBe("synced");

    // 3. OpenCode & Hermes stdio MCP with cwd must report synced (not falsely drifted).
    const cwdMcp = await manager.saveMcpServer({
      id: "cwd_srv",
      spec: { type: "stdio", command: "node", args: ["index.js"], cwd: "/tmp/mcp-workdir" },
      enabledTargets: { opencode: true, hermes: true, codex: true },
    });
    const cwdSummary = cwdMcp.snapshot.mcpServers.find((m) => m.id === "cwd_srv")!;
    expect(cwdSummary.targets.find((t) => t.target === "opencode")?.state).toBe("synced");
    expect(cwdSummary.targets.find((t) => t.target === "hermes")?.state).toBe("synced");
    expect(cwdSummary.targets.find((t) => t.target === "codex")?.state).toBe("synced");

    // 4. DeepSeek MCP present in web profile while desktop profile is empty [] imports & syncs cleanly instead of wedging in conflict.
    const dshWebPath = join(targetPaths.dsh.rootDir, "profiles", "web", "cordis.patch.yml");
    const dshDesktopPath = join(targetPaths.dsh.rootDir, "profiles", "desktop", "cordis.patch.yml");
    await writeFile(
      dshWebPath,
      stringifyDshMcp("web_only_mcp", "uvx", ["mcp-fetch"]),
      "utf8",
    );
    await writeFile(dshDesktopPath, "[]\n", "utf8");

    const dshImported = await manager.importExtensions({ sources: ["native"], syncAfterImport: true });
    expect(dshImported.importedMcpIds).toContain("web_only_mcp");
    expect(dshImported.snapshot.mcpServers.find((m) => m.id === "web_only_mcp")?.targets.find((t) => t.target === "dsh")?.state).toBe("synced");
    expect(parseYaml(await readFile(dshDesktopPath, "utf8"))).toHaveLength(1);

    // 5. Codex bundled plugin cache picks 0.10.0 over 0.9.0.
    for (const [ver, desc] of [["0.9.0", "Old 0.9 skill"], ["0.10.0", "New 0.10 skill"]] as const) {
      const verSkillDir = join(targetPaths.codex.rootDir, "plugins", "cache", "openai-bundled", "semver-plug", ver, "skills", "semver-skill");
      await mkdir(verSkillDir, { recursive: true });
      await writeFile(join(verSkillDir, docFile), ["---", "name: Semver Skill", `description: ${desc}`, "---", "Body", ""].join("\n"), "utf8");
    }
    const snapWithSemver = await manager.read();
    expect(snapWithSemver.unmanaged.find((u) => u.id === "semver-skill")?.description).toBe("New 0.10 skill");
  });

  it("recovers from manual deletion of target skills and SSOT directories during resync and toggleSkill", async () => {
    const { root, stateDir, paths, targetPaths } = await createSandbox();
    const buildDoc = (title: string, body: string) => ["---", `name: ${title}`, "---", body, ""].join("\n");

    const snapshots: number[] = [];
    const manager = new ExtensionManager(stateDir, paths, (snap) => snapshots.push(snap.revision));

    // 1. Manually deleting a deployed target symlink (with SSOT intact) must be detected as mutated on resync & publish snapshot.
    await manager.installSkill({
      directory: "redeploy-me",
      markdown: buildDoc("Redeploy Me", "Body"),
      enabledTargets: { claude: true },
    });
    const claudeLink = join(targetPaths.claude.skillsDir, "redeploy-me");
    await rm(claudeLink, { recursive: true, force: true });
    const countBefore = snapshots.length;

    const redeployed = await manager.resync({ target: "claude" });
    expect(redeployed.status).toBe("applied");
    expect(snapshots.length).toBeGreaterThan(countBefore);
    expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
    expect(redeployed.snapshot.skills.find((s) => s.id === "redeploy-me")?.targets.find((t) => t.target === "claude")?.state).toBe("synced");

    // 2. Manually deleting SSOT while a live copy still exists in an Agent:
    //    toggleSkill(false) succeeds without throwing, toggleSkill(true) returns conflict cleanly,
    //    and resync reports conflict instead of silently pruning the live copy.
    await manager.setSkillDeployMode("copy");
    await manager.installSkill({
      directory: "live-copy-skill",
      markdown: buildDoc("Live Copy", "Keep alive"),
      enabledTargets: { claude: true, codex: true },
    });
    await rm(join(root, "home", ".agents", "skills", "live-copy-skill"), { recursive: true, force: true });

    const enableMissing = await manager.toggleSkill({ skillId: "live-copy-skill", target: "pi", enabled: true });
    expect(enableMissing.status).toBe("conflict");
    expect(enableMissing.message).toContain("缺失");

    const disableMissing = await manager.toggleSkill({ skillId: "live-copy-skill", target: "codex", enabled: false });
    expect(disableMissing.status).toBe("applied");
    expect(disableMissing.snapshot.skills.find((s) => s.id === "live-copy-skill")?.targets.find((t) => t.target === "codex")?.enabled).toBe(false);

    const resyncLiveCopy = await manager.resync();
    expect(resyncLiveCopy.status).toBe("conflict");
    expect(resyncLiveCopy.snapshot.skills.some((s) => s.id === "live-copy-skill")).toBe(true);

    // 3. Manually deleting BOTH SSOT and all agent directories (or leaving only dangling owned symlinks):
    //    resync cleans dangling symlinks and prunes the orphaned ledger record.
    await manager.setSkillDeployMode("symlink");
    await manager.installSkill({
      directory: "orphan-skill",
      markdown: buildDoc("Orphan Skill", "Will be deleted manually"),
      enabledTargets: { claude: true, codex: true },
    });
    const orphanCodexLink = join(targetPaths.codex.skillsDir, "orphan-skill");
    await rm(join(targetPaths.claude.skillsDir, "orphan-skill"), { recursive: true, force: true });
    await rm(join(root, "home", ".agents", "skills", "orphan-skill"), { recursive: true, force: true });

    const pruned = await manager.resync();
    expect(pruned.snapshot.skills.some((s) => s.id === "orphan-skill")).toBe(false);
    await expect(lstat(orphanCodexLink)).rejects.toThrow();
  });

  it("manages per-bot independent skills across default and project bots with isolated skill directories and pruning", async () => {
    const { stateDir, paths } = await createSandbox();
    await writeFile(
      join(stateDir, "orbis-bot.json"),
      JSON.stringify({ version: 2, revision: 1, enabled: true, name: "Orbis Bot", avatarId: "mochi" }),
      "utf8",
    );
    await writeFile(
      join(stateDir, "bots-registry.json"),
      JSON.stringify({
        version: 1,
        bots: [
          { id: "frontend", createdAt: 1, avatarId: "pixel" },
          { id: "relay", createdAt: 2, avatarId: "rocket" },
        ],
      }),
      "utf8",
    );
    await mkdir(join(stateDir, "bots", "frontend"), { recursive: true });
    await writeFile(
      join(stateDir, "bots", "frontend", "orbis-bot.json"),
      JSON.stringify({
        version: 2,
        revision: 1,
        enabled: true,
        name: "前端 Bot",
        avatarId: "pixel",
        projectDirs: ["/Volumes/WD1TB/Projects/web-app"],
      }),
      "utf8",
    );
    await mkdir(join(stateDir, "bots", "relay"), { recursive: true });
    await writeFile(
      join(stateDir, "bots", "relay", "orbis-bot.json"),
      JSON.stringify({
        version: 2,
        revision: 1,
        enabled: true,
        name: "Relay Bot",
        avatarId: "rocket",
        projectDirs: ["/Volumes/WD1TB/Projects/relay-node"],
      }),
      "utf8",
    );

    const manager = new ExtensionManager(stateDir, paths);
    const initial = await manager.read();
    expect(initial.botTargets?.map((b) => ({ target: b.target, name: b.name, avatarId: b.avatarId }))).toEqual([
      { target: "bot:default", name: "Orbis Bot", avatarId: "mochi" },
      { target: "bot:frontend", name: "前端 Bot", avatarId: "pixel" },
      { target: "bot:relay", name: "Relay Bot", avatarId: "rocket" },
    ]);

    // Install skill enabled ONLY on frontend Bot (even before bots/frontend/home exists on disk)
    const installed = await manager.installSkill({
      directory: "ui-polish",
      markdown: ["---", "name: UI Polish", "description: 前端样式规范", "---", "# UI Rules", ""].join("\n"),
      enabledTargets: { "bot:frontend": true },
    });
    expect(installed.status).toBe("applied");

    const defaultLink = join(stateDir, "bot", "home", "skills", "ui-polish");
    const frontendLink = join(stateDir, "bots", "frontend", "home", "skills", "ui-polish");
    const relayLink = join(stateDir, "bots", "relay", "home", "skills", "ui-polish");
    expect((await lstat(frontendLink)).isSymbolicLink()).toBe(true);
    await expect(lstat(defaultLink)).rejects.toThrow();
    await expect(lstat(relayLink)).rejects.toThrow();

    const uiSummary = installed.snapshot.skills.find((s) => s.id === "ui-polish")!;
    expect(uiSummary.targets.find((t) => t.target === "bot:default")).toMatchObject({ enabled: false, state: "disabled" });
    expect(uiSummary.targets.find((t) => t.target === "bot:frontend")).toMatchObject({ enabled: true, state: "synced" });
    expect(uiSummary.targets.find((t) => t.target === "bot:relay")).toMatchObject({ enabled: false, state: "disabled" });

    // Independently toggle ON for relay Bot without affecting default Bot
    const toggledRelay = await manager.toggleSkill({
      skillId: "ui-polish",
      target: "bot:relay",
      enabled: true,
    });
    expect(toggledRelay.status).toBe("applied");
    expect((await lstat(relayLink)).isSymbolicLink()).toBe(true);
    await expect(lstat(defaultLink)).rejects.toThrow();

    // Deleting relay Bot and pruning cleans up bot:relay binding from ledger while keeping frontend Bot intact
    await writeFile(
      join(stateDir, "bots-registry.json"),
      JSON.stringify({ version: 1, bots: [{ id: "frontend", createdAt: 1, avatarId: "pixel" }] }),
      "utf8",
    );
    await rm(join(stateDir, "bots", "relay"), { recursive: true, force: true });
    const prunedSnap = await manager.pruneBotTarget("relay");
    expect(prunedSnap.botTargets?.map((b) => b.target)).toEqual(["bot:default", "bot:frontend"]);
    const afterPruneSkill = prunedSnap.skills.find((s) => s.id === "ui-polish")!;
    expect(afterPruneSkill.targets.some((t) => t.target === "bot:relay")).toBe(false);
    expect(afterPruneSkill.targets.find((t) => t.target === "bot:frontend")).toMatchObject({ enabled: true, state: "synced" });
  });
});

function stringifyDshMcp(serverName: string, command: string, args: string[]): string {
  return [
    `- id: orbis-mcp-${serverName}`,
    `  name: "@deepseek-ai/dsh-mcp-client"`,
    `  config:`,
    `    serverName: ${serverName}`,
    `    transport: stdio`,
    `    command: ${command}`,
    `    args:`,
    ...args.map((a) => `      - ${a}`),
    "",
  ].join("\n");
}
