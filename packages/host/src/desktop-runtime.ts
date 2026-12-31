import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { Socket } from "node:net";
import { homedir, hostname } from "node:os";
import path, { join, delimiter, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { DEVICE_STORE_FILE, HOST_IDENTITY_FILE, X25519_KEY_BYTES, deriveSharedSecret, fromBase64UrlFixed, loadDeviceStore, loadOrCreateHostIdentity, encodePairingQrText, privateKeyFromRaw, resolveStateDir, revokeDeviceRecord, saveDeviceStore, toBase64Url } from "@orbis/e2e";
import QRCode from "qrcode";
import * as orbisProtocol from "@orbis/protocol";
import {
  AgentEnablementChoiceSchema,
  BotCodexPermissionsSchema,
  BotDispatchPoolConfigSchema,
  BotConnectorAccessPolicySchema,
  BotConnectorIdSchema,
  BotConnectorPublicConfigSchema,
  BotConnectorSecretPatchSchema,
  BotEngineKindSchema,
  BotMemoryTopicPatchSchema,
  AgentKindSchema,
  BotThinkingLevelSchema,
  HostResourceActionSchema,
  ManagedExtensionTargetSchema,
  ManagedSkillTargetSchema,
  SkillDeployModeSchema,
  type BotScheduleUpsertInput,
  type HostBotSnapshot,
  hostRecoveryProof,
  orbisEnvironment,
  type AgentDisableReview,
  type AgentExtensionsSnapshot,
  type AgentKind,
  type AgentStateRangeRequest,
  type HostResourceSnapshot,
  type HostResourcesActionResultMessage,
} from "@orbis/protocol";
import { AgentBatchConfirmationRequired, AgentDisableConfirmationRequired, AgentEnablementController, AgentEnablementStore, type AgentEnablementResult, type AgentEnablementSnapshot } from "./agent-enablement.js";
import { ExtensionError, ExtensionManager, type DesktopMcpServerDetail, type ExtensionMutationResult, type ImportExtensionsResult } from "./extension-manager.js";
import {
  CustomAgentRegistry,
  CustomAgentRegistrationSchema,
  parseStandardAcpAgentServers,
  toCustomAgentDescriptor,
  type CustomAgentRegistration,
} from "./custom-agent-registry.js";
import { ExtAcpBackend } from "./ext-acp-backend.js";
import { agentVersionRequirements } from "./agent-version-requirements.js";
import { HostService } from "./host-service.js";
import { isSubscriptionQuotaAgentKind, type SubscriptionQuotaAgentKind } from "./bot-quota-awareness.js";
import {
  SubscriptionAutoSwitchController,
  type SubscriptionAutoSwitchPublicState,
  type SubscriptionAutoSwitchUpdatePatch,
} from "./subscription-auto-switch.js";
import { BotError } from "./bot-manager.js";
import { BotFleetManager } from "./bot-fleet.js";
import {
  RemoteDesktopManager,
  type RemoteDesktopControlStatus,
  type RemoteDesktopMcpMode,
} from "./remote-desktop-manager.js";
import { ensureLocalDesktopMcpInExtensions } from "./desktop-mcp-stdio.js";
import { LoopbackPidCache, isLoopbackEndpoint } from "./loopback-listener-pid.js";
import { HostResourceManager, type ResourceSharedServiceSource } from "./resource-manager.js";
import { TokenUsageStore, type TokenUsageReadOptions, type TokenUsageSnapshot } from "./token-usage.js";
import { readOpenClawDesktopSettings, saveOpenClawDesktopSettings } from "./openclaw-gateway.js";
import { createOpenClawLocalLauncher } from "./openclaw-local-launch.js";
import {
  AGY_HUB_MIN_VERSION,
  AgyCliIncompatibleError,
  AgyCliMissingError,
  AgyProfileLockedError,
  findAgy,
  openAgyBackend,
  readAgyCliServerSshAuthMode,
  resolveAgy,
  stopAgyCliServer,
  verifyAgyConnection,
} from "./agy-client.js";
import { openAgyTerminalWindow, resolveUserAgyCliDir } from "./agy-terminal.js";
import { agyAuthIssue, agyProfile, agyUnifiedTokenPath, agyUsesGoogle, DEFAULT_AGY_AUTH, parseAgyAuthConfig, type AgyAuthConfig } from "./agy-auth.js";
import { AgyAccountManager, agyInstanceIdForAccount, type AgyAccountSummary } from "./agy-accounts.js";
import { signInAgyEnterprise, signOutAgyGoogle, startAgyPersonalLogin, type AgyCodeLogin } from "./agy-login.js";
import { agyEnvironmentKey } from "./agy-credential.js";
import { queryAgySubscriptionQuota, queryAgySubscriptionQuotaFromTokenSource } from "./agy-usage.js";
import { AgyRuntime } from "./agy-runtime.js";
import { AgyDesktopRuntime } from "./agy-desktop-runtime.js";
import {
  detectInstalledChromiumBrowsers,
  geminiWebBrowserDescriptor,
  isGeminiWebBrowserKind,
  type GeminiWebBrowserDescriptor,
  type GeminiWebBrowserDetection,
} from "./gemini-web-browser.js";
import { openChromeTab } from "./gemini-web-bridge.js";
import { GeminiWebRuntime } from "./gemini-web-runtime.js";
import type { GeminiWebRuntimeController } from "./gemini-web-types.js";
import { detectAgyDesktopInstall, disableAgyDesktopPlugin, launchAgyDesktopApp, resolveAgyDesktopPaths } from "./agy-desktop-plugin.js";
import { agySubmissionFence } from "./agy-submission-fence.js";
import { OpenClawNativeSettings } from "./openclaw-native-settings.js";
import { createOpenCodeLocalLauncher, OPENCODE_TUI_ENV_KEYS, prepareOpenCodeTerminalLaunch } from "./opencode-local-launch.js";
import { OpenCodeServiceConnection } from "./opencode-service-connection.js";
import { configureOpenCodeTuiTabs, openCodeTuiTabsInstalled } from "./opencode-tui-tabs-install.js";
import { loadHermesRemoteGatewayConfig, readHermesRemoteGatewaySettings, saveHermesRemoteGatewaySettings } from "./hermes-remote-gateway.js";
import { RelayAuthenticationError } from "./relay-client.js";
import { CodexAppServer, codexCommandForEntry, resolveCodexCommand } from "./codex-daemon.js";
import { clearCodexSelection, readCodexSelection, saveCodexSelection } from "./codex-selection.js";
import { CodexDesktopLifecycle } from "./codex-desktop-lifecycle.js";
import { codexDesktopEndpointPath } from "./codex-desktop-endpoint.js";
import { createCodexDesktopLifecycle, openCodexDesktop } from "./codex-desktop-integration.js";
import { readDesktopRecoveryStatus } from "./codex-desktop-recovery.js";
import { codexShimStatus, ensureCodexShimWinsPath, installCodexShim, type CodexTerminalIntegration } from "./codex-shim-install.js";
import { CODEX_SOURCE_COALESCE_MS, CodexRuntime } from "./codex-runtime.js";
import { loadKimiCodeConfig } from "./config.js";
import type { KimiSource } from "./kimi-web-client.js";
import { KIMI_DESKTOP_KIND, KIMI_KIND, type KimiKind } from "./kimi-sessions.js";
import { supportsKimiDesktop } from "./kimi-desktop-owner.js";
import { createLocalKimiRuntime, type KimiRuntime } from "./kimi-runtime.js";
import { DshRuntime } from "./dsh-runtime.js";
import { DshDesktopLifecycle, openDshDesktopFromHost } from "./dsh-desktop-lifecycle.js";
import { DSH_VERSION, resolveDshCommand } from "./dsh-client.js";
import { ensureDshWebService, isDshWebServiceBusy, restartDshWebServiceAfterUpdate, validateDshWebUrl, type DshWebServiceStage } from "./dsh-web-service.js";
import { DshWebClient } from "./dsh-web-client.js";
import { applyDshWebProvider } from "./dsh-web-provider.js";
import { resolvePiCommand, defaultExtensionPath } from "./spawner.js";
import { openWindowsConsole, WindowsConsoleLaunchError } from "./windows-console.js";
import { updatePiIntegration } from "./pi-integration-install.js";
import { findClaudeExecutable, updateClaudeIntegration } from "./claude-integration-install.js";
import { ClaudeDesktopLocalLauncher } from "./claude-desktop-local.js";
import { TerminalClaudeLauncher, type ClaudeLauncher } from "./claude-launcher.js";
import { CLAUDE_MIN_VERSION, claudeVersionRequirement, readClaudeVersion } from "./claude-version.js";
import { fetchClaudeLatestVersion, updateClaudeCode } from "./claude-update.js";
import { CODEX_STARTUP_ARGS, PI_STARTUP_ENV, PI_WORKSPACE_APPROVAL_ARGS, codexWorkspaceApprovalArgs } from "./agent-startup.js";
import { openMacAgentTerminal } from "./macos-agent-terminal.js";
import { adoptLoginShellEnvironment, adoptWindowsEnvironment } from "./login-shell-env.js";
import { checkOrbisStarred, starOrbisRepo } from "./github-star.js";
import { agentInstallRoot } from "./agent-root.js";
import { PiCommandCancelledError, installMacPiCommand, piCommandStatus, refreshMacPiCommand, removeMacPiCommand, syncWindowsPiCommand } from "./pi-command.js";
import { existsSync } from "node:fs";
import { ProviderManager, ProviderError, agentKind, providerKind, providerMetadata, type ProviderPaths, type ProviderProfile, type ProviderSummary } from "./provider-manager.js";
import { isNativeProviderKind, kimiOfficial, nativeProviderFile, nativeProviderRoot, openCodeV2 } from "./provider-native.js";
import { parseJson5 } from "./json5-document.js";
import { parse as parseToml } from "smol-toml";
import { nativeProviderPresets } from "./provider-native-presets.js";
import { installAgentPackage, activateManagedAgent, activeManagedEntry, findAgentCopies, fetchNpmLatestVersion, agentPackages, queryAgentStatus, recommendedAgentVersion, extractAgentVersion, compareAgentVersions, installationSource, type AgentInstallProgress, type AgentInstallStatus, type LocalAgent } from "./agent-installation.js";
import { randomUUID } from "node:crypto";
import { newProviderConfig, providerFields, applyProviderFields, type ProviderFields } from "./provider-form.js";
import { providerPresets as existingProviderPresets } from "./provider-presets.js";
import { claudeProviderPresets } from "./claude-provider-presets.js";
import { claudeOfficial, claudeProtocolSelectors } from "./provider-claude.js";
import { codexOfficial, type CodexPreferences } from "./provider-codex.js";
import { checkProviderEndpoint, fetchProviderModels } from "./provider-network.js";
import { ProviderUsageCache, type UsageSnapshot } from "./provider-usage-cache.js";
import { usageTemplate } from "./provider-usage-templates.js";
import { agentCommandForEntry, agentInvocation, agentPowerShellScript, findExternalAgentEntries, isAgentForwarder, resolveAgentPackage } from "./agent-command.js";
import type { DesktopQaConfiguration } from "./desktop-qa.js";
import type { AdminWorkerFactory } from "./gemini-mcp/admin-channel.js";
import { createBotFleetGeminiMcpOrchestrator } from "./gemini-mcp/agent-orchestration-tools.js";
import { GeminiMcpService, type GeminiMcpStatus } from "./gemini-mcp/service.js";

const execute = promisify(execFile);

const APP_DOWNLOAD_URL = "https://orbising.com/downloads/orbis.apk";
const IOS_APP_DOWNLOAD_URL = "https://testflight.apple.com/join/9zGP1NZX";
async function loopbackPortAlive(value: unknown): Promise<boolean> {
  if (typeof value !== "string") return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.port.length === 0) return false;
  return await new Promise(resolve => {
    const socket = new Socket();
    const finish = (alive: boolean) => { socket.destroy(); resolve(alive); };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.connect(Number(url.port), url.hostname);
  });
}

const providerPresets = [...existingProviderPresets, ...claudeProviderPresets, ...nativeProviderPresets];

export type DesktopSettings = {
  relayUrl: string; credential: string; codexEnabled?: boolean; piEntry?: string; codexEntry?: string;
  agentEntryOverrides?: Partial<Record<DesktopCliKind, string>>;
  /** Legacy preference imported once. Subsequent writes use the shared policy. */
  kimiCodeEnabled?: boolean;
  kimiCodeSource?: KimiSource;
  dshEnabled?: boolean; dshEntry?: string; dshWebUrl?: string;
  /** macOS：让用户自己在终端里运行的 Pi 也加载 Orbis 扩展（缺省开启）。 */
  piIntegrationEnabled?: boolean;
  /** 安装 / 首次打开 Host 时自动登记 Claude Code 插件；保留用户明确关闭的设置。 */
  claudeIntegrationEnabled?: boolean;
  lanPort?: number;
  geminiMcpEnabled?: boolean;
  geminiMcpAdminEnabled?: boolean;
  geminiMcpAgentOrchestrationEnabled?: boolean;
};
export type DesktopEvent = { event: string; [key: string]: unknown };
type DesktopCliKind = "pi" | "codex" | "dsh" | "claude" | "hermes";
const desktopCliKinds = ["pi", "codex", "dsh", "claude", "hermes"] as const;

type AgentInstallResult = { entry: string; version: string; restarted?: boolean; restartWarning?: string; deferredRestart?: boolean };

export function validateDesktopRelay(value: unknown): string {
  if (typeof value !== "string") throw new Error("请填写中继服务器地址");
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) throw new Error("服务器地址不能包含凭据、查询参数或片段");
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) throw new Error("公网中继必须使用 wss://");
  return url.toString().replace(/\/$/, "");
}

async function firstExisting(candidates: readonly (string | undefined)[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (candidate && await stat(candidate).then(value => value.isFile()).catch(() => false)) return candidate;
  }
  return undefined;
}

/**
 * 终端接入默认启用，但只在 Host 真的在跑、Codex 已安装且兼容、且不缺提权时动手。
 * 检测会被界面、诊断和测试调用，没有用户意图时绝不能改写用户 PATH；提权也永不自动。
 */
export function shouldAutoEnableCodexTerminal(input: {
  platform: NodeJS.Platform;
  hostRunning: boolean;
  installed: boolean;
  compatible: boolean | undefined;
  state: CodexTerminalIntegration["state"];
  needsElevation: boolean | undefined;
}): boolean {
  return input.platform === "win32" && input.hostRunning && input.installed && input.compatible === true
    && input.needsElevation !== true && (input.state === "disabled" || input.state === "repair");
}

async function terminalWorkspace(cwd: string | undefined): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) throw new Error("请先选择工作区目录");
  if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new Error("工作区目录不存在或无法访问，请重新选择");
  return cwd;
}

function awaitWithSignal(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
    );
  });
}

type AgyLoginAttempt = {
  auth: AgyAuthConfig;
  abort: AbortController;
  code?: AgyCodeLogin;
  completing?: boolean;
  stagingInstanceId?: string;
  targetId?: string;
  label?: string;
  addAccount?: boolean;
};

/** Owns only the Host process started by the desktop app. No TCP management endpoint is exposed. */
export class DesktopRuntime {
  readonly #stateDir: string;
  readonly #qa: DesktopQaConfiguration | undefined;
  #claudeIntegrationInstalled = false;
  /**
   * HOST-PREP-04：自动登记 Claude Code 插件（最多 4 个 `claude` 子命令，每个 60 s）在后台进行，
   * 不再挡 Host 核心就绪与中继连接。任务本身从不 reject。
   */
  #claudeIntegrationTask: Promise<void> | undefined;
  #claudeIntegrationAbort: AbortController | undefined;
  /** HOST-PREP-06：本地路由在后台启动；会读取 Codex 配置的入口先等它。从不 reject。 */
  #routing: Promise<void> = Promise.resolve();
  #routingWanted = false;
  /** HOST-LANE-01：每次暂停加一。暂停可以越过在途的 start，start 在挂上 #desired 之前据此放弃。 */
  #lifecycleGeneration = 0;
  #claudeDetection: Promise<void> | undefined;
  #claudeLatestCheck: Promise<void> | undefined;
  #claudeLatest: { latestVersion?: string; latestError?: string; latestChecking?: boolean } = {};
  #claudeStatus: DesktopEvent = { event: "claudeStatus", installed: false, compatible: false, minimumVersion: CLAUDE_MIN_VERSION };
  readonly #emit: (event: DesktopEvent) => void;
  #service: HostService | undefined;
  #agyAuth: AgyAuthConfig = { ...DEFAULT_AGY_AUTH };
  #agyVerified = false;
  #agyCliInstalled: boolean | undefined;
  #agyVerification: Promise<void> | undefined;
  #agyActiveAccountId: string | null = null;
  readonly #agyApiKeys = new Map<string, string>();
  readonly #agyAccounts: AgyAccountManager;
  readonly #agyUsesNativeCliDir: boolean;
  #agyLogin: AgyLoginAttempt | undefined;
  readonly #agySetupAbort = new AbortController();
  #agySetupCleanup: Promise<void> | undefined;
  #claudeLoginRunning = false;
  readonly #openClawNative = new OpenClawNativeSettings(() => this.#qa ? undefined : this.#service?.openClawSettingsConnection);
  #disposing: Promise<void> | undefined;
  #codex: CodexAppServer | undefined;
  #codexRuntime: CodexRuntime | undefined;
  /** 终端接入的准备（可能是一次上百 MB 的下载）：与中继连接和手机可用性无关，可随时取消。 */
  #codexPrepare: AbortController | undefined;
  #codexPending: Promise<CodexRuntime | undefined> | undefined;
  #codexDesktopLifecycle: CodexDesktopLifecycle | undefined;
  #lastCodexDesktopRecovery: string | undefined;
  #dshRuntime: DshRuntime | undefined;
  /** DeepSeek Harness Desktop entry (ADR-0076); its app and backend stay owned by Desktop. */
  #dshDesktopLifecycle: DshDesktopLifecycle | undefined;
  #dshDesktopRuntime: DshRuntime | undefined;
  #agyDesktopRuntime: AgyDesktopRuntime | undefined;
  #geminiWebRuntime: GeminiWebRuntimeController | undefined;
  #geminiWebBrowsers: GeminiWebBrowserDetection | undefined;
  #geminiWebBrowsersPending: Promise<void> | undefined;
  /** Host UI open of DeepSeek Desktop (DSH-DESKTOP-09); independent of the Relay connection. */
  #dshDesktopOpening: Promise<void> | undefined;
  #dshDesktopOpenAbort: AbortController | undefined;
  #retry: NodeJS.Timeout | undefined;
  #poll: NodeJS.Timeout | undefined;
  /** 终端 shim 自动启用的在途守卫，避免并发 detect 重复写 PATH。 */
  #terminalSetup: Promise<void> | undefined;
  #desired: DesktopSettings | undefined;
  #attempt = 0;
  #starting = false;
  /** Settles when the current connection attempt has finished unwinding, including one a pause already abandoned. */
  #attemptSettled: Promise<void> = Promise.resolve();
  #lastStatus = "";
  #lastSeen = new Map<string, number>();
  #installation: AbortController | undefined;
  #installationTask: Promise<AgentInstallResult> | undefined;
  #installationCommitted = false;
  #batchCancelled = false;
  #codexReloadPending = false;
  #codexRecoveryTimer: NodeJS.Timeout | undefined;
  #codexHealthyTimer: NodeJS.Timeout | undefined;
  #customAgentsRefreshTimer: NodeJS.Timeout | undefined;
  #codexCrashCount = 0;
  #dshReloadPending = false;
  #reloadingAgent = false;
  #selectionError = false;
  #manualEntries: Partial<Record<DesktopCliKind, string>> = {};
  #entrySettings: Partial<Record<"piEntry" | "codexEntry" | "dshEntry", string>> = {};
  #hermesDetection = 0;
  #detected = new Map<string, AgentInstallStatus>();
  readonly #providers: ProviderManager;
  readonly #usage: ProviderUsageCache;
  readonly #offlineAutoSwitch: SubscriptionAutoSwitchController;
  readonly #loopbackPids = new LoopbackPidCache();
  readonly #pausedResources: HostResourceManager;

  readonly #agentEnablement: AgentEnablementController;
  readonly #extensions: ExtensionManager;
  readonly #bot: BotFleetManager;
  readonly #tokenUsage: TokenUsageStore;
  readonly #remoteDesktop: RemoteDesktopManager;
  readonly #geminiMcp: GeminiMcpService;
  #geminiMcpShutdown: Promise<void> | undefined;
  #hostId = "";
  #hostName = "";
  #legacyDshEnabled = false;
  #legacyCodexEnabled = false;
  #legacyPiEnabled = false;
  #legacyClaudeEnabled = false;
  #legacyKimiEnabled: boolean | undefined;
  #claudeIntegrationPreference: Pick<DesktopSettings, "claudeIntegrationEnabled"> = {};

