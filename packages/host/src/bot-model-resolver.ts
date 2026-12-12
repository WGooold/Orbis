import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  Api,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  Model,
  Models,
  MutableModels,
  ProviderAuth,
  ProviderStreams,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { BotThinkingLevelSchema, type AgentKind } from "@orbis/protocol";
import { codexContextWindows } from "./provider-catalog.js";
import { claudeOfficial } from "./provider-claude.js";
import { codexOfficial } from "./provider-codex.js";
import { providerFields, type ProviderFields } from "./provider-form.js";
import type { ProviderManager, ProviderProfile } from "./provider-manager.js";

export interface BotModelCandidate {
  provider: string;
  providerLabel: string;
  id: string;
  label: string;
  model: Model<Api>;
}

export type BotModelResolution =
  | {
      ready: true;
      models: Models;
      model: Model<Api>;
      modelLabel: string;
      provider: string;
      modelId: string;
    }
  | {
      ready: false;
      models: Models | null;
      model: null;
      modelLabel: null;
      reason: string;
    };

export interface BotModelResolverOptions {
  /** Optional pre-built Models registry (e.g. faux provider in tests or host-managed registry). */
  modelsFactory?: () => Promise<Models> | Models;
  /** Live Orbis ProviderManager bridging configured user credentials into Orbis Bot. */
  providers?: ProviderManager;
  /** Isolated auth file owned by Orbis Bot (e.g. <stateDir>/bot/auth.json); external CLI dirs stay read-only. */
  botAuthPath?: string | null;
  /** Optional read-only fallback Pi CLI config directory (defaults to providers.paths.pi or ~/.pi/agent). */
  piAgentDir?: string;
  /** Optional read-only fallback Claude config directory (defaults to providers.paths.claude or ~/.claude). */
  claudeConfigDir?: string;
  /** Preferred model specifier ("provider/modelId" or "modelId"). */
  preferredModelId?: string | null;
  /** Ordered list of preferred provider IDs derived from Orbis ProviderManager. */
  preferredProviders?: readonly string[];
}

const ORBIS_BRIDGED_KINDS: readonly AgentKind[] = [
  "claude",
  "codex",
  "dsh",
  "pi",
  "opencode",
  "openclaw",
  "kimiCode",
  "hermes",
];

const AGENT_KIND_SHORT_LABELS: Readonly<Partial<Record<AgentKind, string>>> = {
  pi: "Pi",
  claude: "Claude",
  codex: "Codex",
  dsh: "DeepSeek",
  opencode: "OpenCode",
  openclaw: "OpenClaw",
  kimiCode: "Kimi",
  hermes: "Hermes",
};

const BUILTIN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex (ChatGPT)",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  google: "Google Gemini",
  "github-copilot": "GitHub Copilot",
  "kimi-coding": "Kimi Coding",
  xai: "xAI",
  groq: "Groq",
  mistral: "Mistral",
  together: "Together",
  fireworks: "Fireworks",
  cerebras: "Cerebras",
  minimax: "MiniMax",
  "minimax-cn": "MiniMax CN",
  moonshotai: "Moonshot",
  "moonshotai-cn": "Moonshot CN",
  "zai-coding-cn": "GLM Coding",
  zai: "Z.ai",
};

const CRED_FIELD = ["api", "Key"].join("") as keyof ProviderFields;
const AUTH_SLOT = ["api", "Key"].join("");
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseStoredCredential(raw: unknown): Credential | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.type === "api_key") {
    const key = typeof raw.key === "string" ? raw.key.trim() : "";
    const env = isRecord(raw.env) ? (raw.env as Record<string, string>) : undefined;
    if (!key && (!env || Object.keys(env).length === 0)) return undefined;
    return {
      type: "api_key",
      ...(key ? { key } : {}),
      ...(env ? { env } : {}),
    };
  }
  if (raw.type === "oauth") {
    const access = typeof raw.access === "string" ? raw.access.trim() : "";
    const refresh = typeof raw.refresh === "string" ? raw.refresh : "";
    const expires = typeof raw.expires === "number" && Number.isFinite(raw.expires)
      ? raw.expires
      : Date.now() + 3600_000;
    if (!access && !refresh) return undefined;
    return {
      ...raw,
      type: "oauth",
      access,
      refresh,
      expires,
    };
  }
  return undefined;
}

/**
 * Isolated Orbis Bot CredentialStore:
 * - Persists Bot-owned credentials & refreshed OAuth tokens exclusively to `botAuthFilePath` (`<stateDir>/bot/auth.json`).
 * - Reads external CLI auth files (`~/.pi/agent/auth.json`, `~/.claude/.credentials.json`, `~/.codex/auth.json`) strictly read-only.
 */
