import { createHash, randomUUID } from "node:crypto";
import {
  InteractionResponseSchema,
  WIRE_LIVE_LIMIT_BYTES,
  createToolSummary,
  type AgentKey,
  type ChatMessage,
  type InteractionRequest,
  type InteractionResponse,
  type QuestionnaireQuestion,
  type RemoteSessionEntry,
  type RuntimeContextUsage,
  type RuntimeModelInfo,
  type SessionConfigurationCatalog,
  type ToolContentLocator,
  type ToolSummary,
} from "@orbis/protocol";
import { decodeAgyWorkspaceUri } from "./agy-desktop-catalog.js";
import { extractAgyUserRequestText, splitUtf8Segments } from "./agy-desktop-transcript.js";
import { agyElicitation } from "./agy-elicitation.js";
import type { AgyApprovalMode } from "./agy-permissions.js";

export const AGY_HUB_EXTENSION_ID = "orbis.agy.hub" as const;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const SEGMENT_MAX_BYTES = Math.floor(WIRE_LIVE_LIMIT_BYTES / 2);

const THINKING_SUFFIX_ORDER = ["low", "medium", "high", "xhigh"] as const;
const THINKING_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Max (XHigh)",
};

const INTERNAL_SKIP_STEP_TYPES = new Set([
  "CORTEX_STEP_TYPE_UNSPECIFIED",
  "CORTEX_STEP_TYPE_DUMMY",
  "CORTEX_STEP_TYPE_FINISH",
  "CORTEX_STEP_TYPE_CHECKPOINT",
  "CORTEX_STEP_TYPE_TASK_BOUNDARY",
  "CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE",
  "CORTEX_STEP_TYPE_BRAIN_UPDATE",
  "CORTEX_STEP_TYPE_KI_INSERTION",
  "CORTEX_STEP_TYPE_MEMORY",
  "CORTEX_STEP_TYPE_RETRIEVE_MEMORY",
  "CORTEX_STEP_TYPE_CONFIG",
  "CORTEX_STEP_TYPE_SUGGESTED_RESPONSES",
  "CORTEX_STEP_TYPE_CONVERSATION_HISTORY",
  "CORTEX_STEP_TYPE_KNOWLEDGE_ARTIFACTS",
  "CORTEX_STEP_TYPE_DIRECTORY_RULES",
  "CORTEX_STEP_TYPE_PLAN_INPUT",
  "CORTEX_STEP_TYPE_CODE_ACKNOWLEDGEMENT",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseTimestampMs(value: unknown, fallbackMs = 0): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (isRecord(value) && (value.seconds !== undefined || value.nanos !== undefined)) {
    const sec = Number(value.seconds ?? 0);
    const nanos = Number(value.nanos ?? 0);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.floor(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1_000_000 : 0));
    }
  }
  return fallbackMs;
}

function clipToolIdentity(raw: unknown, fallback = "tool"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  let bytes = 0;
  let chars = 0;
  let end = 0;
  for (const ch of trimmed) {
    const b = Buffer.byteLength(ch, "utf8");
    if (chars + ch.length > 160 || bytes + b > 240) break;
    chars += ch.length;
    bytes += b;
    end += ch.length;
  }
  return trimmed.slice(0, end).trim() || fallback;
}

function decodeUriOrKeep(raw: unknown): string {
  const s = asString(raw).trim();
  if (!s) return "";
  if (s.startsWith("file://")) return decodeAgyWorkspaceUri(s) ?? s;
  return s;
}

export interface AgyHubModelVariant {
  readonly modelId: string;
  readonly label: string;
  readonly familyId: string;
  readonly thinkingSuffix?: string | undefined;
  readonly planModel?: string | undefined;
  readonly alias?: string | undefined;
  readonly supportsImages: boolean;
  readonly remainingFraction?: number | undefined;
  readonly disabled: boolean;
}

export interface AgyHubModelFamily {
  readonly familyId: string;
  readonly label: string;
  readonly thinking: { value: string; label: string; description?: string }[];
  readonly defaultThinking?: string | undefined;
  readonly variantsByThinking: Map<string, AgyHubModelVariant>;
  readonly defaultVariant: AgyHubModelVariant;
}

export interface AgyHubModelCatalog {
  readonly families: AgyHubModelFamily[];
  readonly familyById: Map<string, AgyHubModelFamily>;
  readonly variantByModelId: Map<string, AgyHubModelVariant>;
  readonly variantByPlanModel: Map<string, AgyHubModelVariant>;
  readonly defaultFamily?: AgyHubModelFamily | undefined;
  readonly fetchedAt: number;
}

function stripThinkingFromLabel(label: string): string {
  return label
    .replace(/\s*\((?:Low|Medium|High|XHigh|Max|Extra\s+High)\)\s*$/iu, "")
    .replace(/\s*[-–·]\s*(?:Low|Medium|High|XHigh|Max)\s*$/iu, "")
    .trim() || label;
}

function formatQuotaHint(remainingFraction: number | undefined): string | undefined {
  if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) return undefined;
  const pct = Math.max(0, Math.min(100, Math.round(remainingFraction * 100)));
  return `剩余配额 ${pct}%`;
}