  constructor(emit: (event: DesktopEvent) => void, stateDir?: string, providerPaths?: ProviderPaths, qa?: DesktopQaConfiguration,
    private readonly agyCredentialVerifier: typeof verifyAgyConnection = verifyAgyConnection, createAdminWorker?: AdminWorkerFactory) {
    this.#emit = emit;
    this.#qa = qa;
    this.#stateDir = resolveStateDir(stateDir);
    this.#agyUsesNativeCliDir = !qa && stateDir === undefined && !process.env.ORBIS_AGY_ENTRY;
    this.#agyAccounts = new AgyAccountManager(this.#stateDir, Date.now, undefined, {
      userCliDir: this.#agyUsesNativeCliDir ? resolveUserAgyCliDir() : null,
    });
    this.#offlineAutoSwitch = new SubscriptionAutoSwitchController({
      stateDir: this.#stateDir,
      listCandidates: async () => [],
      queryAgentQuota: async () => null,
      performSwitch: async () => ({ ok: false, error: "offline" }),
      onStateChanged: state => {
        if (!this.#service) this.#emit({ event: "autoSwitchChanged", state });
      },
      log: line => this.log(line),
    });
    this.#pausedResources = new HostResourceManager({
      stateDir: this.#stateDir,
      desktopUiPid: process.ppid,
      sharedServices: () => this.#sharedResourceServices(),
      restartService: serviceId => this.#restartResourceService(serviceId),
      terminateService: serviceId => this.#terminateResourceService(serviceId),
      afterTerminateService: serviceId => this.#afterTerminateResourceService(serviceId),
    });
    this.#agentEnablement = new AgentEnablementController(new AgentEnablementStore(this.#stateDir, async () => {
      if (this.#qa) return {};
      const openClaw = await readOpenClawDesktopSettings(this.#stateDir);
      const kimi = await loadKimiCodeConfig(this.#stateDir).catch(() => undefined);
      const keepKimi = this.#legacyKimiEnabled ?? kimi?.kimiCodeEnabled;
      const legacyKimiKind = kimi?.kimiCodeSource === "desktop" ? KIMI_DESKTOP_KIND : KIMI_KIND;
      return { ...(openClaw.url ? { openclaw: true } : {}), ...(keepKimi === undefined ? {} : { [legacyKimiKind]: keepKimi }), ...(this.#legacyDshEnabled ? { dsh: true } : {}), ...(this.#legacyCodexEnabled ? { codex: true } : {}), ...(this.#legacyPiEnabled ? { pi: true } : {}), ...(this.#legacyClaudeEnabled ? { claude: true } : {}) };
    }, kind => (kind !== "agy" && kind !== "agyDesktop" && kind !== "geminiWeb") || !this.#qa), snapshot => {
      if (!snapshot.agents.some(row => row.kind === "dshDesktop" && row.enabled)) this.#cancelDshDesktopOpen();
      if (!snapshot.agents.some(row => row.kind === "agyDesktop" && row.enabled)) {
        this.#agyDesktopRuntime = undefined;
        this.#emit({ event: "agyDesktop", status: null });
        if (!this.#qa) void disableAgyDesktopPlugin(resolveAgyDesktopPaths()).catch(() => {});
      }
      if (!snapshot.agents.some(row => row.kind === "geminiWeb" && row.enabled)) {
        const geminiWeb = this.#geminiWebRuntime;
        this.#geminiWebRuntime = undefined;
        this.#emit({ event: "geminiWeb", status: null });
        void geminiWeb?.stop().catch(() => {});
      }
      if (!this.#agentEnablement.allows("claude")) this.#claudeIntegrationAbort?.abort();
      if (this.#poll) this.#prepareClaudeIntegration();
      this.#reconcileCodexRouting(snapshot.agents.some(row => (row.kind === "codex" || row.kind === "codexDesktop") && row.enabled));
      this.#emit({ event: "agentEnablement", snapshot });
    });
    const botStateDir = this.#qa ? join(this.#qa.home, ".orbis-bot") : this.#stateDir;
    this.#remoteDesktop = new RemoteDesktopManager({
      stateDir: this.#stateDir,
      log: line => {
        this.log(line);
        this.#service?.recordDiagnostic({
          scope: "host",
          agentKind: null,
          sessionId: null,
          category: "remote.desktop",
          severity: /\b(error|failed|timed out|unexpected|exited|denied|rejected|crash)\b/i.test(line)
            ? "warning"
            : "info",
          message: line,
        });
      },
      onStatusChange: status => {
        this.#emit({ event: "desktopControl", status });
      },
    });
    this.#bot = new BotFleetManager(botStateDir, {
      desktopControl: this.#remoteDesktop,
    });
    this.#bot.subscribe(snapshot => this.#emit({ event: "hostBot", snapshot }));
    this.#extensions = new ExtensionManager(this.#stateDir, {
      ...(this.#qa ? { homeDir: this.#qa.home } : {}),
      botStateDir,
      listBotTargets: async () => {
        const summaries = await this.#bot.listSummaries();
        return summaries.map(b => ({
          botId: b.id,
          name: b.name,
          avatarId: b.avatarId ?? null,
          specialty: b.specialty ?? null,
          isDefault: b.isDefault,
          enabled: b.enabled,
          homeDir: b.homeDir ?? (b.id === "default" ? join(botStateDir, "bot", "home") : join(botStateDir, "bots", b.id, "home")),
        }));
      },
      ...(providerPaths?.codex ? { codexDir: providerPaths.codex } : {}),
      ...(providerPaths?.pi ? { piAgentDir: providerPaths.pi } : {}),
      ...(providerPaths?.dsh ? { dshDir: providerPaths.dsh } : {}),
      ...(providerPaths?.claude ? { claudeDir: providerPaths.claude, claudeMcpPath: join(providerPaths.claude, "..", ".claude.json") } : {}),
      isHermesRemote: async () => !this.#qa && (await loadHermesRemoteGatewayConfig(this.#stateDir).catch(() => undefined)) !== undefined,
      isOpenClawRemote: async () => {
        if (this.#qa) return false;
        const openClaw = await readOpenClawDesktopSettings(this.#stateDir).catch(() => undefined);
        if (!openClaw?.url) return false;
        const parsed = URL.parse(openClaw.url);
        return !!parsed && !["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname);
      },
    });
    this.#extensions.subscribe(snapshot => this.#emit({ event: "agentExtensions", snapshot }));
    this.#bot.attachExtensions(this.#extensions);
    this.#tokenUsage = new TokenUsageStore(this.#stateDir, {
      botStateDir,
      ...(this.#qa ? {
        claudeDir: join(this.#qa.home, ".claude", "projects"),
        codexDir: join(this.#qa.home, ".codex"),
        piDir: join(this.#qa.home, ".pi", "agent", "sessions"),
        dshDir: join(this.#qa.home, ".dsh", "sessions"),
        opencodeDbPath: join(this.#qa.home, ".local", "share", "opencode", "opencode.db"),
        kimiDir: join(this.#qa.home, ".kimi-code", "sessions"),
        agyDirs: [join(this.#qa.home, ".gemini", "antigravity-cli"), join(this.#qa.home, ".gemini", "antigravity"), join(this.#stateDir, "agy-acp")],
      } : {}),
      ...(providerPaths?.codex ? { codexDir: providerPaths.codex } : {}),
      ...(providerPaths?.pi ? { piDir: join(providerPaths.pi, "sessions") } : {}),
      ...(providerPaths?.dsh ? { dshDir: join(providerPaths.dsh, "sessions") } : {}),
      ...(providerPaths?.claude ? { claudeDir: join(providerPaths.claude, "projects") } : {}),
      ...(providerPaths?.kimiCode ? { kimiDir: join(providerPaths.kimiCode, "sessions") } : {}),
    });
    // DeepSeek Web 热加载配置文件，只有它能在有会话运行时应用配置变更；
    // 其他 Agent 的 apply 会重载自己的运行时，所以仍然要求空闲。
    this.#providers = new ProviderManager(this.#stateDir, providerPaths, {
      beforeApply: async (kind, hotSwitch) => {
        if (!hotSwitch) this.#service?.assertProviderLaunchGateReady(kind);
      },
      hotCodexAuth: async (auth) => (await this.#service?.applyCodexHotAuth(auth)) ?? false,
      afterApply: async (kind, hotSwitch) => {
        this.#bot.invalidateModels();
        if (!hotSwitch) await this.#service?.reloadProviderConfiguration(kind, await this.#providers.environment(kind), true);
        this.#emit({ event: "providersChanged", kind });
        void this.#bot.read().then(snapshot => this.#emit({ event: "botChanged", snapshot })).catch(() => undefined);
      },
      proxyStatus: () => { this.#emit({ event: "proxyStatusChanged" }); void this.#service?.refreshProviderFacts(); },
    });
    this.#bot.attachProviders(this.#providers);
    this.#usage = new ProviderUsageCache(() => this.#providers.usageProfiles(), (profile, usage) => {
      this.#emit({ event: "providerUsageChanged", kind: profile.kind, providerId: profile.id, usage });
      void this.#service?.refreshProviderFacts();
    }, undefined, undefined, profile => this.#providerCurrent(profile.kind));
    this.#geminiMcp = new GeminiMcpService({
      dataDir: join(this.#stateDir, "gemini-mcp"),
      desktopControl: this.#remoteDesktop,
      agentOrchestrator: createBotFleetGeminiMcpOrchestrator(this.#bot),
      ...(createAdminWorker ? { createAdminWorker } : {}),
      onToolCallEvent: event => this.#geminiWebRuntime?.recordGeminiMcpToolCall(event),
      getHostName: () => this.#hostName || hostname(),
      getRelayAuth: () => {
        const settings = this.#desired;
        if (!settings?.relayUrl || !settings?.credential || !this.#hostId) return null;
        let mcpRelayUrl = process.env.ORBIS_MCP_RELAY_URL?.trim() || undefined;
        if (!mcpRelayUrl) {
          try {
            const host = new URL(settings.relayUrl).hostname.toLowerCase();
            if (host === "orbising.com" || host === "www.orbising.com") {
              mcpRelayUrl = "https://mcp.orbising.com";
            }
          } catch {
            // ignore malformed relayUrl
          }
        }
        return {
          relayUrl: settings.relayUrl,
          ...(mcpRelayUrl ? { mcpRelayUrl } : {}),
          hostId: this.#hostId,
          credential: settings.credential,
        };
      },
      ...(process.env.ORBIS_MCP_CUSTOM_DOMAIN ? { customDomain: process.env.ORBIS_MCP_CUSTOM_DOMAIN } : {}),
      ...(process.env.ORBIS_MCP_CRT_SH_URL || process.env.ORBIS_MCP_CT_DISABLED === "1"
        ? {
            ctMonitor: {
              enabled: process.env.ORBIS_MCP_CT_DISABLED !== "1",
              ...(process.env.ORBIS_MCP_CRT_SH_URL ? { crtShBaseUrl: process.env.ORBIS_MCP_CRT_SH_URL } : {}),
              ...(process.env.ORBIS_MCP_CT_INTERVAL_MS ? { intervalMs: Number(process.env.ORBIS_MCP_CT_INTERVAL_MS) } : {}),
            },
          }
        : {}),
      onStatusChange: status => {
        this.#emit({ event: "geminiMcp", status });
      },
    });
  }

  async initialize(settings: Pick<DesktopSettings, "geminiMcpAdminEnabled" | "geminiMcpAgentOrchestrationEnabled" | "claudeIntegrationEnabled" | "dshEnabled" | "codexEnabled" | "piIntegrationEnabled" | "kimiCodeEnabled" | "agentEntryOverrides"> & { legacyClaudeEnabled?: boolean; agyAuth?: unknown } = {}): Promise<unknown> {
    if (!this.#qa && settings.geminiMcpAdminEnabled) this.#geminiMcp.restoreAdminPreference();
    await this.#geminiMcp.ensurePolicyLoaded(
      typeof settings.geminiMcpAgentOrchestrationEnabled === "boolean"
        ? settings.geminiMcpAgentOrchestrationEnabled
        : undefined,
    );
    this.#legacyDshEnabled ||= settings.dshEnabled === true;
    this.#legacyCodexEnabled ||= settings.codexEnabled === true;
    this.#legacyPiEnabled ||= settings.piIntegrationEnabled === true;
    this.#legacyClaudeEnabled ||= settings.legacyClaudeEnabled === true;
    this.#legacyKimiEnabled = settings.kimiCodeEnabled;
    const savedAgy = parseAgyAuthConfig(settings.agyAuth);
    if (savedAgy && !this.#qa) this.#agyAuth = { ...savedAgy, apiKey: "" };
    this.#claudeIntegrationPreference = settings;
    // 先于一切 Agent 检测：从程序坞打开的 Host 只有 launchd 的最小 PATH。
    // 登录环境是例外：之后的每一次 Agent 检测和启动都依赖它，必须先就位。
    if (!this.#qa) {
      await adoptLoginShellEnvironment(line => this.log(line));
      await adoptWindowsEnvironment();
      this.#providers.kimiHome = (await loadKimiCodeConfig(this.#stateDir).catch(() => undefined))?.kimiCodeHome;
      await ensureLocalDesktopMcpInExtensions({
        stateDir: this.#stateDir,
        extensions: this.#extensions,
      }).catch((err) => {
        this.log(`无法初始化本地 stdio 桌面 MCP 启动器：${err instanceof Error ? err.message : String(err)}`);
      });
    }
    this.#applyAgentOverrides(settings.agentEntryOverrides);
    // DMG / portable installs have no installer hook. Registration runs in the background (HOST-PREP-04):
    // it may run four `claude` commands, and the desktop must not look frozen meanwhile.
    const enablement = await this.readAgentEnablement().catch(() => { this.log("无法读取 Agent 启用设置"); return null; });
    const agentExtensions = await this.readExtensions().catch(() => { this.log("无法读取扩展设置"); return null; });
    const customAgents = await this.readCustomAgents().catch(() => { this.log("无法读取自定义接入 Agent"); return { agents: [] }; });
    const hostBot = await this.readBot().catch(() => null);
    await this.#remoteDesktop.ensureLoaded().catch(() => {});
    this.#ensureClaudeIntegration(settings);
    this.#scheduleClaudeDetection();
    if (!this.#qa && !this.#geminiWebBrowsers && !this.#geminiWebBrowsersPending) {
      this.#geminiWebBrowsersPending = detectInstalledChromiumBrowsers()
        .then(found => {
          this.#geminiWebBrowsers = found;
          const rt = this.#geminiWebRuntime;
          if (rt && this.#agentEnablement.allows("geminiWeb")) {
            this.#emitDesktopGeminiWebStatus(rt, rt.status());
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.#geminiWebBrowsersPending = undefined;
        });
    }
    const identity = await loadOrCreateHostIdentity({ dir: this.#stateDir });
    this.#hostId = identity.hostId;
    this.#hostName = identity.hostName;
    this.#poll = setInterval(() => this.status(), 2_000);
    this.#poll.unref();
    this.#usage.start();
    const devices = (await loadDeviceStore(this.#stateDir)).devices.filter(d => !d.revoked).map(d => ({ deviceId: d.deviceId, label: d.label, createdAt: d.createdAt }));
    const kimi = await this.#kimiCodeConfig();
    return { kimiCodeSupported: !this.#qa, kimiCodeDefaultSource: kimi?.kimiCodeSource ?? "web",
      kimiDesktopSupported: !this.#qa && supportsKimiDesktop, hostId: identity.hostId, hostName: identity.hostName, hostPub: toBase64Url(identity.publicRaw), stateDir: resolve(this.#stateDir), devices, nodeVersion: process.version,
      agentEnablement: enablement, ...(agentExtensions ? { agentExtensions } : {}), customAgents, ...(hostBot ? { hostBot } : {}), agentVersionRequirements,
      ...(!this.#qa && (process.platform === "darwin" || process.platform === "win32")
        ? { openCodeTuiTabsEnabled: await openCodeTuiTabsInstalled().catch(() => false) } : {}),
      agySetup: await this.agySetupInfo(),
      autoSwitch: await this.autoSwitchState(),
      ...(this.#qa ? {} : { openClaw: await readOpenClawDesktopSettings(this.#stateDir) }),
      ...(this.#qa ? {} : { hermesRemote: await readHermesRemoteGatewaySettings(this.#stateDir) }),
      appDownloadQr: await QRCode.toDataURL(APP_DOWNLOAD_URL, { width: 320, margin: 2 }),
      geminiMcp: this.#geminiMcp.getStatus(),
      desktopControl: this.#remoteDesktop.getStatus(),
      iosAppDownloadQr: await QRCode.toDataURL(IOS_APP_DOWNLOAD_URL, { width: 320, margin: 2 }) };
  }

  #reconcileCodexRouting(wanted: boolean): void {
    if (this.#qa || this.#routingWanted === wanted) return;
    this.#routingWanted = wanted;
    this.#routing = this.#routing.then(() => wanted ? this.#providers.startRouting() : this.#providers.closeRouting())
      .catch(error => { this.log(error instanceof ProviderError ? error.message : "无法更新 Codex 本地路由"); });
  }

  #agyEnvironmentKey(): string | undefined { return this.#qa ? undefined : agyEnvironmentKey(); }
  #agyAuthConfig(): AgyAuthConfig {
    const key = this.#agyEnvironmentKey();
    return key ? { ...DEFAULT_AGY_AUTH, authMethod: "gemini-api-key", apiKey: key } : this.#agyAuth;
  }
  #agyHasCredential(): boolean {
    return !this.#qa && (!!this.#agyEnvironmentKey() || this.#agyVerified);
  }
  #agySubscriptionSupported(): boolean {
    const auth = this.#agyAuthConfig();
    return !this.#qa && agyUsesGoogle(auth.authMethod) && this.#agyVerified;
  }
  #agyAuthenticationMethod(): "native_oauth" | "api_key" | "none" | "unknown" {
    if (!this.#agyHasCredential()) return "none";
    const auth = this.#agyAuthConfig();
    if (agyUsesGoogle(auth.authMethod)) return "native_oauth";
    if (auth.apiKey) return "api_key";
    return "unknown"; // ADC is not an API key and its source is not inspected.
  }

  #agyInstanceId(): string {
    if (this.#agyAuth.authMethod === "oauth-business" && this.#agyActiveAccountId && this.#agyActiveAccountId !== "default") {
      return agyInstanceIdForAccount({ id: this.#agyActiveAccountId, authMethod: "oauth-business" });
    }
    return "orbis:agy:default";
  }

  async #syncAgyFromActiveAccount(accounts: AgyAccountSummary[]): Promise<void> {
    const active = accounts.find(a => a.active);
    if (!active) { this.#agyActiveAccountId = null; return; }
    this.#agyActiveAccountId = active.id;
    const key = this.#agyApiKeys.get(active.id) ?? (active.id === "default" ? this.#agyAuth.apiKey : "");
    this.#agyAuth = {
      authMethod: active.authMethod,
      apiKey: agyUsesGoogle(active.authMethod) ? "" : key,
      gcpProject: active.gcpProject ?? "",
      gcpLocation: active.gcpLocation ?? "",
    };
  }

  async #refreshAgyInstalled(): Promise<boolean> {
    const installed = !this.#qa && await findAgy();
    if (this.#agyCliInstalled !== installed) {
      this.#agyCliInstalled = installed;
      this.#service?.notifyAgyAvailabilityChanged();
    }
    return installed;
  }

  async agySetupInfo() {
    const accounts = this.#qa ? [] : await this.#agyAccounts.adoptLegacy(this.#agyAuth, this.#agyVerified).catch(() => []);
    if (!this.#qa && accounts.length > 0 && !this.#agyEnvironmentKey()) {
      const active = accounts.find(a => a.active);
      if (active) {
        this.#agyActiveAccountId = active.id;
        if (active.authMethod === "oauth-personal" && await this.#agyAccounts.hasSavedPersonalToken(active.id)) {
          this.#agyAuth = { ...DEFAULT_AGY_AUTH, authMethod: "oauth-personal" };
          if (this.#agyUsesNativeCliDir && !this.#agyVerified) {
            this.#agyVerified = true;
          }
        }
      }
    }
    const { authMethod, gcpProject, gcpLocation } = this.#agyAuthConfig();
    const source = this.#qa ? "unsupported" : this.#agyEnvironmentKey() ? "environment" : this.#agyVerified ? "saved" : "none";
    return {
      source, authMethod, gcpProject, gcpLocation, requiredVersion: AGY_HUB_MIN_VERSION,
      installed: await this.#refreshAgyInstalled(),
      desktopInstalled: !this.#qa && (await detectAgyDesktopInstall()).installed,
      accounts,
      activeAccountId: this.#agyActiveAccountId,
    };
  }

  #assertAgySetupEditable(): void {
    this.#agySetupAbort.signal.throwIfAborted();
    if (this.#qa || this.#agyEnvironmentKey()) throw new Error("当前无法更改 Antigravity CLI 认证");
  }

  // Qt commits the API key to its OS vault only after this probe, then applies it over private stdio.
  async checkAgyCredential(candidate: unknown) {
    this.#assertAgySetupEditable();
    const auth = parseAgyAuthConfig(candidate);
    if (!auth || agyUsesGoogle(auth.authMethod) || agyAuthIssue(auth)) return { verification: "invalid" };
    return { verification: await this.agyCredentialVerifier(auth, { signal: this.#agySetupAbort.signal }) };
  }

  async applyAgyCredential(value: unknown, options: { accountId?: string; label?: string; addAccount?: boolean } = {}) {
    this.#assertAgySetupEditable();
    const auth = value === null ? { ...DEFAULT_AGY_AUTH } : parseAgyAuthConfig(value);
    if (!auth || (value !== null && (agyUsesGoogle(auth.authMethod) || agyAuthIssue(auth)))) throw new Error("Antigravity CLI 认证设置无效");
    await this.cancelAgyLogin();
    const previous = this.#agyAuth;
    if (value !== null) {
      const saved = await this.#agyAccounts.saveAccount({
        ...(options.accountId ? { id: options.accountId } : options.addAccount ? {} : this.#agyActiveAccountId ? { id: this.#agyActiveAccountId } : {}),
        authMethod: auth.authMethod,
        ...(options.label ? { label: options.label } : {}),
        ...(auth.gcpProject ? { gcpProject: auth.gcpProject } : {}),
        ...(auth.gcpLocation ? { gcpLocation: auth.gcpLocation } : {}),
        hasVaultKey: Boolean(auth.apiKey),
        activate: true,
      });
      this.#agyActiveAccountId = saved.account.id;
      if (auth.apiKey) this.#agyApiKeys.set(saved.account.id, auth.apiKey);
      else this.#agyApiKeys.delete(saved.account.id);
    } else if (this.#agyActiveAccountId) {
      const activeId = this.#agyActiveAccountId;
      const list = await this.#agyAccounts.list().catch(() => []);
      if (list.length <= 1 && list.some(a => a.id === activeId)) {
        await this.#agyAccounts.remove(activeId).catch(() => {});
        this.#agyApiKeys.delete(activeId);
        this.#agyActiveAccountId = null;
      }
    }
    const wasConfigured = this.#agyHasCredential();
    this.#agyAuth = auth;
    this.#agyVerified = value !== null;
    if (previous.authMethod !== auth.authMethod || previous.apiKey !== auth.apiKey ||
        previous.gcpProject !== auth.gcpProject || previous.gcpLocation !== auth.gcpLocation) await this.#service?.refreshAgyConnection();
    else if (this.#agyVerified) void this.#service?.retryAgyConnection();
    if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    this.#service?.announceProviderChange("agy");
    await this.#service?.refreshProviderFacts();
    return this.agySetupInfo();
  }

  async #requireAgyDisabled(): Promise<void> {
    if ((await this.readAgentEnablement()).agents.some(row => row.kind === "agy" && row.enabled)) {
      throw new Error("请先在 Host 本机停用 Antigravity CLI");
    }
  }

  async startAgyLogin(value?: unknown, options: { addAccount?: boolean; targetId?: string; label?: string } = {}) {
    this.#assertAgySetupEditable();
    if (this.#agyLogin) throw new Error("Antigravity 登录流程已在进行");
    const auth = value === undefined ? this.#agyAuth : parseAgyAuthConfig(value);
    if (!auth || !agyUsesGoogle(auth.authMethod) || agyAuthIssue(auth)) throw new Error("Google 登录设置无效");
    const existingAccounts = await this.#agyAccounts.adoptLegacy(this.#agyAuth, this.#agyVerified).catch(() => []);
    const useStagingPersonal = auth.authMethod === "oauth-personal" && (options.addAccount === true || Boolean(options.targetId));
    const stagingInstanceId = useStagingPersonal ? `orbis:agy:staging:${randomUUID()}`
      : auth.authMethod === "oauth-business" && (options.addAccount === true || Boolean(options.targetId))
        ? agyInstanceIdForAccount({ id: options.targetId || randomUUID(), authMethod: "oauth-business" })
      : undefined;
    const login: AgyLoginAttempt = {
      auth, abort: new AbortController(),
      ...(stagingInstanceId ? { stagingInstanceId } : {}),
      ...(options.targetId ? { targetId: options.targetId } : {}),
      ...(options.label ? { label: options.label } : {}),
      ...(options.addAccount ? { addAccount: true } : {}),
    };
    this.#agyLogin = login;
    const signal = AbortSignal.any([login.abort.signal, this.#agySetupAbort.signal]);
    try {
      // Isolated staging personal logins never touch the running active profile lock, so the user
      // can add another Google account without disabling Antigravity CLI first.
      if (!useStagingPersonal && !(auth.authMethod === "oauth-business" && stagingInstanceId)) {
        await this.#requireAgyDisabled();
      }
      signal.throwIfAborted();
      if (auth.authMethod === "oauth-business") {
        await signInAgyEnterprise(this.#stateDir, auth, {
          signal,
          ...(stagingInstanceId ? { instanceId: stagingInstanceId } : {}),
          onAuthorizationUrl: authorizationUrl => {
            signal.throwIfAborted();
            if (this.#agyLogin === login) this.#emit({ event: "agyLoginUrl", authorizationUrl, authMethod: auth.authMethod });
          },
        });
        const saved = await this.#agyAccounts.saveAccount({
          ...(options.targetId ? { id: options.targetId } : stagingInstanceId ? { id: stagingInstanceId.replace(/^orbis:agy:enterprise:/, "") } : existingAccounts.length === 0 ? { id: "default" } : {}),
          authMethod: "oauth-business",
          ...(options.label ? { label: options.label } : {}),
          gcpProject: auth.gcpProject,
          gcpLocation: auth.gcpLocation,
          activate: true,
        });
        this.#agyActiveAccountId = saved.account.id;
        this.#noteAccountSignedIn("agy", saved.account.id);
        return this.#finishAgyLogin(auth, signal, existingAccounts.length > 0);
      }
      login.code = await startAgyPersonalLogin(this.#stateDir, auth, {
        signal,
        ...(stagingInstanceId ? { instanceId: stagingInstanceId } : {}),
      });
      signal.throwIfAborted();
      return { authorizationUrl: login.code.authorizationUrl };
    } finally {
      if (this.#agyLogin === login && (!login.code || signal.aborted)) {
        if (login.stagingInstanceId && login.auth.authMethod === "oauth-personal" && (!login.code || signal.aborted)) {
          await rm(agyProfile(this.#stateDir, "oauth-personal", login.stagingInstanceId).directory, { recursive: true, force: true }).catch(() => {});
        }
        this.#agyLogin = undefined;
      }
    }
  }

  async #finishAgyLogin(auth: AgyAuthConfig, signal: AbortSignal, reconnect = false) {
    signal.throwIfAborted();
    const wasConfigured = this.#agyHasCredential();
    this.#agyAuth = auth;
    this.#agyVerified = true;
    if (reconnect) await this.#service?.refreshAgyConnection();
    if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    this.#service?.announceProviderChange("agy");
    await this.#service?.refreshProviderFacts();
    return { ...(await this.agySetupInfo()), verification: "verified" };
  }

  async completeAgyLogin(code: unknown) {
    const login = this.#agyLogin;
    if (!login?.code || login.completing) throw new Error("没有待完成的 Antigravity 登录");
    login.completing = true;
    const signal = AbortSignal.any([login.abort.signal, this.#agySetupAbort.signal]);
    const stagingDir = login.stagingInstanceId ? agyProfile(this.#stateDir, "oauth-personal", login.stagingInstanceId).directory : undefined;
    try {
      await login.code.complete(code);
      const check = await this.agyCredentialVerifier(login.auth, {
        signal,
        stateDir: this.#stateDir,
        ...(login.stagingInstanceId ? { instanceId: login.stagingInstanceId } : {}),
      });
      if (check !== "verified") {
        if (check === "profileBusy") throw new AgyProfileLockedError();
        if (check === "cliMissing") throw new AgyCliMissingError();
        if (check === "cliIncompatible") throw new AgyCliIncompatibleError("本机 Antigravity CLI 版本或认证方式不兼容");
        throw new Error("Antigravity CLI 未确认已登录，请重新检测");
      }
      const saved = await this.#agyAccounts.savePersonalFromProfile(login.code.profileGeminiDir, login.code.appDataDir, {
        ...(login.targetId ? { targetId: login.targetId } : {}),
        ...(login.label ? { label: login.label } : {}),
        activate: true,
      }).catch(() => null);
      if (saved) {
        this.#agyActiveAccountId = saved.account.id;
        this.#noteAccountSignedIn("agy", saved.account.id);
      }
      return await this.#finishAgyLogin(login.auth, signal, Boolean(login.stagingInstanceId));
    } finally {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (this.#agyLogin === login) this.#agyLogin = undefined;
    }
  }

  async cancelAgyLogin() {
    const login = this.#agyLogin;
    if (!login) return;
    login.abort.abort();
    const stagingDir = login.stagingInstanceId && login.auth.authMethod === "oauth-personal"
      ? agyProfile(this.#stateDir, "oauth-personal", login.stagingInstanceId).directory : undefined;
    try { await login.code?.cancel(); }
    finally {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (this.#agyLogin === login) this.#agyLogin = undefined;
    }
  }

  async logoutAgyGoogle() {
    this.#assertAgySetupEditable();
    if (this.#agyLogin) throw new Error("请先取消进行中的登录");
    await this.#requireAgyDisabled();
    const auth = this.#agyAuth;
    if (this.#agyUsesNativeCliDir) {
      await resolveAgy(process.env).then(cli => stopAgyCliServer({ cli, signal: this.#agySetupAbort.signal })).catch(() => {});
    }
    await signOutAgyGoogle(this.#stateDir, auth, { signal: this.#agySetupAbort.signal, instanceId: this.#agyInstanceId() });
    if (this.#agyUsesNativeCliDir && auth.authMethod === "oauth-personal") {
      await rm(agyUnifiedTokenPath(resolveUserAgyCliDir()), { force: true }).catch(() => {});
    }
    if (this.#agyActiveAccountId) {
      await this.#agyAccounts.remove(this.#agyActiveAccountId).catch(() => {});
      this.#agyActiveAccountId = null;
    }
    const wasConfigured = this.#agyHasCredential();
    this.#agyVerified = false;
    if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    this.#service?.announceProviderChange("agy");
    await this.#service?.refreshProviderFacts();
    return this.agySetupInfo();
  }

  async listAgyAccounts() {
    if (this.#qa) return { accounts: [], activeAccountId: null };
    const accounts = await this.#agyAccounts.adoptLegacy(this.#agyAuth, this.#agyVerified);
    const active = accounts.find(a => a.active);
    if (active) this.#agyActiveAccountId = active.id;
    return { accounts, activeAccountId: this.#agyActiveAccountId };
  }

  async hydrateAgyAccountKey(accountId: string, apiKey: string) {
    this.#assertAgySetupEditable();
    const id = accountId.trim();
    if (!id) throw new Error("缺少账号标识");
    if (apiKey.trim()) this.#agyApiKeys.set(id, apiKey.trim());
    else this.#agyApiKeys.delete(id);
    if (this.#agyActiveAccountId === id && !agyUsesGoogle(this.#agyAuth.authMethod)) {
      this.#agyAuth = { ...this.#agyAuth, apiKey: apiKey.trim() };
    }
    return { ok: true };
  }

  async selectAgyAccount(accountId: string) {
    this.#assertAgySetupEditable();
    if (this.#agyLogin) throw new ProviderError("请先完成或取消进行中的登录");
    const result = await this.#agyAccounts.select(accountId);
    const target = result.account;
    if (!agyUsesGoogle(target.authMethod) && target.hasVaultKey && !this.#agyApiKeys.get(target.id)) {
      if (!(target.id === "default" && this.#agyAuth.apiKey)) {
        throw new ProviderError("此账号的 API Key 尚未加载，请在电脑端重新验证");
      }
    }
    const wasConfigured = this.#agyHasCredential();
    await this.#syncAgyFromActiveAccount(result.accounts);
    this.#agyVerified = true;
    if (this.#agyUsesNativeCliDir && result.changed) {
      await resolveAgy(process.env).then(cli => stopAgyCliServer({ cli, signal: this.#agySetupAbort.signal })).catch(() => {});
    }
    void this.#service?.hotSwitchAgyAccount();
    await this.#noteManualAccountSelection("agy");
    if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    this.#service?.announceProviderChange("agy");
    void this.#service?.refreshProviderFacts();
    this.#emit({ event: "providersChanged", kind: "agy" });
    return this.agySetupInfo();
  }

  async renameAgyAccount(accountId: string, label: string) {
    this.#assertAgySetupEditable();
    await this.#agyAccounts.rename(accountId, label);
    this.#service?.announceProviderChange("agy");
    await this.#service?.refreshProviderFacts();
    this.#emit({ event: "providersChanged", kind: "agy" });
    return this.agySetupInfo();
  }

  async removeAgyAccount(accountId: string) {
    this.#assertAgySetupEditable();
    if (this.#agyLogin) throw new ProviderError("请先完成或取消进行中的登录");
    const removed = await this.#agyAccounts.remove(accountId);
    this.#agyApiKeys.delete(accountId);
    if (removed.activeChanged) {
      const wasConfigured = this.#agyHasCredential();
      this.#agyActiveAccountId = null;
      this.#agyVerified = false;
      this.#agyAuth = { ...DEFAULT_AGY_AUTH };
      if (this.#agyUsesNativeCliDir) {
        await resolveAgy(process.env).then(cli => stopAgyCliServer({ cli, signal: this.#agySetupAbort.signal })).catch(() => {});
      }
      await this.#service?.refreshAgyConnection();
      if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    }
    this.#service?.announceProviderChange("agy");
    await this.#service?.refreshProviderFacts();
    this.#emit({ event: "providersChanged", kind: "agy" });
    return { ...(await this.agySetupInfo()), removedHasVaultKey: removed.removed.hasVaultKey === true, removedAccountId: removed.removed.id };
  }

  async retryAgyCredential() {
    if (this.#qa || this.#agyLogin) throw new Error("Antigravity CLI 设置不可用");
    const auth = this.#agyAuthConfig();
    const google = agyUsesGoogle(auth.authMethod);
    const live = google ? await this.#service?.retryAgyConnection() : undefined;
    let verification: Awaited<ReturnType<typeof verifyAgyConnection>>;
    if (live !== undefined) {
      verification = live ? "verified" : "unavailable";
    } else {
      const verify = this.agyCredentialVerifier(auth, {
        signal: this.#agySetupAbort.signal,
        stateDir: this.#stateDir,
        instanceId: this.#agyInstanceId(),
      });
      if (google) {
        const gate = verify.then(() => undefined, () => undefined);
        this.#agyVerification = gate;
        try { verification = await verify; }
        finally { if (this.#agyVerification === gate) this.#agyVerification = undefined; }
      } else {
        verification = await verify;
      }
    }
    this.#agySetupAbort.signal.throwIfAborted();
    const wasConfigured = this.#agyHasCredential();
    if (google) this.#agyVerified = verification === "verified";
    if (verification === "verified" && live !== true) void this.#service?.retryAgyConnection();
    else if (verification === "rejected") await this.#service?.refreshAgyConnection();
    if (wasConfigured !== this.#agyHasCredential()) this.#service?.notifyAgyAvailabilityChanged();
    await this.#service?.refreshProviderFacts();
    return { ...(await this.agySetupInfo()), verification };
  }

  cancelAgySetup(): void {
    this.#agySetupAbort.abort();
    this.#agySetupCleanup ??= this.cancelAgyLogin().catch(() => this.log("Antigravity 登录清理失败"));
  }

  async readAgentEnablement(): Promise<AgentEnablementSnapshot> {
    if (!this.#qa) {
      const config = await this.#kimiCodeConfig();
      await this.#agentEnablement.migrateChoices(choices => {
        // Only rewrite the old single-toggle Desktop selection. A no-op read must not
        // advance the shared Agent revision or turn an otherwise-off Host into a write.
        if (config?.kimiCodeSource !== "desktop" || choices[KIMI_KIND] !== true || Object.hasOwn(choices, KIMI_DESKTOP_KIND)) return { ...choices };
        return { ...choices, [KIMI_KIND]: false, [KIMI_DESKTOP_KIND]: true };
      });
    }
    return await this.#agentEnablement.read();
  }

  async setAgentEnablement(input: unknown, scoped = false): Promise<AgentEnablementResult | { status: "review"; review: AgentDisableReview }> {
    const choice = AgentEnablementChoiceSchema.extend({ kind: AgentKindSchema }).safeParse(input);
    if (!choice.success) throw new Error("此 Agent 暂不支持启用设置");
    try {
      if (choice.data.review !== undefined && !scoped) throw new Error("Unnegotiated Agent review");
      const credentialAvailable = () => choice.data.kind !== "agy" || !choice.data.enabled || this.#agyHasCredential();
      if (!credentialAvailable()) throw new Error("请先在 Host 本机完成 Antigravity CLI 设置");
      return await this.#agentEnablement.set(choice.data, credentialAvailable,
        (kind, revision, review) => this.#service?.verifyAgentDisable(kind, revision, review), scoped);
    } catch (error) {
      if (error instanceof Error && error.message === "请先在 Host 本机完成 Antigravity CLI 设置") throw error;
      if (error instanceof AgentDisableConfirmationRequired) {
        if (scoped) return { status: "review", review: error.review };
        throw error;
      }
      throw new Error("无法保存 Agent 设置，请检查 Host 状态目录权限");
    }
  }

  async setAgentEnablementBatch(input: unknown): Promise<AgentEnablementResult | { status: "review"; reviews: AgentDisableReview[] }> {
    try {
      const batch = input && typeof input === "object" ? input as { kinds?: unknown; enabled?: unknown } : {};
      const includesAgy = Array.isArray(batch.kinds) && batch.kinds.includes("agy");
      const credentialAvailable = () => !includesAgy || batch.enabled !== true || this.#agyHasCredential();
      if (!credentialAvailable()) throw new Error("请先在 Host 本机完成 Antigravity CLI 设置");
      return await this.#agentEnablement.setBatch(input,
        (kind, revision, scope) => this.#service?.reviewAgentDisable(kind, revision, scope), credentialAvailable);
    } catch (error) {
      if (error instanceof Error && error.message === "请先在 Host 本机完成 Antigravity CLI 设置") throw error;
      if (error instanceof AgentBatchConfirmationRequired) return { status: "review", reviews: error.reviews };
      throw new Error("无法保存 Agent 设置，请检查 Host 状态目录权限");
    }
  }

  async saveOpenClaw(url: unknown, token: unknown, access?: unknown, clearToken?: unknown, auth?: unknown): Promise<Awaited<ReturnType<typeof saveOpenClawDesktopSettings>>> {
    if (this.#qa) throw new Error("QA Host 不修改 OpenClaw 配置");
    try { return await saveOpenClawDesktopSettings(this.#stateDir, url, token, process.env, { access, clearToken, auth }); }
    catch (error) {
      // Filesystem diagnostics can contain paths; expose only the safe validation messages.
      if (error instanceof Error && !("code" in error)) throw error;
      throw new Error("无法保存 OpenClaw 配置，请检查 Host 状态目录权限");
    }
  }

  async readOpenClawNativeSettings() { return this.#openClawNative.read(); }
  async applyOpenClawNativeSettings(ticket: unknown, changes: unknown) { return this.#openClawNative.apply(ticket, changes); }

  async saveHermesRemote(host: unknown, port: unknown, profile: unknown): Promise<Awaited<ReturnType<typeof saveHermesRemoteGatewaySettings>>> {
    if (this.#qa) throw new Error("QA Host 不修改 Hermes Gateway 配置");
    try { return await saveHermesRemoteGatewaySettings(this.#stateDir, host, port, profile); }
    catch (error) {
      if (error instanceof Error && !("code" in error)) throw error;
      throw new Error("无法保存 Hermes SSH 配置，请检查 Host 状态目录权限");
    }
  }

  async #kimiCodeConfig() {
    if (this.#qa) return undefined;
    return await loadKimiCodeConfig(this.#stateDir).catch(() => {
      this.log("Kimi Code Web: 无法读取本地接入配置");
      return undefined;
    });
  }

  #managedRoot(): string { return agentInstallRoot(); }
  #applyAgentOverrides(overrides?: DesktopSettings["agentEntryOverrides"]): void {
    if (overrides === undefined || overrides === null || typeof overrides !== "object") return;
    for (const kind of desktopCliKinds) {
      const entry = overrides[kind];
      if (typeof entry !== "string") continue;
      if (entry) this.#manualEntries[kind] = entry; else delete this.#manualEntries[kind];
      if (kind === "claude" || kind === "hermes") {
        const key = `ORBIS_${kind.toUpperCase()}_ENTRY`;
        if (entry) process.env[key] = entry; else delete process.env[key];
      }
    }
  }

  async #environment(settings?: Partial<DesktopSettings>, only?: "pi" | "codex" | "dsh") {
    if (only === undefined || only === "dsh") {
      if (!this.#qa && settings?.dshWebUrl?.trim()) process.env.ORBIS_DSH_WEB_URL = validateDshWebUrl(settings.dshWebUrl.trim());
      else if (this.#qa || settings !== undefined) delete process.env.ORBIS_DSH_WEB_URL;
    }
    this.#applyAgentOverrides(settings?.agentEntryOverrides);
    const managed = this.#managedRoot();
    const leases = new Map((["pi", "codex", "dsh"] as const).map(kind => [kind, this.#agentEnablement.lease(kind)]));
    const current = (kind: "pi" | "codex" | "dsh") => (only === undefined || only === kind) && leases.get(kind)?.isCurrent() === true;
    let selectedCodex: string | undefined;
    try { if (current("codex")) { selectedCodex = await readCodexSelection(); if (current("codex")) this.#selectionError = false; } }
    catch { if (current("codex")) { this.#selectionError = true; this.log("Codex 版本选择记录不可读，请在 Agent 页修复终端接入"); } }
    const kinds = ["pi", "codex", "dsh"] as const;
    // Check user launchers before appending the private installation directory to PATH.
    const discoveryEnv = { ...process.env, PATH: (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(dir => dir !== managed).join(delimiter) };
    const copiesByKind = await Promise.all(kinds.map(async kind => {
      const key = `${kind}Entry` as const;
      if (typeof settings?.[key] === "string") this.#entrySettings[key] = settings[key];
      const isCurrent = () => current(kind);
      if (!isCurrent()) return { kind, entry: undefined, userCopies: [], isCurrent };
      const configured = this.#entrySettings[key];
      const userCopies = await findAgentCopies(kind, discoveryEnv);
      let active: string | undefined;
      try { active = await activeManagedEntry(kind, managed); }
      catch { this.log(`${kind} 安装记录不可读，请检查文件权限和 installations.json`); }
      // Explicit external paths remain authoritative even if broken. Otherwise prefer
      // the user's launcher, then fall back to a managed or legacy selected copy.
      const entry = this.#manualEntries[kind] || (configured && installationSource(configured, managed) !== "managed" ? configured
        : userCopies[0]?.entry ?? await firstExisting([active, configured, kind === "codex" ? selectedCodex : undefined]));
      return { kind, entry, userCopies, isCurrent };
    }));
    for (const { kind, entry, isCurrent } of copiesByKind) {
      if (!isCurrent()) continue;
      const key = `ORBIS_${kind.toUpperCase()}_ENTRY`;
      if (entry) process.env[key] = entry; else delete process.env[key];
      if (kind === "codex" && entry && entry !== selectedCodex && !this.#selectionError) await this.#syncCodexSelection(entry);
    }
    const roots = discoveryEnv.PATH.split(delimiter);
    if (process.env.APPDATA) {
      const legacyNpm = join(process.env.APPDATA, "npm");
      if (!roots.includes(legacyNpm)) roots.push(legacyNpm);
    }
    process.env.PATH = [...roots, managed].join(delimiter);
    process.env.ORBIS_ENABLED = "true";
    process.env.ORBIS_RELAY_URL = "ws://127.0.0.1";
    process.env.ORBIS_RUNTIME_CREDENTIAL = "loopback-only";
    return copiesByKind;
  }

  async #syncCodexSelection(entry: string): Promise<void> {
    try { await saveCodexSelection(entry); this.#selectionError = false; }
    catch { this.#selectionError = true; this.log("Codex 已安装，但终端版本选择未同步"); }
  }

  /** 静默装好终端 shim；失败只记日志（终端仍可手动用独立 codex）。 */
  async #autoEnableCodexTerminal(runtimeRoot: string, entry: string): Promise<void> {
    if (this.#terminalSetup !== undefined) return;
    this.#terminalSetup = (async () => {
      await this.#syncCodexSelection(entry);
      await installCodexShim(runtimeRoot);
      this.log("Codex 终端接入已自动启用");
    })().catch(error => { this.log(`Codex 终端接入自动启用失败：${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { this.#terminalSetup = undefined; });
    await this.#terminalSetup;
  }

  async detect(settings?: Partial<DesktopSettings>, checkLatest = false): Promise<AgentInstallStatus[]> {
    if (!this.#qa) await adoptWindowsEnvironment();
    await this.readAgentEnablement();
    const resolved = await this.#environment(settings);
    if (!this.#qa) this.#emit({ event: "agyInstallation", installed: await findAgy() });
    this.#publishCodexDesktopRecovery();
    this.#scheduleClaudeDetection();
    void this.#detectHermes().catch(() => this.log("检测 Hermes Agent 失败"));
    if (checkLatest) this.#scheduleClaudeLatestCheck();
    const managed = this.#managedRoot();
    return Promise.all(resolved.map(async ({ kind, entry, userCopies, isCurrent }): Promise<AgentInstallStatus & { path?: string; connected?: boolean; cliIssue?: string }> => {
      const disabledStatus = async (): Promise<AgentInstallStatus> => {
        if (!this.#agentEnablement.allows(kind)) this.#detected.delete(kind);
        const desktopKind = kind === "dsh" ? "dshDesktop" : kind === "codex" ? "codexDesktop" : undefined;
        const desktopLease = desktopKind === undefined ? undefined : this.#agentEnablement.lease(desktopKind);
        const desktopInstalled = !this.#qa && desktopLease !== undefined && (kind === "dsh"
          ? await new DshDesktopLifecycle({ stateDir: this.#stateDir }).isInstalled()
          : await new CodexDesktopLifecycle().isInstalled()) && desktopLease.isCurrent();
        return { kind, package: agentPackages[kind], installed: false, installedButBroken: false, updateAvailable: false,
          installationSource: "unknown", installations: [], copies: [], desktopInstalled };
      };
      if (!isCurrent()) return disabledStatus();
      const local: LocalAgent = { installed: false, installedButBroken: false, ...(entry ? { entry } : {}) };
      try {
        if (entry) {
          local.version = await this.#probeAgentVersion(kind, entry);
          local.installed = true;
        }
      } catch {
        local.installedButBroken = true;
        local.error = "发现安装但无法运行，请检查原有启动命令及其运行环境，或重新安装修复";
      }
      if (!isCurrent()) return disabledStatus();
      let status: AgentInstallStatus;
      try { status = await queryAgentStatus(kind, managed, local, checkLatest); }
      catch { status = { ...local, kind, package: "", installationSource: installationSource(entry, managed), updateAvailable: false, installations: [], copies: [], error: "Agent 安装记录不可读，请检查文件权限和 installations.json" }; }
      if (!isCurrent()) return disabledStatus();
      if (!checkLatest) {
        const previous = this.#detected.get(kind);
        if (previous?.latestVersion) {
          status.latestVersion = previous.latestVersion;
          const recommended = recommendedAgentVersion(kind, previous.latestVersion)!;
          status.recommendedVersion = recommended;
          status.updateAvailable = compareAgentVersions(recommended, local.version ?? "") === 1;
          if (recommended === previous.latestVersion) delete status.compatibilityNote;
        }
      }
      status.copies = userCopies;
      if (kind === "pi") {
        let managedEntry: string | undefined;
        try { managedEntry = await activeManagedEntry("pi", managed); } catch { managedEntry = undefined; }
        const context = { managedEntry, usingManaged: entry !== undefined && installationSource(entry, managed) === "managed" };
        if (!isCurrent()) return disabledStatus();
        const runtime = this.#packagedRuntime();
        try {
          if (!this.#qa && runtime !== undefined && process.platform === "win32") await syncWindowsPiCommand({ ...context, runtimeRoot: runtime.root, managedRoot: managed });
          if (!this.#qa && runtime !== undefined && process.platform === "darwin") await refreshMacPiCommand(runtime.node, managed);
        } catch (error) { this.log(`维护终端 pi 命令失败：${error instanceof Error ? error.message : String(error)}`); }
        const command = await piCommandStatus(context);
        status.terminalCommand = runtime === undefined && command.state === "available" ? "unavailable" : command.state;
        status.terminalCommandDetail = command.detail;
      }
      if (kind === "dsh") {
        // DeepSeek Desktop is its own entry: installing it registers no dsh command (ADR-0076 F01).
        status.desktopInstalled = !this.#qa && this.#agentEnablement.allows("dshDesktop") && await new DshDesktopLifecycle({ stateDir: this.#stateDir }).isInstalled();
      }
      if (kind === "codex") {
        // 桌面版自带 CLI，是否装了 npm 版 codex 与能否接入桌面版无关。
        status.desktopInstalled = !this.#qa && this.#agentEnablement.allows("codexDesktop") && await new CodexDesktopLifecycle().isInstalled();
        const runtimeRoot = fileURLToPath(new URL("../../../", import.meta.url));
        if (!isCurrent()) return disabledStatus();
        const shim = await codexShimStatus(runtimeRoot);
        if (!isCurrent()) return disabledStatus();
        status = { ...status, terminalIntegration: this.#selectionError ? "repair" : shim.state,
          terminalIntegrationDetail: this.#selectionError ? "版本选择未同步" : shim.detail,
          terminalNeedsElevation: shim.needsElevation === true };
        if (local.installed && entry) {
          try {
            const command = codexCommandForEntry(entry);
            const help = (args: string[]) => {
              const invocation = agentInvocation(command, args);
              return execute(invocation.command, invocation.args, { timeout: 10_000, windowsHide: true, maxBuffer: 64_000,
                ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
            };
            const [cli, server] = await Promise.all([help(["--help"]), help(["app-server", "--help"])]);
            status.terminalCompatible = /--remote\b/u.test(cli.stdout + cli.stderr) && /--listen\b/u.test(server.stdout + server.stderr);
          } catch { status.terminalCompatible = false; }
        }
        // 终端接入默认启用：Host 真的在跑（用户在用它）且 Codex 兼容时静默装好 shim，
        // 不再让普通用户看到“终端接入”这个概念。需要提权的系统 PATH 冲突不在这里弹 UAC。
        if (!isCurrent()) return disabledStatus();
        if (!this.#qa && entry !== undefined && shouldAutoEnableCodexTerminal({ platform: process.platform, hostRunning: this.#desired !== undefined,
          installed: local.installed && this.#agentEnablement.allows("codex"), compatible: status.terminalCompatible, state: shim.state, needsElevation: shim.needsElevation })) {
          await this.#autoEnableCodexTerminal(runtimeRoot, entry);
        }
      }
      if (!isCurrent()) return disabledStatus();
      const cliIssue = !local.installed ? (local.installedButBroken ? "unrunnable" : "missing")
        : kind === "codex" && status.terminalCompatible === false ? "unsupported" : "";
      this.#detected.set(kind, status);
      this.#service?.refreshHostFacts();
      return { ...status, cliIssue, ...(local.entry === undefined ? {} : { path: local.entry }), connected: kind === "pi" ? (this.#service?.localRuntimes.length ?? 0) > 0 : kind === "dsh" ? this.#dshRuntime?.isReady() ?? false : this.#codexRuntime?.isReady() ?? false };
    }));
  }

  #scheduleClaudeDetection(): void {
    if (!this.#agentEnablement.allows("claude")) return;
    // CLAUDE-MODS-MIN-03: optional native version I/O must not delay unrelated
    // Host initialization or Agent discovery. Concurrent refreshes share one read.
    this.#claudeDetection ??= this.#detectClaude()
      .catch(error => this.log(`检测 Claude Code 失败：${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.#claudeDetection = undefined; });
  }

  #emitClaudeStatus(status = this.#claudeStatus): void {
    this.#claudeStatus = status;
    this.#emit({ ...status, ...this.#claudeLatest,
      updateAvailable: compareAgentVersions(this.#claudeLatest.latestVersion ?? "", String(status.version ?? "")) === 1 });
  }

  #scheduleClaudeLatestCheck(): void {
    if (!this.#agentEnablement.allows("claude")) return;
    if (this.#claudeLatestCheck) return;
    this.#claudeLatest = { ...this.#claudeLatest, latestChecking: true };
    this.#emitClaudeStatus();
    this.#claudeLatestCheck = (async () => {
      const latestVersion = await fetchClaudeLatestVersion();
      this.#claudeLatest = latestVersion ? { latestVersion } : { latestError: "Claude Code 最新版本查询失败，请检查网络后重试" };
      this.#emitClaudeStatus();
    })().finally(() => { this.#claudeLatestCheck = undefined; });
  }

  async #detectClaude(): Promise<void> {
    // 先声明“还在测”，否则 Host 界面会把尚未测完的版本当成“未安装”，
    // 用户看到的是“Claude Code 不能用”，而实际只是检测还没回来。
    this.#emitClaudeStatus({ ...this.#claudeStatus, detecting: true });
    // Claude uses its native installer and settings, outside the managed npm Agents.
    const cli = await findClaudeExecutable(process.env);
    const status = { event: "claudeStatus", installed: cli !== undefined, minimumVersion: CLAUDE_MIN_VERSION };
    if (!cli) { this.#emitClaudeStatus({ ...status, compatible: false, cliIssue: "missing" }); return; }
    // 已找到可执行文件，但版本还没读回来：仍是“检测中”，不能先报一个“不兼容”。
    this.#emitClaudeStatus({ ...status, compatible: false, detecting: true });
    try {
      const version = await readClaudeVersion(cli, process.env);
      const error = claudeVersionRequirement(version);
      this.#emitClaudeStatus({ ...status, version, compatible: error === undefined, ...(error ? { error } : {}) });
    } catch (error) {
      this.#emitClaudeStatus({ ...status, compatible: false, cliIssue: "unrunnable", error: error instanceof Error ? error.message : String(error) });
    }
  }

  async #detectHermes(): Promise<void> {
    if (this.#qa) return;
    const lease = this.#agentEnablement.lease("hermes");
    if (!lease) return;
    const generation = ++this.#hermesDetection;
    const current = () => lease.isCurrent() && generation === this.#hermesDetection;
    const emit = (facts: Omit<DesktopEvent, "event">) => {
      if (current()) this.#emit({ event: "hermesCli", ...facts });
    };
    try {
      const remote = await loadHermesRemoteGatewayConfig(this.#stateDir);
      if (!current()) return;
      if (remote) { emit({ installed: true, version: "SSH 远程", remote: true }); return; }
    } catch {
      if (current()) emit({ installed: false, cliIssue: "unrunnable", remote: true });
      return;
    }
    const env = { ...process.env };
    emit({ detecting: true });
    const entry = env.ORBIS_HERMES_ENTRY || (await findExternalAgentEntries("hermes", env))[0]?.entry;
    if (!current()) return;
    if (!entry) { emit({ installed: false, cliIssue: "missing" }); return; }
    try {
      const version = await this.#probeAgentVersion("hermes", entry, env);
      emit({ installed: true, version });
    } catch { emit({ installed: false, cliIssue: "unrunnable" }); }
  }

  /**
   * macOS 的 Pi 集成：把安装包里的 Orbis 扩展登记进用户自己的 `~/.pi/agent/settings.json`。
   *
   * Windows 由安装器做这一步；macOS 是拖拽安装，没有安装脚本，所以由 Host 自己维护，并给用户
   * 一个开关在删除应用前撤掉它。登记只追加 Orbis 这一项、替换旧位置的 Orbis 副本，用户自己的
   * 扩展原样保留。开发检出不登记：那会把仓库里的构建产物写进开发者真实的 Pi 配置。
   */
  /** 打包后的运行时（自带 node）；开发检出返回 undefined，不往用户系统里写指向仓库的命令。 */
  #packagedRuntime(): { root: string; node: string } | undefined {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const node = join(root, "node", process.platform === "win32" ? "node.exe" : "node");
    return existsSync(node) ? { root, node } : undefined;
  }

  #piCommandDeclinedPath(): string { return join(this.#stateDir, "pi-command-declined"); }

  /**
   * macOS：用户刚在 Host 里装好 Pi，顺势请求一次管理员授权，让终端里也能直接运行 `pi`。
   * 授权框紧跟着用户自己的安装操作出现，不是凭空弹出；用户取消就记住，之后升级不再打扰，
   * 设置页的按钮随时可以再装。授权失败或无人响应都不影响这次 Pi 安装的结果。
   */
  async #offerPiCommand(): Promise<void> {
    if (process.platform !== "darwin" || existsSync(this.#piCommandDeclinedPath())) return;
    const runtime = this.#packagedRuntime();
    if (runtime === undefined) return;
    const managed = this.#managedRoot();
    let managedEntry: string | undefined;
    try { managedEntry = await activeManagedEntry("pi", managed); } catch { return; }
    const current = process.env.ORBIS_PI_ENTRY;
    const status = await piCommandStatus({ managedEntry, usingManaged: current !== undefined && installationSource(current, managed) === "managed" });
    if (status.state !== "available") return;
    try {
      await installMacPiCommand(runtime.node, managed);
      this.log("已安装终端命令 pi；新开的终端窗口里即可使用");
    } catch (error) {
      if (error instanceof PiCommandCancelledError) {
        await writeFile(this.#piCommandDeclinedPath(), `${new Date().toISOString()}\n`).catch(() => {});
        this.log("未安装终端命令 pi；需要时可在设置页安装");
      } else this.log(`安装终端命令 pi 失败：${error instanceof Error ? error.message : String(error)}；可在设置页重试`);
    }
  }

  /** macOS 的 `pi` 命令要一次管理员授权：装 Pi 时顺势请求一次，之后由设置页按钮安装或移除；Windows 自动维护。 */
  async piCommand(action: string): Promise<AgentInstallStatus[]> {
    if (this.#qa) throw new Error("QA Host 不修改系统终端命令");
    if (process.platform !== "darwin") throw new Error("Windows 会自动维护 pi 命令");
    if (action === "install") {
      await this.#requireAgentEnabled("pi");
      const runtime = this.#packagedRuntime();
      if (runtime === undefined) throw new Error("开发运行时不安装 pi 命令");
      await installMacPiCommand(runtime.node, this.#managedRoot());
      await rm(this.#piCommandDeclinedPath(), { force: true });
      this.log("已安装终端命令 pi；新开的终端窗口里即可使用");
    } else if (action === "remove") {
      await removeMacPiCommand();
      this.log("已移除终端命令 pi");
    } else throw new Error("未知操作");
    return this.detect();
  }

  async setPiIntegration(enabled: boolean): Promise<void> {
    if (this.#qa) throw new Error("QA Host 不修改全局 Pi 集成");
    if (enabled) await this.#requireAgentEnabled("pi");
    if (process.platform !== "darwin") throw new Error("Pi 集成开关仅用于 macOS；Windows 由安装器维护");
    const extensionDir = fileURLToPath(new URL("../../pi-extension/", import.meta.url));
    if (!extensionDir.includes(".app/Contents/Resources/runtime/")) {
      this.log("开发运行时不改动 Pi 配置；打包后的 Orbis Host 才会登记 Pi 扩展");
      return;
    }
    await updatePiIntegration({ extensionDir, uninstall: !enabled });
    this.log(enabled ? "已为本机 Pi 登记 Orbis 扩展；新启动的 Pi 会连接 Host，已在运行的 Pi 需重启" : "已从本机 Pi 配置中移除 Orbis 扩展");
    // 关闭集成是「删除 Orbis Host 之前的收尾」：终端命令也一起撤掉（可能需要管理员授权）。
    if (!enabled) await removeMacPiCommand();
  }

  async setClaudeIntegration(enabled: boolean, allowMissing = false, signal?: AbortSignal): Promise<void> {
    if (this.#qa) throw new Error("QA Host 不修改全局 Claude 集成");
    if (enabled) await this.#requireAgentEnabled("claude");
    const pluginDir = fileURLToPath(new URL("../../claude-mod/", import.meta.url));
    if (!/[\\/]runtime[\\/]packages[\\/]claude-mod[\\/]?$/u.test(pluginDir)) {
      this.log("开发运行时不改动 Claude Code 配置；打包后的 Orbis Host 才会登记 Claude Code 插件");
      return;
    }
    const result = await updateClaudeIntegration({ pluginDir, uninstall: !enabled, ...(signal === undefined ? {} : { signal }) });
    if (result === "claude_not_found") {
      if (enabled && !allowMissing) throw new Error("没有找到 Claude Code（claude 命令）；请先安装 Claude Code 再开启");
      return;
    }
    this.#claudeIntegrationInstalled = enabled;
    this.log(enabled ? "已为本机 Claude Code 安装 Orbis 插件；新启动的 Claude Code 会连接 Host，已在运行的请执行 /reload-plugins 或重启"
      : "已从本机 Claude Code 卸载 Orbis 插件");
  }

  /**
   * The settings switch. A user choice supersedes automatic registration still in flight: both
   * run the same `claude plugin` commands, which must not interleave.
   */
  async configureClaudeIntegration(enabled: boolean): Promise<void> {
    if (!enabled) {
      this.#claudeIntegrationPreference = { claudeIntegrationEnabled: false };
      await this.#service?.refreshLocalAgentAvailability("claude");
    }
    try {
      if (enabled) {
        await this.#requireAgentEnabled("claude");
        await this.#claudeIntegrationTask;
        if (!this.#claudeIntegrationInstalled) {
          await this.setClaudeIntegration(true);
        }
        this.#claudeIntegrationPreference = { claudeIntegrationEnabled: true };
      } else {
        this.#claudeIntegrationAbort?.abort();
        await this.#claudeIntegrationTask;
        await this.setClaudeIntegration(false);
      }
      // An explicit choice that succeeded replaces whatever the automatic run last reported (such as a failure).
      this.#emit({ event: "preparation", kind: "claude", state: "idle" });
    } finally {
      await this.#service?.refreshLocalAgentAvailability("claude");
    }
  }

  /**
   * HOST-PREP-04: automatic registration runs beside the Host. Missing Claude Code or a failed plugin
   * command must not prevent the Host from opening or connecting; the result is reported as an event.
   */
  #ensureClaudeIntegration(settings: Pick<DesktopSettings, "claudeIntegrationEnabled">): void {
    if (this.#qa || !this.#agentEnablement.allows("claude") || settings.claudeIntegrationEnabled === false || this.#claudeIntegrationInstalled || this.#claudeIntegrationTask !== undefined) return;
    const abort = this.#claudeIntegrationAbort = new AbortController();
    this.#emit({ event: "preparation", kind: "claude", state: "preparing" });
    const task: Promise<void> = this.setClaudeIntegration(true, true, abort.signal).then(() => {
      this.#emit({ event: "preparation", kind: "claude", state: this.#claudeIntegrationInstalled ? "ready" : "idle" });
    }, (error: unknown) => {
      if (abort.signal.aborted) { this.#emit({ event: "preparation", kind: "claude", state: "idle" }); return; }
      const message = error instanceof Error ? error.message : String(error);
      this.log(`登记 Claude Code 插件失败：${message}`);
      this.#emit({ event: "preparation", kind: "claude", state: "error", message });
    }).finally(() => {
      if (this.#claudeIntegrationTask === task) this.#claudeIntegrationTask = undefined;
      if (this.#claudeIntegrationAbort === abort) this.#claudeIntegrationAbort = undefined;
      void this.#service?.refreshLocalAgentAvailability("claude");
    });
    this.#claudeIntegrationTask = task;
  }

  /**
   * Host-opened Claude Code waits for registration still in flight. Without it, the launcher would add
   * a one-off `--plugin-dir` while the installed plugin appears underneath: one TUI, two bridges.
   */
  async #claudeIntegrationSettled(): Promise<void> { await this.#claudeIntegrationTask; }

  #claudeServiceOptions() {
    const launcher = this.#claudeLauncher();
    if (this.#qa) {
      return { launcher, configDir: join(this.#qa.home, ".claude") };
    }
    const desktopOptIn = (process.platform === "win32" || process.platform === "darwin")
      && orbisEnvironment(process.env, "CLAUDE_DESKTOP") === "1";
    if (!desktopOptIn) {
      return { launcher };
    }
    return {
      launcher,
      desktopLauncher: new ClaudeDesktopLocalLauncher({
        activeConfigDir: () => this.#providers.activeClaudeConfigDir(),
        enabled: () => this.#claudeIntegrationPreference.claudeIntegrationEnabled !== false
          && this.#agentEnablement.allows("claude"),
        prepare: () => this.#claudeIntegrationSettled(),
      }),
    };
  }

  #claudeLauncher(): ClaudeLauncher {
    const terminal = new TerminalClaudeLauncher({ stateDir: this.#stateDir, configDir: () => this.#providers.activeClaudeConfigDir() });
    return {
      unavailable: () => terminal.unavailable(),
      launch: async request => { await this.#claudeIntegrationSettled(); await terminal.launch(request); },
      sessionConfiguration: cwd => terminal.sessionConfiguration(cwd),
    };
  }

  async start(settings: DesktopSettings): Promise<void> {
    // HOST-LANE-01: a pause no longer queues behind this start. One that lands before the Host is
    // marked running cancels it here; one that lands later abandons the attempt through #desired.
    const generation = this.#lifecycleGeneration;
    if (this.#qa) settings = { ...settings, relayUrl: this.#qa.activation.relayUrl, credential: this.#qa.activation.credential,
      lanPort: 0, piIntegrationEnabled: false, claudeIntegrationEnabled: false };
    settings.relayUrl = validateDesktopRelay(settings.relayUrl);
    if (!this.#qa && !/^orbis_host_[\w-]{43}$/.test(settings.credential)) throw new Error("请先通过 QQ 邮箱注册并激活这台电脑");
    if (this.#desired) throw new Error("Host 已在运行，请先暂停连接");
    // HOST-LIVE-01: the desktop resumes right after a change it paused for. An attempt that the
    // pause abandoned mid-handshake still disposes what it created, so wait for it instead of failing.
    while (this.#starting) await this.#attemptSettled;
    if (this.#desired) throw new Error("Host 已在运行，请先暂停连接");
    await this.#checkExistingHost();
    this.#legacyDshEnabled ||= settings.dshEnabled === true;
    this.#legacyCodexEnabled ||= settings.codexEnabled === true;
    this.#legacyKimiEnabled ??= settings.kimiCodeEnabled;
    await this.readAgentEnablement();
    await this.#environment(settings);
    this.#claudeIntegrationPreference = settings;
    if (generation !== this.#lifecycleGeneration) return;
    if (!this.#hostId || !this.#hostName) {
      const identity = await loadOrCreateHostIdentity({ dir: this.#stateDir });
      this.#hostId = identity.hostId;
      this.#hostName = identity.hostName;
    }
    this.#desired = settings;
    this.#attempt = 0;
    await this.#connect();
    await this.#geminiMcp.ensurePolicyLoaded(
      typeof settings.geminiMcpAgentOrchestrationEnabled === "boolean"
        ? settings.geminiMcpAgentOrchestrationEnabled
        : undefined,
    );
    if (!this.#qa && !this.#geminiMcpShutdown && settings.geminiMcpEnabled === true && this.#desired === settings) {
      if (settings.geminiMcpAdminEnabled) this.#geminiMcp.restoreAdminPreference();
      void this.#geminiMcp.setEnabled(true).catch(error => this.log(`Gemini MCP 启动失败：${error instanceof Error ? error.message : String(error)}`));
    }
  }

  geminiMcpStatus(): GeminiMcpStatus {
    return this.#geminiMcp.getStatus();
  }

  async setGeminiMcpEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    if (this.#qa) return this.#geminiMcp.getStatus();
    const generation = this.#lifecycleGeneration;
    if (enabled && (!this.#hostId || !this.#hostName)) {
      const identity = await loadOrCreateHostIdentity({ dir: this.#stateDir });
      this.#hostId = identity.hostId;
      this.#hostName = identity.hostName;
    }
    if (this.#geminiMcpShutdown || generation !== this.#lifecycleGeneration) return this.#geminiMcp.getStatus();
    if (this.#desired) this.#desired.geminiMcpEnabled = enabled;
    return await this.#geminiMcp.setEnabled(enabled);
  }

  async setGeminiMcpAgentOrchestrationEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    if (this.#geminiMcpShutdown) return this.#geminiMcp.getStatus();
    if (this.#desired) this.#desired.geminiMcpAgentOrchestrationEnabled = enabled;
    return await this.#geminiMcp.setAgentOrchestrationEnabled(enabled);
  }

  // A native prompt can outlive a desktop command. Acknowledge "requesting" on the MCP lane;
  // the terminal result is published by onStatusChange, so disable/stop/shutdown can preempt it.
  async setGeminiMcpAdminEnabled(enabled: boolean): Promise<GeminiMcpStatus> {
    if (this.#qa || this.#geminiMcpShutdown) return this.#geminiMcp.getStatus();
    const change = this.#geminiMcp.setAdminEnabled(enabled);
    if (!enabled) return change;
    void change.catch(() => this.log("Gemini MCP 管理员授权失败"));
    return this.#geminiMcp.getStatus();
  }

  async cancelGeminiMcpAdminAuthorization(): Promise<GeminiMcpStatus> {
    if (this.#qa || this.#geminiMcpShutdown) return this.#geminiMcp.getStatus();
    return this.#geminiMcp.cancelAdminAuthorization();
  }

  async regenerateGeminiMcpPairingCode(): Promise<GeminiMcpStatus> {
    if (this.#qa) return this.#geminiMcp.getStatus();
    return await this.#geminiMcp.regeneratePairingCode();
  }

  async revokeGeminiMcpGrants(): Promise<GeminiMcpStatus> {
    if (this.#qa) return this.#geminiMcp.getStatus();
    return await this.#geminiMcp.revokeAllGrants();
  }

  async revokeGeminiMcpClient(clientId: string): Promise<GeminiMcpStatus> {
    if (this.#qa) return this.#geminiMcp.getStatus();
    return await this.#geminiMcp.revokeClient(clientId);
  }

  async readCustomAgents(): Promise<{
    agents: Array<{
      slug: string;
      kind: string;
      title: string;
      shortTitle: string;
      enabled: boolean;
      ready: boolean;
      launchable: boolean;
      onlineSessions: number;
      transport: string;
      endpointSummary: string;
      lightHex: string;
      darkHex: string;
      monogram: string;
      variantBadge: string | null;
      viewOnlyClose: boolean;
      registration: CustomAgentRegistration;
    }>;
  }> {
    const store = new CustomAgentRegistry(this.#stateDir);
    const saved = await store.list();
    const liveBySlug = new Map(
      (this.#service?.listCustomAgentStatuses() ?? []).map((item) => [item.registration.slug, item]),
    );
    const agents = saved.map((reg) => {
      const live = liveBySlug.get(reg.slug);
      const desc = live?.descriptor ?? toCustomAgentDescriptor(reg);
      const endpointSummary =
        reg.transport.mode === "acp-ws"
          ? reg.transport.url
          : reg.transport.mode === "acp-stdio"
            ? [reg.transport.command, ...reg.transport.args].join(" ")
            : reg.transport.launchCommand
              ? [reg.transport.launchCommand, ...reg.transport.launchArgs].join(" ")
              : "终端主动接入 (~/.orbis/loopback.json)";
      return {
        slug: reg.slug,
        kind: desc.kind,
        title: desc.title,
        shortTitle: desc.shortTitle,
        enabled: reg.enabled !== false,
        ready: live?.ready ?? false,
        launchable: live?.launchable ?? false,
        onlineSessions: live?.onlineSessions ?? 0,
        transport: desc.transport,
        endpointSummary,
        lightHex: desc.lightHex,
        darkHex: desc.darkHex,
        monogram: desc.monogram,
        variantBadge: desc.variantBadge,
        viewOnlyClose: desc.viewOnlyClose,
        registration: reg,
      };
    });
    return { agents };
  }

  async upsertCustomAgent(
    input: unknown,
    allowOverwrite = true,
  ): Promise<Awaited<ReturnType<DesktopRuntime["readCustomAgents"]>>> {
    const parsed = CustomAgentRegistrationSchema.parse(input);
    const store = new CustomAgentRegistry(this.#stateDir);
    await store.upsert(parsed, { allowOverwrite });
    if (this.#service) {
      if (parsed.enabled === false) {
        await this.#service.unregisterCustomAgent(parsed.slug);
      } else {
        this.#service.registerCustomAgent(parsed, true);
      }
    }
    const snapshot = await this.readCustomAgents();
    this.#emit({ event: "customAgents", snapshot });
    return snapshot;
  }

  async setCustomAgentEnabled(
    slugRaw: unknown,
    enabled: boolean,
  ): Promise<Awaited<ReturnType<DesktopRuntime["readCustomAgents"]>>> {
    const slug = typeof slugRaw === "string" ? slugRaw.replace(/^ext\./u, "").trim() : "";
    const store = new CustomAgentRegistry(this.#stateDir);
    let updated: CustomAgentRegistration | undefined;
    await store.mutate((existing) => {
      const index = existing.findIndex((item) => item.slug === slug);
      if (index < 0) throw new Error(`未找到自定义 Agent: ${slug}`);
      updated = { ...existing[index]!, enabled };
      const next = [...existing];
      next[index] = updated;
      return next;
    });
    if (this.#service && updated) {
      if (!enabled) {
        await this.#service.unregisterCustomAgent(slug);
      } else {
        this.#service.registerCustomAgent(updated, true);
      }
    }
    const snapshot = await this.readCustomAgents();
    this.#emit({ event: "customAgents", snapshot });
    return snapshot;
  }

  async removeCustomAgent(
    slugRaw: unknown,
  ): Promise<Awaited<ReturnType<DesktopRuntime["readCustomAgents"]>>> {
    const slug = typeof slugRaw === "string" ? slugRaw.replace(/^ext\./u, "").trim() : "";
    if (!slug) throw new Error("缺少自定义 Agent 标识");
    const store = new CustomAgentRegistry(this.#stateDir);
    await store.remove(slug);
    await this.#service?.unregisterCustomAgent(slug);
    const snapshot = await this.readCustomAgents();
    this.#emit({ event: "customAgents", snapshot });
    return snapshot;
  }

  async importCustomAgentServers(rawJsonText: unknown): Promise<{
    importedCount: number;
    snapshot: Awaited<ReturnType<DesktopRuntime["readCustomAgents"]>>;
  }> {
    const parsedJson: unknown =
      typeof rawJsonText === "string" ? JSON.parse(rawJsonText) : rawJsonText;
    const entries = parseStandardAcpAgentServers(parsedJson);
    if (entries.length === 0) throw new Error("未在 agent_servers 中找到可导入的 Agent 条目");
    const store = new CustomAgentRegistry(this.#stateDir);
    const { added } = await store.importRegistrations(entries);
    for (const entry of added) {
      if (entry.enabled !== false) {
        this.#service?.registerCustomAgent(entry, true);
      }
    }
    const snapshot = await this.readCustomAgents();
    this.#emit({ event: "customAgents", snapshot });
    return { importedCount: added.length, snapshot };
  }

  async reconnectCustomAgent(
    slugRaw: unknown,
  ): Promise<Awaited<ReturnType<DesktopRuntime["readCustomAgents"]>>> {
    const slug = typeof slugRaw === "string" ? slugRaw.replace(/^ext\./u, "").trim() : "";
    const backend = this.#service?.getCustomAgentBackend(slug);
    if (backend instanceof ExtAcpBackend) {
      await backend.reconnect();
    }
    const snapshot = await this.readCustomAgents();
    this.#emit({ event: "customAgents", snapshot });
    return snapshot;
  }

  #scheduleCustomAgentsPush(): void {
    if (this.#customAgentsRefreshTimer !== undefined) return;
    this.#customAgentsRefreshTimer = setTimeout(() => {
      this.#customAgentsRefreshTimer = undefined;
      if (!this.#service) return;
      void this.readCustomAgents()
        .then((snapshot) => {
          if (this.#service) this.#emit({ event: "customAgents", snapshot });
        })
        .catch(() => undefined);
    }, 50);
    this.#customAgentsRefreshTimer.unref?.();
  }

  async readDesktopControl(probe = false, restartIdleHelper = false): Promise<RemoteDesktopControlStatus> {
    return await this.#remoteDesktop.readStatus(!this.#qa && probe, !this.#qa && restartIdleHelper);
  }

  async setDesktopControlPolicy(input: Record<string, unknown>): Promise<RemoteDesktopControlStatus> {
    const patch: {
      enabled?: boolean;
      allowInput?: boolean;
      mcpMode?: RemoteDesktopMcpMode;
      forwardNotifications?: boolean;
    } = {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== "boolean") throw new Error("Invalid desktopControl.enabled");
      patch.enabled = input.enabled;
    }
    if (input.allowInput !== undefined) {
      if (typeof input.allowInput !== "boolean") throw new Error("Invalid desktopControl.allowInput");
      patch.allowInput = input.allowInput;
    }
    if (input.mcpMode !== undefined) {
      if (input.mcpMode !== "off" && input.mcpMode !== "view_only" && input.mcpMode !== "full_control") {
        throw new Error("Invalid desktopControl.mcpMode");
      }
      patch.mcpMode = input.mcpMode;
    }
    if (input.forwardNotifications !== undefined) {
      if (typeof input.forwardNotifications !== "boolean") {
        throw new Error("Invalid desktopControl.forwardNotifications");
      }
      patch.forwardNotifications = input.forwardNotifications;
    }
    return await this.#remoteDesktop.setPolicy(patch);
  }

  async disconnectAllDesktopSessions(): Promise<RemoteDesktopControlStatus> {
    return await this.#remoteDesktop.disconnectAllSessions("stopped");
  }

  async #checkExistingHost(): Promise<void> {
    let descriptor: { pid?: number; url?: string };
    try { descriptor = JSON.parse(await readFile(join(this.#stateDir, "loopback.json"), "utf8")) as { pid?: number }; }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
    if (descriptor.pid && descriptor.pid !== process.pid) {
      let alive = true;
      try { process.kill(descriptor.pid, 0); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") alive = false; }
      if (alive && await loopbackPortAlive(descriptor.url)) throw new Error("已有另一个 Host 正在运行。请先在原窗口退出，再从客户端启动。");
      await rm(join(this.#stateDir, "loopback.json"), { force: true });
    }
  }

  async #connect(): Promise<void> {
    const settings = this.#desired;
    if (!settings || this.#starting) return;
    this.#starting = true;
    let settleAttempt = (): void => {};
    this.#attemptSettled = new Promise(resolve => { settleAttempt = resolve; });
    this.#emit({ event: "state", state: "connecting" });
    try {
      await this.#checkExistingHost();
      if (this.#desired !== settings) return;

      // Codex Desktop is independent of the optional terminal backend. The Host only opens
      // it after an App session request; an already attached instance is reused by the lifecycle.
      // Closures below stay bound to this attempt's lifecycle. Disposal revokes
      // its field before draining the service; activation loss and retry can
      // keep the same settings while queued requests from that service settle.
      const createCodexDesktop = (): CodexDesktopLifecycle => {
        const desktopLifecycle = createCodexDesktopLifecycle({
          stateDir: this.#stateDir,
          log: line => this.log(line),
          onReady: runtime => {
            if (this.#desired !== settings || this.#codexDesktopLifecycle !== desktopLifecycle || !this.#agentEnablement.allows("codexDesktop")) throw new Error("Host 正在暂停，已取消 Codex Desktop 接入");
            return this.#service?.attachCodexDesktopRuntime(runtime);
          },
          onOffline: runtime => {
            if (this.#desired === settings && this.#codexDesktopLifecycle === desktopLifecycle) this.#service?.detachCodexDesktopRuntime(runtime);
          },
          // 分档变了才回调（探测每 2s 一次，不能把它变成心跳）：一条给 Host 界面，
          // 一条给已配对的手机，否则手机上只能靠 device.ready 的偶然重播。
          onStatusChange: status => {
            if (this.#desired !== settings || this.#codexDesktopLifecycle !== desktopLifecycle) return;
            this.log(`Codex Desktop 接入：${status.state} · ${status.reason}`);
            this.#emit({ event: "codexDesktop", status });
            this.#service?.announceCodexDesktopStatus();
          },
        });

        return desktopLifecycle;
      };

      // HOST-PREP-05: the DeepSeek Web backend (local service lock up to 60 s, Web handshake 15 s)
      // is attached after the Relay is online, like the terminal Codex backend; see #prepareDsh.
      const probeDsh = async (): Promise<boolean> => {
        try { await resolveDshCommand(await this.#providers.environment("dsh")); return true; }
        catch { return false; }
      };
      const connectDshRuntime = async (existingOnly = false): Promise<DshRuntime | undefined> => {
        const lease = this.#agentEnablement.lease("dsh");
        if (!lease) return undefined;
        if (this.#dshRuntime?.isReady()) return this.#dshRuntime;
        const env = await this.#providers.environment("dsh");
        if (lease?.isCurrent() === false || this.#desired !== settings) return undefined;
        const runtime = existingOnly ? await DshRuntime.connectExisting(env) : await DshRuntime.create(env);
        if (this.#desired !== settings || lease?.isCurrent() === false) {
          await runtime?.stop().catch(() => {});
          if (!existingOnly) throw new Error("Host 正在暂停，已取消 DeepSeek 启动");
          return undefined;
        }
        if (runtime) this.#dshRuntime = runtime;
        return runtime;
      };
      const createDshDesktopLifecycle = (): DshDesktopLifecycle => {
        const lifecycle = new DshDesktopLifecycle({
          stateDir: this.#stateDir,
          log: line => this.log(line),
          onStatusChange: status => {
            if (this.#desired !== settings || this.#dshDesktopLifecycle !== lifecycle || !this.#agentEnablement.allows("dshDesktop")) return;
            this.log(`DeepSeek Desktop 接入：${status.state} · ${status.reason}`);
            this.#emit({ event: "dshDesktop", status });
            this.#service?.announceDshDesktopStatus();
          },
        });
        return lifecycle;
      };
      if (this.#desired !== settings) { await this.#dispose(); return; }
      const connectDshDesktop = async (existingOnly = false): Promise<DshRuntime | undefined> => {
        if (this.#qa) {
          if (existingOnly) return undefined;
          throw new Error("QA Host 不连接正式 DeepSeek 桌面会话");
        }
        if (this.#desired !== settings) {
          if (!existingOnly) throw new Error("Host 正在暂停，已取消 DeepSeek Desktop 接入");
          return undefined;
        }
        const dshDesktopLifecycle = this.#dshDesktopLifecycle;
        const lease = this.#agentEnablement.lease("dshDesktop");
        if (!lease || !dshDesktopLifecycle) return undefined;
        if (this.#dshDesktopRuntime?.isReady()) return this.#dshDesktopRuntime;
        const runtime = existingOnly ? await dshDesktopLifecycle.connectExisting() : await dshDesktopLifecycle.ensure();
        if (this.#desired !== settings || this.#dshDesktopLifecycle !== dshDesktopLifecycle || !lease.isCurrent()) {
          // Release only Orbis's connection; Desktop keeps running (DSH-DESKTOP-07).
          await runtime?.stop().catch(() => {});
          if (!existingOnly) throw new Error("Host 正在暂停，已取消 DeepSeek Desktop 接入");
          return undefined;
        }
        if (runtime) this.#dshDesktopRuntime = runtime;
        return runtime;
      };
      const createKimiCodeRuntime = async (kind: KimiKind): Promise<KimiRuntime> => {
        const config = await loadKimiCodeConfig(this.#stateDir);
        const source: KimiSource = kind === KIMI_DESKTOP_KIND ? "desktop" : "web";
        return createLocalKimiRuntime({ stateDir: this.#stateDir, homeDir: config.kimiCodeHome, source,
          ...(config.kimiCodeEndpoint === undefined || source !== config.kimiCodeSource ? {} : { endpoint: config.kimiCodeEndpoint }), log: line => this.log(line) });
      };
      let relayAuthenticated = false;
      const service = await HostService.create({
        ...(!this.#qa ? {
          agyCredentialConfigured: () => this.#agyHasCredential(),
          agyCliAvailable: () => this.#agyCliInstalled !== false,
          agyCredentialVerified: () => this.#agyVerified,
          agyAuthenticationMethod: () => this.#agyAuthenticationMethod(),
          agyListProviders: () => this.#agyAccounts.providerSummaries(Boolean(this.#agyEnvironmentKey()), this.#agyVerified),
          agyListQuotaTargets: () => this.#agyAccounts.listQuotaTargets(this.#agyAuthConfig(), this.#agyVerified),
          agySwitchAccount: async (id: string) => {
            await this.selectAgyAccount(id);
            return this.#agyAccounts.providerSummaries(Boolean(this.#agyEnvironmentKey()), this.#agyVerified);
          },
          agySubscriptionSupported: () => this.#agySubscriptionSupported(),
          queryAgySubscription: () => queryAgySubscriptionQuota(this.#stateDir, this.#agyAuthConfig(), undefined, Date.now(), this.#agyInstanceId()),
          queryAgyAccountSubscription: (target) =>
            queryAgySubscriptionQuotaFromTokenSource({
              stateDir: this.#stateDir,
              auth: target.auth,
              instanceId: target.instanceId,
              tokenFilePath: target.tokenFilePath,
              allowKeyringFallback: target.allowKeyringFallback,
              now: Date.now(),
            }),
          createAgyRuntime: (hostId: string) => new AgyRuntime(async signal => {
            while (this.#agyVerification) {
              await awaitWithSignal(this.#agyVerification, signal);
              signal.throwIfAborted();
            }
            return openAgyBackend(this.#stateDir, signal, { auth: this.#agyAuthConfig(), instanceId: this.#agyInstanceId() });
          }, hostId, agySubmissionFence(this.#stateDir)),
          createAgyDesktopRuntime: () => {
            const rt = new AgyDesktopRuntime({
              stateDir: this.#stateDir,
              hasRemoteDevice: () => service.hasConnectedAgyDesktopDevice(),
              log: line => this.log(line),
            });
            rt.onStatusChange = nextStatus => {
              if (this.#desired !== settings || this.#agyDesktopRuntime !== rt || !this.#agentEnablement.allows("agyDesktop")) return;
              this.#emit({ event: "agyDesktop", status: nextStatus });
              service.announceAgyDesktopStatus();
            };
            this.#agyDesktopRuntime = rt;
            queueMicrotask(() => {
              if (this.#agyDesktopRuntime === rt && this.#agentEnablement.allows("agyDesktop")) {
                this.#emit({ event: "agyDesktop", status: rt.status() });
              }
            });
            return rt;
          },
          agyDesktopStatus: () => this.#agyDesktopRuntime?.status(),
          createGeminiWebRuntime: (hostId: string) => {
            const rt = new GeminiWebRuntime({
              stateDir: this.#stateDir,
              hostId,
              getHostName: () => this.#hostName || hostname(),
              autoLaunchChrome: !this.#qa,
              hasRemoteDevice: () => service.hasConnectedGeminiWebDevice(),
              log: line => this.log(line),
            });
            rt.onStatusChange = nextStatus => {
              if (this.#desired !== settings || this.#geminiWebRuntime !== rt || !this.#agentEnablement.allows("geminiWeb")) return;
              this.#emitDesktopGeminiWebStatus(rt, nextStatus);
              service.announceGeminiWebStatus();
            };
            this.#geminiWebRuntime = rt;
            queueMicrotask(() => {
              if (this.#geminiWebRuntime === rt && this.#agentEnablement.allows("geminiWeb")) {
                this.#emitDesktopGeminiWebStatus(rt, rt.status());
              }
            });
            return rt;
          },
          geminiWebStatus: () => this.#geminiWebRuntime?.status(),
        } : {}),
        ...(this.#qa ? {} : { createKimiCodeRuntime, kimiCodeDesktopSupported: supportsKimiDesktop, openClawLauncher: createOpenClawLocalLauncher(),
          createOpenCodeConnection: () => new OpenCodeServiceConnection({ launcher: createOpenCodeLocalLauncher() }) }),
        agentEnablement: this.#agentEnablement,
        extensionManager: this.#extensions,
        botManager: this.#bot,
        onCustomAgentsChanged: () => {
          if (this.#service === service && this.#desired === settings) {
            this.#scheduleCustomAgentsPush();
          }
        },
        remoteDesktopManager: this.#remoteDesktop,
        onSubscriptionAutoSwitchChanged: state => this.#emit({ event: "autoSwitchChanged", state }),
        ...(this.#qa ? { openClaw: false as const, opencodeConnection: false as const } : {}),
        providers: this.#providers,
        prepareLocalAgent: async (kind, lease) => {
          if (this.#desired !== settings || !lease.isCurrent()) return;
          if (kind === "pi") {
            await this.#environment(settings, kind);
            if (!this.#qa && lease.isCurrent() && process.platform === "darwin" && settings.piIntegrationEnabled !== false) {
              await this.setPiIntegration(true);
            }
          } else this.#prepareClaudeIntegration();
        },
        providerUsage: (kind, id) => this.#usage.get(kind, id),
        managementBackends: () => (["pi", "codex", "dsh"] as const).map(kind => {
          const status = this.#detected.get(kind);
          return { kind, installed: status?.installed ?? null, version: status?.version ?? null };
        }),
        stateDir: this.#stateDir, relayUrl: settings.relayUrl, credential: settings.credential,
        desktopUiPid: process.ppid,
        sharedResourceServices: () => this.#sharedResourceServices(),
        restartResourceService: serviceId => this.#restartResourceService(serviceId),
        terminateResourceService: serviceId => this.#terminateResourceService(serviceId),
        afterTerminateResourceService: serviceId => this.#afterTerminateResourceService(serviceId),
        ...(this.#qa ? { sessionsRoot: join(this.#qa.home, ".pi", "agent", "sessions") } : {}),
        ...((() => {
          const envLan = orbisEnvironment(process.env, "LAN_PORT");
          const parsedEnvLan = envLan !== undefined && /^\d+$/u.test(envLan) ? Number.parseInt(envLan, 10) : undefined;
          const resolvedLanPort = settings.lanPort ?? (parsedEnvLan !== undefined && parsedEnvLan <= 65_535 ? parsedEnvLan : undefined);
          return resolvedLanPort === undefined ? {} : { lanPort: resolvedLanPort };
        })()),
        // 终端 Codex 后端在后台接入（见 #prepareCodex）。启动时它可能还没就绪：
        // 这里只给接入点，不等待它，否则一次下载就能把手机挡在中继外面。
        codexLaunch: async (request: { cwd: string }) => {
          const runtime = await this.#ensureCodex(settings);
          // The terminal shim falls back to the standalone CLI either way; the log should still say why.
          if (runtime === undefined) throw new Error(!settings.codexEnabled ? "Codex 终端接入未启用"
            : this.#codexPrepare !== undefined ? "Codex 后端正在准备，请稍后重试" : "Codex 终端接入未就绪");
          return runtime.prepareTerminalLaunch(request.cwd);
        },
        ensureCodexDesktop: async () => {
          if (this.#qa) throw new Error("QA Host 不连接正式 Codex 桌面会话");
          const lifecycle = this.#codexDesktopLifecycle;
          const lease = this.#agentEnablement.lease("codexDesktop");
          if (this.#desired !== settings || this.#service !== service || !lifecycle || !lease) throw new Error("Host 正在暂停，已取消 Codex Desktop 接入");
          return lifecycle.ensureReady();
        },
        ensureCodexRuntime: () => this.#service === service ? this.#ensureCodex(settings) : Promise.resolve(undefined),
        prepareManagedCodex: async (kind, lease) => {
          if (this.#desired !== settings || !lease.isCurrent()) return false;
          if (kind === "codex") {
            await this.#environment(settings, kind);
            if (!lease.isCurrent()) return false;
            if (settings.codexEnabled) void this.#ensureCodex(settings);
            return resolveCodexCommand().then(() => true, () => false);
          }
          if (this.#qa) return false;
          const lifecycle = this.#codexDesktopLifecycle = createCodexDesktop();
          const installed = await lifecycle.isInstalled();
          if (lease.isCurrent() && this.#codexDesktopLifecycle === lifecycle) void lifecycle.probe().catch(() => {});
          return installed;
        },
        releaseManagedCodex: async kind => {
          if (kind === "codex") { await this.#stopCodex(); this.#emit({ event: "preparation", kind, state: "idle" }); }
          else {
            const lifecycle = this.#codexDesktopLifecycle;
            this.#codexDesktopLifecycle = undefined;
            if (lifecycle?.runtime) service.detachCodexDesktopRuntime(lifecycle.runtime);
            this.#emit({ event: "codexDesktop", status: null });
            await lifecycle?.stop();
          }
        },
        codexDesktopStatus: () => this.#codexDesktopLifecycle?.status,
        ensureDshRuntime: () => connectDshRuntime(),
        recoverDshRuntime: () => connectDshRuntime(true),
        ...(this.#qa ? { codexDesktopLaunchable: false, dshDesktopLaunchable: false } : {}),
        ...(!this.#qa ? { hermes: { getRemoteGateway: () => loadHermesRemoteGatewayConfig(this.#stateDir) } } : {}),
        prepareManagedDsh: async (kind, lease) => {
          if (this.#desired !== settings || !lease.isCurrent()) return false;
          if (kind === "dsh") {
            await this.#environment(settings, kind);
            if (!lease.isCurrent()) return false;
            if (settings.dshEnabled) void this.#prepareDsh(settings, service, lease.isCurrent);
            return probeDsh();
          }
          if (this.#qa) return false;
          const lifecycle = this.#dshDesktopLifecycle = createDshDesktopLifecycle();
          const installed = await lifecycle.isInstalled();
          if (lease.isCurrent() && this.#desired === settings && this.#dshDesktopLifecycle === lifecycle) lifecycle.watch();
          return installed;
        },
        releaseManagedDsh: kind => {
          if (kind === "dsh") { this.#dshRuntime = undefined; this.#emit({ event: "preparation", kind, state: "idle" }); }
          else {
            this.#dshDesktopLifecycle?.stop(); this.#dshDesktopLifecycle = undefined; this.#dshDesktopRuntime = undefined;
            this.#cancelDshDesktopOpen();
            this.#emit({ event: "dshDesktop", status: null });
          }
        },
        dshDesktopStatus: () => this.#dshDesktopLifecycle?.status,
        ensureDshDesktopRuntime: () => connectDshDesktop(),
        recoverDshDesktopRuntime: () => connectDshDesktop(true),
        onDshDesktopOffline: reason => this.#dshDesktopLifecycle?.noteOffline(reason),
        claude: this.#claudeServiceOptions(),
        log: line => this.log(line),
        // 只有“当前这次连接”的链路状态才会到界面：暂停或重启后被作废的尝试还在收尾巴，
        // 它事后发出的 closed/reconnecting 会盖掉“已暂停”，把界面卡在“连接已断开”。
        onStateChange: state => {
          if (state === "connected") relayAuthenticated = true;
          if (this.#desired !== settings) return;
          this.#emit({ event: "state", state });
          // The desktop drops running facts while disconnected. Replay on reconnect even
          // when the actual counts and names have not changed.
          if (state === "connected") { this.#lastStatus = ""; this.status(); }
        },
        onRelayAuthenticationError: error => {
          // Startup rejects through the catch below; reconnects have no start() caller.
          if (relayAuthenticated && error.code === "unauthorized") void this.#requireActivation(settings);
        },
        onPaired: device => { this.#emit({ event: "paired", deviceId: device.deviceId }); this.status(); },
        onPathChange: () => this.status(),
      });
      // 建服务可能跨越一次 stop()：这时它已经不属于任何一次运行，起它只会留下一个没人管的
      // 后台（并接着把状态捅给界面）。自己收掉，然后让 #connect 的 finally 放掉 #starting。
      // 这次尝试在 stop() 之后建出的 Codex / DSH 后端也只属于它：下一次 start 会等它收完再开始。
      if (this.#desired !== settings) { await service.stop().catch(error => this.log(String(error))); await this.#dispose(); return; }
      this.#service = service;
      let deadline: NodeJS.Timeout | undefined;
      try {
        await Promise.race([this.#service.start(), new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("连接中继超时")), 25_000);
        })]);
      } finally { if (deadline) clearTimeout(deadline); }
      this.#attempt = 0;
      this.status();
      // 中继已经连上、手机已经可用；Codex 与 DeepSeek Web 后端在后台接。
      // Host 跑起来后跑一次检测：既把 Agent 状态推给界面，也顺便静默修复终端接入。
      void this.detect(settings).catch(error => this.log(`Agent 检测失败：${error instanceof Error ? error.message : String(error)}`));
    } catch (error) {
      await this.#dispose();
      if (this.#desired !== settings) return;
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Host 启动失败：${message}`);
      if (error instanceof RelayAuthenticationError && error.code === "unauthorized") {
        await this.#requireActivation(settings);
        return;
      }
      if (/unauthorized|credential|已有另一个 Host/i.test(message)) {
        this.#desired = undefined;
        this.#emit({ event: "state", state: "error", message });
      } else if (this.#desired) {
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.#attempt++, 5));
        this.#emit({ event: "state", state: "reconnecting", message });
        this.#retry = setTimeout(() => { void this.#connect(); }, delay);
      }
    } finally { this.#starting = false; settleAttempt(); }
  }

  /**
   * 后台启动所选 CLI 的 app-server，握手后挂到已经在跑的服务上。
   * 路由配置与原生启动仍可能耗时，因此不阻挡中继连接。
   */
  #ensureCodex(settings: DesktopSettings): Promise<CodexRuntime | undefined> {
    const lease = this.#agentEnablement.lease("codex");
    if (this.#desired !== settings || !lease) return Promise.resolve(undefined);
    if (this.#codexRuntime?.isReady()) return Promise.resolve(this.#codexRuntime);
    if (this.#codexPending) return this.#codexPending;
    const pending = this.#prepareCodex(settings, lease.isCurrent)
      .finally(() => { if (this.#codexPending === pending) this.#codexPending = undefined; });
    return this.#codexPending = pending;
  }

  async #prepareCodex(settings: DesktopSettings, current: () => boolean): Promise<CodexRuntime | undefined> {
    if (this.#codexRecoveryTimer !== undefined) {
      clearTimeout(this.#codexRecoveryTimer);
      this.#codexRecoveryTimer = undefined;
    }
    if (this.#codexHealthyTimer !== undefined) {
      clearTimeout(this.#codexHealthyTimer);
      this.#codexHealthyTimer = undefined;
    }
    const controller = new AbortController();
    this.#codexPrepare = controller;
    this.#emit({ event: "preparation", kind: "codex", state: "preparing" });
    try {
      // The app-server reads Codex configuration that local routing may still be rewriting.
      await this.#routing;
      if (this.#desired !== settings || controller.signal.aborted || !current()) return;
      // A dropped WS marks the runtime offline before its listener has exited.
      if (this.#codexRuntime) {
        await this.#releaseCodex();
        if (this.#desired !== settings || controller.signal.aborted || !current()) return;
      }
      let runtimeRef: CodexRuntime | undefined;
      const handleUnexpectedExit = () => {
        if (!runtimeRef || this.#codexRuntime !== runtimeRef) return;
        if (this.#codexHealthyTimer !== undefined) {
          clearTimeout(this.#codexHealthyTimer);
          this.#codexHealthyTimer = undefined;
        }
        const deadRuntime = runtimeRef;
        this.#codex = undefined;
        this.#codexRuntime = undefined;
        this.#service?.detachCodexRuntime(deadRuntime);
        void deadRuntime.stop().catch(() => undefined);
        if (this.#desired === settings && !controller.signal.aborted && current()) {
          this.#codexCrashCount += 1;
          const backoffs = [1_500, 5_000, 15_000] as const;
          const delayMs = backoffs[this.#codexCrashCount - 1];
          if (delayMs !== undefined) {
            this.log(`Codex 终端后端已意外断开，将在 ${(delayMs / 1000).toFixed(1)}s 后自动重连（第 ${this.#codexCrashCount}/3 次）`);
            if (this.#codexRecoveryTimer !== undefined) clearTimeout(this.#codexRecoveryTimer);
            this.#codexRecoveryTimer = setTimeout(() => {
              this.#codexRecoveryTimer = undefined;
              if (this.#desired === settings && current()) void this.#ensureCodex(settings);
            }, delayMs);
            this.#codexRecoveryTimer.unref?.();
          } else {
            const msg = "Codex 终端后端连续异常退出，已暂停自动重启（下次打开会话时将按需重试）";
            this.log(msg);
            this.#emit({ event: "preparation", kind: "codex", state: "error", message: msg });
          }
        } else {
          this.log("Codex 终端后端已断开，下次访问会话时将按需自动重连");
          this.#emit({ event: "preparation", kind: "codex", state: "idle" });
        }
      };
      const server = await CodexAppServer.create({
        log: line => this.log(line),
        onExit: handleUnexpectedExit,
      });
      // 这次接入可能已经因为暂停或改设置而作废：不留没人要的后台进程。
      if (this.#desired !== settings || controller.signal.aborted || !current()) { await server.stop().catch(() => undefined); return; }
      const runtime = new CodexRuntime({
        server,
        sourceCoalesceMs: CODEX_SOURCE_COALESCE_MS,
        log: line => this.log(line),
        onUnexpectedServerExit: handleUnexpectedExit,
        onEvent: () => {},
      });
      runtimeRef = runtime;
      this.#codex = server;
      this.#codexRuntime = runtime;
      // 服务可能已经停掉（暂停正在收尾），那就只收自己的进程。
      const service = this.#service;
      if (service === undefined) { await this.#stopCodex(); return; }
      service.attachCodexRuntime(runtime);
      this.#codexHealthyTimer = setTimeout(() => {
        this.#codexHealthyTimer = undefined;
        if (this.#codexRuntime === runtime && runtime.isReady()) {
          this.#codexCrashCount = 0;
        }
      }, 15_000);
      this.#codexHealthyTimer.unref?.();
      this.#emit({ event: "preparation", kind: "codex", state: "ready" });
      return runtime;
    } catch (error) {
      if (controller.signal.aborted || !current() || this.#desired !== settings) return;
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Codex 暂不可用：${message}`);
      this.#emit({ event: "preparation", kind: "codex", state: "error", message });
    } finally {
      if (this.#codexPrepare === controller) this.#codexPrepare = undefined;
    }
  }

  /**
   * HOST-PREP-05: start or reuse the DeepSeek Web backend after the Relay is online. The service's own
   * DSH slot deduplicates this with the automatic recovery and with a phone that opens DeepSeek first.
   */
  async #prepareDsh(settings: DesktopSettings, service: HostService, current = (): boolean => true): Promise<void> {
    this.#emit({ event: "preparation", kind: "dsh", state: "preparing" });
    try {
      const runtime = await service.prepareDshRuntime();
      if (this.#desired !== settings || !current()) return;
      this.#emit({ event: "preparation", kind: "dsh", state: runtime?.isReady() ? "ready" : "idle" });
    } catch (error) {
      if (this.#desired !== settings || !current()) return;
      const message = error instanceof Error ? error.message : String(error);
      // A phone that opens DeepSeek later starts it on demand, so this is not the last chance.
      this.log(`DeepSeek Harness 暂不可用：${message}`);
      this.#emit({ event: "preparation", kind: "dsh", state: "error", message });
    }
  }

  /** 停止终端 Codex 后端（app-server 子进程与它的 runtime）。 */
  async #stopCodex(): Promise<void> {
    this.#codexReloadPending = false;
    this.#codexCrashCount = 0;
    if (this.#codexRecoveryTimer !== undefined) {
      clearTimeout(this.#codexRecoveryTimer);
      this.#codexRecoveryTimer = undefined;
    }
    if (this.#codexHealthyTimer !== undefined) {
      clearTimeout(this.#codexHealthyTimer);
      this.#codexHealthyTimer = undefined;
    }
    this.#codexPrepare?.abort(); this.#codexPending = undefined;
    await this.#releaseCodex().catch(error => this.log(String(error)));
  }

  async #releaseCodex(): Promise<void> {
    const codex = this.#codex; const codexRuntime = this.#codexRuntime;
    this.#codex = undefined; this.#codexRuntime = undefined;
    const service = this.#service;
    if (service !== undefined && codexRuntime !== undefined) service.detachCodexRuntime(codexRuntime);
    await (codexRuntime ? codexRuntime.stop() : codex?.stop());
  }

  async #adoptCodexSelection(): Promise<{ deferredRestart?: boolean }> {
    if (!this.#desired || !this.#service) {
      this.#codexReloadPending = false;
      return {};
    }
    if (this.#codex || this.#codexRuntime) {
      const idle = !this.#codexRuntime || this.#codexRuntime.isIdleForReload();
      if (!idle) {
        this.#codexReloadPending = true;
        await this.#service.refreshLocalAgentAvailability("codex");
        this.log("Codex 已更新，当前任务继续运行，空闲后将自动切换到新版本");
        return { deferredRestart: true };
      }
      const reopenOnDemand = !this.#desired.codexEnabled;
      await this.#stopCodex();
      await this.#service?.refreshLocalAgentAvailability("codex");
      if (reopenOnDemand && this.#desired && this.#service) void this.#ensureCodex(this.#desired);
      return {};
    }
    this.#codexReloadPending = false;
    await this.#service.refreshLocalAgentAvailability("codex");
    return {};
  }

  async #restartOrDeferDsh(entry?: string): Promise<{ restarted?: boolean; deferredRestart?: boolean }> {
    const env = await this.#providers.environment("dsh");
    const busy = (await this.#dshRuntime?.hasActiveWork()) || (await isDshWebServiceBusy(env));
    if (busy) {
      this.#dshReloadPending = true;
      await this.#service?.refreshLocalAgentAvailability("dsh");
      this.log("DeepSeek 已更新，当前后台任务继续运行，空闲后将自动切换到新版本");
      return { deferredRestart: true };
    }
    this.#dshReloadPending = false;
    const hadRuntime = this.#dshRuntime !== undefined;
    const previous = this.#dshRuntime;
    if (previous) {
      this.#dshRuntime = undefined;
      this.#service?.detachDshRuntime(previous);
      await previous.stop().catch(() => undefined);
    }
    const targetEntry = entry ?? process.env.ORBIS_DSH_ENTRY;
    const cli = await resolveDshCommand(targetEntry ? { ...env, ORBIS_DSH_ENTRY: targetEntry } : env);
    const restarted = await restartDshWebServiceAfterUpdate(env, cli);
    if (restarted) {
      const service = await ensureDshWebService(env);
      const client = await DshWebClient.connect({ url: service.url, env, ...(service.cli ? { cli: service.cli } : {}) });
      try { await applyDshWebProvider(client, env); } finally { await client.stop(); }
      this.log("DeepSeek Web 已使用新版本自动重启，请从 Host 重新打开网页");
    }
    if (this.#desired && this.#service) {
      await this.#service.refreshLocalAgentAvailability("dsh");
      if ((restarted || hadRuntime) && !this.#desired.dshEnabled) {
        await this.#service.prepareDshRuntime().catch(() => undefined);
      }
    }
    return { restarted };
  }

  async #drainDeferredAgentReloads(): Promise<void> {
    if ((!this.#codexReloadPending && !this.#dshReloadPending) || this.#reloadingAgent || this.#installation) return;
    this.#reloadingAgent = true;
    try {
      if (this.#codexReloadPending) {
        if (!this.#desired || !this.#service) this.#codexReloadPending = false;
        else if (!this.#codexRuntime || this.#codexRuntime.isIdleForReload()) {
          this.#codexReloadPending = false;
          const reopenOnDemand = !this.#desired.codexEnabled;
          await this.#stopCodex();
          await this.#service?.refreshLocalAgentAvailability("codex");
          if (reopenOnDemand && this.#desired && this.#service) void this.#ensureCodex(this.#desired);
          this.log("Codex 空闲，已自动切换到新版本");
        }
      }
      if (this.#dshReloadPending) {
        const env = await this.#providers.environment("dsh");
        const busy = (await this.#dshRuntime?.hasActiveWork()) || (await isDshWebServiceBusy(env));
        if (!busy) {
          this.#dshReloadPending = false;
          try {
            await this.#restartOrDeferDsh();
          } catch (error) {
            this.log(`DeepSeek 空闲后自动切换失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } finally {
      this.#reloadingAgent = false;
    }
  }

  async #requireActivation(settings: DesktopSettings): Promise<void> {
    if (this.#desired !== settings) return;
    if (this.#retry) clearTimeout(this.#retry);
    await this.#dispose();
    if (this.#desired !== settings) return;
    this.#desired = undefined;
    this.#emit({ event: "state", state: "error", activationRequired: true,
      message: "激活凭据已失效，请重新激活" });
  }

  /** A wrapper can fall back after LaunchServices returns, even while the Host is paused. */
  #publishCodexDesktopRecovery(): void {
    if (this.#qa || this.#codexDesktopLifecycle !== undefined || !this.#agentEnablement.allows("codexDesktop")) {
      this.#lastCodexDesktopRecovery = undefined;
      return;
    }
    const status = readDesktopRecoveryStatus(codexDesktopEndpointPath(this.#stateDir)) ?? null;
    const text = JSON.stringify(status);
    if (text === this.#lastCodexDesktopRecovery) return;
    this.#lastCodexDesktopRecovery = text;
    this.#emit({ event: "codexDesktop", status });
  }

  status(): void {
    this.#publishCodexDesktopRecovery();
    void this.#drainDeferredAgentReloads();
    const service = this.#service;
    if (!service) return;
    service.refreshRunningAgentSessions();
    const devices = service.devices.filter(d => !d.revoked).map(d => {
      const path = service.activePathOf(d.deviceId);
      if (path) this.#lastSeen.set(d.deviceId, Date.now());
      return {
        deviceId: d.deviceId,
        label: d.label,
        createdAt: d.createdAt,
        path: path ?? "offline",
        lastSeen: this.#lastSeen.get(d.deviceId) ?? 0,
        ...(d.appVersion === undefined ? {} : { appVersion: d.appVersion }),
        ...(d.appVersionCode === undefined ? {} : { appVersionCode: d.appVersionCode }),
      };
    });
    const model = service.readHostState(["backends", "connections", "management", "operations"]);
    const backends = model.domains.find(domain => domain.domain === "backends")?.value as { backends?: { runtimeCount: number }[] } | undefined;
    const status = { event: "status", devices, runtimeCount: backends?.backends?.reduce((sum, backend) => sum + backend.runtimeCount, 0) ?? 0,
      lan: service.lanEndpoints, kimiCodeState: service.kimiCodeConnectionState, kimiCodeDesktopState: service.kimiCodeDesktopConnectionState,
      activeAgentSessions: service.runningAgentSessions(), openClawConnection: service.openClawConnectionState, model };
    const text = JSON.stringify({ ...status, model: { ...model, domains: model.domains.map(domain => ({ ...domain, checkedAt: 0 })) } });
    if (text !== this.#lastStatus) { this.#lastStatus = text; this.#emit(status); }
  }

  async readState(domains?: readonly string[]): Promise<ReturnType<HostService["readHostState"]> | null> {
    const service = this.#service;
    if (!service) return null;
    if (domains === undefined || domains.includes("providers")) await service.refreshProviderFacts();
    if (domains === undefined || domains.includes("catalog")) await service.readHostRange();
    return service.readHostState(domains);
  }

  async readRange(request: Pick<AgentStateRangeRequest, "cursor" | "limit"> = {}): Promise<Awaited<ReturnType<HostService["readHostRange"]>> | null> {
    return await this.#service?.readHostRange(request) ?? null;
  }

  async readResources(forceFresh = false): Promise<HostResourceSnapshot> {
    return this.#service
      ? await this.#service.readResources(forceFresh)
      : await this.#pausedResources.readSnapshot(forceFresh);
  }

  async readTokenUsage(options: TokenUsageReadOptions = {}): Promise<TokenUsageSnapshot> {
    return await this.#tokenUsage.readSnapshot(options);
  }

  async syncTokenUsage(options: TokenUsageReadOptions = {}): Promise<TokenUsageSnapshot> {
    return await this.#tokenUsage.readSnapshot({ ...options, sync: true });
  }

  async runResourceAction(input: unknown): Promise<HostResourcesActionResultMessage> {
    const raw = input && typeof input === "object" ? input as { requestId?: unknown; action?: unknown } : {};
    const requestId = typeof raw.requestId === "string" && raw.requestId.trim() ? raw.requestId.trim().slice(0, 128) : `desktop:${randomUUID()}`;
    const parsed = HostResourceActionSchema.safeParse(raw.action ?? input);
    if (!parsed.success) throw new Error("无效的资源管理操作请求");
    return this.#service
      ? await this.#service.executeResourceAction(requestId, parsed.data)
      : await this.#pausedResources.executeAction(requestId, parsed.data);
  }

  async #sharedResourceServices(): Promise<readonly ResourceSharedServiceSource[]> {
    const services: ResourceSharedServiceSource[] = [];
    const activeCodex = this.#codexRuntime?.appServer ?? this.#codex;
    if (activeCodex) {
      const owned = activeCodex.mode === "owned";
      const codexEndpoint = activeCodex.endpoint;
      const codexRemote = Boolean(codexEndpoint && !isLoopbackEndpoint(codexEndpoint));
      const codexPid = activeCodex.pid
        ?? (!codexRemote && codexEndpoint ? await this.#loopbackPids.resolveUrl(codexEndpoint) : null);
      services.push({
        id: "service:codex",
        agentKind: "codex",
        label: "Codex App Server",
        pid: codexPid,
        status: this.#codexRuntime?.isReady() ? "running" : "starting",
        locality: codexRemote ? "remote" : "local",
        ownedProcess: owned,
        canTerminate: owned || (!codexRemote && codexPid !== null),
        canRestart: owned && this.#desired !== undefined,
      });
    } else if (this.#codexPrepare) {
      services.push({
        id: "service:codex",
        agentKind: "codex",
        label: "Codex App Server",
        pid: null,
        status: "starting",
        locality: "local",
        ownedProcess: true,
        canTerminate: true,
        canRestart: false,
      });
    }
    if (this.#codexDesktopLifecycle?.runtime) {
      const codexDesktopPid = this.#codexDesktopLifecycle.runtime.pid ?? null;
      services.push({
        id: "service:codexDesktop",
        agentKind: "codexDesktop",
        label: "Codex Desktop",
        pid: codexDesktopPid,
        status: "attached",
        locality: "local",
        ownedProcess: false,
        canTerminate: codexDesktopPid !== null,
        canRestart: false,
      });
    }
    if (this.#agyDesktopRuntime?.status().state === "attached") {
      const agyDesktopPid = this.#agyDesktopRuntime.sidecarPid();
      services.push({
        id: "service:agyDesktop",
        agentKind: "agyDesktop",
        label: "Antigravity Desktop",
        pid: agyDesktopPid,
        status: "attached",
        locality: "local",
        ownedProcess: false,
        canTerminate: false,
        canRestart: false,
      });
    }
    const ownedDshPid = await this.#readOwnedDshWebPid();
    const dshUrl = this.#dshRuntime?.endpointUrl ?? process.env.ORBIS_DSH_WEB_URL?.trim();
    const dshRemote = Boolean(dshUrl && !isLoopbackEndpoint(dshUrl));
    const dshPid = ownedDshPid ?? (!dshRemote && dshUrl && this.#dshRuntime?.isReady() ? await this.#loopbackPids.resolveUrl(dshUrl) : null);
    if (dshPid !== null || this.#dshRuntime?.isReady()) {
      const externalUrl = Boolean(process.env.ORBIS_DSH_WEB_URL?.trim());
      const owned = !externalUrl && ownedDshPid !== null;
      services.push({
        id: "service:dsh",
        agentKind: "dsh",
        label: "DeepSeek Web 服务",
        pid: dshPid,
        status: "running",
        locality: dshRemote ? "remote" : "local",
        ownedProcess: owned,
        canTerminate: !dshRemote && (owned || dshPid !== null),
        canRestart: !externalUrl && !this.#desired && process.platform === "win32",
      });
    }
    if (this.#dshDesktopRuntime?.isReady()) {
      const dshDesktopPid = this.#dshDesktopLifecycle?.pid
        ?? this.#dshDesktopRuntime.pid
        ?? (this.#dshDesktopRuntime.endpointUrl ? await this.#loopbackPids.resolveUrl(this.#dshDesktopRuntime.endpointUrl) : null);
      services.push({
        id: "service:dshDesktop",
        agentKind: "dshDesktop",
        label: "DeepSeek Desktop",
        pid: dshDesktopPid,
        status: "attached",
        locality: "local",
        ownedProcess: false,
        canTerminate: dshDesktopPid !== null,
        canRestart: false,
      });
    }
    return services;
  }

  async #readOwnedDshWebPid(): Promise<number | null> {
    if (this.#qa || process.env.ORBIS_DSH_WEB_URL?.trim()) return null;
    const configured = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
    const home = resolve(configured === "~" ? homedir() : /^~[/\\]/u.test(configured) ? join(homedir(), configured.slice(2)) : configured);
    try {
      const raw = JSON.parse(await readFile(join(home, "cache", "orbis-web.json"), "utf8")) as Record<string, unknown>;
      if (raw.version === 1 && raw.owner === "orbis" && Number.isSafeInteger(raw.pid) && Number(raw.pid) > 1) {
        process.kill(Number(raw.pid), 0);
        return Number(raw.pid);
      }
    } catch {
      return null;
    }
    return null;
  }

  async #restartResourceService(serviceId: string): Promise<boolean> {
    if (serviceId === "service:codex") {
      const settings = this.#desired;
      if (!settings) return false;
      await this.#stopCodex();
      const restarted = await this.#ensureCodex(settings);
      return restarted !== undefined;
    }
    if (serviceId === "service:dsh") {
      await this.restartDshServer();
      return true;
    }
    return false;
  }

  async #terminateResourceService(serviceId: string): Promise<boolean> {
    if (serviceId === "service:codex") {
      await this.#stopCodex();
      this.#emit({ event: "preparation", kind: "codex", state: "idle" });
      return true;
    }
    if (serviceId === "service:dsh") {
      const dshUrl = this.#dshRuntime?.endpointUrl ?? process.env.ORBIS_DSH_WEB_URL?.trim();
      if (dshUrl && !isLoopbackEndpoint(dshUrl)) return false;
      const previous = this.#dshRuntime;
      if (previous) {
        this.#dshRuntime = undefined;
        this.#service?.detachDshRuntime(previous);
        await previous.stop().catch(() => undefined);
      }
      this.#emit({ event: "preparation", kind: "dsh", state: "idle" });
      return false;
    }
    if (serviceId === "service:dshDesktop") {
      this.#cancelDshDesktopOpen();
      const previous = this.#dshDesktopRuntime;
      if (previous) {
        this.#dshDesktopRuntime = undefined;
        this.#service?.detachDshRuntime(previous);
        await previous.stop().catch(() => undefined);
      }
      return false;
    }
    return false;
  }

  async #afterTerminateResourceService(serviceId: string): Promise<void> {
    if (serviceId === "service:codexDesktop") {
      await this.#codexDesktopLifecycle?.disconnect();
      this.#publishCodexDesktopRecovery();
    } else if (serviceId === "service:dshDesktop") {
      this.#dshDesktopLifecycle?.noteOffline("已手动结束");
    }
  }

  async pair(): Promise<unknown> {
    if (!this.#service || this.#service.relayState !== "connected") throw new Error("请先连接 Host，再添加手机");
    const opened = await this.#service.openPairingWindow({ ttlSeconds: 120 });
    return { qr: await QRCode.toDataURL(encodePairingQrText(opened.payload), { width: 480, margin: 2 }), expiresAt: opened.expiresAtMs };
  }
  cancelPair(): void { this.#service?.pairing.close(); }
  async revoke(deviceId: string): Promise<void> {
    if (this.#service) {
      if (!this.#service.revokeDevice(deviceId)) throw new Error("设备不存在，或已被撤销");
      this.status();
    } else {
      await this.#checkExistingHost();
      const store = await loadDeviceStore(this.#stateDir);
      if (!revokeDeviceRecord(store, deviceId)) throw new Error("设备不存在，或已被撤销");
      await saveDeviceStore(this.#stateDir, store);
      this.#emit({ event: "status", devices: store.devices.filter(d => !d.revoked).map(d => ({ deviceId: d.deviceId, label: d.label, createdAt: d.createdAt, path: "offline" })), runtimeCount: 0 });
    }
  }
  async renameDevice(deviceId: string, label: string): Promise<void> {
    if (!label.trim() || label.length > 80) throw new Error("设备名称应为 1–80 个字符");
    if (this.#service) {
      if (!this.#service.renameDevice(deviceId, label.trim())) throw new Error("设备不存在");
      this.status();
    } else {
      await this.#checkExistingHost();
      const store = await loadDeviceStore(this.#stateDir);
      const device = store.devices.find(d => d.deviceId === deviceId && !d.revoked);
      if (!device) throw new Error("设备不存在");
      device.label = label.trim();
      await saveDeviceStore(this.#stateDir, store);
      this.#emit({ event: "status", devices: store.devices.filter(d => !d.revoked).map(d => ({ deviceId: d.deviceId, label: d.label, createdAt: d.createdAt, path: "offline" })), runtimeCount: 0 });
    }
  }

  async renameHost(name: string): Promise<void> {
    if (this.#desired) throw new Error("修改电脑名称前请先暂停连接");
    await this.#checkExistingHost();
    if (!name.trim() || name.length > 80) throw new Error("电脑名称应为 1–80 个字符");
    const path = join(this.#stateDir, "host.json");
    const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    stored.hostName = name.trim();
    await writeFile(`${path}.tmp`, JSON.stringify(stored, null, 2), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    this.#hostName = name.trim();
  }

  /**
   * HOST-ACT-15: answers one Relay recovery challenge with this Host's long-term key. The private key
   * never leaves this process; the desktop only relays the challenge and the proof.
   */
  async hostRecoveryProof(request: { hostId: string; challengeId: string; relayPub: string }): Promise<{ proof: string }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.challengeId)) throw new Error("恢复请求无效");
    const identity = await loadOrCreateHostIdentity({ dir: this.#stateDir });
    if (identity.hostId !== request.hostId) throw new Error("电脑身份已变化，请重新激活");
    const shared = deriveSharedSecret(privateKeyFromRaw(identity.privateRaw), fromBase64UrlFixed(request.relayPub, X25519_KEY_BYTES, "relayPub"));
    return { proof: hostRecoveryProof(shared, identity.hostId, request.challengeId) };
  }

  /**
   * HOST-ACT-16: the last-resort activation when a Relay refuses to restore this Host ID. The current
   * identity and its phone pairings move to `retired-identities/`; a new identity keeps the computer name.
   */
  async replaceIdentity(): Promise<unknown> {
    if (this.#desired || this.#starting || this.#service) throw new Error("请先暂停连接，再作为新电脑激活");
    await this.#checkExistingHost();
    const previous = await loadOrCreateHostIdentity({ dir: this.#stateDir });
    const archive = join(this.#stateDir, "retired-identities", `${previous.hostId}-${Date.now()}`);
    await mkdir(archive, { recursive: true, mode: 0o700 });
    // Pairings move first: an interruption leaves the old identity without phones, never new keys with old phones.
    for (const name of [DEVICE_STORE_FILE, HOST_IDENTITY_FILE]) {
      await rename(join(this.#stateDir, name), join(archive, name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    }
    const identity = await loadOrCreateHostIdentity({ dir: this.#stateDir, hostName: previous.hostName });
    this.log(`已作为新电脑：原身份与手机配对记录保存在 ${archive}`);
    return { hostId: identity.hostId, hostName: identity.hostName, hostPub: toBase64Url(identity.publicRaw), devices: [] };
  }

  async install(kind: string, version = "latest", mode = "current"): Promise<AgentInstallResult> {
    const selected = agentKind(kind);
    await this.#requireAgentEnabled(selected);
    if (selected === "claude") throw new Error("Claude Code 请使用官方安装程序");
    if (!["current", "managed"].includes(mode)) throw new Error("未知安装方式");
    if (selected === "dsh" && version !== "latest" && compareAgentVersions(version, DSH_VERSION) === -1) throw new Error(`Orbis 手机接入需要 DeepSeek Harness ${DSH_VERSION} 或兼容版本`);
    if (this.#installation) throw new Error("另一个安装正在进行");
    const managed = this.#managedRoot();
    this.log(`正在安装 ${kind} ${version}，下载可能需要几分钟…`);
    this.#installation = new AbortController();
    this.#installationCommitted = false;
    const signal = this.#installation.signal;
    this.#installationTask = (async () => {
      await this.#checkExistingHost();
      if (selected === "dsh" && version === "latest") {
        const latest = await fetchNpmLatestVersion(agentPackages.dsh, signal);
        signal.throwIfAborted();
        if (!latest) throw new Error("最新版本查询失败，请检查网络后重试");
        version = recommendedAgentVersion(selected, latest)!;
      }
      const current = this.#detected.get(kind);
      const entry = process.env[`ORBIS_${selected.toUpperCase()}_ENTRY`] || current?.entry;
      const packageEntry = entry && !(selected === "codex" && /\.[cm]?js$/iu.test(entry))
        ? (await resolveAgentPackage(selected, entry))?.entry ?? entry : entry;
      const inPlaceExternal = mode === "current" && Boolean(packageEntry && installationSource(packageEntry, managed) !== "managed");
      let releasedIdleCodex = false;
      if (selected === "codex" && process.platform === "win32" && inPlaceExternal
        && this.#codex && (!this.#codexRuntime || this.#codexRuntime.isIdleForReload())) {
        await this.#stopCodex();
        releasedIdleCodex = true;
      }
      let result: AgentInstallResult;
      try {
        result = await installAgentPackage(selected, version, managed, signal, progress => {
          // The desktop operation completes only after the persistent backend has adopted the new version.
          if (progress.stage !== "done") this.#agentInstallProgress(progress);
        },
          inPlaceExternal && packageEntry ? { existingEntry: packageEntry } : {});
      } catch (error) {
        if (releasedIdleCodex && this.#desired?.codexEnabled && this.#service) void this.#ensureCodex(this.#desired);
        throw error;
      }
      // npm updated the selected installation in place; retain the user's stable launcher.
      if (mode === "current" && entry && packageEntry !== entry) result.entry = entry;
      this.#installationCommitted = true;
      if (selected === "codex") await this.#syncCodexSelection(result.entry);
      this.#entrySettings[`${selected}Entry`] = result.entry;
      delete this.#manualEntries[selected];
      if (this.#desired) {
        this.#desired[`${selected}Entry`] = result.entry;
        if (this.#desired.agentEntryOverrides) delete this.#desired.agentEntryOverrides[selected];
      }
      process.env[`ORBIS_${selected.toUpperCase()}_ENTRY`] = result.entry;
      this.#emit({ event: "agentInstalled", kind: selected, entry: result.entry, version: result.version });
      if (selected === "dsh") {
        this.#agentInstallProgress({ kind: selected, stage: "restarting", version: result.version });
        try {
          const outcome = await this.#restartOrDeferDsh(result.entry);
          if (outcome.deferredRestart) result.deferredRestart = true;
          else if (outcome.restarted !== undefined) result.restarted = outcome.restarted;
        } catch {
          // Installation has committed. Keep its selected entry and distinguish a restart failure from a failed download.
          result.restartWarning = "DeepSeek 已更新，但后台未能自动就绪。请手动重启 DeepSeek Web，再从 Host 重新打开网页；手动配置的服务需更新启动链接。";
          this.log(result.restartWarning);
        }
      } else if (selected === "codex") {
        const outcome = await this.#adoptCodexSelection();
        if (outcome.deferredRestart) result.deferredRestart = true;
      } else {
        await this.#service?.refreshLocalAgentAvailability(selected);
      }
      this.#agentInstallProgress({ kind: selected, stage: result.restartWarning ? "restartFailed" : "done", version: result.version });
      this.log(`${kind} ${result.version} 安装完成，已选中新版本`);
      if (selected === "pi" && installationSource(result.entry, managed) === "managed") await this.#offerPiCommand();
      return result;
    })();
    try { return await this.#installationTask; }
    finally { this.#installation = undefined; this.#installationTask = undefined; this.#installationCommitted = false; }
  }

  async updateAgent(kind: string): Promise<AgentInstallResult> {
    const selected = agentKind(kind);
    await this.#requireAgentEnabled(selected);
    if (selected === "claude") return this.#updateClaude();
    let status = this.#detected.get(selected);
    if (!status) status = (await this.detect()).find(candidate => candidate.kind === selected);
    const mode = status?.installationSource === "npm" ? "current" : "managed";
    // Native installers and package managers own their launchers and update channels.
    if ((selected === "pi" || selected === "dsh") && status?.installed && status.installationSource === "custom") {
      throw new Error("这份 Agent 使用外部安装入口，请通过原安装器或包管理器更新");
    }
    return this.install(selected, "latest", mode);
  }

  async #updateClaude(): Promise<AgentInstallResult> {
    if (this.#installation) throw new Error("另一个安装正在进行");
    const abort = this.#installation = new AbortController();
    this.#installationCommitted = false;
    this.#installationTask = (async () => {
      try {
        await this.#checkExistingHost();
        // Do not race the updater with an old version probe or plugin install.
        await Promise.all([this.#claudeDetection, this.#claudeIntegrationTask]);
        abort.signal.throwIfAborted();
        this.#agentInstallProgress({ kind: "claude", stage: "resolving", version: "" });
        const result = await updateClaudeCode({ signal: abort.signal,
          onLatest: latestVersion => { this.#claudeLatest = { latestVersion }; this.#emitClaudeStatus(); },
          onStage: stage => this.#agentInstallProgress({ kind: "claude", stage }) });
        this.#installationCommitted = true;
        await this.#detectClaude();
        await this.#service?.refreshLocalAgentAvailability("claude");
        this.#agentInstallProgress({ kind: "claude", stage: "done", version: result.version });
        return result;
      } catch (error) {
        this.#agentInstallProgress({ kind: "claude", stage: abort.signal.aborted ? "cancelled" : "error" });
        // A native updater may already have changed files before failing or
        // being cancelled. Refresh facts rather than retaining a stale version.
        this.#scheduleClaudeDetection();
        if (abort.signal.aborted) throw new Error("Claude Code 更新已取消");
        throw error;
      }
    })();
    try { return await this.#installationTask; }
    finally { this.#installation = undefined; this.#installationTask = undefined; this.#installationCommitted = false; }
  }

  async activateInstallation(kind: string, id: string): Promise<{ entry: string; version: string; deferredRestart?: boolean }> {
    const selected = agentKind(kind);
    await this.#requireAgentEnabled(selected);
    if (selected === "claude") throw new Error("Claude Code 请使用官方安装程序");
    if (this.#installation) throw new Error("另一个安装正在进行");
    this.#installation = new AbortController();
    const signal = this.#installation.signal;
    this.#installationTask = (async () => {
      await this.#checkExistingHost();
      const result: AgentInstallResult = await activateManagedAgent(selected, id, this.#managedRoot(), signal);
      if (selected === "codex") await this.#syncCodexSelection(result.entry);
      this.#entrySettings[`${selected}Entry`] = result.entry;
      delete this.#manualEntries[selected];
      if (this.#desired) {
        this.#desired[`${selected}Entry`] = result.entry;
        if (this.#desired.agentEntryOverrides) delete this.#desired.agentEntryOverrides[selected];
      }
      process.env[`ORBIS_${selected.toUpperCase()}_ENTRY`] = result.entry;
      if (selected === "codex") {
        const outcome = await this.#adoptCodexSelection();
        if (outcome.deferredRestart) result.deferredRestart = true;
      } else {
        await this.#service?.refreshLocalAgentAvailability(selected);
      }
      this.#emit({ event: "agentInstalled", kind: selected, entry: result.entry, version: result.version });
      return result;
    })();
    try { return await this.#installationTask; }
    finally { this.#installation = undefined; this.#installationTask = undefined; }
  }

  async #probeAgentVersion(kind: DesktopCliKind, entry: string, env = process.env): Promise<string> {
    if (kind === "claude") return readClaudeVersion(entry, env);
    const cli = kind === "codex" ? codexCommandForEntry(entry) : await agentCommandForEntry(entry, env);
    const invocation = agentInvocation(cli, ["--version"], env);
    const { stdout, stderr } = await execute(invocation.command, invocation.args, { env, timeout: 10_000, windowsHide: true, maxBuffer: 64_000,
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
    const version = extractAgentVersion(stdout + "\n" + stderr);
    if (!version) throw new Error("CLI 未返回可识别的版本");
    return version;
  }

  async selectAgentEntry(kind: unknown, input: unknown): Promise<{ entry: string; version?: string }> {
    if (!desktopCliKinds.includes(kind as DesktopCliKind)) throw new Error("未知 Agent");
    const selected = kind as DesktopCliKind;
    await this.#requireAgentEnabled(selected);
    const lease = this.#agentEnablement.lease(selected);
    const requireCurrent = () => { if (!lease?.isCurrent()) throw new Error("此 Agent 已停用"); };
    if (this.#installation) throw new Error("请等待当前安装完成后再更改 Agent 路径");
    await this.#checkExistingHost();
    if (typeof input !== "string") throw new Error("请输入 CLI 的绝对路径");
    const entry = input.trim().replace(/^(["'])(.*)\1$/u, "$2");
    if (input === "") {
      requireCurrent();
      if (selected === "codex") await clearCodexSelection();
      if (selected === "claude") await Promise.all([this.#claudeDetection, this.#claudeIntegrationTask]);
      this.#applyAgentOverrides({ [selected]: "" });
      if (selected === "pi" || selected === "codex" || selected === "dsh") delete this.#entrySettings[`${selected}Entry`];
      if (this.#desired) {
        if (selected === "pi" || selected === "codex" || selected === "dsh") delete this.#desired[`${selected}Entry`];
        if (this.#desired.agentEntryOverrides) this.#desired.agentEntryOverrides[selected] = "";
      }
      delete process.env[`ORBIS_${selected.toUpperCase()}_ENTRY`];
      if (selected === "codex") await this.#adoptCodexSelection();
      else await this.#service?.refreshLocalAgentAvailability(selected);
      return { entry: "" };
    }
    if (!isAbsolute(entry) || /[\0\r\n]/u.test(entry)) throw new Error("请输入 CLI 的绝对路径");
    if (!await firstExisting([entry])) throw new Error("未找到此 CLI 文件，请检查路径");
    if (await isAgentForwarder(selected, entry)) throw new Error("这是 Orbis 的转发命令，请填写 Agent 原本的安装路径");
    requireCurrent();
    let version: string;
    try { version = await this.#probeAgentVersion(selected, entry); }
    catch { throw new Error("无法用此文件运行 CLI，请检查路径和运行环境"); }
    requireCurrent();
    if (selected === "codex") {
      await saveCodexSelection(entry);
      this.#selectionError = false;
    }
    if (selected === "claude") await Promise.all([this.#claudeDetection, this.#claudeIntegrationTask]);
    this.#applyAgentOverrides({ [selected]: entry });
    if (this.#desired) {
      this.#desired.agentEntryOverrides = { ...this.#desired.agentEntryOverrides, [selected]: entry };
    }
    process.env[`ORBIS_${selected.toUpperCase()}_ENTRY`] = entry;
    let deferredRestart: boolean | undefined;
    if (selected === "codex") deferredRestart = (await this.#adoptCodexSelection()).deferredRestart;
    else await this.#service?.refreshLocalAgentAvailability(selected);
    return { entry, version, ...(deferredRestart ? { deferredRestart: true } : {}) };
  }

  async selectCodexEntry(entry: string): Promise<{ entry: string; version?: string; deferredRestart?: boolean }> {
    await this.#requireAgentEnabled("codex");
    if (!(await findAgentCopies("codex", process.env)).some(copy => copy.entry === entry)) throw new Error("Codex 入口未在当前安装中找到");
    const result = await this.selectAgentEntry("codex", entry);
    this.#applyAgentOverrides({ codex: "" });
    this.#entrySettings.codexEntry = result.entry;
    if (this.#desired) {
      this.#desired.codexEntry = result.entry;
      if (this.#desired.agentEntryOverrides) delete this.#desired.agentEntryOverrides.codex;
    }
    this.#emit({ event: "agentInstalled", kind: "codex", ...result });
    return result;
  }

  async enableCodexTerminal(runtimeRoot: string): Promise<AgentInstallStatus[]> {
    if (this.#qa) throw new Error("QA Host 不修改系统终端命令");
    await this.#requireAgentEnabled("codex");
    if (process.platform !== "win32") throw new Error("终端接入仅支持 Windows");
    const codex = this.#detected.get("codex");
    if (!codex?.installed || !codex.entry) throw new Error("请先检测并安装可运行的 Codex");
    if (!codex.terminalCompatible) throw new Error("此 Codex 版本不支持 Host 终端接入，请先更新到最新版本");
    await this.#syncCodexSelection(codex.entry);
    if (this.#selectionError) throw new Error("无法写入 Codex 版本选择，请检查 Orbis agents 目录权限");
    await installCodexShim(runtimeRoot);
    await ensureCodexShimWinsPath();
    return this.detect();
  }

  async installAll(action: string): Promise<{ succeeded: number; failures: string[]; warnings: string[]; cancelled: boolean }> {
    if (!["install", "update"].includes(action)) throw new Error("未知安装操作");
    this.#batchCancelled = false;
    await this.readAgentEnablement();
    const targets: string[] = (["pi", "codex", "dsh"] as const).flatMap(kind => {
      const status = this.#detected.get(kind);
      if (!this.#agentEnablement.allows(kind)) return [];
      return status && (action === "update" ? !status.installed || status.updateAvailable || status.installedButBroken : !status.installed) ? [kind] : [];
    });
    if (action === "update" && (this.#qa || this.#agentEnablement.allows("claude")) && this.#claudeStatus.installed && !this.#claudeStatus.detecting && (!this.#claudeStatus.compatible
      || compareAgentVersions(this.#claudeLatest.latestVersion ?? "", String(this.#claudeStatus.version ?? "")) === 1)) targets.push("claude");
    const failures: string[] = []; const warnings: string[] = []; let succeeded = 0;
    for (const target of targets) {
      if (this.#batchCancelled) break;
      try {
        const result = await this.updateAgent(target);
        succeeded += 1;
        if (result.restartWarning) warnings.push(result.restartWarning);
      }
      catch (error) { failures.push(`${target}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return { succeeded, failures, warnings, cancelled: this.#batchCancelled };
  }

  #agentInstallProgress(progress: AgentInstallProgress): void {
    this.#emit({
      event: "agentInstall", kind: progress.kind, stage: progress.stage,
      ...(progress.version === undefined ? {} : { version: progress.version }),
      ...(progress.download === undefined ? {} : { download: progress.download }),
    });
  }

  async listProviders(kind: string): Promise<(ProviderSummary & { usage?: UsageSnapshot | undefined })[]> {
    return (await this.#providers.list(providerKind(kind))).map(profile => ({ ...profile, usage: this.#usage.get(kind, profile.id) }));
  }
  piDefaultProvider(): Promise<string> { return this.#providers.piDefaultProvider(); }
  async checkProvider(kind: string, id: string): Promise<unknown> {
    const selected = providerKind(kind);
    const current = await this.#requireProviderEnabled(selected);
    const { baseUrl } = providerFields(await this.#providers.get(selected, id));
    current();
    return checkProviderEndpoint(baseUrl);
  }
  async #resolveStoredModelFetchCredential(kind: AgentKind, id: string, fields: ProviderFields): Promise<ProviderFields> {
    const credProp = ["api", "Key"].join("") as "model";
    const withCred = (val: string): ProviderFields => Object.assign({}, fields, { [credProp]: val });
    if (fields[credProp].trim() || !id.trim()) return fields;
    const stored = await this.#providers.get(kind, id).catch(() => undefined);
    if (!stored) return fields;
    const storedFields = providerFields(stored, true);
    if (storedFields.baseUrl && fields.baseUrl && storedFields.baseUrl.replace(/\/+$/, "") !== fields.baseUrl.replace(/\/+$/, "")) return fields;
    const cfg = stored.config;
    if (kind === "openclaw") {
      const ref = cfg[credProp];
      if (ref && typeof ref === "object" && !Array.isArray(ref)) {
        const rec = ref as Record<string, unknown>;
        if (rec.source === "env" && typeof rec.id === "string") {
          const val = process.env[rec.id]?.trim();
          if (val) return withCred(val);
        } else if (rec.source === "file" && typeof rec.id === "string") {
          const clawRoot = this.#providers.paths.openclaw || nativeProviderRoot("openclaw");
          const clawPath = nativeProviderFile("openclaw", clawRoot);
          const clawDir = clawPath.endsWith(".json") ? path.dirname(clawPath) : clawRoot;
          let secretPath = path.join(clawDir, "orbis-secrets.json");
          try {
            const raw = await readFile(clawPath, "utf8");
            const rootDoc = parseJson5(raw) as Record<string, unknown>;
            const provName = typeof rec.provider === "string" ? rec.provider : "orbis-secrets";
            const provCfg = ((rootDoc.secrets as Record<string, unknown> | undefined)?.providers as Record<string, unknown> | undefined)?.[provName] as Record<string, unknown> | undefined;
            if (typeof provCfg?.path === "string" && provCfg.path.trim()) {
              const p = provCfg.path.trim().replace(/^~(?=[/\\])/, homedir());
              secretPath = path.isAbsolute(p) ? p : path.resolve(clawDir, p);
            }
          } catch { /* fallback to default orbis-secrets.json */ }
          try {
            const secretDoc = JSON.parse(await readFile(secretPath, "utf8")) as unknown;
            const segments = rec.id.replace(/^\//, "").split("/").filter(Boolean).map(s => s.replace(/~1/g, "/").replace(/~0/g, "~"));
            let cursor: unknown = secretDoc;
            for (const seg of segments) {
              if (cursor && typeof cursor === "object" && !Array.isArray(cursor)) cursor = (cursor as Record<string, unknown>)[seg];
              else { cursor = undefined; break; }
            }
            if (typeof cursor === "string" && cursor.trim()) return withCred(cursor.trim());
          } catch { /* ignore unreadable secret store */ }
        }
      }
    } else if (kind === "kimiCode") {
      const prov = cfg.provider && typeof cfg.provider === "object" ? cfg.provider as Record<string, unknown> : {};
      const envRef = typeof prov[["api", "key", "env"].join("_")] === "string" ? String(prov[["api", "key", "env"].join("_")]).trim() : "";
      if (envRef && process.env[envRef]?.trim()) return withCred(process.env[envRef]!.trim());
      const inlineEnv = prov.env && typeof prov.env === "object" ? prov.env as Record<string, unknown> : {};
      for (const candidate of ["KIMI", "OPENAI", "ANTHROPIC", "GOOGLE", "VERTEXAI"].map(p => [p, "API", "KEY"].join("_"))) {
        if (typeof inlineEnv[candidate] === "string" && String(inlineEnv[candidate]).trim()) return withCred(String(inlineEnv[candidate]).trim());
      }
    } else if (kind === "codex" && typeof cfg.config === "string") {
      try {
        const doc = parseToml(cfg.config) as Record<string, unknown>;
        const pKey = String(doc.model_provider ?? "");
        const route = ((doc.model_providers as Record<string, unknown> | undefined)?.[pKey] ?? {}) as Record<string, unknown>;
        const envName = typeof route[["env", "key"].join("_")] === "string" ? String(route[["env", "key"].join("_")]).trim() : "";
        if (envName && process.env[envName]?.trim()) return withCred(process.env[envName]!.trim());
      } catch { /* ignore */ }
    }
    return fields;
  }
  async fetchProviderModels(params: Record<string, unknown>): Promise<unknown> {
    const selected = providerKind(params.kind);
    await this.#requireProviderEnabled(selected);
    const id = typeof params.id === "string" ? params.id : "";
    const credProp = ["api", "Key"].join("") as "model";
    if (params.fields && typeof params.fields === "object") {
      const fields = params.fields as ProviderFields;
      if ([fields.baseUrl, fields[credProp], fields.api].some(value => typeof value !== "string")) throw new ProviderError("模型查询配置无效");
      return fetchProviderModels(await this.#resolveStoredModelFetchCredential(selected, id, fields));
    }
    const preview = this.providerPreview(params) as { fields: ProviderFields };
    return fetchProviderModels(await this.#resolveStoredModelFetchCredential(selected, id, preview.fields));
  }
  async querySubscription(kind: string, id: string): ReturnType<ProviderManager["querySubscription"]> {
    if (kind === "agy") {
      if (this.#qa) throw new ProviderError("当前环境不支持 Antigravity 订阅配额查询");
      const trimmedId = id.trim();
      const providers = await this.#agyAccounts.providerSummaries(Boolean(this.#agyEnvironmentKey()), this.#agyVerified);
      if (trimmedId && trimmedId !== "antigravity" && !providers.some(p => p.id === trimmedId && p.enabled)) {
        throw new ProviderError("请先切换到该 Antigravity 账号，再查询当前订阅配额");
      }
      if (!this.#agySubscriptionSupported()) {
        throw new ProviderError("当前 Antigravity 认证不提供 Google 账号订阅配额");
      }
      return queryAgySubscriptionQuota(this.#stateDir, this.#agyAuthConfig(), undefined, Date.now(), this.#agyInstanceId());
    }
    const selected = providerKind(kind);
    const current = await this.#requireProviderEnabled(selected);
    return this.#providers.querySubscription(selected, id, current);
  }
  async queryProviderUsage(kind: string, id: string): Promise<unknown> {
    const selected = providerKind(kind);
    const current = await this.#requireProviderEnabled(selected);
    const profile = await this.#providers.get(selected, id);
    current();
    if (!profile.usageScript) throw new ProviderError("请先配置用量查询脚本");
    return this.#usage.refresh(profile);
  }
  async saveProviderUsage(kind: string, id: string, script: unknown): Promise<void> {
    const selected = providerKind(kind);
    await this.#requireProviderEnabled(selected);
    await this.#providers.updateMetadata(selected, id, { usageScript: script });
    this.#usage.invalidate(kind, id);
    this.#emit({ event: "providerUsageChanged", kind, providerId: id, usage: {} });
    void this.#usage.tick().catch(() => {});
  }
  async providerUsageTemplate(kind: string, id: string, template: string, baseUrl: string): Promise<unknown> {
    const profile = await this.#providers.get(providerKind(kind), id);
    return usageTemplate(template, baseUrl || providerFields(profile).baseUrl);
  }
  getProvider(kind: string, id: string): ReturnType<ProviderManager["get"]> { return this.#providers.get(providerKind(kind), id); }
  async oauth(operation: string, id: string, extra = ""): Promise<unknown> {
    const result = await this.#providers.oauth(operation, id, extra);
    if (operation === "import" || operation === "rename" || (operation === "poll" && typeof result === "object" && result !== null && (result as { pending?: boolean }).pending === false)) {
      if (operation === "import" || operation === "poll") {
        const accountId =
          typeof result === "object" && result !== null && typeof (result as { account?: { id?: unknown } }).account?.id === "string"
            ? (result as { account: { id: string } }).account.id
            : id;
        if (accountId) this.#noteAccountSignedIn("codex", accountId);
      }
      this.#service?.announceProviderChange("codex");
      this.#emit({ event: "providersChanged", kind: "codex" });
    }
    return result;
  }
  async autoSwitchState(): Promise<SubscriptionAutoSwitchPublicState> {
    if (this.#service) return this.#service.subscriptionAutoSwitchState();
    this.#offlineAutoSwitch.invalidateCache();
    return this.#offlineAutoSwitch.getState();
  }
  async updateAutoSwitch(input: Record<string, unknown>): Promise<SubscriptionAutoSwitchPublicState> {
    const moveRaw =
      input.moveAccountOrder && typeof input.moveAccountOrder === "object" && !Array.isArray(input.moveAccountOrder)
        ? (input.moveAccountOrder as Record<string, unknown>)
        : undefined;
    const patch: SubscriptionAutoSwitchUpdatePatch = {
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      ...(typeof input.autoContinue === "boolean" ? { autoContinue: input.autoContinue } : {}),
      ...(isSubscriptionQuotaAgentKind(input.agentKind) ? { agentKind: input.agentKind } : {}),
      ...(typeof input.pauseAccountId === "string" ? { pauseAccountId: input.pauseAccountId } : {}),
      ...(typeof input.resumeAccountId === "string" ? { resumeAccountId: input.resumeAccountId } : {}),
      ...(Array.isArray(input.setPausedAccountIds)
        ? { setPausedAccountIds: input.setPausedAccountIds.filter((v): v is string => typeof v === "string") }
        : {}),
      ...(Array.isArray(input.accountOrder)
        ? { accountOrder: input.accountOrder.filter((v): v is string => typeof v === "string") }
        : {}),
      ...(moveRaw && typeof moveRaw.accountId === "string" && typeof moveRaw.delta === "number"
        ? {
            moveAccountOrder: {
              accountId: moveRaw.accountId,
              delta: moveRaw.delta,
              ...(Array.isArray(moveRaw.currentIds)
                ? { currentIds: moveRaw.currentIds.filter((v): v is string => typeof v === "string") }
                : {}),
            },
          }
        : {}),
      ...(input.clearCooldowns === true ? { clearCooldowns: true } : {}),
    };
    if (this.#service) return this.#service.updateSubscriptionAutoSwitch(patch);
    this.#offlineAutoSwitch.invalidateCache();
    return this.#offlineAutoSwitch.updateSettings(patch);
  }
  async #noteManualAccountSelection(kind: AgentKind | SubscriptionQuotaAgentKind): Promise<void> {
    if (this.#service) {
      await this.#service.noteManualAccountSelection(kind);
      return;
    }
    this.#offlineAutoSwitch.invalidateCache();
    await this.#offlineAutoSwitch.noteManualAccountSelection(kind);
  }
  #noteAccountSignedIn(kind: SubscriptionQuotaAgentKind, accountId: string): void {
    if (!accountId.trim()) return;
    this.#service?.noteAccountSignedIn(kind, accountId.trim());
    this.#offlineAutoSwitch.noteAccountSignedIn(kind, accountId.trim());
  }
  async accountsState(kind: string): Promise<unknown> {
    if (kind === "agy") return this.listAgyAccounts();
    if (kind !== "codex" && kind !== "claude") throw new ProviderError("此 Agent 暂不支持托管账号管理");
    return this.#providers.accountsState(kind);
  }
  async selectAccount(kind: string, accountId: string | null): Promise<unknown> {
    if (kind === "agy") {
      if (!accountId) throw new ProviderError("请选择要切换的 Antigravity 账号");
      return this.selectAgyAccount(accountId);
    }
    if (kind !== "codex" && kind !== "claude") throw new ProviderError("此 Agent 暂不支持托管账号切换");
    await this.#requireProviderEnabled(kind);
    if (this.#starting) throw new ProviderError("Host 正在启动，请稍后重试");
    const work = async () => {
      const result = await this.#providers.selectAccount(kind, accountId);
      await this.#noteManualAccountSelection(kind);
      this.#bot.invalidateModels();
      this.#service?.announceProviderChange(kind);
      void this.#bot.read().then(snapshot => this.#emit({ event: "botChanged", snapshot })).catch(() => undefined);
      return result;
    };
    return this.#service ? this.#service.changeProvider(kind, work, "switch") : work();
  }
  async renameAccount(kind: string, accountId: string, displayName: string): Promise<unknown> {
    if (kind === "agy") return this.renameAgyAccount(accountId, displayName);
    if (kind !== "codex" && kind !== "claude") throw new ProviderError("此 Agent 暂不支持重命名账号");
    const result = await this.#providers.renameAccount(kind, accountId, displayName);
    this.#service?.announceProviderChange(kind);
    this.#emit({ event: "providersChanged", kind });
    return result;
  }
  async removeAccount(kind: string, accountId: string): Promise<unknown> {
    if (kind === "agy") return this.removeAgyAccount(accountId);
    if (kind !== "codex" && kind !== "claude") throw new ProviderError("此 Agent 暂不支持移除账号");
    const result = await this.#providers.removeAccount(kind, accountId);
    this.#service?.announceProviderChange(kind);
    this.#emit({ event: "providersChanged", kind });
    return result;
  }
  async startClaudeLogin(targetId?: string): Promise<{ started: boolean }> {
    if (this.#claudeLoginRunning) throw new ProviderError("Claude 账号登录已在进行，请先完成或取消");
    this.#claudeLoginRunning = true;
    void (async () => {
      try {
        const result = await this.#providers.loginClaudeAccount({
          ...(targetId ? { targetId } : {}),
          activate: true,
          onAuthorizationUrl: url => this.#emit({ event: "claudeLoginUrl", authorizationUrl: url, targetId: targetId ?? "" }),
        });
        if (result.account?.id) this.#noteAccountSignedIn("claude", result.account.id);
        this.#bot.invalidateModels();
        this.#service?.announceProviderChange("claude");
        this.#emit({ event: "providersChanged", kind: "claude" });
        this.#emit({ event: "claudeLoginFinished", ok: true, accounts: result.accounts, providers: result.providers });
      } catch (error) {
        this.#emit({ event: "claudeLoginFinished", ok: false, error: error instanceof Error ? error.message : String(error) });
      } finally {
        this.#claudeLoginRunning = false;
      }
    })();
    return { started: true };
  }
  async cancelClaudeLogin(): Promise<void> {
    await this.#providers.cancelClaudeLogin();
  }
  providerPresets(kind: string): unknown {
    return providerPresets.filter(p => p.kind === providerKind(kind)).map(p => ({
      id: p.id, name: p.name, category: p.category, group: p.group ?? "cloud_router",
      familyId: p.familyId ?? p.id, familyName: p.familyName ?? p.name, variantLabel: p.variantLabel ?? "标准接入",
      websiteUrl: p.websiteUrl, requiresOAuth: p.requiresOAuth === true,
      requiresProxy: p.apiFormat !== undefined && !["responses", "openai_responses"].includes(p.apiFormat),
    }));
  }
  async providerDraft(kind: string, id?: string, presetId?: string): Promise<unknown> {
    const selected = providerKind(kind);
    const profile: ProviderProfile = id ? await this.#providers.get(selected, id) : { kind: selected, id: selected === "pi" || isNativeProviderKind(selected) ? "" : randomUUID(), name: "", config: newProviderConfig(selected) };
    if (presetId && !id) {
      const preset = providerPresets.find(p => p.id === presetId && p.kind === selected);
      if (!preset) throw new ProviderError("供应商预设不存在");
      if (preset.requiresOAuth) throw new ProviderError("此预设依赖其他托管 OAuth 账号，尚未接入");
      Object.assign(profile, { config: structuredClone(preset.config), name: preset.name, category: preset.category, websiteUrl: preset.websiteUrl, ...(preset.icon ? { icon: preset.icon } : {}) });
      if (selected === "codex") profile.config.apiFormat = preset.apiFormat === "anthropic" ? "anthropic" : preset.apiFormat === "openai_chat" ? "openai_chat" : "responses";
      if (selected === "pi" || isNativeProviderKind(selected)) profile.id = preset.providerKey ?? "";
    }
    const fields = providerFields(profile);
    if (!id && !presetId && isNativeProviderKind(selected) && (!fields.models || fields.models.length === 0)) {
      fields.models = [{ id: "", name: "", input: ["text"], contextWindow: selected === "kimiCode" ? 131072 : "", maxTokens: "" }];
    }
    const official = selected === "codex" ? codexOfficial(profile.config) : selected === "claude" ? claudeOfficial(profile.config) : selected === "kimiCode" && kimiOfficial(profile.config);
    const nativeOnly = selected === "codex" ? !official && ["openai", "ollama", "lmstudio", "amazon-bedrock", "amazon-bedrock-runtime"].includes(fields.providerKey) : selected === "claude" ? Object.entries(profile.config.env ?? {}).some(([key, value]) => claudeProtocolSelectors.includes(key) && ["1", "true"].includes(String(value).toLowerCase())) : selected === "dsh" ? fields.providerKey === "" : selected === "opencode" && openCodeV2(profile.config, profile.nativeFormat === "v2");
    const activeModel = id && (selected === "pi" || isNativeProviderKind(selected)) ? await this.#providers.activeDefaultModel(selected, id) : fields.model;
    return { ...profile, fields, activeModel, official, nativeOnly, presetId: presetId ?? "custom", create: !id, accounts: selected === "codex" ? await this.#providers.oauth("list") : [] };
  }
  providerPreview(params: Record<string, unknown>): unknown {
    const kind = providerKind(params.kind);
    let config: unknown;
    try { config = typeof params.config === "string" ? JSON.parse(params.config) : params.config; } catch { throw new ProviderError("原生 JSON 格式无效"); }
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new ProviderError("配置必须是对象");
    if (params.fields) config = applyProviderFields(kind, config as Record<string, unknown>, params.fields as ProviderFields, params.create === true, false);
    return { config, official: kind === "codex" ? codexOfficial(config as Record<string, unknown>) : kind === "claude" && claudeOfficial(config as Record<string, unknown>), fields: providerFields({ kind, id: String(params.id ?? ""), name: String(params.name ?? ""), config: config as Record<string, unknown> }, true) };
  }
  async codexPreferences(): Promise<CodexPreferences & { proxyEnabled: boolean }> {
    const [prefs, proxy] = await Promise.all([this.#providers.codexPreferences(), this.#providers.proxyStatus() as Promise<{ preferences?: { enabled?: boolean } }>]);
    return { ...prefs, proxyEnabled: proxy.preferences?.enabled === true };
  }
  proxyStatus(): Promise<object> { return this.#providers.proxyStatus(); }
  async resetProxyHealth(id: string): Promise<object> { this.#providers.resetProxyHealth(id); return this.proxyStatus(); }
  async saveProxyPreferences(params: Record<string, unknown>): Promise<object> {
    await this.#requireProviderEnabled("codex");
    if (this.#starting) throw new ProviderError("Host 正在启动，请稍后重试");
    if (!this.#service) await this.#checkExistingHost();
    const work = () => this.#providers.saveProxyPreferences(params);
    const result = await (this.#service ? this.#service.changeProvider("codex", work, "save") : work());
    this.#service?.announceProviderChange("codex");
    return result;
  }
  async saveCodexPreferences(params: Record<string, unknown>): Promise<CodexPreferences> {
    await this.#requireProviderEnabled("codex");
    if (this.#starting) throw new ProviderError("Host 正在启动，请稍后重试");
    const work = async (): Promise<CodexPreferences> => {
      const result = await this.#providers.saveCodexPreferences({ commonConfig: String(params.commonConfig ?? ""), commonCleared: !String(params.commonConfig ?? "").trim(), preserveOfficialLogin: params.preserveOfficialLogin === true });
      if (typeof params.proxyEnabled === "boolean") {
        const status = await this.#providers.proxyStatus() as { preferences?: Record<string, unknown> };
        if ((status.preferences?.enabled === true) !== params.proxyEnabled) {
          await this.#providers.saveProxyPreferences({ ...(status.preferences ?? {}), enabled: params.proxyEnabled });
        }
      }
      this.#service?.announceProviderChange("codex");
      return result;
    };
    return this.#service ? this.#service.changeProvider("codex", work, "save") : work();
  }
  async reorderProviders(kind: string, ids: unknown): Promise<ProviderSummary[]> {
    await this.#requireProviderEnabled(providerKind(kind));
    const result = await this.#providers.reorder(providerKind(kind), ids);
    this.#service?.announceProviderChange(providerKind(kind));
    return result;
  }
  async mutateProvider(kind: string, operation: "save" | "switch" | "remove" | "copy" | "default", params: Record<string, unknown>): Promise<ProviderSummary[]> {
    const selected = providerKind(kind);
    await this.#requireProviderEnabled(selected);
    if (this.#starting) throw new ProviderError("Host 正在启动，请稍后重试");
    const work = async (): Promise<ProviderSummary[]> => {
      let result: ProviderSummary[];
      if (operation === "save") {
        let config: unknown;
        try { config = typeof params.config === "string" ? JSON.parse(params.config) : params.config; }
        catch { throw new ProviderError("高级配置 JSON 格式无效"); }
        if (params.fields) config = applyProviderFields(selected, config as Record<string, unknown>, params.fields as ProviderFields, params.create === true);
        const defaultModel = typeof params.defaultModel === "string" && params.defaultModel.trim() ? params.defaultModel.trim() : undefined;
        result = await this.#providers.save(selected, String(params.id ?? ""), String(params.name ?? ""), config, params.create === true, params.addToLive !== false, providerMetadata(params.metadata ?? {}), params.activateNow === true, defaultModel);
      }
      else if (operation === "switch") {
        result = await this.#providers.switch(selected, String(params.id), params.enabled !== false);
        await this.#noteManualAccountSelection(selected);
      }
      else if (operation === "default") result = await this.#providers.setDefault(selected, String(params.id));
      else if (operation === "copy") result = await this.#providers.copy(selected, String(params.id));
      else result = await this.#providers.remove(selected, String(params.id));
      if (operation === "save" || operation === "remove") this.#usage.invalidate(selected, String(params.id));
      this.#bot.invalidateModels();
      this.#service?.announceProviderChange(selected);
      void this.#bot.read().then(snapshot => this.#emit({ event: "botChanged", snapshot })).catch(() => undefined);
      return result;
    };
    if (operation === "copy") return work();
    return this.#service ? this.#service.changeProvider(selected, work, operation === "switch" ? "switch" : "save") : work();
  }

  async restartDshServer(): Promise<void> {
    await this.#requireAgentEnabled("dsh");
    if (this.#desired) throw new Error("请先在概览中暂停 Host 连接，再重启 DSH Server");
    if (this.#installation) throw new Error("请等待 Agent 安装完成后再重启 DSH Server");
    await this.#checkExistingHost();
    const env = await this.#providers.environment("dsh");
    if (env.ORBIS_DSH_WEB_URL?.trim()) throw new Error("当前使用手动配置的 DeepSeek Web 服务，请在其启动位置重启，并更新启动链接");
    const cli = await resolveDshCommand(env);
    // HOST-ACTIVITY-04: a restart can wait a minute for another starter's lock. Each stage is reported
    // so the desktop names what it is waiting for instead of one unchanging line.
    const stage = (value: DshWebServiceStage | "connecting" | "applying"): void => { this.#emit({ event: "dshServer", stage: value }); };
    const restarted = await restartDshWebServiceAfterUpdate(env, cli, stage);
    const service = await ensureDshWebService(env, { cli, onStage: stage });
    stage("connecting");
    const client = await DshWebClient.connect({ url: service.url, env, ...(service.cli ? { cli: service.cli } : {}) });
    stage("applying");
    try { await applyDshWebProvider(client, env); } finally { await client.stop(); }
    this.log(restarted ? "DSH Server 已重启，请从 Host 重新打开网页工作台" : "DSH Server 未运行，已启动，请从 Host 打开网页工作台");
  }

  #prepareClaudeIntegration(): void {
    if (!this.#agentEnablement.allows("claude")) return;
    this.#ensureClaudeIntegration(this.#claudeIntegrationPreference);
    this.#scheduleClaudeDetection();
  }

  #providerCurrent(kind: AgentKind): () => boolean {
    const lease = this.#agentEnablement.lease(kind);
    const desktop = kind === "codex" ? this.#agentEnablement.lease("codexDesktop")
      : kind === "dsh" ? this.#agentEnablement.lease("dshDesktop")
      : kind === KIMI_KIND ? this.#agentEnablement.lease(KIMI_DESKTOP_KIND)
      : kind === "agy" ? this.#agentEnablement.lease("agyDesktop")
      : undefined;
    return () => lease?.isCurrent() === true || desktop?.isCurrent() === true;
  }

  async #requireProviderEnabled(kind: AgentKind): Promise<() => void> {
    await this.readAgentEnablement();
    const current = this.#providerCurrent(kind);
    const requireCurrent = () => { if (!current()) throw new ProviderError("请先在 Agent 设置中启用此接入"); };
    requireCurrent();
    // A remote Agent reads its own computer's file; editing the local one would silently do nothing.
    const remote = kind === "hermes" ? (await readHermesRemoteGatewaySettings(this.#stateDir)).host
      : kind === "openclaw" ? (await readOpenClawDesktopSettings(this.#stateDir)).url.replace(/^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/, "") : "";
    if (remote) throw new ProviderError("此 Agent 运行在远程主机，请在该主机上配置供应商");
    return requireCurrent;
  }

  async #requireAgentEnabled(kind: AgentKind): Promise<void> {
    await this.readAgentEnablement();
    if (!this.#agentEnablement.allows(kind)) throw new Error("请先在 Agent 设置中启用此接入");
  }

  async setOpenCodeTuiTabs(enabled: unknown): Promise<{ enabled: boolean }> {
    if (typeof enabled !== "boolean") throw new Error("无效的 OpenCode 会话栏设置");
    if (this.#qa || (process.platform !== "darwin" && process.platform !== "win32")) throw new Error("此 Host 不支持配置 OpenCode 会话栏");
    if (enabled) await this.#requireAgentEnabled("opencode");
    const lease = enabled ? this.#agentEnablement.lease("opencode") : undefined;
    const requireCurrent = () => { if (enabled && !lease?.isCurrent()) throw new Error("OpenCode 已停用"); };
    try { await configureOpenCodeTuiTabs(enabled, requireCurrent); }
    catch (error) {
      if (error instanceof Error && !("code" in error)) throw error;
      throw new Error("无法配置 OpenCode 会话栏，请检查 OpenCode 配置目录权限");
    }
    return { enabled };
  }

  async openAgent(kind: string, mode = "setup", cwd?: string): Promise<void> {
    const startLocal = kind === "agy" || kind === "opencode" || kind === "openclaw" || kind === "hermes";
    if (this.#qa && (kind === "codexDesktop" || kind === "dshDesktop" || kind === "agyDesktop" || kind === "geminiWeb" || kind === KIMI_KIND || kind === KIMI_DESKTOP_KIND || startLocal)) throw new Error("QA Host 不打开正式 Agent 会话");
    const source = AgentKindSchema.safeParse(kind);
    if (source.success) await this.#requireAgentEnabled(source.data);
    const lease = source.success ? this.#agentEnablement.lease(source.data) : undefined;
    const requireCurrent = () => { if (!lease?.isCurrent()) throw new Error("此 Agent 已停用"); };
    if (mode !== "setup" && mode !== "tui") throw new Error("未知打开方式");
    if (kind === "agy" && mode === "tui") {
      if (process.platform !== "darwin" && process.platform !== "win32") throw new Error("当前系统不支持从 Host 打开 Antigravity 终端");
      const settings = this.#desired, service = this.#service;
      if (!settings || !service) throw new Error("请先启动 Host，再打开 Antigravity 终端");
      const requireHandoffCurrent = () => {
        requireCurrent();
        if (this.#desired !== settings || this.#service !== service) throw new Error("Host 已暂停，已取消打开 Antigravity 终端");
      };
      const workingDirectory = await terminalWorkspace(cwd);
      requireHandoffCurrent();
      await service.startAgy();
      requireHandoffCurrent();
      const cli = await resolveAgy(process.env);
      requireHandoffCurrent();
      const cliDir = resolveUserAgyCliDir();
      const useSshFileAuth = await readAgyCliServerSshAuthMode(this.#stateDir, cliDir);
      requireHandoffCurrent();
      await openAgyTerminalWindow({
        stateDir: this.#stateDir,
        cliDir,
        cwd: workingDirectory,
        cli,
        useSshFileAuth,
        requireCurrent: requireHandoffCurrent,
      });
      return;
    }
    if (kind === "opencode" && mode === "tui") {
      if (process.platform !== "darwin" && process.platform !== "win32") throw new Error("当前系统不支持从 Host 打开 OpenCode 终端");
      const settings = this.#desired, service = this.#service;
      if (!settings || !service) throw new Error("请先启动 Host，再打开 OpenCode 终端");
      const requireHandoffCurrent = () => {
        requireCurrent();
        if (this.#desired !== settings || this.#service !== service) throw new Error("Host 已暂停，已取消打开 OpenCode 终端");
      };
      const workingDirectory = await terminalWorkspace(cwd);
      requireHandoffCurrent();
      const target = await service.openCodeTerminalTarget(workingDirectory);
      requireHandoffCurrent();
      const launch = await prepareOpenCodeTerminalLaunch(target, lease!.signal);
      requireHandoffCurrent();
      if (process.platform === "darwin") {
        await openMacAgentTerminal({ stateDir: this.#stateDir, cwd: target.workspace, command: process.execPath,
          args: launch.args, env: launch.environment, terminalEnvironmentKeys: OPENCODE_TUI_ENV_KEYS, cleanEnvironment: true, requireCurrent: requireHandoffCurrent });
      } else {
        const script = agentPowerShellScript({ command: process.execPath, prefixArgs: [] }, launch.args, launch.environment);
        const encoded = Buffer.from(script, "utf16le").toString("base64");
        try { await openWindowsConsole({ file: "powershell.exe", argumentLine: `-NoProfile -NoExit -EncodedCommand ${encoded}`, cwd: target.workspace }, { env: launch.environment }); }
        catch (error) {
          if (!(error instanceof WindowsConsoleLaunchError)) throw error;
          this.log(`无法打开 OpenCode 终端界面：${error.message}`);
          throw new Error("无法打开 OpenCode 终端界面，请重试");
        }
      }
      return;
    }
    if (kind === KIMI_KIND || kind === KIMI_DESKTOP_KIND || startLocal) {
      if (mode !== "setup") throw new Error("未知打开方式");
      requireCurrent();
      const service = this.#service;
      if (!this.#desired || !service) throw new Error("请先启动 Host，再启动 Agent");
      if (kind === "agy") await service.startAgy();
      else if (kind === KIMI_KIND || kind === KIMI_DESKTOP_KIND) await service.startKimiCode(kind);
      else await service.startLocalAgent(kind);
      return;
    }
    if (kind === "dsh") {
      const env = await this.#providers.environment("dsh");
      requireCurrent();
      const service = await ensureDshWebService(env);
      const script = `Start-Process -FilePath '${service.url.replaceAll("'", "''")}' -ErrorAction Stop`;
      try {
        requireCurrent();
        const client = await DshWebClient.connect({ url: service.url, env, ...(service.cli ? { cli: service.cli } : {}) });
        try { requireCurrent(); await applyDshWebProvider(client, env); } finally { await client.stop(); }
        requireCurrent();
        if (process.platform === "darwin") await execute("open", [service.url], { timeout: 15_000 });
        else await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 15_000 });
      } catch { throw new Error("无法打开 DeepSeek 网页工作台，请检查默认浏览器"); }
      finally { await service.stop(); }
      return;
    }
    if (kind === "codexDesktop") {
      if (mode !== "setup") throw new Error("未知打开方式");
      // Opening Codex locally never waits for the phone attachment; its status follows as events.
      const lifecycle = this.#codexDesktopLifecycle;
      if (lifecycle !== undefined) { await lifecycle.openApp(); return; }
      try {
        await openCodexDesktop(this.#stateDir, lease?.signal);
        requireCurrent();
      } finally {
        if (lease?.isCurrent() !== false) this.#publishCodexDesktopRecovery();
      }
      return;
    }
    if (kind === "dshDesktop") {
      if (mode !== "setup") throw new Error("未知打开方式");
      this.#openDshDesktop();
      return;
    }
    if (kind === "agyDesktop") {
      if (mode !== "setup") throw new Error("未知打开方式");
      requireCurrent();
      if (this.#agyDesktopRuntime) {
        await this.#agyDesktopRuntime.openDesktopApp();
      } else {
        await launchAgyDesktopApp(lease?.signal ? { signal: lease.signal } : undefined);
      }
      return;
    }
    if (kind === "geminiWeb") {
      if (mode !== "setup") throw new Error("未知打开方式");
      requireCurrent();
      if (this.#geminiWebRuntime) {
        await this.#geminiWebRuntime.openGeminiWebTab(this.#geminiWebBrowsers?.preferredBrowser);
      } else {
        await openChromeTab("https://gemini.google.com/app", {
          ...(this.#geminiWebBrowsers?.preferredBrowser ? { browserKind: this.#geminiWebBrowsers.preferredBrowser } : {}),
        });
      }
      return;
    }
    if (kind === "claude") {
      const workingDirectory = await terminalWorkspace(cwd);
      await this.#claudeLauncher().launch({ cwd: workingDirectory, launchId: randomUUID(), setup: mode === "setup", requireCurrent });
      return;
    }
    if (kind !== "pi" && kind !== "codex") throw new Error("未知 agent");
    if (kind === "codex") await this.#routing;
    const workingDirectory = kind === "pi" || mode === "tui" ? await terminalWorkspace(cwd) : homedir();
    const cli = kind === "pi" ? await resolvePiCommand() : await resolveCodexCommand();
    requireCurrent();
    const remote = kind === "codex" && mode === "tui" && this.#codexRuntime?.isReady()
      ? await this.#codexRuntime.prepareTerminalLaunch(workingDirectory) : undefined;
    const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
    const args = kind === "pi" ? [...cli.prefixArgs, ...PI_WORKSPACE_APPROVAL_ARGS, "-e", defaultExtensionPath()] : mode === "setup" ? [...cli.prefixArgs, "login"] : remote ? [...remote.prefixArgs, ...CODEX_STARTUP_ARGS, "--remote", remote.endpoint] : [...cli.prefixArgs, ...CODEX_STARTUP_ARGS, ...codexWorkspaceApprovalArgs(workingDirectory)];
    const command = remote?.command ?? cli.command;
    requireCurrent();
    if (process.platform === "darwin") {
      await openMacAgentTerminal({ stateDir: this.#stateDir, cwd: workingDirectory, command, args, requireCurrent,
        env: { ...process.env, ORBIS_STATE_DIR: this.#stateDir, ...(kind === "pi" ? PI_STARTUP_ENV : {}) }, ...(kind === "codex" ? { unsetEnv: ["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"] } : {}) });
      return;
    }
    const startup = kind === "codex" ? "$env:CODEX_INTERNAL_ORIGINATOR_OVERRIDE = $null; "
      : Object.entries(PI_STARTUP_ENV).map(([key, value]) => `$env:${key} = ${quote(value)}; `).join("");
    const script = startup + agentPowerShellScript({ command, prefixArgs: [] }, args);
    // A detached Node child with ignored stdio has no usable console on some
    // Windows hosts. Let Windows create the visible terminal with its own input.
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try { await openWindowsConsole({ file: "powershell.exe", argumentLine: `-NoProfile -NoExit -EncodedCommand ${encoded}`, cwd: workingDirectory }); }
    catch (error) {
      if (!(error instanceof WindowsConsoleLaunchError)) throw error;
      this.log(`无法打开终端界面：${error.message}`);
      throw new Error("无法打开终端界面，请重试");
    }
  }
  #emitDesktopGeminiWebStatus(
    rt: GeminiWebRuntimeController,
    baseStatus: ReturnType<GeminiWebRuntimeController["status"]>,
  ): void {
    const connectedBrowser = rt.connectedBrowserKind?.();
    const pairedBrowser = rt.pairedBrowserKind?.();
    const updateInfo = rt.extensionUpdateInfo?.();
    const detected = this.#geminiWebBrowsers;
    const preferredBrowser = connectedBrowser ?? updateInfo?.browserKind ?? pairedBrowser ?? detected?.preferredBrowser;
    this.#emit({
      event: "geminiWeb",
      status: {
        ...baseStatus,
        ...(connectedBrowser ? { connectedBrowser } : {}),
        ...(preferredBrowser ? { preferredBrowser } : {}),
        ...(detected ? { browsers: detected.browsers } : {}),
        ...(updateInfo ? {
          extensionOutdated: updateInfo.outdated,
          expectedExtensionVersion: updateInfo.expectedVersion,
          ...(updateInfo.installedVersion ? { installedExtensionVersion: updateInfo.installedVersion } : {}),
        } : {}),
      },
    });
    if (!detected && !this.#geminiWebBrowsersPending) {
      this.#geminiWebBrowsersPending = detectInstalledChromiumBrowsers()
        .then(found => {
          this.#geminiWebBrowsers = found;
          if (this.#geminiWebRuntime === rt && this.#agentEnablement.allows("geminiWeb")) {
            this.#emitDesktopGeminiWebStatus(rt, rt.status());
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.#geminiWebBrowsersPending = undefined;
        });
    }
  }

  async openGeminiWebSetup(rawBrowser?: string): Promise<GeminiWebBrowserDescriptor> {
    if (this.#qa) throw new Error("QA Host 不打开正式 Agent 会话");
    await this.#requireAgentEnabled("geminiWeb");
    const lease = this.#agentEnablement.lease("geminiWeb");
    const settings = this.#desired;
    const generation = this.#lifecycleGeneration;
    const runtime = this.#geminiWebRuntime;
    if (!settings || !runtime?.openExtensionSetup) {
      throw new Error("请先启动 Host，再连接 Gemini Web 浏览器扩展");
    }
    const requireCurrent = (): void => {
      if (!lease?.isCurrent()) throw new Error("Gemini Web 已停用");
      if (this.#desired !== settings || this.#lifecycleGeneration !== generation || this.#geminiWebRuntime !== runtime) {
        throw new Error("Host 已暂停，已取消打开浏览器扩展引导");
      }
    };
    const detected = await detectInstalledChromiumBrowsers();
    requireCurrent();
    this.#geminiWebBrowsers = detected;
    if (this.#agentEnablement.allows("geminiWeb")) {
      this.#emitDesktopGeminiWebStatus(runtime, runtime.status());
    }
    const cleaned = typeof rawBrowser === "string" ? rawBrowser.trim().toLowerCase() : "";
    const requested = isGeminiWebBrowserKind(cleaned) ? cleaned : undefined;
    const updateInfo = runtime.extensionUpdateInfo?.();
    const target = requested ?? runtime.connectedBrowserKind?.() ?? updateInfo?.browserKind ?? runtime.pairedBrowserKind?.() ?? detected.preferredBrowser;
    if (updateInfo?.outdated && runtime.updateExtension) {
      const updated = await runtime.updateExtension(target);
      return geminiWebBrowserDescriptor(updated ?? target);
    }
    const launched = await runtime.openExtensionSetup(target);
    return geminiWebBrowserDescriptor(launched ?? target);
  }

  async updateGeminiWebExtension(rawBrowser?: string): Promise<GeminiWebBrowserDescriptor> {
    if (this.#qa) throw new Error("QA Host 不打开正式 Agent 会话");
    await this.#requireAgentEnabled("geminiWeb");
    const lease = this.#agentEnablement.lease("geminiWeb");
    const settings = this.#desired;
    const generation = this.#lifecycleGeneration;
    const runtime = this.#geminiWebRuntime;
    if (!settings || (!runtime?.updateExtension && !runtime?.openExtensionSetup)) {
      throw new Error("请先启动 Host，再更新 Gemini Web 浏览器扩展");
    }
    const detected = await detectInstalledChromiumBrowsers();
    if (!lease?.isCurrent()) throw new Error("Gemini Web 已停用");
    if (this.#desired !== settings || this.#lifecycleGeneration !== generation || this.#geminiWebRuntime !== runtime) {
      throw new Error("Host 已暂停，已取消更新浏览器扩展");
    }
    this.#geminiWebBrowsers = detected;
    const cleaned = typeof rawBrowser === "string" ? rawBrowser.trim().toLowerCase() : "";
    const requested = isGeminiWebBrowserKind(cleaned) ? cleaned : undefined;
    const updateInfo = runtime.extensionUpdateInfo?.();
    const target = requested ?? runtime.connectedBrowserKind?.() ?? updateInfo?.browserKind ?? runtime.pairedBrowserKind?.() ?? detected.preferredBrowser;
    const launched = runtime.updateExtension
      ? await runtime.updateExtension(target)
      : await runtime.openExtensionSetup!(target, { update: true });
    if (this.#agentEnablement.allows("geminiWeb")) {
      this.#emitDesktopGeminiWebStatus(runtime, runtime.status());
    }
    return geminiWebBrowserDescriptor(launched ?? target);
  }

  async openProvider(kind: string, id: string, cwd?: string): Promise<void> {
    // Validate before switching providers: a cancelled or stale workspace must not change configuration.
    if (kind === "pi" || kind === "codex") await terminalWorkspace(cwd);
    await this.mutateProvider(kind, "switch", { id, enabled: true });
    await this.openAgent(kind, "tui", cwd);
  }

  #dispose(): Promise<void> {
    // HOST-DESKTOP-CANCEL-01: revoke every lifecycle before the first await. A
    // slow service drain cannot leave a Desktop launch or native probe authorized.
    this.#codexReloadPending = false;
    this.#codexCrashCount = 0;
    if (this.#codexRecoveryTimer !== undefined) {
      clearTimeout(this.#codexRecoveryTimer);
      this.#codexRecoveryTimer = undefined;
    }
    if (this.#codexHealthyTimer !== undefined) {
      clearTimeout(this.#codexHealthyTimer);
      this.#codexHealthyTimer = undefined;
    }
    if (this.#customAgentsRefreshTimer !== undefined) {
      clearTimeout(this.#customAgentsRefreshTimer);
      this.#customAgentsRefreshTimer = undefined;
    }
    this.#codexPending = undefined;
    const prepare = this.#codexPrepare; this.#codexPrepare = undefined; prepare?.abort();
    const service = this.#service; this.#service = undefined;
    this.#offlineAutoSwitch.invalidateCache();
    const desktopLifecycle = this.#codexDesktopLifecycle; this.#codexDesktopLifecycle = undefined;
    this.#dshDesktopLifecycle?.stop(); this.#dshDesktopLifecycle = undefined;
    const codex = this.#codex; this.#codex = undefined;
    const codexRuntime = this.#codexRuntime; this.#codexRuntime = undefined;
    const dsh = this.#dshRuntime; this.#dshRuntime = undefined;
    const dshDesktop = this.#dshDesktopRuntime; this.#dshDesktopRuntime = undefined;
    const agyDesktop = this.#agyDesktopRuntime;
    this.#agyDesktopRuntime = undefined;
    this.#emit({ event: "agyDesktop", status: null });
    const geminiWeb = this.#geminiWebRuntime;
    this.#geminiWebRuntime = undefined;
    this.#emit({ event: "geminiWeb", status: null });
    const desktopStopped = desktopLifecycle?.stop().catch(error => this.log(String(error)));
    this.#lastStatus = "";
    this.#lastCodexDesktopRecovery = undefined;
    const drain = (async () => {
      await service?.stop().catch(error => this.log(String(error)));
      await agyDesktop?.stop().catch(error => this.log(String(error)));
      await geminiWeb?.stop().catch(error => this.log(String(error)));
      await codexRuntime?.stop().catch(error => this.log(String(error)));
      await codex?.stop().catch(error => this.log(String(error)));
      await desktopStopped;
      await dsh?.stop().catch(error => this.log(String(error)));
      // Stopping closes only Orbis's API Peer; DeepSeek Harness Desktop is never terminated here.
      await dshDesktop?.stop().catch(error => this.log(String(error)));
    })();
    // stop and shutdown can overlap on their preemptive command lane. The next
    // caller must join earlier owners, including resources captured before this call.
    const pending = Promise.all([this.#disposing, drain]).then(() => undefined)
      .finally(() => { if (this.#disposing === pending) this.#disposing = undefined; });
    return this.#disposing = pending;
  }

  async stop(): Promise<void> {
    this.#lifecycleGeneration += 1;
    this.#desired = undefined;
    if (this.#retry) clearTimeout(this.#retry);
    await (this.#geminiMcpShutdown ?? this.#geminiMcp.stop()).catch(() => {});
    await this.#dispose();
    this.#emit({ event: "state", state: "stopped" });
  }
  /**
   * Host UI open of DeepSeek Desktop (DSH-DESKTOP-09). It may wait for the user to quit a Desktop Orbis did not
   * open, so it runs beside the serialized command queue and reports through `dshDesktopOpen` events. A second
   * click while it runs keeps the same open.
   */
  #cancelDshDesktopOpen(): void {
    const abort = this.#dshDesktopOpenAbort;
    if (!abort) return;
    abort.abort();
    this.#emit({ event: "dshDesktopOpen", state: "idle" });
  }

  #openDshDesktop(): void {
    if (this.#dshDesktopOpening !== undefined) return;
    const abort = this.#dshDesktopOpenAbort = new AbortController();
    this.#emit({ event: "dshDesktopOpen", state: "opening" });
    this.#dshDesktopOpening = openDshDesktopFromHost({
      stateDir: this.#stateDir, signal: abort.signal,
      onWaiting: waiting => { if (!abort.signal.aborted) this.#emit({ event: "dshDesktopOpen", state: waiting ? "waiting" : "opening" }); },
    }).then(
      // Attach now rather than at the next recovery tick; a paused Host attaches when it starts.
      async () => { if (!abort.signal.aborted) await this.#service?.recoverDshRuntime("dshDesktop").catch(() => undefined); return undefined; },
      (error: unknown) => error instanceof Error ? error.message : String(error),
    ).then(error => {
      this.#dshDesktopOpening = undefined;
      if (this.#dshDesktopOpenAbort === abort) this.#dshDesktopOpenAbort = undefined;
      if (abort.signal.aborted) return;
      if (error !== undefined) this.log(`打开 DeepSeek Desktop 失败：${error}`);
      this.#emit({ event: "dshDesktopOpen", state: "idle", ...(error === undefined ? {} : { error }) });
    });
  }

  readExtensions(): Promise<AgentExtensionsSnapshot> {
    return this.#extensions.read();
  }

  getExtensionMcp(id: string): Promise<DesktopMcpServerDetail> {
    return this.#extensions.getMcpServer(id);
  }

  saveExtensionMcp(input: Record<string, unknown>): Promise<ExtensionMutationResult> {
    const enabledTargets = input.enabledTargets && typeof input.enabledTargets === "object" && !Array.isArray(input.enabledTargets)
      ? Object.fromEntries(
        Object.entries(input.enabledTargets as Record<string, unknown>)
          .filter(([k, v]) => ManagedExtensionTargetSchema.safeParse(k).success && typeof v === "boolean")
          .map(([k, v]) => [k, v as boolean]),
      )
      : undefined;
    return this.#extensions.saveMcpServer({
      id: String(input.id ?? ""),
      ...(typeof input.name === "string" ? { name: input.name } : {}),
      spec: input.spec,
      ...(typeof input.description === "string" ? { description: input.description } : {}),
      ...(typeof input.homepage === "string" ? { homepage: input.homepage } : {}),
      ...(typeof input.docs === "string" ? { docs: input.docs } : {}),
      ...(Array.isArray(input.tags) ? { tags: input.tags.filter((t): t is string => typeof t === "string") } : {}),
      ...(enabledTargets ? { enabledTargets } : {}),
      ...(typeof input.create === "boolean" ? { create: input.create } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  deleteExtensionMcp(id: string, expectedRevision?: unknown): Promise<ExtensionMutationResult> {
    return this.#extensions.deleteMcpServer(id, typeof expectedRevision === "number" ? expectedRevision : undefined);
  }

  toggleExtensionMcp(input: Record<string, unknown>): Promise<ExtensionMutationResult> {
    const target = ManagedExtensionTargetSchema.safeParse(input.target);
    if (!target.success || typeof input.enabled !== "boolean") {
      throw new ExtensionError("invalid_extension_target", "无效的目标 Agent 或启用状态");
    }
    return this.#extensions.toggleMcp({
      serverId: String(input.serverId ?? input.id ?? ""),
      target: target.data,
      enabled: input.enabled,
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  installExtensionSkill(input: Record<string, unknown>): Promise<ExtensionMutationResult> {
    const enabledTargets = input.enabledTargets && typeof input.enabledTargets === "object" && !Array.isArray(input.enabledTargets)
      ? Object.fromEntries(
        Object.entries(input.enabledTargets as Record<string, unknown>)
          .filter(([k, v]) => ManagedSkillTargetSchema.safeParse(k).success && typeof v === "boolean")
          .map(([k, v]) => [k, v as boolean]),
      )
      : undefined;
    const extraFiles = input.extraFiles && typeof input.extraFiles === "object" && !Array.isArray(input.extraFiles)
      ? Object.fromEntries(
        Object.entries(input.extraFiles as Record<string, unknown>)
          .filter(([, v]) => typeof v === "string")
          .map(([k, v]) => [k, v as string]),
      )
      : undefined;
    return this.#extensions.installSkill({
      directory: String(input.directory ?? input.id ?? ""),
      ...(typeof input.sourceDir === "string" ? { sourceDir: input.sourceDir } : {}),
      ...(typeof input.markdown === "string" ? { markdown: input.markdown } : {}),
      ...(extraFiles ? { extraFiles } : {}),
      ...(typeof input.name === "string" ? { name: input.name } : {}),
      ...(typeof input.description === "string" ? { description: input.description } : {}),
      ...(typeof input.repoUrl === "string" ? { repoUrl: input.repoUrl } : {}),
      ...(typeof input.overwriteExisting === "boolean" ? { overwriteExisting: input.overwriteExisting } : {}),
      ...(enabledTargets ? { enabledTargets } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  deleteExtensionSkill(id: string, input: Record<string, unknown> = {}): Promise<ExtensionMutationResult> {
    return this.#extensions.deleteSkill(id, {
      ...(typeof input.keepSsotFiles === "boolean" ? { keepSsotFiles: input.keepSsotFiles } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  toggleExtensionSkill(input: Record<string, unknown>): Promise<ExtensionMutationResult> {
    const target = ManagedSkillTargetSchema.safeParse(input.target);
    if (!target.success || typeof input.enabled !== "boolean") {
      throw new ExtensionError("invalid_extension_target", "无效的目标 Agent、Bot 或启用状态");
    }
    return this.#extensions.toggleSkill({
      skillId: String(input.skillId ?? input.id ?? ""),
      target: target.data,
      enabled: input.enabled,
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  async setExtensionDeployMode(mode: unknown, expectedRevision?: unknown): Promise<ExtensionMutationResult> {
    const parsed = SkillDeployModeSchema.safeParse(mode);
    if (!parsed.success) {
      throw new ExtensionError("invalid_deploy_mode", "无效的 Skill 部署模式");
    }
    return this.#extensions.setSkillDeployMode(
      parsed.data,
      typeof expectedRevision === "number" ? expectedRevision : undefined,
    );
  }

  importExtensions(input: Record<string, unknown> = {}): Promise<ImportExtensionsResult> {
    const sources = Array.isArray(input.sources)
      ? input.sources.filter((s): s is "native" | "cc-switch" => s === "native" || s === "cc-switch")
      : undefined;
    return this.#extensions.importExtensions({
      ...(sources && sources.length > 0 ? { sources } : {}),
      ...(typeof input.syncAfterImport === "boolean" ? { syncAfterImport: input.syncAfterImport } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  resyncExtensions(input: Record<string, unknown> = {}): Promise<ExtensionMutationResult> {
    let target: ReturnType<typeof ManagedSkillTargetSchema.parse> | undefined;
    if (input.target !== undefined) {
      const parsed = ManagedSkillTargetSchema.safeParse(input.target);
      if (!parsed.success) throw new ExtensionError("invalid_extension_target", "无效的目标 Agent 或 Bot");
      target = parsed.data;
    }
    return this.#extensions.resync({
      ...(target ? { target } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  readBot(input?: Record<string, unknown>): Promise<HostBotSnapshot> {
    const botId = typeof input?.botId === "string" && input.botId.trim() ? input.botId.trim() : undefined;
    return this.#bot.read(botId);
  }

  async createBot(input: Record<string, unknown>) {
    const res = await this.#bot.create({
      ...(typeof input.name === "string" ? { name: input.name } : {}),
      ...(typeof input.templateId === "string" && input.templateId.trim() ? { templateId: input.templateId.trim() } : {}),
      ...(typeof input.soul === "string" ? { soul: input.soul } : {}),
      ...(input.avatarColor === null || typeof input.avatarColor === "string" ? { avatarColor: input.avatarColor } : {}),
      ...(input.avatarId === null || typeof input.avatarId === "string" ? { avatarId: input.avatarId } : {}),
      ...(input.modelId === null || typeof input.modelId === "string" ? { modelId: input.modelId } : {}),
      ...(input.engineKind !== undefined ? { engineKind: BotEngineKindSchema.parse(input.engineKind) } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: BotThinkingLevelSchema.parse(input.thinkingLevel) } : {}),
      ...(typeof input.allowApprovalDelegation === "boolean" ? { allowApprovalDelegation: input.allowApprovalDelegation } : {}),
      ...(Array.isArray(input.projectDirs) ? { projectDirs: input.projectDirs.filter((d): d is string => typeof d === "string") } : {}),
    });
    if (res.status === "applied") {
      void this.#extensions.notifyBotTargetsChanged().catch(() => undefined);
    }
    return res;
  }

  async deleteBot(input: Record<string, unknown>) {
    const botId = typeof input.botId === "string" ? input.botId.trim() : "";
    if (!botId) throw new BotError("缺少目标 Bot 编号");
    const res = await this.#bot.delete(botId);
    if (res.status === "applied") {
      void this.#extensions.pruneBotTarget(botId).catch(() => undefined);
    }
    return res;
  }

  async saveBot(input: Record<string, unknown>) {
    const res = await this.#bot.configure({
      ...(input.codexWorkerPermissions === undefined ? {} : { codexWorkerPermissions: BotCodexPermissionsSchema.parse(input.codexWorkerPermissions) }),
      ...(input.dispatchPool === undefined
        ? {}
        : { dispatchPool: input.dispatchPool === null ? null : BotDispatchPoolConfigSchema.parse(input.dispatchPool) }),
      ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
      ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.avatarColor === null || typeof input.avatarColor === "string" ? { avatarColor: input.avatarColor } : {}),
      ...(input.avatarId === null || typeof input.avatarId === "string" ? { avatarId: input.avatarId } : {}),
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      ...(input.decisionMode !== undefined ? { decisionMode: input.decisionMode as import("@orbis/protocol").BotDecisionMode } : {}),
      ...(typeof input.allowApprovalDelegation === "boolean" ? { allowApprovalDelegation: input.allowApprovalDelegation } : {}),
      ...(typeof input.autoTidyUp === "boolean" ? { autoTidyUp: input.autoTidyUp } : {}),
      ...(typeof input.lookAroundEnabled === "boolean" ? { lookAroundEnabled: input.lookAroundEnabled } : {}),
      ...(typeof input.lookAroundIntervalMinutes === "number" ? { lookAroundIntervalMinutes: input.lookAroundIntervalMinutes } : {}),
      ...(typeof input.name === "string" ? { name: input.name } : {}),
      ...(input.worktreeRoot === null || typeof input.worktreeRoot === "string" ? { worktreeRoot: input.worktreeRoot } : {}),
      ...(typeof input.soul === "string" ? { soul: input.soul } : {}),
      ...(typeof input.memory === "string" ? { memory: input.memory } : {}),
      ...(Array.isArray(input.memoryTopics)
        ? {
            memoryTopics: input.memoryTopics
              .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
              .map((t) => BotMemoryTopicPatchSchema.parse(t)),
          }
        : {}),
      ...(input.modelId === null || typeof input.modelId === "string"
        ? { modelId: typeof input.modelId === "string" ? (input.modelId.trim() || null) : null }
        : {}),
      ...(input.engineKind !== undefined ? { engineKind: BotEngineKindSchema.parse(input.engineKind) } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: BotThinkingLevelSchema.parse(input.thinkingLevel) } : {}),
      ...(Array.isArray(input.projectDirs) ? { projectDirs: input.projectDirs.filter((d): d is string => typeof d === "string") } : {}),
    }, { actor: "owner" });
    if (
      res.status === "applied" &&
      (input.name !== undefined || input.avatarId !== undefined || input.enabled !== undefined || input.projectDirs !== undefined)
    ) {
      void this.#extensions.notifyBotTargetsChanged().catch(() => undefined);
    }
    return res;
  }

  async checkGitHubStar(): Promise<{ state: "starred" | "notStarred" | "web" }> {
    if (this.#qa) return { state: "web" };
    const starred = await checkOrbisStarred();
    return { state: starred === true ? "starred" : starred === false ? "notStarred" : "web" };
  }

  async starGitHubRepo(): Promise<{ ok: boolean }> {
    if (this.#qa) return { ok: false };
    return { ok: await starOrbisRepo() };
  }

  resetBotSession(input?: Record<string, unknown>) { return this.#bot.resetSession(typeof input?.botId === "string" && input.botId.trim() ? input.botId.trim() : undefined); }

  // Desktop-only read. Resolve the original session from this bot's snapshot, never from
  // caller-provided runtime/session identifiers, paths, or an inferred title match.
  async readBotItemPreview(input: Record<string, unknown>) {
    const { botId, itemId } = input;
    const service = this.#service;
    if (!service || typeof botId !== "string" || !botId || typeof itemId !== "string" || !itemId) return null;
    const manager = await this.#bot.getManager(botId);
    if (manager.botId !== botId) return null;
    const item = (await manager.read()).items.find(i => i.id === itemId);
    if (!item || service !== this.#service) return null;
    const preview = await service.previewBotItem(item);
    return service === this.#service ? preview : null;
  }

  dismissBotItem(input: Record<string, unknown>) {
    return this.#bot.dismissItem({
      ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
      ...(typeof input.itemId === "string" ? { itemId: input.itemId } : {}),
      ...(typeof input.clearCompleted === "boolean" ? { clearCompleted: input.clearCompleted } : {}),
    });
  }

  watchBotSession(input: Record<string, unknown>) {
    const runtimeId = typeof input.runtimeId === "string" ? input.runtimeId.trim() : "";
    if (!runtimeId) throw new BotError("缺少目标会话编号");
    const botId = typeof input.botId === "string" && input.botId.trim() ? input.botId.trim() : undefined;
    return this.#bot.watchExternalSession({ ...(botId ? { botId } : {}), runtimeId, watch: input.watch !== false });
  }

  respondBotAction(input: Record<string, unknown>) {
    const itemId = typeof input.itemId === "string" ? input.itemId.trim() : "";
    const actionRequestId = typeof input.actionRequestId === "string" ? input.actionRequestId.trim() : "";
    const decision = typeof input.decision === "string" ? input.decision : "approve_once";
    if (!itemId || !actionRequestId) throw new BotError("缺少待确认事项参数");
    return this.#bot.respondPendingAction({
      ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
      itemId,
      actionRequestId,
      decision: decision as import("@orbis/protocol").HostBotRespondDecision,
      ...(typeof input.optionId === "string" ? { optionId: input.optionId } : {}),
      ...(typeof input.note === "string" ? { note: input.note } : {}),
    });
  }

  respondBotDecision(input: Record<string, unknown>) {
    const decisionId = typeof input.decisionId === "string" ? input.decisionId.trim() : "";
    const action = typeof input.action === "string" ? input.action.trim() : "";
    if (!decisionId) throw new BotError("缺少决策卡片标识");
    if (action !== "select" && action !== "custom" && action !== "dismiss") {
      throw new BotError("不支持的决策卡片操作");
    }
    const optionIds = Array.isArray(input.optionIds)
      ? input.optionIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
      : undefined;
    const note = typeof input.note === "string" ? input.note : undefined;
    return this.#bot.respondAsyncDecision({
      ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
      decisionId,
      action,
      ...(optionIds && optionIds.length > 0 ? { optionIds } : {}),
      ...(note !== undefined ? { note } : {}),
    });
  }

  controlBot(input: Record<string, unknown>) {
    const action = typeof input.action === "string" ? input.action : "refresh_desk";
    let parsedSchedule: import("@orbis/protocol").BotScheduleUpsertInput | undefined;
    if (input.schedule !== undefined) {
      if (!input.schedule || typeof input.schedule !== "object" || Array.isArray(input.schedule)) {
        throw new BotError("定时任务配置格式无效");
      }
      const raw = { ...(input.schedule as Record<string, unknown>) };
      if (raw.id === "" || raw.id === null) delete raw.id;
      if (raw.timezone === "" || raw.timezone === null) delete raw.timezone;
      if (raw.preset === "" || raw.preset === null) delete raw.preset;
      if (raw.worktreeMode === "" || raw.worktreeMode === null) delete raw.worktreeMode;
      if (raw.agentKind === "") raw.agentKind = null;
      if (raw.agentKind !== undefined && raw.agentKind !== null) {
        const agentChecked = AgentKindSchema.safeParse(raw.agentKind);
        if (!agentChecked.success) {
          throw new BotError(agentChecked.error.issues[0]?.message || "编码工人类型无效");
        }
      }
      const upsertSchema = (
        orbisProtocol as {
          BotScheduleUpsertInputSchema?: typeof import("@orbis/protocol").BotScheduleUpsertInputSchema;
        }
      ).BotScheduleUpsertInputSchema;
      if (upsertSchema) {
        const checked = upsertSchema.safeParse(raw);
        if (!checked.success) {
          throw new BotError(checked.error.issues[0]?.message || "定时任务参数校验未通过");
        }
        parsedSchedule = checked.data;
      } else {
        parsedSchedule = raw as BotScheduleUpsertInput;
      }
    }
    return this.#bot.handleControl({
      ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
      action: action as import("@orbis/protocol").HostBotControlAction,
      ...(typeof input.itemId === "string" && input.itemId.trim() ? { itemId: input.itemId.trim() } : {}),
      ...(typeof input.groupId === "string" && input.groupId.trim() ? { groupId: input.groupId.trim() } : {}),
      ...(typeof input.nodeId === "string" && input.nodeId.trim() ? { nodeId: input.nodeId.trim() } : {}),
      ...(typeof input.agentKind === "string" && input.agentKind.trim() ? { agentKind: input.agentKind.trim() as AgentKind } : {}),
      ...(typeof input.memoryEntry === "string" ? { memoryEntry: input.memoryEntry } : {}),
      ...(typeof input.force === "boolean" ? { force: input.force } : {}),
      ...(typeof input.scheduleId === "string" && input.scheduleId.trim() ? { scheduleId: input.scheduleId.trim() } : {}),
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
      ...(parsedSchedule !== undefined ? { schedule: parsedSchedule } : {}),
    });
  }

  async upsertBotConnector(input: Record<string, unknown>) {
    try {
      const config = BotConnectorPublicConfigSchema.parse(input.config);
      const connectorId = typeof input.connectorId === "string" && input.connectorId.trim()
        ? BotConnectorIdSchema.parse(input.connectorId.trim())
        : undefined;
      const access = input.access !== undefined && input.access !== null
        ? BotConnectorAccessPolicySchema.parse(input.access)
        : undefined;
      const secrets = input.secrets !== undefined && input.secrets !== null
        ? BotConnectorSecretPatchSchema.parse(input.secrets)
        : undefined;
      return await this.#bot.upsertConnector({
        ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
        ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
        ...(connectorId ? { connectorId } : {}),
        ...(typeof input.label === "string" && input.label.trim() ? { label: input.label.trim() } : {}),
        ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
        config,
        ...(access ? { access } : {}),
        ...(secrets ? { secrets } : {}),
        ...(input.rotateSigningSecret === true ? { rotateSigningSecret: true } : {}),
      });
    } catch (error) {
      if (error instanceof BotError) throw error;
      throw new BotError(error instanceof Error ? error.message : "连接器配置校验失败");
    }
  }

  async removeBotConnector(input: Record<string, unknown>) {
    try {
      const connectorId = BotConnectorIdSchema.parse(typeof input.connectorId === "string" ? input.connectorId.trim() : "");
      return await this.#bot.removeConnector({
        ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
        ...(typeof input.expectedRevision === "number" ? { expectedRevision: input.expectedRevision } : {}),
        connectorId,
      });
    } catch (error) {
      if (error instanceof BotError) throw error;
      throw new BotError(error instanceof Error ? error.message : "删除连接器失败");
    }
  }

  async testBotConnector(input: Record<string, unknown>) {
    try {
      const connectorId = typeof input.connectorId === "string" && input.connectorId.trim()
        ? BotConnectorIdSchema.parse(input.connectorId.trim())
        : undefined;
      const config = input.config !== undefined && input.config !== null
        ? BotConnectorPublicConfigSchema.parse(input.config)
        : undefined;
      const secrets = input.secrets !== undefined && input.secrets !== null
        ? BotConnectorSecretPatchSchema.parse(input.secrets)
        : undefined;
      if (!connectorId && !config) throw new BotError("请先选择或填写连接器配置");
      return await this.#bot.testConnector({
        ...(typeof input.botId === "string" && input.botId.trim() ? { botId: input.botId.trim() } : {}),
        ...(connectorId ? { connectorId } : {}),
        ...(config ? { config } : {}),
        ...(secrets ? { secrets } : {}),
      });
    } catch (error) {
      if (error instanceof BotError) throw error;
      throw new BotError(error instanceof Error ? error.message : "测试连接失败");
    }
  }

  // The Qt pipe can disappear while the bridge is still draining unrelated command lanes.
  // Revoke immediately, and do not let any queued enable request reopen the channel.
  shutdownGeminiMcp(): void {
    this.#geminiMcpShutdown ??= this.#geminiMcp.stop().catch(() => {});
  }

  async close(): Promise<void> {
    this.shutdownGeminiMcp();
    this.cancelAgySetup();
    await this.#agySetupCleanup;
    this.#agyAuth = { ...DEFAULT_AGY_AUTH };
    this.#agyVerified = false;
    this.#agyCliInstalled = undefined;
    this.#agyVerification = undefined;
    this.#dshDesktopOpenAbort?.abort();
    this.#claudeIntegrationAbort?.abort();
    this.cancelInstall();
    await this.#installationTask?.catch(() => {});
    if (this.#poll) clearInterval(this.#poll);
    await Promise.all([
      this.#usage.close(),
      this.stop(),
      this.#remoteDesktop.close().catch(() => {}),
      this.#bot.dispose().catch(() => undefined),
      this.#claudeDetection,
      this.#claudeLatestCheck,
      this.#claudeIntegrationTask,
      this.#routing,
    ]);
    await this.#providers.closeRouting();
    this.#tokenUsage.close();
  }
  cancelInstall(): void {
    this.#batchCancelled = true;
    // Once the verified installation is selected, finish adopting it before shutting down or cancelling the rest of a batch.
    if (!this.#installationCommitted) this.#installation?.abort();
  }
  log(message: string): void { this.#emit({ event: "log", message: message.replace(/orbis_host_[\w-]+/g, "[redacted]").slice(0, 1500) }); }
}