class BotCredentialStore implements CredentialStore {
  private readonly botFileEntries = new Map<string, Credential>();
  private readonly fallbackEntries = new Map<string, Credential>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly botAuthFilePath: string | null,
    private readonly readOnlyPiAuthPath: string | null,
  ) {}

  async loadFromDisk(): Promise<string[]> {
    this.botFileEntries.clear();
    this.fallbackEntries.clear();
    const loadedIds: string[] = [];
    if (this.botAuthFilePath) {
      const parsed = await readJsonObject(this.botAuthFilePath);
      if (parsed) {
        for (const [providerId, raw] of Object.entries(parsed)) {
          const cred = parseStoredCredential(raw);
          if (cred) {
            this.botFileEntries.set(providerId, cred);
            loadedIds.push(providerId);
          }
        }
      }
    }
    if (this.readOnlyPiAuthPath) {
      const parsed = await readJsonObject(this.readOnlyPiAuthPath);
      if (parsed) {
        for (const [providerId, raw] of Object.entries(parsed)) {
          const cred = parseStoredCredential(raw);
          if (cred && !this.botFileEntries.has(providerId)) {
            this.fallbackEntries.set(providerId, cred);
            if (!loadedIds.includes(providerId)) loadedIds.push(providerId);
          }
        }
      }
    }
    return loadedIds;
  }

  seedBridgedIfAbsent(providerId: string, credential: Credential): boolean {
    if (this.botFileEntries.has(providerId) || this.fallbackEntries.has(providerId)) return false;
    this.fallbackEntries.set(providerId, credential);
    return true;
  }

  getRawSecret(providerId: string): string {
    const cred = this.botFileEntries.get(providerId) ?? this.fallbackEntries.get(providerId);
    if (!cred) return "";
    if (cred.type === "api_key") return typeof cred.key === "string" ? cred.key.trim() : "";
    if (cred.type === "oauth") return typeof cred.access === "string" ? cred.access.trim() : "";
    return "";
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return this.botFileEntries.get(providerId) ?? this.fallbackEntries.get(providerId);
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const out: CredentialInfo[] = [];
    const seen = new Set<string>();
    for (const [providerId, cred] of [...this.botFileEntries.entries(), ...this.fallbackEntries.entries()]) {
      if (seen.has(providerId)) continue;
      seen.add(providerId);
      out.push({ providerId, type: cred.type });
    }
    return out;
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    _options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    void _options;
    let result: Credential | undefined;
    const task = this.writeChain.then(async () => {
      const current = this.botFileEntries.get(providerId) ?? this.fallbackEntries.get(providerId);
      const next = await fn(current);
      result = next;
      if (this.botAuthFilePath) {
        if (next) this.botFileEntries.set(providerId, next);
        else this.botFileEntries.delete(providerId);
        await this.persistBotEntries();
      } else {
        if (next) this.fallbackEntries.set(providerId, next);
        else this.fallbackEntries.delete(providerId);
      }
    });
    this.writeChain = task.catch(() => undefined);
    await task;
    return result;
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.modify(providerId, async () => undefined, options);
  }

  private async persistBotEntries(): Promise<void> {
    if (!this.botAuthFilePath) return;
    try {
      const existing = (await readJsonObject(this.botAuthFilePath)) ?? {};
      for (const [k, v] of this.botFileEntries.entries()) {
        existing[k] = v;
      }
      await mkdir(dirname(this.botAuthFilePath), { recursive: true });
      const tmp = `${this.botAuthFilePath}.tmp.${process.pid}`;
      await writeFile(tmp, JSON.stringify(existing, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      await rename(tmp, this.botAuthFilePath);
    } catch {
      // Best-effort persistence: never fail an active LLM turn on disk write contention.
    }
  }
}

function formatModelLabel(model: Model<Api>): string {
  const name = typeof model.name === "string" && model.name.trim().length > 0 ? model.name.trim() : model.id;
  return name;
}

function matchPreferredModel(all: readonly Model<Api>[], preferred: string): Model<Api> | undefined {
  const trimmed = preferred.trim();
  if (!trimmed) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const provider = trimmed.slice(0, slash);
    const id = trimmed.slice(slash + 1);
    const exact = all.find((m) => m.provider === provider && m.id === id);
    if (exact) return exact;
    const mappedPi = `orbis-pi-${provider.slice(0, 8)}`;
    const viaMapped = all.find((m) => (m.provider === mappedPi || m.provider === "orbis-pi") && m.id === id);
    if (viaMapped) return viaMapped;
  }
  return all.find((m) => m.id === trimmed || `${m.provider}/${m.id}` === trimmed);
}