export function parseAgyHubModelCatalog(
  cascadeModelConfigData: unknown,
  fetchedAt = Date.now(),
): AgyHubModelCatalog {
  const data = isRecord(cascadeModelConfigData) ? cascadeModelConfigData : {};
  const rawConfigs = Array.isArray(data.clientModelConfigs) ? data.clientModelConfigs : [];
  const groupedRaw = isRecord(data.groupedModels) ? data.groupedModels : {};

  let defaultOverridePlanModel: string | undefined;
  if (isRecord(data.defaultOverrideModelConfig) && isRecord(data.defaultOverrideModelConfig.modelOrAlias)) {
    const m = data.defaultOverrideModelConfig.modelOrAlias.model;
    if (typeof m === "string" && m.trim()) defaultOverridePlanModel = m.trim();
  }

  interface RawParsed {
    modelId: string;
    label: string;
    planModel?: string | undefined;
    alias?: string | undefined;
    supportsImages: boolean;
    remainingFraction?: number | undefined;
    disabled: boolean;
    isRecommended: boolean;
  }

  const parsedList: RawParsed[] = [];
  for (const item of rawConfigs) {
    if (!isRecord(item)) continue;
    const modelId = asString(item.modelId).trim();
    if (!modelId) continue;
    const disabled = item.disabled === true;
    const label = asString(item.label).trim() || modelId;
    const moa = isRecord(item.modelOrAlias) ? item.modelOrAlias : {};
    const planModel = typeof moa.model === "string" && moa.model.trim() ? moa.model.trim() : undefined;
    const alias = typeof moa.alias === "string" && moa.alias.trim() ? moa.alias.trim() : undefined;
    const quota = isRecord(item.quotaInfo) ? item.quotaInfo : {};
    const remainingFraction = typeof quota.remainingFraction === "number" && Number.isFinite(quota.remainingFraction)
      ? quota.remainingFraction
      : undefined;
    parsedList.push({
      modelId,
      label,
      ...(planModel ? { planModel } : {}),
      ...(alias ? { alias } : {}),
      supportsImages: item.supportsImages !== false,
      ...(remainingFraction !== undefined ? { remainingFraction } : {}),
      disabled,
      isRecommended: item.isRecommended === true,
    });
  }

  const suffixCandidates = new Map<string, { suffix: string; raw: RawParsed }[]>();
  for (const raw of parsedList) {
    if (raw.disabled) continue;
    const match = /^(.+)-(low|medium|high|xhigh)$/iu.exec(raw.modelId);
    if (!match) continue;
    const base = match[1]!;
    const suffix = match[2]!.toLowerCase();
    let bucket = suffixCandidates.get(base);
    if (!bucket) {
      bucket = [];
      suffixCandidates.set(base, bucket);
    }
    bucket.push({ suffix, raw });
  }

  const groupedBases = new Set<string>();
  for (const [base, items] of suffixCandidates) {
    if (items.length >= 2 || isRecord(groupedRaw[base])) groupedBases.add(base);
  }

  const families: AgyHubModelFamily[] = [];
  const familyById = new Map<string, AgyHubModelFamily>();
  const variantByModelId = new Map<string, AgyHubModelVariant>();
  const variantByPlanModel = new Map<string, AgyHubModelVariant>();
  const emittedBases = new Set<string>();

  for (const raw of parsedList) {
    if (raw.disabled) continue;
    const match = /^(.+)-(low|medium|high|xhigh)$/iu.exec(raw.modelId);
    const base = match?.[1];
    if (base && groupedBases.has(base)) {
      if (emittedBases.has(base)) continue;
      emittedBases.add(base);

      const groupMeta = isRecord(groupedRaw[base]) ? groupedRaw[base] : {};
      const groupDisplayName = asString(groupMeta.displayName).trim() || stripThinkingFromLabel(raw.label);
      const declaredLevels = Array.isArray(groupMeta.supportedThinkingLevels) ? groupMeta.supportedThinkingLevels : [];
      const declaredLabelMap = new Map<string, string>();
      for (const lvl of declaredLevels) {
        if (!isRecord(lvl)) continue;
        const sfx = asString(lvl.thinkingSuffix).trim().toLowerCase();
        const disp = asString(lvl.thinkingDisplayName).trim();
        if (sfx && disp) declaredLabelMap.set(sfx, disp);
      }

      const bucket = suffixCandidates.get(base) ?? [];
      bucket.sort((a, b) => {
        const ia = THINKING_SUFFIX_ORDER.indexOf(a.suffix as (typeof THINKING_SUFFIX_ORDER)[number]);
        const ib = THINKING_SUFFIX_ORDER.indexOf(b.suffix as (typeof THINKING_SUFFIX_ORDER)[number]);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });

      const variantsByThinking = new Map<string, AgyHubModelVariant>();
      const thinkingOptions: { value: string; label: string; description?: string }[] = [];

      for (const item of bucket) {
        if (variantsByThinking.has(item.suffix)) continue;
        const variant: AgyHubModelVariant = {
          modelId: item.raw.modelId,
          label: item.raw.label,
          familyId: base,
          thinkingSuffix: item.suffix,
          ...(item.raw.planModel ? { planModel: item.raw.planModel } : {}),
          ...(item.raw.alias ? { alias: item.raw.alias } : {}),
          supportsImages: item.raw.supportsImages,
          ...(item.raw.remainingFraction !== undefined ? { remainingFraction: item.raw.remainingFraction } : {}),
          disabled: false,
        };
        variantsByThinking.set(item.suffix, variant);
        variantByModelId.set(variant.modelId, variant);
        if (variant.planModel && !variantByPlanModel.has(variant.planModel)) {
          variantByPlanModel.set(variant.planModel, variant);
        }
        const quotaDesc = formatQuotaHint(item.raw.remainingFraction);
        thinkingOptions.push({
          value: item.suffix,
          label: declaredLabelMap.get(item.suffix) ?? THINKING_LABELS[item.suffix] ?? item.suffix,
          ...(quotaDesc ? { description: quotaDesc } : {}),
        });
      }

      const declaredDefault = asString(groupMeta.defaultThinkingSuffix).trim().toLowerCase();
      const defaultThinking =
        (declaredDefault && variantsByThinking.has(declaredDefault) ? declaredDefault : undefined) ??
        (variantsByThinking.has("high") ? "high" : undefined) ??
        (variantsByThinking.has("medium") ? "medium" : undefined) ??
        thinkingOptions[0]?.value;
      const defaultVariant = (defaultThinking ? variantsByThinking.get(defaultThinking) : undefined)
        ?? [...variantsByThinking.values()][0]!;

      const family: AgyHubModelFamily = {
        familyId: base,
        label: groupDisplayName,
        thinking: thinkingOptions,
        ...(defaultThinking ? { defaultThinking } : {}),
        variantsByThinking,
        defaultVariant,
      };
      families.push(family);
      familyById.set(base, family);
      continue;
    }

    if (variantByModelId.has(raw.modelId)) continue;
    const variant: AgyHubModelVariant = {
      modelId: raw.modelId,
      label: raw.label,
      familyId: raw.modelId,
      ...(raw.planModel ? { planModel: raw.planModel } : {}),
      ...(raw.alias ? { alias: raw.alias } : {}),
      supportsImages: raw.supportsImages,
      ...(raw.remainingFraction !== undefined ? { remainingFraction: raw.remainingFraction } : {}),
      disabled: false,
    };
    const variantsByThinking = new Map<string, AgyHubModelVariant>();
    const family: AgyHubModelFamily = {
      familyId: raw.modelId,
      label: raw.label,
      thinking: [],
      variantsByThinking,
      defaultVariant: variant,
    };
    families.push(family);
    familyById.set(raw.modelId, family);
    variantByModelId.set(raw.modelId, variant);
    if (variant.planModel && !variantByPlanModel.has(variant.planModel)) {
      variantByPlanModel.set(variant.planModel, variant);
    }
  }

  const hasQuota = (v: AgyHubModelVariant | undefined): boolean =>
    Boolean(v && (v.remainingFraction === undefined || v.remainingFraction > 0.01));

  const overrideVariant = defaultOverridePlanModel ? variantByPlanModel.get(defaultOverridePlanModel) : undefined;
  const overrideFamily = overrideVariant ? familyById.get(overrideVariant.familyId) : undefined;
  const defaultFamily =
    (overrideFamily && hasQuota(overrideVariant) ? overrideFamily : undefined) ??
    families.find(f => hasQuota(f.defaultVariant) && /gemini-4-neon|sonnet/iu.test(f.familyId)) ??
    families.find(f => hasQuota(f.defaultVariant)) ??
    overrideFamily ??
    families[0];

  return {
    families,
    familyById,
    variantByModelId,
    variantByPlanModel,
    ...(defaultFamily ? { defaultFamily } : {}),
    fetchedAt,
  };
}

export function resolveAgyHubModelSelection(
  catalog: AgyHubModelCatalog,
  requestedModel?: string,
  requestedThinking?: string,
): { family: AgyHubModelFamily; variant: AgyHubModelVariant; thinking?: string | undefined } | undefined {
  if (catalog.families.length === 0) return undefined;

  let family: AgyHubModelFamily | undefined;
  let impliedThinking: string | undefined;

  if (requestedModel) {
    const trimmed = requestedModel.trim();
    family = catalog.familyById.get(trimmed);
    if (!family) {
      const exactVariant = catalog.variantByModelId.get(trimmed) ?? catalog.variantByPlanModel.get(trimmed);
      if (exactVariant) {
        family = catalog.familyById.get(exactVariant.familyId);
        impliedThinking = exactVariant.thinkingSuffix;
      }
    }
    if (!family) {
      const lower = trimmed.toLowerCase();
      family = catalog.families.find(
        f => f.familyId.toLowerCase() === lower || f.label.toLowerCase() === lower,
      );
    }
    if (!family) return undefined;
  } else {
    family = catalog.defaultFamily ?? catalog.families[0]!;
  }

  if (family.thinking.length === 0) {
    if (requestedThinking !== undefined && requestedThinking.trim() !== "") {
      return undefined;
    }
    return { family, variant: family.defaultVariant };
  }

  const desiredRaw = requestedThinking?.trim().toLowerCase() || impliedThinking || family.defaultThinking;
  let resolvedThinking: string | undefined;
  if (desiredRaw === "highest" || desiredRaw === "max") {
    resolvedThinking = family.variantsByThinking.has("xhigh")
      ? "xhigh"
      : family.variantsByThinking.has("high")
        ? "high"
        : family.thinking.at(-1)?.value;
  } else if (desiredRaw && family.variantsByThinking.has(desiredRaw)) {
    resolvedThinking = desiredRaw;
  } else if (requestedThinking !== undefined && requestedThinking.trim() !== "") {
    return undefined;
  } else {
    resolvedThinking = family.defaultThinking ?? family.thinking[0]?.value;
  }

  const variant = (resolvedThinking ? family.variantsByThinking.get(resolvedThinking) : undefined) ?? family.defaultVariant;
  return {
    family,
    variant,
    ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
  };
}

export function buildAgyHubConfigurationCatalog(
  catalog: AgyHubModelCatalog,
  permissionSettings: SessionConfigurationCatalog["permissions"],
): SessionConfigurationCatalog {
  const defaultFamily = catalog.defaultFamily;
  return {
    binding: "agy-hub-v1",
    defaults: {
      ...(defaultFamily ? { model: defaultFamily.familyId } : {}),
      ...(defaultFamily?.defaultThinking ? { thinking: defaultFamily.defaultThinking } : {}),
      permissions: { "agy-tool-approval": "ask" },
    },
    models: catalog.families.map(f => ({
      value: f.familyId,
      label: f.label,
      thinking: f.thinking,
      ...(f.defaultThinking ? { defaultThinking: f.defaultThinking } : {}),
    })),
    permissions: permissionSettings,
  };
}

export interface AgyHubToolRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly stepIndex: number;
  readonly order: number;
  readonly phase: ToolSummary["phase"];
  readonly isError?: boolean | undefined;
  readonly argumentsJson?: string | undefined;
  readonly outputText?: string | undefined;
  readonly errorText?: string | undefined;
  readonly fullOutputUri?: string | undefined;
  readonly preferDiskOutput?: boolean | undefined;
  readonly summary: ToolSummary;
}

export function agyHubToolPartContent(
  record: AgyHubToolRecord,
  locator: ToolContentLocator,
): { format: "json" | "text"; body: string } | undefined {
  if (locator.part === "arguments" && record.argumentsJson !== undefined) {
    return { format: "json", body: record.argumentsJson };
  }
  if ((locator.part === "output" || locator.part === "result") && record.outputText !== undefined) {
    return { format: "text", body: record.outputText };
  }
  return undefined;
}

export interface AgyHubQueuedUserStep {
  readonly stepIndex: number;
  readonly text: string;
  readonly clientMessageId?: string | undefined;
}

export interface AgyHubLiveMessage {
  readonly stepIndex: number;
  readonly kind: "thinking" | "text" | "tool" | "user";
  readonly message: ChatMessage;
}

export interface AgyHubObservedVariant {
  readonly familyId: string;
  readonly thinking?: string | undefined;
  readonly stepIndex: number;
}

