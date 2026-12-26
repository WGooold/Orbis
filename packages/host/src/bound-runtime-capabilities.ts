import type { RuntimeCapabilities, RuntimeSlashCommand, RuntimeSlashCommandOption } from "@orbis/protocol";

/**
 * Hard wire and state-model budget for a single `runtime.capabilities` payload.
 *
 * Must stay comfortably below `AgentStateRegistry`'s 4 MiB per-domain `maxValueBytes`
 * (including `AgentStateFacts`'s per-command `capabilityItem` metadata overhead) so
 * `capabilities` commits never roll back with `value_too_large` and starve `CompactStateModel`
 * / `MenuOptionCatalogs`, while keeping legacy non-compact broadcasts well within frame limits.
 */
export const MAX_RUNTIME_CAPABILITIES_BYTES = 1024 * 1024;

const OPTION_REDUCTION_STEPS = [2_000, 1_000, 500, 200, 50, 0] as const;

/**
 * Slices a preorder `/tree` option array to at most `maxCount` connected nodes while:
 * 1. Always preserving the `isCurrent` node and a contiguous active-path suffix leading to it;
 * 2. Expanding connected descendants/side-branches from the newest kept spine nodes first so
 *    no orphan subtrees with missing in-window parents are created (preserving single-spine
 *    rendering on Android `HistoryTree` and iOS `HistoryBranchView`);
 * 3. Preserving the original preorder relative ordering and authentic `parentId` on the window
 *    head (so mobile clients detect `olderUnread` when `first.tree.parentId != null`).
 */
export function boundTreeOptions(
  options: readonly RuntimeSlashCommandOption[],
  maxCount: number,
): RuntimeSlashCommandOption[] {
  if (maxCount <= 0) return [];
  if (options.length <= maxCount) return [...options];

  const byId = new Map<string, number>();
  const childrenByParent = new Map<string, number[]>();
  let currentIndex = -1;
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    if (!byId.has(opt.value)) byId.set(opt.value, i);
    if (opt.tree?.isCurrent === true) currentIndex = i;
  }
  for (let i = 0; i < options.length; i += 1) {
    const parentId = options[i]!.tree?.parentId;
    if (typeof parentId === "string" && byId.has(parentId)) {
      let list = childrenByParent.get(parentId);
      if (list === undefined) {
        list = [];
        childrenByParent.set(parentId, list);
      }
      list.push(i);
    }
  }
  if (currentIndex < 0) currentIndex = options.length - 1;

  const hasForwardChildren = (childrenByParent.get(options[currentIndex]!.value)?.length ?? 0) > 0;
  const initialAncestorBudget = hasForwardChildren ? Math.max(1, Math.floor(maxCount * 0.75)) : maxCount;

  const spineNewestFirst: number[] = [];
  const kept = new Set<number>();
  let cursor: number | undefined = currentIndex;
  while (cursor !== undefined && !kept.has(cursor) && kept.size < initialAncestorBudget) {
    kept.add(cursor);
    spineNewestFirst.push(cursor);
    const parentId: string | null | undefined = options[cursor]!.tree?.parentId;
    cursor = typeof parentId === "string" ? byId.get(parentId) : undefined;
  }
  let nextOlderAncestor: number | undefined = cursor !== undefined && !kept.has(cursor) ? cursor : undefined;

  const expandFrom = (seedIndices: readonly number[]): void => {
    const queue: number[] = [...seedIndices];
    let head = 0;
    while (head < queue.length && kept.size < maxCount) {
      const parentIdx = queue[head++]!;
      const children = childrenByParent.get(options[parentIdx]!.value);
      if (children === undefined) continue;
      const ordered = [...children].sort((a, b) =>
        Number(options[b]!.tree?.isOnActivePath === true) - Number(options[a]!.tree?.isOnActivePath === true));
      for (const childIdx of ordered) {
        if (kept.size >= maxCount) break;
        if (!kept.has(childIdx)) {
          kept.add(childIdx);
          queue.push(childIdx);
        }
      }
    }
  };

  if (kept.size < maxCount) {
    expandFrom(spineNewestFirst);
  }

  while (kept.size < maxCount && nextOlderAncestor !== undefined && !kept.has(nextOlderAncestor)) {
    const ancestorIdx: number = nextOlderAncestor;
    kept.add(ancestorIdx);
    const parentId: string | null | undefined = options[ancestorIdx]!.tree?.parentId;
    nextOlderAncestor = typeof parentId === "string" ? byId.get(parentId) : undefined;
    if (kept.size < maxCount) expandFrom([ancestorIdx]);
  }

  if (kept.size < maxCount) {
    for (let i = options.length - 1; i >= 0 && kept.size < maxCount; i -= 1) {
      if (kept.has(i)) continue;
      const parentId = options[i]!.tree?.parentId;
      if (parentId == null || !byId.has(parentId)) {
        kept.add(i);
        if (kept.size < maxCount) expandFrom([i]);
      }
    }
  }

  const result: RuntimeSlashCommandOption[] = [];
  for (let i = 0; i < options.length; i += 1) {
    if (kept.has(i)) result.push(options[i]!);
  }
  return result;
}

function trimCommandOptions(command: RuntimeSlashCommand, maxOptions: number): RuntimeSlashCommand {
  const argument = command.argument;
  const options = argument?.options;
  if (argument === undefined || !Array.isArray(options) || options.length <= maxOptions) {
    return command;
  }
  const nextOptions = maxOptions <= 0
    ? []
    : argument.kind === "tree"
      ? boundTreeOptions(options, maxOptions)
      : command.name === "fork"
        ? options.slice(-maxOptions)
        : options.slice(0, maxOptions);
  return {
    ...command,
    argument: {
      ...argument,
      options: nextOptions,
    },
  };
}

/**
 * Ensures `capabilities` fits within `maxBytes` when UTF-8 JSON serialized.
 * Returns the original `capabilities` reference untouched whenever already within budget.
 */
export function boundRuntimeCapabilities(
  capabilities: RuntimeCapabilities,
  maxBytes = MAX_RUNTIME_CAPABILITIES_BYTES,
): RuntimeCapabilities {
  if (Buffer.byteLength(JSON.stringify(capabilities), "utf8") <= maxBytes) {
    return capabilities;
  }
  for (const step of OPTION_REDUCTION_STEPS) {
    const candidate: RuntimeCapabilities = {
      ...capabilities,
      commands: capabilities.commands.map(command => trimCommandOptions(command, step)),
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
      return candidate;
    }
  }
  // Pathological fallback: strip long command descriptions and cap command count while keeping builtins.
  const compactCommands: RuntimeSlashCommand[] = [];
  const ordered = [
    ...capabilities.commands.filter(cmd => cmd.source === "builtin"),
    ...capabilities.commands.filter(cmd => cmd.source !== "builtin"),
  ];
  let runningBytes = Buffer.byteLength(JSON.stringify({ ...capabilities, commands: [] }), "utf8");
  for (const raw of ordered) {
    const stripped: RuntimeSlashCommand = {
      ...trimCommandOptions(raw, 0),
      ...(raw.description === undefined ? {} : { description: raw.description.slice(0, 256) }),
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(stripped), "utf8") + (compactCommands.length > 0 ? 1 : 0);
    if (runningBytes + itemBytes > maxBytes) continue;
    compactCommands.push(stripped);
    runningBytes += itemBytes;
  }
  return { ...capabilities, commands: compactCommands };
}