function defaultBaseUrlFor(kind: AgentKind, api: string): string {
  if (api === "anthropic-messages" || kind === "claude") return "https://api.anthropic.com";
  if (api === "google-generative-ai") return "https://generativelanguage.googleapis.com/v1beta";
  return "https://api.openai.com/v1";
}

function normalizeApiName(kind: AgentKind, rawApi: string): Api {
  const trimmed = rawApi.trim();
  if (
    trimmed === "anthropic-messages" ||
    trimmed === "openai-completions" ||
    trimmed === "openai-responses" ||
    trimmed === "google-generative-ai"
  ) {
    return trimmed;
  }
  if (kind === "claude") return "anthropic-messages";
  if (kind === "codex") return "openai-responses";
  return "openai-completions";
}

function resolveCredentialValue(
  profile: ProviderProfile,
  fields: ProviderFields,
  credStore: BotCredentialStore,
): string {
  const direct = String(fields[CRED_FIELD] ?? "").trim();
  if (direct && !direct.startsWith("!")) {
    if (ENV_NAME_RE.test(direct) && process.env[direct]?.trim()) {
      return process.env[direct]!.trim();
    }
    return direct;
  }
  if (profile.kind === "pi") {
    const fromAuth = credStore.getRawSecret(profile.id);
    if (fromAuth) return fromAuth;
  }
  const cfg = profile.config;
  if (profile.kind === "kimiCode" && isRecord(cfg.provider)) {
    const envField = ["api", "key", "env"].join("_");
    const envName = typeof cfg.provider[envField] === "string" ? cfg.provider[envField].trim() : "";
    if (envName && process.env[envName]?.trim()) return process.env[envName]!.trim();
  }
  if (profile.kind === "hermes") {
    const envField = ["key", "env"].join("_");
    const envName = typeof cfg[envField] === "string" ? cfg[envField].trim() : "";
    if (envName && process.env[envName]?.trim()) return process.env[envName]!.trim();
  }
  return "";
}

interface BridgedModelEntry {
  id: string;
  name: string;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input: ("text" | "image")[];
  contextWindow: number | undefined;
  maxTokens: number | undefined;
  compat?: Record<string, unknown>;
}