export interface AgyHubProjectedState {
  readonly entries: RemoteSessionEntry[];
  readonly tools: Map<string, AgyHubToolRecord>;
  readonly liveMessages: AgyHubLiveMessage[];
  readonly queuedUserSteps: AgyHubQueuedUserStep[];
  readonly observedModel?: RuntimeModelInfo | undefined;
  readonly observedVariant?: AgyHubObservedVariant | undefined;
  readonly contextUsage?: RuntimeContextUsage | undefined;
  readonly derivedTitle?: string | undefined;
}

function extractGenericArg(args: unknown, ...keys: string[]): string {
  if (isRecord(args)) {
    for (const key of keys) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      if (typeof val === "number" || typeof val === "boolean") return String(val);
    }
  }
  if (Array.isArray(args)) {
    for (const item of args) {
      if (!isRecord(item)) continue;
      const k = asString(item.key ?? item.name);
      if (keys.includes(k)) {
        const v = item.value ?? item.stringValue;
        if (typeof v === "string" && v.trim()) return v.trim();
      }
    }
  }
  return "";
}

function formatDiffStatsSummary(raw: unknown): string {
  if (!isRecord(raw)) return "";
  const hasAdd = typeof raw.additions === "number" && Number.isFinite(raw.additions);
  const hasDel = typeof raw.deletions === "number" && Number.isFinite(raw.deletions);
  if (!hasAdd && !hasDel) return "";
  const add = hasAdd ? Math.max(0, Math.trunc(raw.additions as number)) : 0;
  const del = hasDel ? Math.max(0, Math.trunc(raw.deletions as number)) : 0;
  return `+${add} / -${del}`;
}

