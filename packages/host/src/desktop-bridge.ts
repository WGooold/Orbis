import { createInterface } from "node:readline";
import { DesktopRuntime, type DesktopSettings } from "./desktop-runtime.js";
import { ExtensionError } from "./extension-manager.js";
import { BotError } from "./bot-manager.js";
import { ProviderError } from "./provider-manager.js";
import { classifyAgySetupError } from "./agy-setup-error.js";
import { join } from "node:path";
import { AgentStateRangeRequestSchema } from "@orbis/protocol";
import { DesktopCommandLanes } from "./desktop-command-lanes.js";
import { loadDesktopQa } from "./desktop-qa.js";

// stdout is exclusively a JSON-lines pipe to the parent Qt process. Host diagnostics use events or stderr.
const output = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value)}\n`); };
console.log = (...values: unknown[]) => console.error(...values);
const providerTestRoot = process.env.ORBIS_PROVIDER_TEST_ROOT;
const qa = await loadDesktopQa(process.env);
const providerPaths = qa ? { codex: join(qa.home, ".codex"), pi: join(qa.home, ".pi", "agent"), dsh: join(qa.home, ".dsh"), claude: join(qa.home, ".claude") }
  : providerTestRoot ? { codex: join(providerTestRoot, "codex"), pi: join(providerTestRoot, "pi"), dsh: join(providerTestRoot, "dsh") } : undefined;
const runtime = new DesktopRuntime(output, process.env.ORBIS_HOST_STATE_DIR, providerPaths, qa);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
// HOST-LANE-01: connect / pause / pair no longer wait behind a slow Agent detection; see desktop-command-lanes.ts.
const commands = new DesktopCommandLanes();
let closing = false;
let installCancellation = 0;
let agyLoginCancellation = 0;
input.on("line", line => {
  if (line.length > 65_536) return;
  try {
    const parsed = JSON.parse(line) as { id?: number; method?: string };
    const method = Number.isSafeInteger(parsed.id) ? parsed.method : undefined;
    if (method === "shutdown") { runtime.shutdownGeminiMcp(); runtime.cancelAgySetup(); void runtime.cancelClaudeLogin().catch(() => {}); }
    if (method === "shutdown" || method === "cancelInstall") { installCancellation += 1; runtime.cancelInstall(); }
    // Cancellation must bypass the serialized queue; a native browser sign-in may be waiting on the user.
    if (method === "agy.setup.login.cancel") {
      agyLoginCancellation += 1;
      const { id } = parsed;
      void runtime.cancelAgyLogin().then(
        () => output({ id, result: {} }),
        err => output({ id, error: "Antigravity CLI 设置失败", code: classifyAgySetupError(method, err) }),
      );
      return;
    }
    if (method === "provider.claude.login.cancel") {
      const { id } = parsed;
      void runtime.cancelClaudeLogin().then(
        () => output({ id, result: {} }),
        err => output({ id, error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
    if (method === "cancelInstall") {
      const request = JSON.parse(line) as { id: number };
      output({ id: request.id, result: {} });
      return;
    }
  } catch { /* Normal request handling reports malformed JSON below. */ }
  const cancellationAtEnqueue = installCancellation;
  const agyCancellationAtEnqueue = agyLoginCancellation;
  let lane = "";
  try { const parsed = JSON.parse(line) as { method?: unknown }; if (typeof parsed.method === "string") lane = parsed.method; }
  catch { /* Malformed JSON is reported in order with the other exclusive commands. */ }
  void commands.enqueue(lane, async () => {
    let request: { id: number; method: string; params?: Record<string, unknown> } | undefined;
    try {
      request = JSON.parse(line) as typeof request;
      if (!request || !Number.isSafeInteger(request.id) || typeof request.method !== "string") throw new Error("Invalid request");
      if (["installAll", "activateInstallation", "updateAgent"].includes(request.method) && cancellationAtEnqueue !== installCancellation) throw new Error("安装已取消");
      if (request.method.startsWith("agy.setup.login.") && agyCancellationAtEnqueue !== agyLoginCancellation) throw new Error("登录已取消");
      const p = request.params ?? {};
      let result: unknown = {};
      switch (request.method) {
        case "initialize": result = await runtime.initialize({
          claudeIntegrationEnabled: p.claudeIntegrationEnabled !== false,
          geminiMcpAdminEnabled: p.geminiMcpAdminEnabled === true,
          ...(typeof p.geminiMcpAgentOrchestrationEnabled === "boolean"
            ? { geminiMcpAgentOrchestrationEnabled: p.geminiMcpAgentOrchestrationEnabled }
            : {}),
          dshEnabled: p.dshEnabled === true, codexEnabled: p.codexEnabled === true,
          piIntegrationEnabled: p.piIntegrationEnabled === true, legacyClaudeEnabled: p.legacyClaudeEnabled === true,
          ...(typeof p.legacyKimiEnabled === "boolean" ? { kimiCodeEnabled: p.legacyKimiEnabled } : {}),
          ...(p.agyAuth && typeof p.agyAuth === "object" ? { agyAuth: p.agyAuth } : {}),
          ...(p.agentEntryOverrides && typeof p.agentEntryOverrides === "object"
            ? { agentEntryOverrides: p.agentEntryOverrides as NonNullable<DesktopSettings["agentEntryOverrides"]> } : {}),
        }); break;
        case "detect": result = await runtime.detect(p, p.checkLatest === true); break;
        case "state.read": {
          const domains = p.domains;
          if (domains !== undefined && (!Array.isArray(domains) || domains.length > 32 || domains.some(value => typeof value !== "string" || value.length > 64))) throw new Error("Invalid state domains");
          result = await runtime.readState(domains as string[] | undefined); break;
        }
        case "state.range": {
          const range = AgentStateRangeRequestSchema.parse({ type: "agent.state.range.request", requestId: "desktop:host-range", ...p });
          result = await runtime.readRange(range); break;
        }
        case "resources.read": result = await runtime.readResources(p.force === true); break;
        case "resources.action": result = await runtime.runResourceAction(p); break;
        case "usage.read": result = await runtime.readTokenUsage({
          ...(typeof p.range === "string" ? { range: p.range } : {}),
          ...(typeof p.agent === "string" ? { agent: p.agent } : {}),
          ...(typeof p.model === "string" ? { model: p.model } : {}),
          ...(typeof p.sync === "boolean" ? { sync: p.sync } : {}),
          ...(typeof p.forceSync === "boolean" ? { forceSync: p.forceSync } : {}),
          ...(typeof p.minSyncIntervalMs === "number" && Number.isFinite(p.minSyncIntervalMs)
            ? { minSyncIntervalMs: p.minSyncIntervalMs }
            : {}),
        }); break;
        case "usage.sync": result = await runtime.syncTokenUsage({
          ...(typeof p.range === "string" ? { range: p.range } : {}),
          ...(typeof p.agent === "string" ? { agent: p.agent } : {}),
          ...(typeof p.model === "string" ? { model: p.model } : {}),
          forceSync: p.force === true || p.forceSync === true,
        }); break;
        case "agent.enablement.read": result = await runtime.readAgentEnablement(); break;
        case "agent.enablement.write": {
          const { scoped, ...choice } = p;
          result = await runtime.setAgentEnablement(choice, scoped === true); break;
        }
        case "agent.enablement.writeBatch": result = await runtime.setAgentEnablementBatch(p); break;
        case "agy.setup.verify": result = await runtime.checkAgyCredential(Object.hasOwn(p, "auth") ? p.auth : p.key); break;
        case "agy.setup.apply": result = await runtime.applyAgyCredential(Object.hasOwn(p, "auth") ? p.auth : p.key, {
          ...(typeof p.accountId === "string" && p.accountId ? { accountId: p.accountId } : {}),
          ...(typeof p.label === "string" && p.label ? { label: p.label } : {}),
          ...(p.addAccount === true ? { addAccount: true } : {}),
        }); break;
        case "agy.setup.login.start": result = await runtime.startAgyLogin(p.auth, {
          ...(p.addAccount === true ? { addAccount: true } : {}),
          ...(typeof p.targetId === "string" && p.targetId ? { targetId: p.targetId } : {}),
          ...(typeof p.label === "string" && p.label ? { label: p.label } : {}),
        }); break;
        case "agy.setup.login.complete": result = await runtime.completeAgyLogin(p.code); break;
        case "agy.setup.logout": result = await runtime.logoutAgyGoogle(); break;
        case "agy.setup.retry": result = await runtime.retryAgyCredential(); break;
        case "agy.accounts.list": result = await runtime.listAgyAccounts(); break;
        case "agy.accounts.select": result = await runtime.selectAgyAccount(String(p.accountId ?? "")); break;
        case "agy.accounts.rename": result = await runtime.renameAgyAccount(String(p.accountId ?? ""), String(p.label ?? "")); break;
        case "agy.accounts.remove": result = await runtime.removeAgyAccount(String(p.accountId ?? "")); break;
        case "agy.accounts.setKey": result = await runtime.hydrateAgyAccountKey(String(p.accountId ?? ""), String(p.apiKey ?? "")); break;
        case "openclaw.save": result = await runtime.saveOpenClaw(p.url, p.token, p.access, p.clearToken, p.auth); break;
        case "openclaw.config.read": result = await runtime.readOpenClawNativeSettings(); break;
        case "openclaw.config.apply": result = await runtime.applyOpenClawNativeSettings(p.ticket, p.changes); break;
        case "hermes.remote.save": result = await runtime.saveHermesRemote(p.host, p.port, p.profile); break;
        case "start": await runtime.start(p as DesktopSettings); break;
        case "stop": await runtime.stop(); break;
        case "pair": result = await runtime.pair(); break;
        case "cancelPair": runtime.cancelPair(); break;
        case "revoke": await runtime.revoke(String(p.deviceId)); break;
        case "renameDevice": await runtime.renameDevice(String(p.deviceId), String(p.label)); break;
        case "rename": await runtime.renameHost(String(p.name)); break;
        case "hostRecoveryProof": result = await runtime.hostRecoveryProof({ hostId: String(p.hostId), challengeId: String(p.challengeId), relayPub: String(p.relayPub) }); break;
        case "replaceIdentity": result = await runtime.replaceIdentity(); break;
        case "updateAgent": result = await runtime.updateAgent(String(p.kind)); break;
        case "installAll": result = await runtime.installAll(String(p.action)); break;
        case "activateInstallation": result = await runtime.activateInstallation(String(p.kind), String(p.id)); break;
        case "selectAgentEntry": result = await runtime.selectAgentEntry(p.kind, p.entry); break;
        case "selectCodexEntry": result = await runtime.selectCodexEntry(String(p.entry)); break;
        case "enableCodexTerminal": result = await runtime.enableCodexTerminal(String(p.runtimeRoot)); break;
        case "openCodeTuiTabs": result = await runtime.setOpenCodeTuiTabs(p.enabled); break;
        case "piIntegration": await runtime.setPiIntegration(p.enabled === true); break;
        case "claudeIntegration": await runtime.configureClaudeIntegration(p.enabled === true); break;
        case "piCommand": result = await runtime.piCommand(String(p.action)); break;
        case "provider.list": result = await runtime.listProviders(String(p.kind)); break;
        case "provider.reorder": result = await runtime.reorderProviders(String(p.kind), p.ids); break;
        case "provider.get": result = await runtime.getProvider(String(p.kind), String(p.id)); break;
        case "provider.draft": result = await runtime.providerDraft(String(p.kind), p.id ? String(p.id) : undefined, p.presetId ? String(p.presetId) : undefined); break;
        case "provider.presets": result = runtime.providerPresets(String(p.kind)); break;
        case "provider.preview": result = runtime.providerPreview(p); break;
        case "provider.codexPreferences": result = await runtime.codexPreferences(); break;
        case "provider.proxyStatus": result = await runtime.proxyStatus(); break;
        case "provider.saveProxyPreferences": result = await runtime.saveProxyPreferences(p); break;
        case "provider.resetProxyHealth": result = await runtime.resetProxyHealth(String(p.id)); break;
        case "provider.saveCodexPreferences": result = await runtime.saveCodexPreferences(p); break;
        case "provider.piDefault": result = await runtime.piDefaultProvider(); break;
        case "provider.check": result = await runtime.checkProvider(String(p.kind), String(p.id)); break;
        case "provider.models": result = await runtime.fetchProviderModels(p); break;
        case "provider.usage": result = await runtime.queryProviderUsage(String(p.kind), String(p.id)); break;
        case "provider.subscription": result = await runtime.querySubscription(String(p.kind), String(p.id)); break;
        case "provider.saveUsage": await runtime.saveProviderUsage(String(p.kind), String(p.id), p.script); break;
        case "provider.usageTemplate": result = await runtime.providerUsageTemplate(String(p.kind), String(p.id), String(p.template), String(p.baseUrl ?? "")); break;
        case "provider.oauth": result = await runtime.oauth(String(p.operation), String(p.accountId ?? ""), typeof p.displayName === "string" ? p.displayName : ""); break;
        case "provider.accounts.state": result = await runtime.accountsState(String(p.kind)); break;
        case "provider.accounts.select": result = await runtime.selectAccount(String(p.kind), typeof p.accountId === "string" && p.accountId ? p.accountId : null); break;
        case "provider.accounts.rename": result = await runtime.renameAccount(String(p.kind), String(p.accountId ?? ""), String(p.displayName ?? "")); break;
        case "provider.accounts.remove": result = await runtime.removeAccount(String(p.kind), String(p.accountId ?? "")); break;
        case "provider.autoSwitch.state": result = await runtime.autoSwitchState(); break;
        case "provider.autoSwitch.update": result = await runtime.updateAutoSwitch(p); break;
        case "provider.claude.login.start": result = await runtime.startClaudeLogin(typeof p.targetId === "string" && p.targetId ? p.targetId : undefined); break;
        case "provider.open": await runtime.openProvider(String(p.kind), String(p.id), typeof p.cwd === "string" ? p.cwd : undefined); break;
        case "provider.save": result = await runtime.mutateProvider(String(p.kind), "save", p); break;
        case "provider.switch": result = await runtime.mutateProvider(String(p.kind), "switch", p); break;
        case "provider.remove": result = await runtime.mutateProvider(String(p.kind), "remove", p); break;
        case "provider.default": result = await runtime.mutateProvider(String(p.kind), "default", p); break;
        case "provider.copy": result = await runtime.mutateProvider(String(p.kind), "copy", p); break;
        case "openAgent": await runtime.openAgent(String(p.kind), p.mode === undefined ? "setup" : String(p.mode), typeof p.cwd === "string" ? p.cwd : undefined); break;
        case "geminiWeb.openSetup": result = await runtime.openGeminiWebSetup(typeof p.browser === "string" ? p.browser : undefined); break;
        case "geminiWeb.updateExtension": result = await runtime.updateGeminiWebExtension(typeof p.browser === "string" ? p.browser : undefined); break;
        case "restartDshServer": await runtime.restartDshServer(); break;
        case "extensions.read": result = await runtime.readExtensions(); break;
        case "extensions.mcp.get": result = await runtime.getExtensionMcp(String(p.id ?? "")); break;
        case "extensions.mcp.save": result = await runtime.saveExtensionMcp(p); break;
        case "extensions.mcp.delete": result = await runtime.deleteExtensionMcp(String(p.id ?? ""), p.expectedRevision); break;
        case "extensions.mcp.toggle": result = await runtime.toggleExtensionMcp(p); break;
        case "extensions.skill.install": result = await runtime.installExtensionSkill(p); break;
        case "extensions.skill.delete": result = await runtime.deleteExtensionSkill(String(p.id ?? ""), p); break;
        case "extensions.skill.toggle": result = await runtime.toggleExtensionSkill(p); break;
        case "extensions.deployMode.set": result = await runtime.setExtensionDeployMode(p.mode, p.expectedRevision); break;
        case "extensions.import": result = await runtime.importExtensions(p); break;
        case "extensions.resync": result = await runtime.resyncExtensions(p); break;
        case "bot.read": result = await runtime.readBot(p); break;
        case "bot.item.preview": result = await runtime.readBotItemPreview(p); break;
        case "bot.create": result = await runtime.createBot(p); break;
        case "bot.delete": result = await runtime.deleteBot(p); break;
        case "bot.save": result = await runtime.saveBot(p); break;
        case "bot.reset": result = await runtime.resetBotSession(p); break;
        case "bot.item.dismiss": result = await runtime.dismissBotItem(p); break;
        case "bot.watch": result = await runtime.watchBotSession(p); break;
        case "bot.respond": result = await runtime.respondBotAction(p); break;
        case "bot.decision.respond": result = await runtime.respondBotDecision(p); break;
        case "bot.control": result = await runtime.controlBot(p); break;
        case "bot.connector.upsert": result = await runtime.upsertBotConnector(p); break;
        case "bot.connector.remove": result = await runtime.removeBotConnector(p); break;
        case "bot.connector.test": result = await runtime.testBotConnector(p); break;
        case "github.star.check": result = await runtime.checkGitHubStar(); break;
        case "github.star.put": result = await runtime.starGitHubRepo(); break;
        case "geminiMcp.status": result = runtime.geminiMcpStatus(); break;
        case "geminiMcp.setAdminEnabled": result = await runtime.setGeminiMcpAdminEnabled(p.enabled === true); break;
        case "geminiMcp.cancelAdminAuthorization": result = await runtime.cancelGeminiMcpAdminAuthorization(); break;
        case "geminiMcp.setEnabled": result = await runtime.setGeminiMcpEnabled(p.enabled === true); break;
        case "geminiMcp.setAgentOrchestrationEnabled": result = await runtime.setGeminiMcpAgentOrchestrationEnabled(p.enabled === true); break;
        case "geminiMcp.regeneratePairingCode": result = await runtime.regenerateGeminiMcpPairingCode(); break;
        case "geminiMcp.revokeGrants": result = await runtime.revokeGeminiMcpGrants(); break;
        case "geminiMcp.revokeClient": result = await runtime.revokeGeminiMcpClient(typeof p.clientId === "string" ? p.clientId : ""); break;
        case "desktopControl.read": result = await runtime.readDesktopControl(p.probe === true, p.restartIdleHelper === true); break;
        case "desktopControl.setPolicy": result = await runtime.setDesktopControlPolicy(p); break;
        case "desktopControl.disconnectAll": result = await runtime.disconnectAllDesktopSessions(); break;
        case "customAgents.read": result = await runtime.readCustomAgents(); break;
        case "customAgents.upsert": result = await runtime.upsertCustomAgent(p.agent ?? p, typeof p.allowOverwrite === "boolean" ? p.allowOverwrite : p.mode !== "create"); break;
        case "customAgents.setEnabled": result = await runtime.setCustomAgentEnabled(p.slug, p.enabled === true); break;
        case "customAgents.remove": result = await runtime.removeCustomAgent(p.slug); break;
        case "customAgents.importAgentServers": result = await runtime.importCustomAgentServers(p.json ?? p.config); break;
        case "customAgents.reconnect": result = await runtime.reconnectCustomAgent(p.slug); break;
        case "shutdown": await runtime.close(); closing = true; break;
        default: throw new Error("Unknown desktop command");
      }
      output({ id: request.id, result });
      if (closing) process.exit(0);
    } catch (error) {
      const method = request?.method;
      const isAgySetup = typeof method === "string" && method.startsWith("agy.setup.");
      const safeError = isAgySetup ? "Antigravity CLI 设置失败"
        : typeof method === "string" && method.startsWith("provider.") && !(error instanceof ProviderError) ? "供应商操作失败，请检查配置格式与文件权限"
        : typeof method === "string" && method.startsWith("extensions.") && !(error instanceof ExtensionError) ? "扩展操作失败，请检查配置格式与文件权限"
        : typeof method === "string" && method.startsWith("bot.") && !(error instanceof BotError) ? "Bot 操作失败，请检查配置与文件权限"
        : error instanceof Error ? error.message : String(error);
      output({ id: request?.id ?? 0, error: safeError, ...(isAgySetup ? { code: classifyAgySetupError(method, error) } : {}) });
    }
  });
});
input.on("close", () => { runtime.shutdownGeminiMcp(); installCancellation += 1; runtime.cancelInstall(); runtime.cancelAgySetup(); void commands.drain().finally(async () => { await runtime.close(); process.exit(0); }); });
process.on("SIGTERM", () => { installCancellation += 1; void runtime.close().finally(() => process.exit(0)); });