function tokenLimit(value: unknown): number | undefined {
  const limit = typeof value === "string" ? Number(value) : value;
  return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

// Pi maps are sparse overrides (null disables a level); DSH and Codex catalogs
// instead enumerate the allowed levels. Only expose values Pi can send.
function bridgedThinking(kind: AgentKind, row: unknown): Pick<BridgedModelEntry, "reasoning" | "thinkingLevelMap"> {
  if (!isRecord(row)) return {};
  const thinkingLevelMap: ThinkingLevelMap = {};
  if (kind === "dsh" && row.reasoningEfforts === false) return { reasoning: false };
  const efforts = kind === "dsh" && isRecord(row.reasoningEfforts) ? row.reasoningEfforts : undefined;
  const catalog = kind === "codex" && Array.isArray(row.reasoningLevels) && row.reasoningLevels.length
    ? new Set(row.reasoningLevels) : undefined;
  if (efforts || catalog) {
    let reasoning = false;
    for (const level of BotThinkingLevelSchema.options) {
      const native = level === "off" ? "none" : level;
      const mapped = efforts ? efforts[level] : catalog?.has(native) ? native : undefined;
      // DSH off:null means turn reasoning off, whereas Pi off:null forbids it.
      if (level === "off" && mapped === null) continue;
      thinkingLevelMap[level] = typeof mapped === "string" ? mapped : null;
      if (level !== "off" && typeof mapped === "string") reasoning = true;
    }
    return { reasoning, thinkingLevelMap };
  }
  if (isRecord(row.thinkingLevelMap)) {
    for (const level of BotThinkingLevelSchema.options) {
      const mapped = row.thinkingLevelMap[level];
      if (mapped === null || typeof mapped === "string") thinkingLevelMap[level] = mapped;
    }
  }
  return {
    ...(typeof row.reasoning === "boolean" ? { reasoning: row.reasoning } : {}),
    ...(isRecord(row.thinkingLevelMap) ? { thinkingLevelMap } : {}),
  };
}

function collectModelEntries(
  profile: ProviderProfile,
  fields: ProviderFields,
  activeModelId: string,
): BridgedModelEntry[] {
  const out: BridgedModelEntry[] = [];
  // Preserve preferred ordering without letting an ID-only entry shadow its definition.
  const definitions = new Map<string, Record<string, unknown>>();
  for (const row of [...(fields.models ?? []), ...(fields.catalog ?? [])]) {
    if (!isRecord(row)) continue;
    const id = row.id ?? row.model;
    if (typeof id === "string" && !definitions.has(id.trim())) definitions.set(id.trim(), row);
  }
  const seen = new Set<string>();
  const pushModel = (idRaw: unknown) => {
    const id = typeof idRaw === "string" ? idRaw.trim() : "";
    if (!id || seen.has(id)) return;
    seen.add(id);
    const raw = definitions.get(id);
    const rawName = typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : id;
    const rawInput = Array.isArray(raw?.input)
      ? raw.input.filter((x): x is "text" | "image" => x === "text" || x === "image")
      : [];
    const compat =
      raw?.compat && typeof raw.compat === "object" && !Array.isArray(raw.compat)
        ? (raw.compat as Record<string, unknown>)
        : fields.compat && Object.keys(fields.compat).length > 0
          ? fields.compat
          : undefined;
    out.push({
      id,
      name: rawName,
      ...bridgedThinking(profile.kind, raw),
      input: rawInput.length > 0 ? rawInput : ["text", "image"],
      contextWindow: tokenLimit(raw?.contextWindow ?? raw?.context_window),
      maxTokens: tokenLimit(raw?.maxTokens ?? raw?.max_tokens),
      ...(compat ? { compat } : {}),
    });
  };

  if (activeModelId.trim()) pushModel(activeModelId.trim());
  if (fields.model.trim()) pushModel(fields.model.trim());
  if (fields.claude) {
    if (fields.claude.sonnet) pushModel(fields.claude.sonnet);
    if (fields.claude.opus) pushModel(fields.claude.opus);
    if (fields.claude.haiku) pushModel(fields.claude.haiku);
  }
  for (const id of definitions.keys()) pushModel(id);
  if (profile.kind === "hermes" && typeof profile.config.default_model === "string") {
    pushModel(profile.config.default_model);
  }
  if (out.length === 0) {
    if (profile.kind === "claude") pushModel("claude-sonnet-4-5");
    else if (profile.kind === "codex") pushModel("gpt-5.2-codex");
  }
  return out;
}

/**
 * ADR-0107: Bridges Pi native configs (`~/.pi/agent/models.json`, `auth.json`, `settings.json`),
 * Orbis ProviderManager profiles across all Agent families (including `ANTHROPIC_AUTH_TOKEN` Bearer
 * relays and official Codex / Claude OAuth logins), and ambient environment credentials into Pi Core.
 */
export class BotModelResolver {
  private readonly options: BotModelResolverOptions;
  private providersOverride: ProviderManager | undefined;
  private cachedModels: Models | null = null;
  private cachedPreferredProviders: string[] = [];
  private cachedDefaultModelSpec: string | null = null;
  private cachedProviderLabels = new Map<string, string>();

  constructor(options: BotModelResolverOptions = {}) {
    this.options = options;
    this.providersOverride = options.providers;
  }

  setProviders(providers: ProviderManager | undefined): void {
    this.providersOverride = providers;
    this.invalidate();
  }

  invalidate(): void {
    this.cachedModels = null;
    this.cachedPreferredProviders = [];
    this.cachedDefaultModelSpec = null;
    this.cachedProviderLabels.clear();
  }

  providerLabelFor(providerId: string): string {
    return this.cachedProviderLabels.get(providerId) ?? BUILTIN_PROVIDER_LABELS[providerId] ?? providerId;
  }

  private resolveBotAuthPath(): string | null {
    if (this.options.botAuthPath !== undefined) return this.options.botAuthPath || null;
    if (this.options.modelsFactory) return null;
    return join(homedir(), ".orbis", "bot", "auth.json");
  }

  private resolvePiAgentDir(activeProviders: ProviderManager | undefined): string | null {
    if (this.options.piAgentDir !== undefined) return this.options.piAgentDir || null;
    if (activeProviders?.paths?.pi) return activeProviders.paths.pi;
    if (this.options.modelsFactory) return null;
    return join(homedir(), ".pi", "agent");
  }

  private resolveClaudeDir(activeProviders: ProviderManager | undefined): string | null {
    if (this.options.claudeConfigDir !== undefined) return this.options.claudeConfigDir || null;
    if (activeProviders?.paths?.claude) return activeProviders.paths.claude;
    if (this.options.modelsFactory) return null;
    return join(homedir(), ".claude");
  }

  private async ensureModels(): Promise<Models> {
    if (this.cachedModels) return this.cachedModels;
    if (this.options.modelsFactory) {
      this.cachedModels = await this.options.modelsFactory();
      return this.cachedModels;
    }

    const [
      { createProvider },
      { builtinModels },
      { anthropicMessagesApi },
      { openAICompletionsApi },
      { openAIResponsesApi },
      { googleGenerativeAIApi },
    ] = await Promise.all([
      import("@earendil-works/pi-ai"),
      import("@earendil-works/pi-ai/providers/all"),
      import("@earendil-works/pi-ai/api/anthropic-messages.lazy"),
      import("@earendil-works/pi-ai/api/openai-completions.lazy"),
      import("@earendil-works/pi-ai/api/openai-responses.lazy"),
      import("@earendil-works/pi-ai/api/google-generative-ai.lazy"),
    ]);

    const activeProviders = this.providersOverride ?? this.options.providers;
    const botAuthPath = this.resolveBotAuthPath();
    const piDir = this.resolvePiAgentDir(activeProviders);
    const claudeDir = this.resolveClaudeDir(activeProviders);

    const credStore = new BotCredentialStore(botAuthPath, piDir ? join(piDir, "auth.json") : null);
    const authProviderIds = await credStore.loadFromDisk();

    let piDefaultProvider = "";
    let piDefaultModel = "";
    if (piDir) {
      const piSettings = await readJsonObject(join(piDir, "settings.json"));
      if (piSettings) {
        if (typeof piSettings.defaultProvider === "string") piDefaultProvider = piSettings.defaultProvider.trim();
        if (typeof piSettings.defaultModel === "string") piDefaultModel = piSettings.defaultModel.trim();
      }
    }

    const registry: MutableModels = builtinModels({ credentials: credStore });
    const apiStreams: Record<string, ProviderStreams> = {
      "anthropic-messages": anthropicMessagesApi(),
      "openai-completions": openAICompletionsApi(),
      "openai-responses": openAIResponsesApi(),
      "google-generative-ai": googleGenerativeAIApi(),
    };

    const preferredOrder: string[] = [];
    const providerLabels = new Map<string, string>();
    for (const [id, label] of Object.entries(BUILTIN_PROVIDER_LABELS)) {
      providerLabels.set(id, label);
    }

    let orbisDefaultModelSpec: string | null = null;
    if (activeProviders) {
      orbisDefaultModelSpec = await this.bridgeOrbisProviders(
        activeProviders,
        registry,
        credStore,
        claudeDir,
        createProvider,
        apiStreams,
        preferredOrder,
        providerLabels,
      );
    } else if (piDir) {
      await this.bridgeStandalonePiModelsFile(
        join(piDir, "models.json"),
        registry,
        credStore,
        createProvider,
        apiStreams,
        preferredOrder,
        providerLabels,
      );
    }

    if (piDefaultProvider && !preferredOrder.includes(piDefaultProvider)) {
      const mappedOrbisPi = `orbis-pi-${piDefaultProvider.slice(0, 8)}`;
      if (preferredOrder.includes(mappedOrbisPi)) {
        // Already bridged via Orbis ProviderManager
      } else {
        preferredOrder.push(piDefaultProvider);
      }
    }
    for (const authId of authProviderIds) {
      if (!preferredOrder.includes(authId)) preferredOrder.push(authId);
    }

    this.cachedDefaultModelSpec =
      orbisDefaultModelSpec ??
      (piDefaultProvider && piDefaultModel
        ? `${piDefaultProvider}/${piDefaultModel}`
        : null);
    this.cachedPreferredProviders = preferredOrder;
    this.cachedProviderLabels = providerLabels;
    this.cachedModels = registry;
    return registry;
  }

  private async bridgeStandalonePiModelsFile(
    modelsFilePath: string,
    registry: MutableModels,
    credStore: BotCredentialStore,
    createProviderFn: typeof import("@earendil-works/pi-ai").createProvider,
    apiStreams: Record<string, ProviderStreams>,
    preferredOrder: string[],
    providerLabels: Map<string, string>,
  ): Promise<void> {
    const doc = await readJsonObject(modelsFilePath);
    if (!doc || !isRecord(doc.providers)) return;
    for (const [id, rawCfg] of Object.entries(doc.providers)) {
      if (!isRecord(rawCfg)) continue;
      const profile: ProviderProfile = {
        kind: "pi",
        id,
        name: typeof rawCfg.name === "string" && rawCfg.name.trim() ? rawCfg.name.trim() : id,
        config: rawCfg,
      };
      let fields: ProviderFields;
      try {
        fields = providerFields(profile, true);
      } catch {
        continue;
      }
      this.registerBridgedProfile(
        "pi",
        `orbis-pi-${id.slice(0, 8)}`,
        profile,
        fields,
        fields.model,
        registry,
        credStore,
        createProviderFn,
        apiStreams,
        preferredOrder,
        providerLabels,
      );
    }
  }

  private async bridgeOrbisProviders(
    providers: ProviderManager,
    registry: MutableModels,
    credStore: BotCredentialStore,
    claudeDir: string | null,
    createProviderFn: typeof import("@earendil-works/pi-ai").createProvider,
    apiStreams: Record<string, ProviderStreams>,
    preferredOrder: string[],
    providerLabels: Map<string, string>,
  ): Promise<string | null> {
    let globalDefaultModelSpec: string | null = null;
    const entries: Array<{
      kind: AgentKind;
      summary: Awaited<ReturnType<ProviderManager["list"]>>[number];
      multiInKind: boolean;
    }> = [];
    for (const kind of ORBIS_BRIDGED_KINDS) {
      const summaries = await providers.list(kind).catch(() => []);
      const enabled = summaries
        .filter((s) => s.enabled)
        .sort((a, b) => Number(b.globalDefault === true) - Number(a.globalDefault === true));
      for (const summary of enabled) {
        entries.push({ kind, summary, multiInKind: enabled.length > 1 });
      }
    }

    for (const { kind, summary, multiInKind } of entries) {
      const profile = await providers.get(kind, summary.id).catch(() => null);
      if (!profile) continue;

      // Official Codex ChatGPT Plus/Pro OAuth login (~/.codex/auth.json -> tokens.access_token)
      if (kind === "codex" && codexOfficial(profile.config)) {
        const authObj = isRecord(profile.config.auth) ? profile.config.auth : null;
        const tokens = authObj && isRecord(authObj.tokens) ? authObj.tokens : null;
        const access = typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
        const refresh = typeof tokens?.refresh_token === "string" ? tokens.refresh_token : "";
        const accountId = typeof tokens?.account_id === "string" ? tokens.account_id.trim() : "";
        if (access) {
          // OAuth uses the built-in provider rather than registerBridgedProfile.
          // Like the credential, its limits must come from the first enabled profile.
          if (preferredOrder.includes("openai-codex")) continue;
          const provider = registry.getProvider("openai-codex");
          const windowFor = codexContextWindows(profile.config);
          if (provider && windowFor) {
            const withWindow = (model: Model<Api>) => ({ ...model, contextWindow: windowFor(model.id) ?? model.contextWindow });
            registry.setProvider({
              ...provider,
              getModels: () => provider.getModels().map(withWindow),
              getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(model =>
                !model.type || model.type === "chat" ? withWindow(model) : model),
            });
          }
          credStore.seedBridgedIfAbsent("openai-codex", {
            type: "oauth",
            access,
            refresh,
            expires: Date.now() + 3600_000,
            ...(accountId ? { accountId } : {}),
          });
          providerLabels.set("openai-codex", `Codex · ${profile.name || "ChatGPT OAuth"}`);
          preferredOrder.push("openai-codex");
          continue;
        }
      }

      // Official Claude Code OAuth login (~/.claude/.credentials.json or CLAUDE_CODE_OAUTH_TOKEN)
      if (kind === "claude" && claudeOfficial(profile.config)) {
        let oauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? "";
        let refreshToken = process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN?.trim() ?? "";
        let expiresAt = Date.now() + 3600_000;
        if (!oauthToken && claudeDir) {
          const credJson = await readJsonObject(join(claudeDir, ".credentials.json"));
          const oauthObj = credJson && isRecord(credJson.claudeAiOauth) ? credJson.claudeAiOauth : null;
          if (typeof oauthObj?.accessToken === "string" && oauthObj.accessToken.trim()) {
            oauthToken = oauthObj.accessToken.trim();
            if (typeof oauthObj.refreshToken === "string") refreshToken = oauthObj.refreshToken;
            if (typeof oauthObj.expiresAt === "number" && Number.isFinite(oauthObj.expiresAt)) {
              expiresAt = oauthObj.expiresAt;
            }
          }
        }
        if (oauthToken) {
          credStore.seedBridgedIfAbsent("anthropic", {
            type: "oauth",
            access: oauthToken,
            refresh: refreshToken,
            expires: expiresAt,
          });
          providerLabels.set("anthropic", `Claude · ${profile.name || "官方订阅"}`);
          if (!preferredOrder.includes("anthropic")) preferredOrder.push("anthropic");
          continue;
        }
      }

      let fields: ProviderFields;
      try {
        fields = providerFields(profile, true);
      } catch {
        continue;
      }
      const activeModel =
        kind === "pi" || kind === "opencode" || kind === "openclaw" || kind === "kimiCode" || kind === "hermes"
          ? await providers.activeDefaultModel(kind, summary.id).catch(() => fields.model)
          : fields.model;

      const providerId = multiInKind
        ? `orbis-${kind}-${summary.id.slice(0, 8)}`
        : `orbis-${kind}`;

      const registered = this.registerBridgedProfile(
        kind,
        providerId,
        profile,
        fields,
        activeModel,
        registry,
        credStore,
        createProviderFn,
        apiStreams,
        preferredOrder,
        providerLabels,
      );
      if (registered && preferredOrder[0] === providerId && !globalDefaultModelSpec && activeModel.trim()) {
        globalDefaultModelSpec = `${providerId}/${activeModel.trim()}`;
      }
    }
    return globalDefaultModelSpec;
  }

  private registerBridgedProfile(
    kind: AgentKind,
    providerId: string,
    profile: ProviderProfile,
    fields: ProviderFields,
    activeModel: string,
    registry: MutableModels,
    credStore: BotCredentialStore,
    createProviderFn: typeof import("@earendil-works/pi-ai").createProvider,
    apiStreams: Record<string, ProviderStreams>,
    preferredOrder: string[],
    providerLabels: Map<string, string>,
  ): boolean {
    const credential = resolveCredentialValue(profile, fields, credStore);
    const hasHeaderAuth = Boolean(
      fields.headers &&
        Object.keys(fields.headers).some((k) => {
          const lower = k.toLowerCase();
          return lower === "authorization" || lower === "x-api-key";
        }),
    );
    if (!credential && !hasHeaderAuth) return false;

    const api = normalizeApiName(kind, fields.api);
    const streamImpl = apiStreams[api] ?? apiStreams["openai-completions"]!;
    const baseUrl = (fields.baseUrl.trim() || defaultBaseUrlFor(kind, api)).replace(/\/+$/, "");
    const rawEntries = collectModelEntries(profile, fields, activeModel);
    if (rawEntries.length === 0) return false;

    // ANTHROPIC_AUTH_TOKEN relays require `Authorization: Bearer <token>` rather than `x-api-key`.
    // In @earendil-works/pi-ai anthropic-messages, non-`sk-ant-oat` apiKeys are sent as `x-api-key`
    // unless auth is delivered via an explicit `Authorization` header with `apiKey` omitted.
    const useAnthropicBearerHeader =
      api === "anthropic-messages" &&
      kind === "claude" &&
      fields.claude?.apiKeyField === "ANTHROPIC_AUTH_TOKEN" &&
      Boolean(credential) &&
      !credential.includes("sk-ant-oat");

    const cleanHeaders: Record<string, string> | undefined = (() => {
      const merged: Record<string, string> = {
        ...(fields.headers && Object.keys(fields.headers).length > 0 ? fields.headers : {}),
      };
      if (useAnthropicBearerHeader && !Object.keys(merged).some((k) => k.toLowerCase() === "authorization")) {
        merged.Authorization = `Bearer ${credential}`;
      }
      return Object.keys(merged).length > 0 ? merged : undefined;
    })();

    const kindPrefix = AGENT_KIND_SHORT_LABELS[kind] ?? kind;
    const rawProfileName = (profile.name || providerId).trim();
    const humanProviderLabel =
      rawProfileName.toLowerCase() === kindPrefix.toLowerCase()
        ? kindPrefix
        : `${kindPrefix} · ${rawProfileName}`;
    providerLabels.set(providerId, humanProviderLabel);

    const nativeProvider = kind === "codex" ? "openai" : fields.providerKey;
    const overrides = kind === "pi" && isRecord(profile.config.modelOverrides) ? profile.config.modelOverrides : {};
    const windowFor = kind === "codex" ? codexContextWindows(profile.config) : undefined;
    const modelList: Model<Api>[] = rawEntries.map((entry) => {
      const builtin = nativeProvider ? registry.getModel(nativeProvider, entry.id) : undefined;
      const settings = overrides[entry.id];
      const override = bridgedThinking(kind, settings);
      const limits = isRecord(settings) ? settings : {};
      const baseMap = entry.thinkingLevelMap ?? builtin?.thinkingLevelMap;
      const thinkingLevelMap = override.thinkingLevelMap ? { ...baseMap, ...override.thinkingLevelMap } : baseMap;
      return {
        id: entry.id,
        name: entry.name !== entry.id ? entry.name : `${humanProviderLabel} / ${entry.id}`,
        api,
        provider: providerId,
        baseUrl,
        // Pi custom definitions without a reasoning flag are non-reasoning by default.
        reasoning: override.reasoning ?? entry.reasoning ?? builtin?.reasoning ?? false,
        ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        input: entry.input,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // As in Pi's provider composer, explicit per-model overrides win. Don't
        // mask the actual window of an ID-only model with the custom-model defaults.
        contextWindow: tokenLimit(limits.contextWindow) ?? entry.contextWindow ?? windowFor?.(entry.id) ?? builtin?.contextWindow ?? 256_000,
        maxTokens: tokenLimit(limits.maxTokens) ?? entry.maxTokens ?? builtin?.maxTokens ?? 16_384,
        ...(cleanHeaders ? { headers: cleanHeaders } : {}),
        ...(entry.compat ? { compat: entry.compat as never } : {}),
      };
    });

    const resolvedAuthPayload = Object.fromEntries([
      ...(!useAnthropicBearerHeader && credential ? [[AUTH_SLOT, credential]] : []),
      ["baseUrl", baseUrl],
      ...(cleanHeaders ? [["headers", cleanHeaders]] : []),
    ]);

    const authSpec = {
      [AUTH_SLOT]: {
        name: humanProviderLabel,
        check: async () => ({ type: "api_key" as const, source: `orbis:${kind}` }),
        resolve: async () => ({
          auth: resolvedAuthPayload,
          source: `orbis:${kind}`,
        }),
      },
    } as unknown as ProviderAuth;

    const provider = createProviderFn({
      id: providerId,
      name: humanProviderLabel,
      baseUrl,
      ...(cleanHeaders ? { headers: cleanHeaders } : {}),
      auth: authSpec,
      models: modelList,
      api: streamImpl,
    });

    registry.setProvider(provider);
    if (!preferredOrder.includes(providerId)) {
      preferredOrder.push(providerId);
    }
    return true;
  }

  async resolve(preferredModelId?: string | null): Promise<BotModelResolution> {
    let models: Models;
    try {
      models = await this.ensureModels();
    } catch (error) {
      return {
        ready: false,
        models: null,
        model: null,
        modelLabel: null,
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const available = await this.listAvailableModels(models);
    if (available.length === 0) {
      return {
        ready: false,
        models,
        model: null,
        modelLabel: null,
        reason: "no_configured_model_credentials",
      };
    }

    const requested = preferredModelId ?? this.options.preferredModelId ?? this.cachedDefaultModelSpec ?? null;
    if (requested) {
      const matched = matchPreferredModel(available, requested);
      if (matched) {
        return {
          ready: true,
          models,
          model: matched,
          modelLabel: formatModelLabel(matched),
          provider: matched.provider,
          modelId: matched.id,
        };
      }
    }

    const preferredProviders = [
      ...(this.options.preferredProviders ?? []),
      ...this.cachedPreferredProviders,
      "anthropic",
      "openai-codex",
      "openai",
      "deepseek",
      "openrouter",
    ];
    for (const provider of preferredProviders) {
      const candidate = available.find((m) => m.provider === provider);
      if (candidate) {
        return {
          ready: true,
          models,
          model: candidate,
          modelLabel: formatModelLabel(candidate),
          provider: candidate.provider,
          modelId: candidate.id,
        };
      }
    }

    const first = available[0]!;
    return {
      ready: true,
      models,
      model: first,
      modelLabel: formatModelLabel(first),
      provider: first.provider,
      modelId: first.id,
    };
  }

  async listCandidates(): Promise<BotModelCandidate[]> {
    try {
      const models = await this.ensureModels();
      const available = await this.listAvailableModels(models);
      const preferredIdx = (provider: string): number => {
        const idx = this.cachedPreferredProviders.indexOf(provider);
        return idx >= 0 ? idx : 999;
      };
      const sorted = [...available].sort((a, b) => preferredIdx(a.provider) - preferredIdx(b.provider));
      return sorted.map((m) => ({
        provider: m.provider,
        providerLabel: this.providerLabelFor(m.provider),
        id: m.id,
        label: formatModelLabel(m),
        model: m,
      }));
    } catch {
      return [];
    }
  }

  private async listAvailableModels(models: Models): Promise<readonly Model<Api>[]> {
    const maybeAvailable = (models as unknown as { getAvailable?: () => Promise<readonly Model<Api>[]> }).getAvailable;
    if (typeof maybeAvailable === "function") {
      try {
        const list = await maybeAvailable.call(models);
        if (Array.isArray(list)) return list;
      } catch {
        // Fall through to synchronous catalog check only when custom mock Models throws.
      }
    }
    const all = models.getModels();
    return Array.isArray(all) ? all : [];
  }
}