function parseStepToolFacts(
  step: Record<string, unknown>,
  stepIndex: number,
): {
  toolName: string;
  inputSummary?: string | undefined;
  argumentsJson?: string | undefined;
  outputText?: string | undefined;
  resultPreview?: string | undefined;
  errorText?: string | undefined;
  fullOutputUri?: string | undefined;
  preferDiskOutput?: boolean | undefined;
  exitCode?: number | undefined;
  userRejected?: boolean | undefined;
} | undefined {
  const stepType = asString(step.type);
  const metadata = isRecord(step.metadata) ? step.metadata : {};
  const toolCall = isRecord(metadata.toolCall) ? metadata.toolCall : {};
  const metaToolName = asString(toolCall.name).trim();
  const metaArgsJson = asString(toolCall.argumentsJson).trim();
  const metaSummary = asString(metadata.toolSummary).trim() || asString(metadata.toolAction).trim();
  const stepError = isRecord(step.error) ? step.error : undefined;
  const topErrorText = stepError
    ? asString(stepError.userErrorMessage) || asString(stepError.shortError) || asString(stepError.fullError)
    : "";

  let parsedMetaArgs: Record<string, unknown> | undefined;
  if (metaArgsJson.startsWith("{")) {
    try {
      const p = JSON.parse(metaArgsJson) as unknown;
      if (isRecord(p)) parsedMetaArgs = p;
    } catch {
      // Keep raw JSON string as-is.
    }
  }

  const prettyArgs = (fallbackObj?: Record<string, unknown>): string | undefined => {
    if (parsedMetaArgs) return JSON.stringify(parsedMetaArgs, null, 2);
    if (metaArgsJson) return metaArgsJson;
    if (fallbackObj && Object.keys(fallbackObj).length > 0) return JSON.stringify(fallbackObj, null, 2);
    return undefined;
  };

  if (isRecord(step.runCommand) || stepType === "CORTEX_STEP_TYPE_RUN_COMMAND") {
    const rc = isRecord(step.runCommand) ? step.runCommand : {};
    const cmd = asString(rc.commandLine) || asString(rc.proposedCommandLine) || asString(rc.command) || extractGenericArg(parsedMetaArgs, "CommandLine", "commandLine", "command");
    const cwd = asString(rc.cwd) || extractGenericArg(parsedMetaArgs, "Cwd", "cwd");
    const combinedSnap = isRecord(rc.combinedOutputSnapshot) ? asString(rc.combinedOutputSnapshot.full) : "";
    const combined = isRecord(rc.combinedOutput) ? asString(rc.combinedOutput.full) : asString(rc.combinedOutput);
    const stdout = asString(rc.stdoutOutput) || asString(rc.stdout);
    const stderr = asString(rc.stderrOutput) || asString(rc.stderr);
    const out = combinedSnap || combined || [stdout, stderr].filter(Boolean).join("\n");
    const exitCode = typeof rc.exitCode === "number" && Number.isInteger(rc.exitCode) ? rc.exitCode : undefined;
    const userRejected = rc.userRejected === true;
    return {
      toolName: "run_command",
      ...(cmd ? { inputSummary: cmd.slice(0, 512) } : metaSummary ? { inputSummary: metaSummary.slice(0, 512) } : {}),
      argumentsJson: prettyArgs({ ...(cmd ? { commandLine: cmd } : {}), ...(cwd ? { cwd } : {}) }),
      ...(out ? { outputText: out } : {}),
      ...(topErrorText ? { errorText: topErrorText } : userRejected ? { errorText: "用户已拒绝命令执行" } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(userRejected ? { userRejected } : {}),
    };
  }

  if (isRecord(step.shellExec) || stepType === "CORTEX_STEP_TYPE_SHELL_EXEC") {
    const sh = isRecord(step.shellExec) ? step.shellExec : {};
    const cmd = asString(sh.command);
    const out = asString(sh.output);
    const err = asString(sh.errorMessage) || topErrorText;
    const exitCode = typeof sh.exitCode === "number" && Number.isInteger(sh.exitCode) ? sh.exitCode : undefined;
    return {
      toolName: "shell_exec",
      ...(cmd ? { inputSummary: cmd.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(cmd ? { command: cmd } : undefined),
      ...(out ? { outputText: out } : err ? { outputText: err } : {}),
      ...(err ? { errorText: err } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (isRecord(step.commandStatus) || stepType === "CORTEX_STEP_TYPE_COMMAND_STATUS") {
    const cs = isRecord(step.commandStatus) ? step.commandStatus : {};
    const cmdId = asString(cs.commandId);
    const out = asString(cs.combined) || asString(cs.delta) || [asString(cs.stdout), asString(cs.stderr)].filter(Boolean).join("\n");
    const err = asString(cs.error) || topErrorText;
    const exitCode = typeof cs.exitCode === "number" && Number.isInteger(cs.exitCode) ? cs.exitCode : undefined;
    return {
      toolName: "command_status",
      ...(cmdId ? { inputSummary: cmdId.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(cmdId ? { commandId: cmdId } : undefined),
      ...(out ? { outputText: out } : err ? { outputText: err } : {}),
      ...(err ? { errorText: err } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }

  if (isRecord(step.viewFile) || stepType === "CORTEX_STEP_TYPE_VIEW_FILE") {
    const vf = isRecord(step.viewFile) ? step.viewFile : {};
    const path = decodeUriOrKeep(vf.absolutePathUri) || extractGenericArg(parsedMetaArgs, "AbsolutePath", "path");
    const out = asString(vf.content) || asString(vf.rawContent);
    return {
      toolName: metaToolName || "view_file",
      ...(path ? { inputSummary: path.slice(0, 512) } : {}),
      argumentsJson: prettyArgs({
        ...(path ? { path } : {}),
        ...(typeof vf.startLine === "number" && vf.startLine > 0 ? { startLine: vf.startLine } : {}),
        ...(typeof vf.endLine === "number" && vf.endLine > 0 ? { endLine: vf.endLine } : {}),
      }),
      ...(out ? { outputText: out } : { preferDiskOutput: true }),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (
    isRecord(step.codeAction) ||
    isRecord(step.fileChange) ||
    isRecord(step.writeToFile) ||
    stepType === "CORTEX_STEP_TYPE_CODE_ACTION" ||
    stepType === "CORTEX_STEP_TYPE_FILE_CHANGE" ||
    stepType === "CORTEX_STEP_TYPE_WRITE_TO_FILE"
  ) {
    const ca = isRecord(step.codeAction) ? step.codeAction : {};
    const fc = isRecord(step.fileChange) ? step.fileChange : {};
    const wf = isRecord(step.writeToFile) ? step.writeToFile : {};
    const actionSpec = isRecord(ca.actionSpec) ? ca.actionSpec : {};
    const specCmd = isRecord(actionSpec.command) ? actionSpec.command : undefined;
    let specUri = "";
    for (const key of ["createFile", "editFile", "deleteFile"]) {
      const node = isRecord(actionSpec[key]) ? actionSpec[key] : undefined;
      const p = node && isRecord(node.path) ? asString(node.path.absoluteUri) : "";
      if (p) {
        specUri = p;
        break;
      }
    }
    if (!specUri && specCmd && isRecord(specCmd.file)) {
      specUri = asString(specCmd.file.absoluteUri);
    }
    if (!specUri && isRecord(ca.actionResult)) {
      for (const key of ["create", "edit", "delete"]) {
        const node = ca.actionResult[key];
        if (!isRecord(node)) continue;
        const p = asString(node.absoluteUri) || (isRecord(node.file) ? asString(node.file.absoluteUri) : "");
        if (p) {
          specUri = p;
          break;
        }
      }
    }
    const path =
      decodeUriOrKeep(fc.absolutePathUri || specUri || wf.targetFileUri) ||
      extractGenericArg(parsedMetaArgs, "TargetFile", "targetFile", "path", "AbsolutePath");
    const desc = asString(ca.description) || asString(ca.codeInstruction) || asString(fc.instruction);
    const diff = asString(fc.diff);
    const diffSummary = formatDiffStatsSummary(ca.diffStats);
    const isCreate =
      stepType === "CORTEX_STEP_TYPE_WRITE_TO_FILE" ||
      specCmd?.isCreate === true ||
      isRecord(actionSpec.createFile);
    return {
      toolName: metaToolName || (isCreate ? "write_to_file" : "replace_file_content"),
      ...((path || desc) ? { inputSummary: (path || desc).slice(0, 512) } : {}),
      argumentsJson: prettyArgs({ ...(path ? { path } : {}), ...(desc ? { description: desc } : {}) }),
      ...(diff ? { outputText: diff } : desc ? { outputText: desc } : { preferDiskOutput: true }),
      ...(diffSummary ? { resultPreview: diffSummary } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.grepSearch) || stepType === "CORTEX_STEP_TYPE_GREP_SEARCH") {
    const gs = isRecord(step.grepSearch) ? step.grepSearch : {};
    const query = asString(gs.query) || extractGenericArg(parsedMetaArgs, "Query", "query");
    const searchPath = decodeUriOrKeep(gs.searchPathUri) || extractGenericArg(parsedMetaArgs, "SearchPath", "path");
    const out = asString(gs.rawOutput) || (Array.isArray(gs.results) ? JSON.stringify(gs.results, null, 2) : "");
    const err = asString(gs.grepError) || topErrorText;
    return {
      toolName: "grep_search",
      ...(query ? { inputSummary: query.slice(0, 512) } : {}),
      argumentsJson: prettyArgs({ ...(query ? { query } : {}), ...(searchPath ? { searchPath } : {}) }),
      ...(out ? { outputText: out } : {}),
      ...(err ? { errorText: err } : {}),
    };
  }

  if (isRecord(step.codeSearch) || stepType === "CORTEX_STEP_TYPE_CODE_SEARCH") {
    const cs = isRecord(step.codeSearch) ? step.codeSearch : {};
    const query = asString(cs.query) || extractGenericArg(parsedMetaArgs, "Query", "query");
    const out = asString(cs.rawOutput) || (Array.isArray(cs.results) ? JSON.stringify(cs.results, null, 2) : "");
    return {
      toolName: "search_files",
      ...(query ? { inputSummary: query.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(query ? { query } : undefined),
      ...(out ? { outputText: out } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.find) || stepType === "CORTEX_STEP_TYPE_FIND") {
    const fd = isRecord(step.find) ? step.find : {};
    const pattern = asString(fd.pattern) || extractGenericArg(parsedMetaArgs, "Pattern", "pattern");
    const dir = decodeUriOrKeep(fd.searchDirectory) || extractGenericArg(parsedMetaArgs, "SearchDirectory");
    const out = asString(fd.rawOutput);
    const err = asString(fd.findError) || topErrorText;
    return {
      toolName: "find_by_name",
      ...(pattern ? { inputSummary: pattern.slice(0, 512) } : {}),
      argumentsJson: prettyArgs({ ...(pattern ? { pattern } : {}), ...(dir ? { searchDirectory: dir } : {}) }),
      ...(out ? { outputText: out } : {}),
      ...(err ? { errorText: err } : {}),
    };
  }

  if (isRecord(step.listDirectory) || stepType === "CORTEX_STEP_TYPE_LIST_DIRECTORY") {
    const ld = isRecord(step.listDirectory) ? step.listDirectory : {};
    const dir = decodeUriOrKeep(ld.directoryPathUri) || extractGenericArg(parsedMetaArgs, "DirectoryPath", "SearchDirectory");
    const out = Array.isArray(ld.results) && ld.results.length > 0 ? JSON.stringify(ld.results, null, 2) : "";
    return {
      toolName: "list_dir",
      ...(dir ? { inputSummary: dir.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(dir ? { directoryPath: dir } : undefined),
      ...(out ? { outputText: out } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.mcpTool) || stepType === "CORTEX_STEP_TYPE_MCP_TOOL") {
    const mcp = isRecord(step.mcpTool) ? step.mcpTool : {};
    const serverName = asString(mcp.serverName).trim() || "mcp";
    const innerCall = isRecord(mcp.toolCall) ? mcp.toolCall : {};
    const innerName = asString(innerCall.name).trim() || metaToolName || "tool";
    const innerArgs = asString(innerCall.argumentsJson).trim() || metaArgsJson;
    const out = asString(mcp.resultString) || asString(mcp.resultUri);
    const userRejected = mcp.userRejected === true;
    return {
      toolName: clipToolIdentity(`${serverName}:${innerName}`, "mcp_tool"),
      ...(metaSummary ? { inputSummary: metaSummary.slice(0, 512) } : {}),
      ...(innerArgs ? { argumentsJson: innerArgs } : {}),
      ...(out ? { outputText: out } : {}),
      ...(topErrorText ? { errorText: topErrorText } : userRejected ? { errorText: "用户已拒绝 MCP 工具调用" } : {}),
      ...(userRejected ? { userRejected } : {}),
    };
  }

  if (isRecord(step.invokeSubagent) || stepType === "CORTEX_STEP_TYPE_INVOKE_SUBAGENT") {
    const sub = isRecord(step.invokeSubagent) ? step.invokeSubagent : {};
    const specs = Array.isArray(sub.subagents) ? sub.subagents : [];
    const firstSpec = isRecord(specs[0]) ? specs[0] : {};
    const summary = asString(firstSpec.role) || asString(sub.subagentName) || asString(sub.prompt) || metaSummary;
    const out = Array.isArray(sub.results) && sub.results.length > 0 ? JSON.stringify(sub.results, null, 2) : "";
    return {
      toolName: "invoke_subagent",
      ...(summary ? { inputSummary: summary.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(Object.keys(sub).length > 0 ? sub : undefined),
      ...(out ? { outputText: out } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.askQuestion) || stepType === "CORTEX_STEP_TYPE_ASK_QUESTION") {
    const aq = isRecord(step.askQuestion) ? step.askQuestion : {};
    const questions = Array.isArray(aq.questions) ? aq.questions : [];
    const firstQ = isRecord(questions[0]) ? asString(questions[0].question) : "";
    return {
      toolName: "ask_question",
      ...(firstQ ? { inputSummary: firstQ.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(questions.length > 0 ? { questions } : undefined),
      ...(questions.length > 0 ? { outputText: JSON.stringify(questions, null, 2) } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.searchWeb) || stepType === "CORTEX_STEP_TYPE_SEARCH_WEB") {
    const sw = isRecord(step.searchWeb) ? step.searchWeb : {};
    const query = asString(sw.query) || extractGenericArg(parsedMetaArgs, "query", "Query");
    return {
      toolName: "search_web",
      ...(query ? { inputSummary: query.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(query ? { query } : undefined),
      ...(isRecord(step.searchWeb) ? { outputText: JSON.stringify(step.searchWeb, null, 2) } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.readUrlContent) || stepType === "CORTEX_STEP_TYPE_READ_URL_CONTENT") {
    const ru = isRecord(step.readUrlContent) ? step.readUrlContent : {};
    const url = asString(ru.url) || extractGenericArg(parsedMetaArgs, "url", "Url");
    return {
      toolName: "read_url_content",
      ...(url ? { inputSummary: url.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(url ? { url } : undefined),
      ...(topErrorText ? { errorText: topErrorText } : {}),
    };
  }

  if (isRecord(step.generic) || stepType === "CORTEX_STEP_TYPE_GENERIC" || metaToolName) {
    const gen = isRecord(step.generic) ? step.generic : {};
    const genArgs = gen.args;
    const genResult = isRecord(gen.result) ? gen.result : {};
    const fullOutputUri = asString(genResult.fullOutputUri).trim() || undefined;
    const renderInfo = isRecord(genResult.stepRenderInfo) ? genResult.stepRenderInfo : undefined;
    if (renderInfo?.hidden === true) {
      return undefined;
    }

    let terminalCmd = "";
    let terminalCwd = "";
    let terminalOutput = "";
    let terminalExitCode: number | undefined;
    const markdownBlocks: string[] = [];
    const blocks = renderInfo && Array.isArray(renderInfo.contentBlocks) ? renderInfo.contentBlocks : [];
    for (const blk of blocks) {
      if (!isRecord(blk)) continue;
      if (isRecord(blk.terminal) && !terminalCmd) {
        terminalCmd = asString(blk.terminal.command);
        terminalCwd = asString(blk.terminal.cwd);
        terminalOutput = asString(blk.terminal.output);
        if (typeof blk.terminal.exitCode === "number" && Number.isInteger(blk.terminal.exitCode)) {
          terminalExitCode = blk.terminal.exitCode;
        }
      }
      const md = asString(blk.markdown).trim();
      if (md) markdownBlocks.push(md);
    }

    let renderPath = "";
    let startLine: number | undefined;
    let endLine: number | undefined;
    let diffSummary = "";
    const titleTexts: string[] = [];
    const titleParts = renderInfo && Array.isArray(renderInfo.titleParts) ? renderInfo.titleParts : [];
    for (const part of titleParts) {
      if (!isRecord(part)) continue;
      if (isRecord(part.file) && !renderPath) {
        renderPath = decodeUriOrKeep(part.file.uri);
        if (typeof part.file.startLine === "number" && part.file.startLine > 0) {
          startLine = part.file.startLine;
        }
        if (typeof part.file.endLine === "number" && part.file.endLine > 0) {
          endLine = part.file.endLine;
        }
      }
      if (isRecord(part.fileDiff)) {
        if (!renderPath) renderPath = decodeUriOrKeep(part.fileDiff.uri);
        if (!diffSummary) diffSummary = formatDiffStatsSummary(part.fileDiff.diffStats);
      }
      const txt = asString(part.text).trim();
      if (txt && !txt.startsWith("·")) titleTexts.push(txt);
    }
    const renderTitle = titleTexts.join(" ").trim() || asString(renderInfo?.title).trim();

    const toolName = clipToolIdentity(metaToolName || (terminalCmd ? "run_command" : `step_${stepIndex}`), "tool");
    const inputSummary =
      terminalCmd ||
      extractGenericArg(
        genArgs ?? parsedMetaArgs,
        "CommandLine",
        "commandLine",
        "command",
        "AbsolutePath",
        "TargetFile",
        "DirectoryPath",
        "SearchPath",
        "Query",
        "query",
        "Pattern",
        "path",
        "url",
      ) ||
      renderPath ||
      renderTitle ||
      metaSummary;

    let fallbackArgs: Record<string, unknown> | undefined;
    if (isRecord(genArgs)) {
      fallbackArgs = genArgs;
    } else if (terminalCmd) {
      fallbackArgs = { commandLine: terminalCmd, ...(terminalCwd ? { cwd: terminalCwd } : {}) };
    } else if (renderPath) {
      fallbackArgs = {
        path: renderPath,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      };
    } else if (isRecord(genResult.payload)) {
      fallbackArgs = genResult.payload;
    }

    const hasRenderEnvelope = renderInfo !== undefined || fullOutputUri !== undefined;
    const renderPreview =
      [terminalOutput, ...markdownBlocks].filter(Boolean).join("\n\n") ||
      asString(renderInfo?.markdown).trim() ||
      diffSummary;
    const rawOut =
      typeof genResult.result === "string"
        ? genResult.result
        : hasRenderEnvelope
          ? renderPreview
          : Object.keys(genResult).length > 0
            ? JSON.stringify(genResult, null, 2)
            : "";
    const preferDiskOutput =
      Boolean(fullOutputUri) ||
      asString(step.status) === "CORTEX_STEP_STATUS_CLEARED" ||
      (hasRenderEnvelope && typeof genResult.result !== "string");

    return {
      toolName,
      ...(inputSummary ? { inputSummary: inputSummary.slice(0, 512) } : {}),
      argumentsJson: prettyArgs(fallbackArgs),
      ...(rawOut ? { outputText: rawOut } : {}),
      ...(renderPreview ? { resultPreview: renderPreview } : {}),
      ...(fullOutputUri ? { fullOutputUri } : {}),
      ...(preferDiskOutput ? { preferDiskOutput: true } : {}),
      ...(topErrorText ? { errorText: topErrorText } : {}),
      ...(terminalExitCode !== undefined ? { exitCode: terminalExitCode } : {}),
    };
  }

  return undefined;
}

const MAX_DEFERRED_LIVE_STEPS = 32;

function isInFlightStepStatus(status: string): boolean {
  return (
    status === "CORTEX_STEP_STATUS_PENDING" ||
    status === "CORTEX_STEP_STATUS_WAITING" ||
    status === "CORTEX_STEP_STATUS_RUNNING" ||
    status === "CORTEX_STEP_STATUS_GENERATING"
  );
}

function mapStepPhase(status: string): ToolSummary["phase"] {
  switch (status) {
    case "CORTEX_STEP_STATUS_PENDING":
    case "CORTEX_STEP_STATUS_WAITING":
      return "started";
    case "CORTEX_STEP_STATUS_RUNNING":
    case "CORTEX_STEP_STATUS_GENERATING":
      return "running";
    case "CORTEX_STEP_STATUS_CANCELED":
    case "CORTEX_STEP_STATUS_INTERRUPTED":
      return "cancelled";
    default:
      return "finished";
  }
}

export function extractHubUserInputText(userInput: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(userInput.items)) {
    for (const item of userInput.items) {
      if (isRecord(item) && typeof item.text === "string" && item.text.trim()) {
        parts.push(item.text);
      }
    }
  }
  const joined = parts.join("\n").trim() || asString(userInput.userResponse).trim() || asString(userInput.query).trim();
  return extractAgyUserRequestText(joined) ?? "";
}

export function projectAgyHubSteps(options: {
  stepsByIndex: ReadonlyMap<number, Record<string, unknown>>;
  sessionId: string;
  hostId: string;
  cascadeRunning: boolean;
  toolContentReadable: boolean;
  diskOutputReadable?: boolean | undefined;
  modelCatalog?: AgyHubModelCatalog | undefined;
  reconcileUserMessage?: ((
    stepIndex: number,
    cleanText: string,
    clientMessageId?: string,
  ) => { messageId: string; clientMessageId?: string | undefined } | undefined) | undefined;
}): AgyHubProjectedState {
  const orderedIndices = [...options.stepsByIndex.keys()].sort((a, b) => a - b);

  const entries: RemoteSessionEntry[] = [];
  const tools = new Map<string, AgyHubToolRecord>();
  const liveMessages: AgyHubLiveMessage[] = [];
  const queuedUserSteps: AgyHubQueuedUserStep[] = [];
  let observedModel: RuntimeModelInfo | undefined;
  let observedVariant: AgyHubObservedVariant | undefined;
  let contextUsage: RuntimeContextUsage | undefined;
  let derivedTitle: string | undefined;
  let toolOrder = 0;

  const agent: AgentKey = {
    hostId: options.hostId,
    agentKind: "agy",
    sessionId: options.sessionId,
  };

  // Pre-compute the monotone prefix commit frontier while the cascade is active:
  // starting at the earliest in-flight step after the last user input (bounded to
  // the trailing MAX_DEFERRED_LIVE_STEPS renderable steps so live patches stay well
  // within wire limits even if a background command stays running), every step from
  // the frontier onward stays in `liveMessages` instead of prematurely mutating
  // canonical entries and rotating `sourceEpoch` on status/output transitions.
  const parsedToolFactsByIndex = new Map<number, ReturnType<typeof parseStepToolFacts>>();
  let liveFrontierStepIndex = Number.POSITIVE_INFINITY;
  if (options.cascadeRunning) {
    const renderable: { stepIndex: number; isUser: boolean; inFlight: boolean }[] = [];
    for (const stepIndex of orderedIndices) {
      const step = options.stepsByIndex.get(stepIndex)!;
      const stepType = asString(step.type);
      const status = asString(step.status);
      if (status === "CORTEX_STEP_STATUS_INVALID") {
        continue;
      }
      const inFlight = isInFlightStepStatus(status);
      if (stepType === "CORTEX_STEP_TYPE_UNSPECIFIED" && !isRecord(step.generic)) {
        if (inFlight) renderable.push({ stepIndex, isUser: false, inFlight: true });
        continue;
      }
      if (INTERNAL_SKIP_STEP_TYPES.has(stepType) && !isRecord(step.generic)) {
        continue;
      }
      if (isRecord(step.userInput) || stepType === "CORTEX_STEP_TYPE_USER_INPUT") {
        if (status === "CORTEX_STEP_STATUS_QUEUED") continue;
        const ui = isRecord(step.userInput) ? step.userInput : {};
        if (!extractHubUserInputText(ui)) continue;
        renderable.push({ stepIndex, isUser: true, inFlight: false });
        continue;
      }
      if (isRecord(step.plannerResponse) || stepType === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
        renderable.push({ stepIndex, isUser: false, inFlight });
        continue;
      }
      if (isRecord(step.errorMessage) || stepType === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
        const em = isRecord(step.errorMessage) ? step.errorMessage : {};
        const errObj = isRecord(em.error) ? em.error : isRecord(step.error) ? step.error : {};
        if (em.shouldShowUser === false || errObj.isBenign === true) continue;
        renderable.push({ stepIndex, isUser: false, inFlight });
        continue;
      }
      const facts = parseStepToolFacts(step, stepIndex);
      parsedToolFactsByIndex.set(stepIndex, facts);
      if (!facts && !inFlight) continue;
      const phase = mapStepPhase(status);
      renderable.push({
        stepIndex,
        isUser: false,
        inFlight: inFlight || phase === "started" || phase === "running",
      });
    }
    let lastUserPos = -1;
    for (let i = renderable.length - 1; i >= 0; i--) {
      if (renderable[i]!.isUser) {
        lastUserPos = i;
        break;
      }
    }
    const minFrontierPos = Math.max(lastUserPos + 1, renderable.length - MAX_DEFERRED_LIVE_STEPS);
    for (let i = minFrontierPos; i < renderable.length; i++) {
      if (renderable[i]!.inFlight) {
        liveFrontierStepIndex = renderable[i]!.stepIndex;
        break;
      }
    }
  }

  const pushEntry = (entryId: string, message: ChatMessage) => {
    entries.push({
      entryId,
      parentId: entries.at(-1)?.entryId ?? null,
      type: "message",
      timestamp: new Date(message.timestamp || 0).toISOString(),
      data: { message },
    });
  };

  for (const stepIndex of orderedIndices) {
    const step = options.stepsByIndex.get(stepIndex)!;
    const stepType = asString(step.type);
    const status = asString(step.status);
    if (status === "CORTEX_STEP_STATUS_INVALID") {
      continue;
    }
    if (INTERNAL_SKIP_STEP_TYPES.has(stepType) && !isRecord(step.generic)) {
      continue;
    }

    const deferToLive = stepIndex >= liveFrontierStepIndex;
    const metadata = isRecord(step.metadata) ? step.metadata : {};
    const createdAtMs = parseTimestampMs(metadata.createdAt ?? metadata.startedAt, 0);
    const completedAtMs = parseTimestampMs(metadata.completedAt, 0);

    // 1. User Input
    if (isRecord(step.userInput) || stepType === "CORTEX_STEP_TYPE_USER_INPUT") {
      const ui = isRecord(step.userInput) ? step.userInput : {};
      const cleanText = extractHubUserInputText(ui);
      const clientMessageId = asString(ui.clientMessageId).trim() || undefined;
      if (status === "CORTEX_STEP_STATUS_QUEUED") {
        queuedUserSteps.push({
          stepIndex,
          text: cleanText,
          ...(clientMessageId ? { clientMessageId } : {}),
        });
        continue;
      }
      if (!cleanText) continue;
      if (!derivedTitle) {
        derivedTitle = cleanText.replace(/\s+/gu, " ").trim().slice(0, 120);
      }
      const matched = options.reconcileUserMessage?.(stepIndex, cleanText, clientMessageId);
      const segments = splitUtf8Segments(cleanText, SEGMENT_MAX_BYTES);
      segments.forEach((seg, segIdx) => {
        const entryId = segIdx === 0 ? `agy-hub-entry:s${stepIndex}:u` : `agy-hub-entry:s${stepIndex}:u:${segIdx}`;
        const messageId =
          segIdx === 0
            ? (matched?.messageId ?? clientMessageId ?? `agy-hub-msg:s${stepIndex}:u:0`)
            : `agy-hub-msg:s${stepIndex}:u:${segIdx}`;
        const effectiveClientId = segIdx === 0 ? (matched?.clientMessageId ?? clientMessageId) : undefined;
        const message: ChatMessage = {
          messageId,
          ...(effectiveClientId ? { clientMessageId: effectiveClientId } : {}),
          role: "user",
          content: [{ type: "text", text: seg }],
          timestamp: createdAtMs,
        };
        if (deferToLive) {
          liveMessages.push({ stepIndex, kind: "user", message });
        } else {
          pushEntry(entryId, message);
        }
      });
      continue;
    }

    // 2. Planner Response (Thinking + Assistant Reply)
    if (isRecord(step.plannerResponse) || stepType === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      const pr = isRecord(step.plannerResponse) ? step.plannerResponse : {};
      const rawModelToken = asString(metadata.generatorModel).trim() || asString(metadata.requestedModel).trim();
      if (rawModelToken) {
        const variant =
          options.modelCatalog?.variantByPlanModel.get(rawModelToken) ??
          options.modelCatalog?.variantByModelId.get(rawModelToken);
        observedModel = variant
          ? { provider: "agy", id: variant.modelId, name: variant.label }
          : { provider: "agy", id: rawModelToken, name: rawModelToken };
        if (variant) {
          observedVariant = {
            familyId: variant.familyId,
            ...(variant.thinkingSuffix ? { thinking: variant.thinkingSuffix } : {}),
            stepIndex,
          };
        }
      }
      if (isRecord(metadata.modelUsage)) {
        const usage = metadata.modelUsage;
        const inputTok = Number(usage.inputTokens ?? usage.promptTokens ?? 0);
        const outputTok = Number(usage.outputTokens ?? usage.candidatesTokens ?? 0);
        const cacheTok = Number(usage.cacheReadTokens ?? usage.cachedContentTokens ?? 0);
        const total = (Number.isFinite(inputTok) ? inputTok : 0) + (Number.isFinite(outputTok) ? outputTok : 0) + (Number.isFinite(cacheTok) ? cacheTok : 0);
        if (total > 0) {
          const win = Math.max(DEFAULT_CONTEXT_WINDOW, total);
          contextUsage = {
            tokens: Math.floor(total),
            contextWindow: win,
            percent: Math.min(100, Number(((total * 100) / win).toFixed(2))),
          };
        }
      }

      const thinkingText = (asString(pr.thinking) || asString(pr.rawThinking)).trim();
      const replyText = (asString(pr.modifiedResponse) || asString(pr.response)).trim();

      if (thinkingText) {
        const thSegments = splitUtf8Segments(thinkingText, SEGMENT_MAX_BYTES);
        if (deferToLive) {
          thSegments.forEach((seg, segIdx) => {
            liveMessages.push({
              stepIndex,
              kind: "thinking",
              message: {
                messageId: `agy-hub-msg:s${stepIndex}:th:${segIdx}`,
                role: "assistant",
                content: [{ type: "thinking", text: seg }],
                timestamp: createdAtMs,
              },
            });
          });
        } else {
          thSegments.forEach((seg, segIdx) => {
            pushEntry(`agy-hub-entry:s${stepIndex}:th:${segIdx}`, {
              messageId: `agy-hub-msg:s${stepIndex}:th:${segIdx}`,
              role: "assistant",
              content: [{ type: "thinking", text: seg }],
              timestamp: createdAtMs,
            });
          });
        }
      }

      if (replyText) {
        const repSegments = splitUtf8Segments(replyText, SEGMENT_MAX_BYTES);
        if (deferToLive) {
          repSegments.forEach((seg, segIdx) => {
            liveMessages.push({
              stepIndex,
              kind: "text",
              message: {
                messageId: `agy-hub-msg:s${stepIndex}:a:${segIdx}`,
                role: "assistant",
                content: [{ type: "text", text: seg }],
                timestamp: completedAtMs || createdAtMs,
              },
            });
          });
        } else {
          repSegments.forEach((seg, segIdx) => {
            pushEntry(`agy-hub-entry:s${stepIndex}:a:${segIdx}`, {
              messageId: `agy-hub-msg:s${stepIndex}:a:${segIdx}`,
              role: "assistant",
              content: [{ type: "text", text: seg }],
              timestamp: completedAtMs || createdAtMs,
            });
          });
        }
      }
      continue;
    }

    // 3. Explicit User-Visible Error Step
    if (isRecord(step.errorMessage) || stepType === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
      const em = isRecord(step.errorMessage) ? step.errorMessage : {};
      const errObj = isRecord(em.error) ? em.error : isRecord(step.error) ? step.error : {};
      if (em.shouldShowUser === false || errObj.isBenign === true) continue;
      const errText =
        asString(errObj.userErrorMessage).trim() ||
        asString(errObj.shortError).trim() ||
        asString(errObj.fullError).trim();
      if (!errText) continue;
      const segments = splitUtf8Segments(`错误：${errText}`, SEGMENT_MAX_BYTES);
      segments.forEach((seg, segIdx) => {
        const message: ChatMessage = {
          messageId: `agy-hub-msg:s${stepIndex}:err:${segIdx}`,
          role: "assistant",
          content: [{ type: "text", text: seg }],
          timestamp: completedAtMs || createdAtMs,
        };
        if (deferToLive) {
          liveMessages.push({ stepIndex, kind: "text", message });
        } else {
          pushEntry(`agy-hub-entry:s${stepIndex}:err:${segIdx}`, message);
        }
      });
      continue;
    }

    // 4. Tool Execution Steps
    const toolFacts = parsedToolFactsByIndex.has(stepIndex)
      ? parsedToolFactsByIndex.get(stepIndex)
      : parseStepToolFacts(step, stepIndex);
    if (!toolFacts) continue;

    const toolCallId = `agy-tool:${createHash("sha256")
      .update(JSON.stringify([options.sessionId, "hub-step", stepIndex]))
      .digest("hex")
      .slice(0, 32)}`;
    const entryId = `agy-hub-entry:s${stepIndex}:tool`;
    const phase = mapStepPhase(status);
    const isError =
      phase === "finished"
        ? status === "CORTEX_STEP_STATUS_ERROR" ||
          Boolean(toolFacts.errorText) ||
          toolFacts.userRejected === true ||
          (toolFacts.exitCode !== undefined && toolFacts.exitCode !== 0)
        : undefined;
    const durationMs =
      completedAtMs > 0 && createdAtMs > 0 && completedAtMs >= createdAtMs
        ? completedAtMs - createdAtMs
        : undefined;

    const capability = options.toolContentReadable ? "range" : "none";
    const availability = options.toolContentReadable ? "readable" : "temporarily-unavailable";
    const contents: ToolSummary["contents"] = [];
    if (toolFacts.argumentsJson !== undefined) {
      contents.push({
        part: "arguments",
        format: "json",
        availability,
        readCapability: capability,
      });
    }
    const outputBody = toolFacts.outputText ?? toolFacts.errorText;
    const preferDiskOutput = Boolean(toolFacts.preferDiskOutput) || status === "CORTEX_STEP_STATUS_CLEARED";
    const canReadDiskOutput = Boolean(options.diskOutputReadable) && phase === "finished" && preferDiskOutput;
    if ((outputBody !== undefined && outputBody.length > 0) || canReadDiskOutput) {
      contents.push({
        part: "output",
        format: "text",
        availability,
        readCapability: capability,
      });
    }

    const previewText = toolFacts.outputText || toolFacts.resultPreview;
    const currentOrder = toolOrder++;
    const summary = createToolSummary({
      tool: { agent, toolCallId },
      toolName: toolFacts.toolName,
      phase,
      order: currentOrder,
      ...(deferToLive ? {} : { entryId }),
      messageId: toolCallId,
      ...(isError !== undefined ? { isError } : {}),
      ...(toolFacts.exitCode !== undefined ? { exitCode: toolFacts.exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolFacts.inputSummary ? { inputSummary: toolFacts.inputSummary } : {}),
      ...(previewText && !isError ? { resultSummary: previewText.slice(0, 1024) } : {}),
      ...(toolFacts.errorText ? { errorSummary: toolFacts.errorText.slice(0, 1024) } : {}),
      contents,
    });

    tools.set(toolCallId, {
      toolCallId,
      toolName: toolFacts.toolName,
      stepIndex,
      order: currentOrder,
      phase,
      ...(isError !== undefined ? { isError } : {}),
      ...(toolFacts.argumentsJson !== undefined ? { argumentsJson: toolFacts.argumentsJson } : {}),
      ...(outputBody !== undefined ? { outputText: outputBody } : {}),
      ...(toolFacts.errorText !== undefined ? { errorText: toolFacts.errorText } : {}),
      ...(toolFacts.fullOutputUri ? { fullOutputUri: toolFacts.fullOutputUri } : {}),
      ...(preferDiskOutput ? { preferDiskOutput: true } : {}),
      summary,
    });

    const toolMessage: ChatMessage = {
      messageId: toolCallId,
      role: "tool",
      toolCallId,
      toolName: toolFacts.toolName,
      ...(isError !== undefined ? { isError } : {}),
      content: [],
      toolSummary: summary,
      timestamp: completedAtMs || createdAtMs,
    };
    if (deferToLive) {
      liveMessages.push({ stepIndex, kind: "tool", message: toolMessage });
    } else {
      pushEntry(entryId, toolMessage);
    }
  }

  return {
    entries,
    tools,
    liveMessages,
    queuedUserSteps,
    ...(observedModel ? { observedModel } : {}),
    ...(observedVariant ? { observedVariant } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(derivedTitle ? { derivedTitle } : {}),
  };
}

export interface BuiltAgyHubInteraction {
  readonly stepIndex: number;
  readonly autoApprovePayload?: Record<string, unknown> | undefined;
  readonly request?: InteractionRequest | undefined;
  readonly decode?: ((response: InteractionResponse) => {
    readonly payload: Record<string, unknown>;
    readonly switchApprovalMode?: AgyApprovalMode | undefined;
  } | undefined) | undefined;
  readonly cancelPayload: Record<string, unknown>;
}

function extractFilePermissionSpec(
  step: Record<string, unknown>,
  requested: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (isRecord(requested.filePermission)) return requested.filePermission;
  for (const field of [
    "viewFile",
    "codeAction",
    "fileChange",
    "writeToFile",
    "grepSearch",
    "codeSearch",
    "find",
    "listDirectory",
  ] as const) {
    const sub = step[field];
    if (isRecord(sub) && isRecord(sub.filePermissionRequest)) {
      return sub.filePermissionRequest;
    }
  }
  return undefined;
}

function classifyStepSafetyKind(
  step: Record<string, unknown>,
  requested: Record<string, unknown>,
): { kind: "read" | "edit" | "execute" | "other"; securityRestricted: boolean } {
  const filePermSpec = extractFilePermissionSpec(step, requested);
  if (filePermSpec) {
    const reason = asString(filePermSpec.blockReason).trim();
    if (
      reason === "BLOCK_REASON_OUTSIDE_WORKSPACE" ||
      (reason !== "" && reason !== "BLOCK_REASON_UNSPECIFIED" && reason !== "BLOCK_REASON_NONE")
    ) {
      return { kind: "other", securityRestricted: true };
    }
  }
  if (isRecord(requested.permission)) {
    const trig = isRecord(requested.permission.triggerSource) ? asString(requested.permission.triggerSource.type) : "";
    if (
      trig === "TYPE_CROSS_PROJECT_ISOLATION" ||
      trig === "TYPE_SECURE_MODE" ||
      trig === "TYPE_FORCE_ASK_HOOK"
    ) {
      return { kind: "other", securityRestricted: true };
    }
  }

  const stepType = asString(step.type);
  const metaName = isRecord(step.metadata) && isRecord(step.metadata.toolCall)
    ? asString(step.metadata.toolCall.name)
    : "";

  if (
    isRecord(requested.runCommand) ||
    isRecord(requested.sendCommandInput) ||
    stepType === "CORTEX_STEP_TYPE_RUN_COMMAND" ||
    stepType === "CORTEX_STEP_TYPE_SHELL_EXEC" ||
    metaName === "run_command" ||
    metaName === "shell_exec"
  ) {
    return { kind: "execute", securityRestricted: false };
  }
  if (
    stepType === "CORTEX_STEP_TYPE_CODE_ACTION" ||
    stepType === "CORTEX_STEP_TYPE_FILE_CHANGE" ||
    stepType === "CORTEX_STEP_TYPE_WRITE_TO_FILE" ||
    ["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "write_file"].includes(metaName)
  ) {
    return { kind: "edit", securityRestricted: false };
  }
  if (
    stepType === "CORTEX_STEP_TYPE_VIEW_FILE" ||
    stepType === "CORTEX_STEP_TYPE_LIST_DIRECTORY" ||
    stepType === "CORTEX_STEP_TYPE_GREP_SEARCH" ||
    stepType === "CORTEX_STEP_TYPE_CODE_SEARCH" ||
    stepType === "CORTEX_STEP_TYPE_FIND" ||
    ["view_file", "list_dir", "grep_search", "search_files", "find_by_name"].includes(metaName)
  ) {
    return { kind: "read", securityRestricted: false };
  }
  return { kind: "other", securityRestricted: false };
}

export function buildAgyHubInteraction(options: {
  runtimeId: string;
  trajectoryId: string;
  stepIndex: number;
  step: Record<string, unknown>;
  approvalMode: AgyApprovalMode;
  expiresAt: number;
}): BuiltAgyHubInteraction | undefined {
  const { runtimeId, trajectoryId, stepIndex, step, approvalMode, expiresAt } = options;
  const requested = isRecord(step.requestedInteraction) ? step.requestedInteraction : {};
  const stepType = asString(step.type);

  const baseEnvelope = {
    ...(trajectoryId ? { trajectoryId } : {}),
    stepIndex,
  };

  // 1. AskQuestion (`requestedInteraction.askQuestion` or `step.askQuestion`)
  const askSpec = isRecord(requested.askQuestion)
    ? requested.askQuestion
    : stepType === "CORTEX_STEP_TYPE_ASK_QUESTION" && isRecord(step.askQuestion)
      ? step.askQuestion
      : undefined;
  if (askSpec && Array.isArray(askSpec.questions) && askSpec.questions.length > 0) {
    const rawEntries = askSpec.questions.filter(isRecord).slice(0, 16);
    if (rawEntries.length === 0) return undefined;

    const mapped: {
      raw: Record<string, unknown>;
      question: QuestionnaireQuestion;
      optionIds: Set<string>;
      rawIdByValue: Map<string, string>;
      normalizedOptions: { id: string; text: string }[];
    }[] = [];

    rawEntries.forEach((entry, qIdx) => {
      const prompt = asString(entry.question).trim() || `问题 ${qIdx + 1}`;
      const rawOpts = Array.isArray(entry.options) ? entry.options : [];
      const normalizedOptions: { id: string; text: string }[] = [];
      const wireOptions: { value: string; label: string }[] = [];
      const optionIds = new Set<string>();
      const rawIdByValue = new Map<string, string>();
      rawOpts.slice(0, 32).forEach((opt, optIdx) => {
        let rawId = "";
        let text = "";
        if (typeof opt === "string" && opt.trim()) {
          rawId = String(optIdx + 1);
          text = opt.trim();
        } else if (isRecord(opt)) {
          text = asString(opt.text).trim() || asString(opt.id).trim();
          rawId = asString(opt.id).trim() || String(optIdx + 1);
        }
        if (!text) return;
        const wireValue = rawId.slice(0, 256);
        if (!wireValue || optionIds.has(wireValue)) return;
        optionIds.add(wireValue);
        rawIdByValue.set(wireValue, rawId);
        normalizedOptions.push({ id: rawId, text });
        wireOptions.push({ value: wireValue, label: text.slice(0, 512) });
      });

      const isMulti = entry.isMultiSelect === true;
      mapped.push({
        raw: entry,
        optionIds,
        rawIdByValue,
        normalizedOptions,
        question: {
          id: `q_${qIdx}`,
          header: `问题 ${qIdx + 1}`,
          question: prompt.slice(0, 4_000),
          options: wireOptions,
          ...(isMulti ? { multiSelect: true } : {}),
          allowOther: true,
        },
      });
    });

    const cancelPayload = {
      ...baseEnvelope,
      askQuestion: { responses: [], cancelled: true },
    };

    const request: InteractionRequest = {
      kind: "questionnaire",
      runtimeId,
      requestId: randomUUID(),
      extensionId: AGY_HUB_EXTENSION_ID,
      title: "Antigravity CLI 需要你的回答",
      toolName: "ask_question",
      expiresAt,
      questions: mapped.map(m => m.question),
    };

    return {
      stepIndex,
      request,
      cancelPayload,
      decode(rawResponse) {
        const parsed = InteractionResponseSchema.safeParse(rawResponse);
        if (!parsed.success || parsed.data.kind !== "questionnaire") return undefined;
        if (parsed.data.answers.length !== mapped.length) return undefined;
        const responses: Record<string, unknown>[] = [];
        for (const item of mapped) {
          const ans = parsed.data.answers.find(a => a.id === item.question.id);
          if (!ans) return undefined;
          if (!item.question.multiSelect && ans.values.length > 1) return undefined;
          for (const v of ans.values) {
            if (!item.optionIds.has(v)) return undefined;
          }
          const writeIn = ans.other?.trim() ?? "";
          if (ans.values.length === 0 && !writeIn) return undefined;
          responses.push({
            question: item.question.question,
            options: item.normalizedOptions,
            isMultiSelect: Boolean(item.question.multiSelect),
            selectedOptionIds: ans.values.map(v => item.rawIdByValue.get(v) ?? v),
            ...(writeIn ? { writeInResponse: writeIn } : {}),
            skipped: false,
          });
        }
        return {
          payload: {
            ...baseEnvelope,
            askQuestion: { responses, cancelled: false },
          },
        };
      },
    };
  }

  // 2. MCP Elicitation (`requestedInteraction.elicitation`)
  if (isRecord(requested.elicitation)) {
    const spec = requested.elicitation;
    const cancelPayload = {
      ...baseEnvelope,
      elicitation: { action: "cancel", contentJson: "{}" },
    };
    let schemaObj: unknown;
    try {
      schemaObj = JSON.parse(asString(spec.requestedSchemaJson) || "{}");
    } catch {
      schemaObj = undefined;
    }
    const form = isRecord(schemaObj)
      ? agyElicitation({
          mode: asString(spec.mode) || "form",
          message: asString(spec.message),
          requestedSchema: schemaObj,
        })
      : undefined;
    if (!form) {
      return { stepIndex, autoApprovePayload: { ...baseEnvelope, elicitation: { action: "decline", contentJson: "{}" } }, cancelPayload };
    }
    const title = asString(spec.message).trim().slice(0, 512) || "Antigravity CLI 表单确认";
    return {
      stepIndex,
      cancelPayload,
      request: {
        kind: "questionnaire",
        runtimeId,
        requestId: randomUUID(),
        extensionId: AGY_HUB_EXTENSION_ID,
        title,
        expiresAt,
        questions: form.questions,
      },
      decode(response) {
        const content = form.decode(response);
        if (!content) return undefined;
        return {
          payload: {
            ...baseEnvelope,
            elicitation: { action: "accept", contentJson: JSON.stringify(content) },
          },
        };
      },
    };
  }

  // 3. Approval variants (`runCommand`, `filePermission`, `mcp`, `permission`, browser/url/etc.)
  const toolFacts = parseStepToolFacts(step, stepIndex);
  const { kind: safetyKind, securityRestricted } = classifyStepSafetyKind(step, requested);

  let buildDecision: ((allow: boolean, scope: "PERMISSION_SCOPE_ONCE" | "PERMISSION_SCOPE_CONVERSATION") => Record<string, unknown>) | undefined;
  let supportsConversationScope = false;
  let title = toolFacts?.toolName || "Antigravity CLI 操作确认";
  let argumentSummary = toolFacts?.inputSummary;

  const filePermSpec = extractFilePermissionSpec(step, requested);

  if (isRecord(requested.runCommand) || (Object.keys(requested).length === 0 && stepType === "CORTEX_STEP_TYPE_RUN_COMMAND")) {
    const rc = isRecord(step.runCommand) ? step.runCommand : {};
    const cmdLine = asString(rc.proposedCommandLine) || asString(rc.commandLine) || asString(rc.command) || toolFacts?.inputSummary || "";
    title = "确认运行命令";
    argumentSummary = cmdLine ? cmdLine.slice(0, 2_000) : argumentSummary;
    buildDecision = (allow) => ({
      ...baseEnvelope,
      runCommand: {
        confirm: allow,
        ...(cmdLine ? { proposedCommandLine: cmdLine, submittedCommandLine: cmdLine } : {}),
      },
    });
  } else if (filePermSpec) {
    const absUri = asString(filePermSpec.absolutePathUri);
    const displayPath = decodeUriOrKeep(absUri);
    supportsConversationScope = true;
    title = "确认文件访问权限";
    argumentSummary = displayPath ? displayPath.slice(0, 2_000) : argumentSummary;
    buildDecision = (allow, scope) => ({
      ...baseEnvelope,
      filePermission: {
        allow,
        scope,
        ...(absUri ? { absolutePathUri: absUri } : {}),
      },
    });
  } else if (isRecord(requested.permission)) {
    const perm = requested.permission;
    const res = isRecord(perm.resource) ? perm.resource : {};
    const desc = asString(perm.actionDescription).trim() || [asString(res.action), asString(res.target)].filter(Boolean).join(": ");
    supportsConversationScope = true;
    title = asString(res.action).trim() || title;
    if (desc) argumentSummary = desc.slice(0, 2_000);
    buildDecision = (allow, scope) => ({
      ...baseEnvelope,
      permission: {
        allow,
        scope,
      },
    });
  } else if (isRecord(requested.mcp) || (Object.keys(requested).length === 0 && stepType === "CORTEX_STEP_TYPE_MCP_TOOL")) {
    title = `确认 MCP 工具：${toolFacts?.toolName ?? "mcp_tool"}`;
    buildDecision = (allow) => ({
      ...baseEnvelope,
      mcp: { confirm: allow },
    });
  } else {
    for (const confirmCase of [
      "sendCommandInput",
      "readUrlContent",
      "approvalInteraction",
      "openBrowserUrl",
      "runExtensionCode",
      "executeBrowserJavaScript",
      "captureBrowserScreenshot",
      "clickBrowserPixel",
      "browserAction",
      "openBrowserSetup",
      "confirmBrowserSetup",
    ] as const) {
      if (isRecord(requested[confirmCase])) {
        title = `确认操作：${confirmCase}`;
        buildDecision = (allow) => ({
          ...baseEnvelope,
          [confirmCase]: { confirm: allow },
        });
        break;
      }
    }
    if (!buildDecision && isRecord(requested.deploy)) {
      title = "确认部署操作";
      buildDecision = (allow) => ({
        ...baseEnvelope,
        deploy: { cancel: !allow },
      });
    }
  }

  if (!buildDecision) return undefined;

  const cancelPayload = buildDecision(false, "PERMISSION_SCOPE_ONCE");

  // Session-level auto-approval policy (never auto-approve outside-workspace / cross-project / secure-mode blocks).
  if (!securityRestricted) {
    const canAuto =
      (approvalMode === "auto-edit" && safetyKind === "edit") ||
      (approvalMode === "auto-tools" && (safetyKind === "read" || safetyKind === "edit" || safetyKind === "execute"));
    if (canAuto) {
      return {
        stepIndex,
        autoApprovePayload: buildDecision(true, "PERMISSION_SCOPE_ONCE"),
        cancelPayload,
      };
    }
  }

  const optionsList: { value: string; label: string }[] = [
    { value: "allow_once", label: "允许一次" },
    ...(supportsConversationScope ? [{ value: "allow_conversation", label: "本会话允许" }] : []),
    ...(!securityRestricted && (safetyKind === "edit" || safetyKind === "execute")
      ? [{ value: "allow_auto_tools", label: "允许并开启自动批准工具" }]
      : []),
    { value: "deny", label: "拒绝" },
  ];

  const request: InteractionRequest = {
    kind: "select",
    runtimeId,
    requestId: randomUUID(),
    extensionId: AGY_HUB_EXTENSION_ID,
    title: title.slice(0, 512),
    ...(toolFacts?.toolName ? { toolName: toolFacts.toolName.slice(0, 256) } : {}),
    ...(argumentSummary ? { argumentSummary: argumentSummary.slice(0, 4_000) } : {}),
    expiresAt,
    options: optionsList,
  };

  return {
    stepIndex,
    request,
    cancelPayload,
    decode(rawResponse) {
      if (rawResponse.kind !== "select") return undefined;
      switch (rawResponse.value) {
        case "allow_once":
          return { payload: buildDecision!(true, "PERMISSION_SCOPE_ONCE") };
        case "allow_conversation":
          return supportsConversationScope
            ? { payload: buildDecision!(true, "PERMISSION_SCOPE_CONVERSATION") }
            : undefined;
        case "allow_auto_tools":
          return !securityRestricted
            ? { payload: buildDecision!(true, "PERMISSION_SCOPE_ONCE"), switchApprovalMode: "auto-tools" }
            : undefined;
        case "deny":
          return { payload: buildDecision!(false, "PERMISSION_SCOPE_ONCE") };
        default:
          return undefined;
      }
    },
  };
}
