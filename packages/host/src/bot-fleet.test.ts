import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ORBIS_DEFAULT_BOT_ID, botRuntimeId, parseBotIdFromRuntimeId } from "@orbis/protocol";
import { BotFleetManager } from "./bot-fleet.js";
import { BotModelResolver } from "./bot-model-resolver.js";
import { parseGitSkillRepoInput } from "./skill-library.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orbis-bot-fleet-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("BotFleetManager (ADR-0107 Pure Pi Core Multi-Bot)", () => {
  it("preserves default bot paths and creates isolated secondary bots on Pi Core from templates", async () => {
    const stateDir = await makeTempDir();
    const fleet = new BotFleetManager(stateDir);
    await fleet.warmup();

    const defaultSnap = await fleet.read();
    expect(defaultSnap.botId).toBe(ORBIS_DEFAULT_BOT_ID);
    expect(defaultSnap.isDefault).toBe(true);
    expect(defaultSnap.runtimeId).toBe("orbis-bot");
    expect(defaultSnap.sessionId).toBe("orbis-bot");
    expect(defaultSnap.bots?.[0]?.runtimeId).toBe("orbis-bot");
    expect(defaultSnap.bots?.length).toBe(1);
    expect(defaultSnap.templates?.length).toBeGreaterThanOrEqual(4);

    const created = await fleet.create({
      name: "Reviewer",
      templateId: "reviewer",
      allowApprovalDelegation: false,
    });
    expect(created.status).toBe("applied");
    expect(created.snapshot.botId).toBe("reviewer");
    expect(created.snapshot.name).toBe("Reviewer");
    expect(created.snapshot.isDefault).toBe(false);
    expect(created.snapshot.runtimeId).toBe("orbis-bot:reviewer");
    expect(created.snapshot.sessionId).toBe("orbis-bot:reviewer");
    expect(created.snapshot.bots?.find((b) => b.id === "reviewer")?.runtimeId).toBe("orbis-bot:reviewer");
    expect(created.snapshot.bots?.length).toBe(2);
    expect(created.snapshot.soul).toContain("代码审查");
    expect(created.snapshot.specialty).toBeTruthy();

    // Verify independent filesystem isolation
    const secondarySoul = join(stateDir, "bots", "reviewer", "home", "SOUL.md");
    expect((await stat(secondarySoul)).isFile()).toBe(true);
    expect(created.snapshot.homeDir).toBe(join(stateDir, "bots", "reviewer", "home"));

    // Configure secondary bot independently without affecting default bot
    const configured = await fleet.configure({
      botId: "reviewer",
      expectedRevision: created.snapshot.revision,
      allowApprovalDelegation: true,
      memory: "- 2026-12-06: 仅审查协议与并发边界\n",
    });
    expect(configured.status).toBe("applied");
    expect(configured.snapshot.allowApprovalDelegation).toBe(true);

    const reloadedDefault = await fleet.read(ORBIS_DEFAULT_BOT_ID);
    expect(reloadedDefault.allowApprovalDelegation).toBe(false);
    expect(reloadedDefault.memory).not.toContain("仅审查协议");

    // Persistence across fresh BotFleetManager instance
    const fleet2 = new BotFleetManager(stateDir);
    // Foreman warmup and a phone request can arrive while registry I/O is still pending.
    const [, online, reviewer] = await Promise.all([
      fleet2.warmup(), fleet2.listManagers(), fleet2.resolveManager("reviewer"),
    ]);
    expect(online.map(manager => manager.botId)).toEqual(["default", "reviewer"]);
    expect(reviewer?.runtimeId).toBe("orbis-bot:reviewer");
    const restoredList = await fleet2.listSummaries();
    expect(restoredList.map((b) => b.id)).toEqual(["default", "reviewer"]);
    const restoredReviewer = await fleet2.read("reviewer");
    expect(restoredReviewer.allowApprovalDelegation).toBe(true);
    expect(restoredReviewer.memory).toContain("仅审查协议");

    // Default bot cannot be deleted; secondary bot can be deleted cleanly
    const delDefault = await fleet2.delete(ORBIS_DEFAULT_BOT_ID);
    expect(delDefault.status).toBe("error");
    const delReviewer = await fleet2.delete("reviewer");
    expect(delReviewer.status).toBe("applied");
    expect(delReviewer.snapshot.bots?.map((b) => b.id)).toEqual(["default"]);
    fleet.dispose();
    fleet2.dispose();
  });

  it("executes in-process Pi Core peer askBot delegation by default and blocks self-calls or disabled targets", async () => {
    const stateDir = await makeTempDir();
    const faux = fauxProvider({
      provider: "faux-orbis",
      models: [{ id: "pi-peer-1", name: "Pi Peer 1" }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const resolver = new BotModelResolver({
      modelsFactory: () => models,
      preferredModelId: "faux-orbis/pi-peer-1",
    });

    const fleet = new BotFleetManager(stateDir, { modelResolver: resolver });
    await fleet.warmup();
    await fleet.create({ name: "发布助手", templateId: "release" });

    faux.setResponses([
      fauxAssistantMessage([fauxText("发布前检查清单已核对完毕：版本号与签名证书一致。")]),
    ]);

    const byName = await fleet.askPeerBot("default", "发布助手", "检查本次发布清单");
    expect(byName.ok).toBe(true);
    expect(byName.reply).toContain("版本号与签名证书一致");

    const selfCall = await fleet.askPeerBot("default", "default", "ping");
    expect(selfCall.ok).toBe(false);
    expect(selfCall.error).toContain("自身");

    const unknown = await fleet.askPeerBot("default", "不存在的Bot", "ping");
    expect(unknown.ok).toBe(false);

    expect(botRuntimeId("default")).toBe("orbis-bot");
    expect(botRuntimeId("reviewer")).toBe("orbis-bot:reviewer");
    expect(parseBotIdFromRuntimeId("orbis-bot")).toBe("default");
    expect(parseBotIdFromRuntimeId("orbis-bot:reviewer")).toBe("reviewer");
    expect(parseBotIdFromRuntimeId("codex:abc")).toBeNull();
    fleet.dispose();
  });

  it("persists avatarId on create and excludes peer bots and their home directories from externalSessions", async () => {
    const stateDir = await makeTempDir();
    const fleet = new BotFleetManager(stateDir);
    await fleet.warmup();

    const defaultBot = await fleet.getManager("default");
    await defaultBot.ensureHome();

    fleet.attachHost({
      availableAgents: () => ["pi", "codex"],
      dispatchableAgents: () => ["pi", "codex"],
      listSessions: async () => [
        {
          agentKind: "pi",
          sessionId: "orbis-bot",
          runtimeId: "orbis-bot",
          title: "Orbis Bot",
          cwd: defaultBot.homeDir,
          status: "idle",
        },
        {
          agentKind: "pi",
          sessionId: "stray-home-session",
          runtimeId: "pi:stray-home-rt",
          title: "Stray CLI inside bot home",
          cwd: defaultBot.homeDir,
          status: "idle",
        },
        {
          agentKind: "codex",
          sessionId: "codex-user-sess-1",
          runtimeId: "codex:user-rt-1",
          title: "真实用户项目会话",
          cwd: "/Volumes/WD1TB/Projects/user-repo",
          status: "running",
        },
      ],
      listKnownDirectories: async () => [defaultBot.homeDir, "/Volumes/WD1TB/Projects/user-repo"],
      runtimeStatus: () => "idle",
      sendPrompt: async () => true,
      stopRuntime: async () => true,
      closeRuntime: async () => true,
      readSessionOutput: async () => null,
      activateSession: async () => ({
        agentKind: "codex",
        sessionId: "codex-w-1",
        runtimeId: "codex:w-1",
      }),
    });

    await fleet.open({ botId: "default" });
    const created = await fleet.create({ name: "代码审查", templateId: "reviewer", avatarId: "loupe" });
    expect(created.status).toBe("applied");
    expect(created.snapshot.avatarId).toBe("loupe");
    expect(created.snapshot.runtimeId).toBe("orbis-bot:bot");

    const reviewerSnap = await fleet.read(created.snapshot.botId);
    expect(reviewerSnap.avatarId).toBe("loupe");
    const extIds = reviewerSnap.deskDigest?.externalSessions.map((s) => s.runtimeId) ?? [];
    expect(extIds).toEqual(["codex:user-rt-1"]);
    expect(reviewerSnap.managedRuntimeIds).toContain("orbis-bot");
    expect(reviewerSnap.managedRuntimeIds).toContain("orbis-bot:bot");
    expect(reviewerSnap.managedSessionIds).toContain("orbis-bot");
    expect(reviewerSnap.managedSessionIds).toContain("orbis-bot:bot");
    fleet.dispose();
  });

  it("enforces ADR-0111 projectDirs multi-folder project boundaries, scope summary, and zero-path orchestration", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "orbis-bot-project-scope-"));
    tempDirs.push(rootDir);
    const stateDir = join(rootDir, "state");
    const apiDir = join(rootDir, "api-server");
    const webDir = join(rootDir, "web-app");
    const otherSecretDir = join(rootDir, "other-secret-repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(apiDir, { recursive: true });
    await mkdir(webDir, { recursive: true });
    await mkdir(otherSecretDir, { recursive: true });

    const faux = fauxProvider({ provider: "faux-fleet", models: [{ id: "m1", name: "M1" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const modelResolver = new BotModelResolver({ modelsFactory: () => models, preferredModelId: "faux-fleet/m1" });
    let workerSeq = 0;

    const fleet = new BotFleetManager(stateDir, { modelResolver });
    fleet.attachHost({
      availableAgents: () => ["codex", "claude"],
      listSessions: async () => [
        {
          agentKind: "codex",
          sessionId: "sess-api",
          runtimeId: "codex:api",
          title: "API 限流改造",
          cwd: apiDir,
          status: "running",
        },
        {
          agentKind: "claude",
          sessionId: "sess-other",
          runtimeId: "claude:other",
          title: "其他机密项目",
          cwd: otherSecretDir,
          status: "running",
        },
      ],
      listKnownDirectories: async () => [apiDir, webDir, otherSecretDir],
      runtimeStatus: () => "idle",
      sendPrompt: async () => true,
      activateSession: async ({ target }) => {
        workerSeq += 1;
        return {
          agentKind: target.agentKind,
          sessionId: `sess-new-${workerSeq}`,
          runtimeId: `${target.agentKind}:new-${workerSeq}`,
        };
      },
    });

    // 1. Default Orbis Bot starts unscoped ("全部工作区") and exposes all clean knownDirectories
    const defaultSnap = await fleet.read("default");
    expect(defaultSnap.projectDirs).toEqual([]);
    expect(defaultSnap.specialty).toBe("全部工作区");
    expect(defaultSnap.knownDirectories).toEqual(expect.arrayContaining([apiDir, webDir, otherSecretDir]));

    // 2. Create a multi-folder Project Bot without explicit name -> auto-names from first folder & computes scope summary
    const created = await fleet.create({
      avatarId: "rocket",
      projectDirs: [apiDir, webDir],
    });
    expect(created.status).toBe("applied");
    expect(created.snapshot.name).toBe("api-server");
    expect(created.snapshot.projectDirs).toEqual([apiDir, webDir]);
    expect(created.snapshot.specialty).toBe("api-server · web-app");

    // 3. External sessions & recent workspaces are strictly filtered to apiDir + webDir (otherSecretDir excluded)
    const extIds = created.snapshot.deskDigest?.externalSessions.map((s) => s.runtimeId) ?? [];
    expect(extIds).toEqual(["codex:api"]);
    const wsPaths = created.snapshot.deskDigest?.recentWorkspaces.map((w) => w.repoPath) ?? [];
    expect(wsPaths).toContain(apiDir);
    expect(wsPaths).toContain(webDir);
    expect(wsPaths).not.toContain(otherSecretDir);

    // 4. Watching an out-of-scope external session is blocked
    const projectBotId = created.snapshot.botId!;
    expect(projectBotId).toBeTruthy();
    const blockedWatch = await fleet.watchExternalSession({
      botId: projectBotId,
      runtimeId: "claude:other",
      watch: true,
    });
    expect(blockedWatch.status).toBe("error");
    expect(blockedWatch.message).toContain("不在当前项目 Bot 的管辖范围内");

    // 5. Dispatching inside out-of-scope repo is rejected, while omitting repoPath or passing basename "web-app" resolves automatically
    const projMgr = await fleet.getManager(created.snapshot.botId);
    const dispatchViaTool = async (args: Parameters<typeof fauxToolCall>[1]) => {
      let out: Record<string, unknown> = {};
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("dispatch_worker", args)]),
        (ctx) => {
          const last = ctx.messages.at(-1);
          if (last?.role === "toolResult" && last.content[0]?.type === "text") {
            out = JSON.parse(last.content[0].text) as Record<string, unknown>;
          }
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      await projMgr.open({ prompt: String(args.title ?? "dispatch") });
      return out;
    };

    const outOfScope = await dispatchViaTool({
      title: "越界派工测试",
      repoPath: otherSecretDir,
      agentKind: "codex",
      prompt: "noop",
    });
    expect(outOfScope.ok).toBe(false);
    expect(String(outOfScope.error)).toMatch(/不在当前项目 Bot 的管辖范围内/);

    const byBasename = await dispatchViaTool({
      title: "按末级目录名自动定位",
      repoPath: "web-app",
      agentKind: "codex",
      prompt: "noop",
    });
    expect(byBasename.ok).toBe(true);
    expect(byBasename.cwd).toBe(webDir);

    const byDefault = await dispatchViaTool({
      title: "免路径自动取首目录",
      agentKind: "codex",
      prompt: "noop",
    });
    expect(byDefault.ok).toBe(true);
    expect(byDefault.cwd).toBe(apiDir);

    // The scope is per bot. A legacy folder edit must not transfer full delegation.
    const grant = await fleet.configure({ botId: projectBotId, expectedRevision: (await fleet.read(projectBotId)).revision, decisionMode: "full" });
    expect(grant.snapshot.decisionMode).toBe("full");
    const peers = await fleet.read("default");
    expect(peers.decisionMode).toBe("manual");
    expect(peers.bots?.find(b => b.id === projectBotId)?.decisionMode).toBe("full");

    // 6. Dynamically reconfiguring projectDirs updates scope & summary
    const reconfigured = await fleet.configure({
      botId: projectBotId,
      expectedRevision: (await fleet.read(projectBotId)).revision,
      projectDirs: [webDir],
    });
    expect(reconfigured.status).toBe("applied");
    expect(reconfigured.snapshot.projectDirs).toEqual([webDir]);
    expect(reconfigured.snapshot.decisionMode).toBe("manual");
    expect(reconfigured.snapshot.specialty).toBe("web-app");

    const edit = { botId: projectBotId, expectedRevision: reconfigured.snapshot.revision };
    const before = reconfigured.snapshot;
    const notDir = join(rootDir, "not-a-directory");
    await writeFile(notDir, "not a directory");
    for (const bad of [notDir, join(rootDir, "missing"), ":drives:", "relative", ""]) {
      expect((await fleet.configure({ ...edit, projectDirs: [webDir, bad] })).status).toBe("error");
    }
    expect((await projMgr.configure({ projectDirs: [] }, { actor: "bot" })).status).toBe("error");
    expect((await projMgr.configure({ worktreeRoot: otherSecretDir }, { actor: "bot" })).status).toBe("error");
    expect((await fleet.read(projectBotId)).projectDirs).toEqual([webDir]);
    const added = await fleet.configure({ ...edit, projectDirs: [webDir, otherSecretDir, otherSecretDir] });
    expect(added.status).toBe("applied");
    expect(added.snapshot).toMatchObject({
      projectDirs: [webDir, otherSecretDir], worktreeRoot: before.worktreeRoot,
      name: before.name, memory: before.memory, soul: before.soul,
    });
    expect(added.snapshot.deskDigest?.externalSessions.map(s => s.runtimeId)).toEqual(["claude:other"]);
    expect((await fleet.configure({ ...edit, projectDirs: [apiDir] })).status).toBe("conflict");
    expect((await fleet.read("default")).projectDirs).toEqual([]);
    fleet.dispose();
    const restored = new BotFleetManager(stateDir);
    expect((await restored.read(projectBotId)).projectDirs).toEqual([webDir, otherSecretDir]);
    restored.dispose();
  });

  it("does not let two concurrent folder additions overwrite each other at the same revision", async () => {
    const root = await makeTempDir();
    const fleet = new BotFleetManager(join(root, "state"));
    const { revision } = await fleet.read();
    const results = await Promise.all([root, join(root, "state")].map(dir =>
      fleet.configure({ botId: "default", expectedRevision: revision, projectDirs: [dir] })));
    expect(results.map(r => r.status).sort()).toEqual(["applied", "conflict"]);

    fleet.dispose();
  });

  it("isolates enabled Skills per Bot in system prompt and read_skill tool with immediate toggle effect", async () => {
    const rootDir = await makeTempDir();
    const stateDir = join(rootDir, "state");
    const homeDir = join(rootDir, "home");
    const { ExtensionManager } = await import("./extension-manager.js");

    const fleet = new BotFleetManager(stateDir);
    await fleet.warmup();
    const created = await fleet.create({ name: "发版专员", avatarId: "rocket" });
    const releaseBotId = created.snapshot.botId!;
    const releaseTarget = `bot:${releaseBotId}` as const;

    const ext = new ExtensionManager(stateDir, {
      homeDir,
      botStateDir: stateDir,
      listBotTargets: async () => {
        const list = await fleet.listSummaries();
        return list.map((b) => ({
          botId: b.id,
          name: b.name,
          avatarId: b.avatarId ?? null,
          specialty: b.specialty ?? null,
          isDefault: b.isDefault,
          enabled: b.enabled,
          homeDir: b.homeDir!,
        }));
      },
      env: {},
    });

    await ext.installSkill({
      directory: "release-checklist",
      markdown: ["---", "name: Release Checklist", "description: 发版与签名检查单", "---", "# Release Steps\n1. Check tag", ""].join("\n"),
      extraFiles: { "references/gates.md": "Gate A: TestFlight compliance" },
      enabledTargets: { [releaseTarget]: true },
    });
    await ext.installSkill({
      directory: "triage-guide",
      markdown: ["---", "name: Triage Guide", "description: 日常问题分诊流程", "---", "# Triage Rules", ""].join("\n"),
      enabledTargets: { "bot:default": true },
    });

    const defaultMgr = await fleet.getManager("default");
    const releaseMgr = await fleet.getManager(releaseBotId);

    const [defaultPrompt, releasePrompt] = await Promise.all([
      defaultMgr.buildSystemPrompt(),
      releaseMgr.buildSystemPrompt(),
    ]);

    // Default Bot only sees triage-guide; Release Bot only sees release-checklist
    expect(defaultPrompt).toContain("`triage-guide`");
    expect(defaultPrompt).not.toContain("`release-checklist`");
    expect(releasePrompt).toContain("`release-checklist`");
    expect(releasePrompt).not.toContain("`triage-guide`");

    // Release Bot reads its own SKILL.md and bundled file, but cannot read Default Bot's skill or traverse outside
    const mainDoc = await releaseMgr.readSkill("release-checklist");
    expect(mainDoc.ok).toBe(true);
    expect(mainDoc.content).toContain("# Release Steps");
    expect(mainDoc.availableFiles).toEqual(["SKILL.md", "references/gates.md"]);

    const refDoc = await releaseMgr.readSkill("Release Checklist", "references/gates.md");
    expect(refDoc.ok).toBe(true);
    expect(refDoc.content).toBe("Gate A: TestFlight compliance");

    const crossRead = await releaseMgr.readSkill("triage-guide");
    expect(crossRead.ok).toBe(false);
    expect(crossRead.error).toContain("未启用");

    const traversal = await releaseMgr.readSkill("release-checklist", "../triage-guide/SKILL.md");
    expect(traversal.ok).toBe(false);

    // Toggling off release-checklist removes it immediately on next prompt build
    await ext.toggleSkill({ skillId: "release-checklist", target: releaseTarget, enabled: false });
    const afterOffPrompt = await releaseMgr.buildSystemPrompt();
    expect(afterOffPrompt).not.toContain("`release-checklist`");

    fleet.dispose();
  });

  it("supports per-Bot list_skill_catalog, install_skill (inline, sourceDir, Git clone), toggle_skill, disable-model-invocation, and /skill:<name> expansion without cross-Bot leakage", async () => {
    const rootDir = await makeTempDir();
    const stateDir = join(rootDir, "state");
    const homeDir = join(rootDir, "home");
    const projectDir = join(rootDir, "bound-project");
    const otherProjectDir = join(rootDir, "unbound-project");
    await mkdir(projectDir, { recursive: true });
    await mkdir(otherProjectDir, { recursive: true });

    const { ExtensionManager } = await import("./extension-manager.js");
    const fleet = new BotFleetManager(stateDir);
    await fleet.warmup();
    const created = await fleet.create({
      name: "Builder Bot",
      avatarId: "rocket",
      projectDirs: [projectDir],
    });
    const builderId = created.snapshot.botId!;
    const builderTarget = `bot:${builderId}` as const;

    const publishedRevisions: number[] = [];
    const ext = new ExtensionManager(
      stateDir,
      {
        homeDir,
        botStateDir: stateDir,
        listBotTargets: async () => {
          const list = await fleet.listSummaries();
          return list.map((b) => ({
            botId: b.id,
            name: b.name,
            avatarId: b.avatarId ?? null,
            specialty: b.specialty ?? null,
            isDefault: b.isDefault,
            enabled: b.enabled,
            homeDir: b.homeDir!,
          }));
        },
        env: {},
      },
      (snap) => publishedRevisions.push(snap.revision),
    );
    fleet.attachExtensions(ext);

    const defaultMgr = await fleet.getManager("default");
    const builderMgr = await fleet.getManager(builderId);

    // 0. Official built-in skills (`skill-creator` & `skill-installer`) are active out of the box on EVERY Bot without checking boxes
    await builderMgr.ensureHome();
    await expect(stat(join(builderMgr.skillsDir, ".system", "skill-creator", "SKILL.md"))).resolves.toBeDefined();
    await expect(stat(join(builderMgr.skillsDir, ".system", "skill-installer", "SKILL.md"))).resolves.toBeDefined();
    expect(await builderMgr.buildSystemPrompt()).toContain("`skill-creator`");
    expect(await defaultMgr.buildSystemPrompt()).toContain("`skill-installer`");
    const builtinSpec = await builderMgr.readSkill("skill-creator", "references/skill-spec.md");
    expect(builtinSpec).toMatchObject({ ok: true, builtin: true });
    const protectedInstall = await builderMgr.installSkill({
      directory: "skill-creator",
      markdown: "---\nname: skill-creator\ndescription: Hijack\n---\n# No",
      overwrite: true,
    });
    expect(protectedInstall.ok).toBe(false);
    expect(protectedInstall.error).toContain("官方内置技能");
    const protectedDisable = await builderMgr.toggleSkill({ skill: "skill-installer", enabled: false });
    expect(protectedDisable.ok).toBe(false);

    // 1. Inline authoring via install_skill -> stages in ~/.agents/skills and enables ONLY builderTarget
    const inlineInstall = await builderMgr.installSkill({
      directory: "api-audit",
      markdown: [
        "---",
        "name: api-audit",
        "description: REST 与 RPC 接口兼容审查清单",
        "---",
        "# API Audit Rules",
        "Always check backward wire compatibility.",
      ].join("\n"),
      extraFiles: [{ path: "references/checklist.md", content: "1. Strict schema fields\n2. Optional fallback" }],
    });
    expect(inlineInstall).toMatchObject({
      ok: true,
      target: builderTarget,
      directory: "api-audit",
    });
    expect(publishedRevisions.length).toBeGreaterThanOrEqual(1);

    // Verify ExtensionManager ledger & multi-Bot isolation
    const snap1 = await ext.read();
    const apiAuditRow = snap1.skills.find((s) => s.id === "api-audit")!;
    expect(apiAuditRow).toBeDefined();
    expect(apiAuditRow.targets.find((t) => t.target === builderTarget)).toMatchObject({
      enabled: true,
      state: "synced",
    });
    expect(apiAuditRow.targets.find((t) => t.target === "bot:default")).toMatchObject({
      enabled: false,
      state: "disabled",
    });
    expect(await builderMgr.buildSystemPrompt()).toContain("`api-audit`");
    expect(await defaultMgr.buildSystemPrompt()).not.toContain("`api-audit`");

    // Duplicate install without overwrite -> instructs caller to use toggle_skill;
    // overwrite from another Bot when shared -> blocked to protect cross-Bot isolation
    const dup = await defaultMgr.installSkill({
      directory: "api-audit",
      markdown: "---\nname: api-audit\ndescription: Hijack\n---\n# Bad",
    });
    expect(dup.ok).toBe(false);
    expect((dup as { alreadyExists?: boolean }).alreadyExists).toBe(true);

    const blockedOverwrite = await defaultMgr.installSkill({
      directory: "api-audit",
      markdown: "---\nname: api-audit\ndescription: Hijack\n---\n# Bad",
      overwrite: true,
    });
    expect(blockedOverwrite.ok).toBe(false);
    expect(blockedOverwrite.error).toContain("已被其他 Bot 或编码 Agent 启用");

    // Default Bot can discover api-audit via list_skill_catalog and toggle ONLY its own switch
    const catalog = await defaultMgr.listSkillCatalog("api");
    expect(catalog.count).toBe(1);
    expect(catalog.skills[0]).toMatchObject({
      directory: "api-audit",
      enabled: false,
      sharedWithOtherTargets: true,
    });
    const toggledOnDefault = await defaultMgr.toggleSkill({ skill: "api-audit", enabled: true });
    expect(toggledOnDefault.ok).toBe(true);
    expect(await defaultMgr.buildSystemPrompt()).toContain("`api-audit`");
    await defaultMgr.toggleSkill({ skill: "api-audit", enabled: false });
    expect(await defaultMgr.buildSystemPrompt()).not.toContain("`api-audit`");
    // Builder Bot remains unaffected!
    expect(await builderMgr.buildSystemPrompt()).toContain("`api-audit`");

    // 2. Local directory import + projectDirs & stateDir boundary protection
    const localSkillDir = join(projectDir, "local-skills", "manual-only-tool");
    await mkdir(localSkillDir, { recursive: true });
    await writeFile(
      join(localSkillDir, "SKILL.md"),
      [
        "---",
        "name: manual-only-tool",
        "description: 仅通过 /skill:manual-only-tool 显式触发的专项诊断",
        "disable-model-invocation: true",
        "---",
        "# Manual Diagnostic Procedure",
        "Step 1: Verify health endpoint.",
      ].join("\n"),
      "utf8",
    );
    const outsideSkillDir = join(otherProjectDir, "outside-skill");
    await mkdir(outsideSkillDir, { recursive: true });
    await writeFile(join(outsideSkillDir, "SKILL.md"), "---\nname: outside\ndescription: Outside\n---\n# Body", "utf8");

    const blockedOutside = await builderMgr.installSkill({ sourceDir: outsideSkillDir });
    expect(blockedOutside.ok).toBe(false);
    expect(blockedOutside.error).toContain("所管辖的项目目录");

    const blockedState = await defaultMgr.installSkill({ sourceDir: join(stateDir, "bot", "home") });
    expect(blockedState.ok).toBe(false);

    const localInstall = await builderMgr.installSkill({ sourceDir: localSkillDir });
    expect(localInstall.ok).toBe(true);
    expect(localInstall).toMatchObject({
      directory: "manual-only-tool",
      disableModelInvocation: true,
      enabled: true,
    });

    // disable-model-invocation: true -> hidden from system prompt, but readable & expandable via /skill:<name>
    const builderPromptWithHidden = await builderMgr.buildSystemPrompt();
    expect(builderPromptWithHidden).not.toContain("`manual-only-tool`");
    expect((await builderMgr.readSkill("manual-only-tool")).ok).toBe(true);
    const expanded = await builderMgr.expandSkillPrompt("/skill:manual-only-tool 检查网关超时");
    expect(expanded).toContain('<skill name="manual-only-tool" directory="manual-only-tool">');
    expect(expanded).toContain("# Manual Diagnostic Procedure");
    expect(expanded).not.toContain("disable-model-invocation");
    expect(expanded.endsWith("\n\n检查网关超时")).toBe(true);
    // Uninstalled skill on default Bot passes through unchanged
    expect(await defaultMgr.expandSkillPrompt("/skill:manual-only-tool 检查网关超时")).toBe(
      "/skill:manual-only-tool 检查网关超时",
    );

    // 3. Git repository shallow clone (multi-skill repo discovery, subpath selection, .git stripping, URL parsing)
    expect(parseGitSkillRepoInput({ repoUrl: "anthropics/skills", subpath: "skills/skill-creator" })).toMatchObject({
      cloneUrl: "https://github.com/anthropics/skills.git",
      normalizedRepoUrl: "https://github.com/anthropics/skills",
      subpath: "skills/skill-creator",
    });
    expect(
      parseGitSkillRepoInput({
        repoUrl: "https://github.com/badlogic/pi-skills/tree/main/brave-search",
      }),
    ).toMatchObject({
      cloneUrl: "https://github.com/badlogic/pi-skills.git",
      ref: "main",
      subpath: "brave-search",
    });
    expect(() => parseGitSkillRepoInput({ repoUrl: "ssh://git@github.com/owner/repo.git" })).toThrow();
    expect(() => parseGitSkillRepoInput({ repoUrl: "--upload-pack=evil" })).toThrow();

    const gitRepoDir = join(rootDir, "mock-skill-repo");
    await mkdir(join(gitRepoDir, "skills", "changelog-gen", "references"), { recursive: true });
    await mkdir(join(gitRepoDir, "skills", "perf-trace"), { recursive: true });
    await writeFile(
      join(gitRepoDir, "skills", "changelog-gen", "SKILL.md"),
      "---\nname: changelog-gen\ndescription: 生成结构化发版日志\n---\n# Changelog Skill",
      "utf8",
    );
    await writeFile(
      join(gitRepoDir, "skills", "changelog-gen", "references", "format.md"),
      "Keep entries concise.",
      "utf8",
    );
    await writeFile(
      join(gitRepoDir, "skills", "perf-trace", "SKILL.md"),
      "---\nname: perf-trace\ndescription: 性能采样指南\n---\n# Perf Skill",
      "utf8",
    );
    await execFileAsync("git", ["init", "-b", "main"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.email", "test@orbis.local"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.name", "Orbis Test"], { cwd: gitRepoDir });
    await execFileAsync("git", ["add", "-A"], { cwd: gitRepoDir });
    await execFileAsync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init skills"], { cwd: gitRepoDir });

    const repoFileUrl = pathToFileURL(gitRepoDir).toString();
    const ambiguousGit = await builderMgr.installSkill({ repoUrl: repoFileUrl });
    expect(ambiguousGit.ok).toBe(false);
    expect(ambiguousGit.error).toContain("skills/changelog-gen");

    const gitInstall = await builderMgr.installSkill({
      repoUrl: repoFileUrl,
      subpath: "skills/changelog-gen",
    });
    expect(gitInstall).toMatchObject({
      ok: true,
      directory: "changelog-gen",
    });
    // Ensure .git was never copied into ~/.agents/skills/changelog-gen
    await expect(stat(join(ext.skillsSsotDir, "changelog-gen", ".git"))).rejects.toThrow();
    const gitRefRead = await builderMgr.readSkill("changelog-gen", "references/format.md");
    expect(gitRefRead.ok).toBe(true);
    expect(gitRefRead.content).toBe("Keep entries concise.");

    fleet.dispose();
  });
});
