import { describe, expect, it } from "vitest";
import { RuntimeCapabilitiesSchema, type RuntimeCapabilities, type RuntimeSlashCommandOption } from "@orbis/protocol";
import {
  MAX_RUNTIME_CAPABILITIES_BYTES,
  boundRuntimeCapabilities,
  boundTreeOptions,
} from "./bound-runtime-capabilities.js";

function makeLinearTree(count: number, currentAt = count - 1): RuntimeSlashCommandOption[] {
  return Array.from({ length: count }, (_, i) => ({
    value: `entry-${i}`,
    label: `第 ${i} 步历史记录摘要：处理超长会话的命令与输出结果细节验证测试文本`,
    description: i % 2 === 0 ? "user" : "assistant",
    tree: {
      parentId: i === 0 ? null : `entry-${i - 1}`,
      entryType: "message",
      role: i % 2 === 0 ? "user" : "assistant",
      defaultHidden: false,
      isCurrent: i === currentAt,
      isOnActivePath: i <= currentAt,
    },
  }));
}

describe("boundTreeOptions & boundRuntimeCapabilities", () => {
  it("returns the exact original capabilities reference when within MAX_RUNTIME_CAPABILITIES_BYTES", () => {
    const capabilities: RuntimeCapabilities = {
      commands: [
        {
          name: "tree",
          source: "builtin",
          argument: { kind: "tree", required: false, options: makeLinearTree(200) },
        },
        { name: "quit", source: "builtin" },
      ],
    };
    expect(boundRuntimeCapabilities(capabilities)).toBe(capabilities);
  });

  it("bounds a 20,000-node (> 5 MiB) linear /tree below MAX_RUNTIME_CAPABILITIES_BYTES while preserving isCurrent and olderUnread parentId", () => {
    const hugeTree = makeLinearTree(20_000);
    const rawCapabilities: RuntimeCapabilities = {
      commands: [
        { name: "tree", source: "builtin", argument: { kind: "tree", required: true, options: hugeTree } },
        { name: "quit", source: "builtin" },
      ],
    };
    const rawBytes = Buffer.byteLength(JSON.stringify(rawCapabilities), "utf8");
    expect(rawBytes).toBeGreaterThan(4 * 1024 * 1024);

    const bounded = boundRuntimeCapabilities(rawCapabilities);
    const boundedBytes = Buffer.byteLength(JSON.stringify(bounded), "utf8");
    expect(boundedBytes).toBeLessThanOrEqual(MAX_RUNTIME_CAPABILITIES_BYTES);
    expect(RuntimeCapabilitiesSchema.safeParse(bounded).success).toBe(true);

    const treeOptions = bounded.commands.find(cmd => cmd.name === "tree")?.argument?.options ?? [];
    expect(treeOptions.length).toBeGreaterThan(0);
    expect(treeOptions.length).toBeLessThanOrEqual(2_000);
    // Tail node must still be entry-19999 with isCurrent=true
    expect(treeOptions.at(-1)).toMatchObject({
      value: "entry-19999",
      tree: { isCurrent: true, isOnActivePath: true },
    });
    // Window head retains its true parentId outside the window so mobile UI shows olderUnread
    const firstVal = treeOptions[0]!.value;
    const firstIdx = Number(firstVal.replace("entry-", ""));
    expect(firstIdx).toBeGreaterThan(0);
    expect(treeOptions[0]!.tree?.parentId).toBe(`entry-${firstIdx - 1}`);
    // Every subsequent node links contiguously to the previous node
    const ids = new Set(treeOptions.map(o => o.value));
    for (let i = 1; i < treeOptions.length; i += 1) {
      expect(ids.has(treeOptions[i]!.tree!.parentId!)).toBe(true);
    }
  });

  it("preserves rewound mid-tree isCurrent, active ancestors, and connected forward branches without orphan subtrees", () => {
    // Spine 0..4999 where isCurrent is rewound to 1200, plus a 10,000-node abandoned side branch off node 50.
    const spine = makeLinearTree(5_000, 1_200);
    // Mark 1201..4999 as forward active-path continuation or forward branch
    const sideBranch: RuntimeSlashCommandOption[] = Array.from({ length: 10_000 }, (_, i) => ({
      value: `side-${i}`,
      label: `旁支节点 ${i}`,
      description: "assistant",
      tree: {
        parentId: i === 0 ? "entry-50" : `side-${i - 1}`,
        entryType: "message",
        role: "assistant",
        defaultHidden: false,
        isCurrent: false,
        isOnActivePath: false,
      },
    }));
    const combined = [...spine.slice(0, 51), ...sideBranch, ...spine.slice(51)];
    const sliced = boundTreeOptions(combined, 1_000);

    expect(sliced).toHaveLength(1_000);
    expect(sliced.some(opt => opt.value === "entry-1200" && opt.tree?.isCurrent === true)).toBe(true);
    // Forward child entry-1201 and backward parent entry-1199 must both survive
    expect(sliced.some(opt => opt.value === "entry-1199")).toBe(true);
    expect(sliced.some(opt => opt.value === "entry-1201")).toBe(true);

    // Verify single-root connectivity: exactly 1 node in sliced has a parentId outside sliced!
    const keptIds = new Set(sliced.map(opt => opt.value));
    const rootsInWindow = sliced.filter(opt => opt.tree?.parentId == null || !keptIds.has(opt.tree.parentId));
    expect(rootsInWindow).toHaveLength(1);

    // Verify original preorder relative ordering is preserved
    const indexInOriginal = new Map(combined.map((opt, idx) => [opt.value, idx]));
    for (let i = 1; i < sliced.length; i += 1) {
      expect(indexInOriginal.get(sliced[i]!.value)!).toBeGreaterThan(indexInOriginal.get(sliced[i - 1]!.value)!);
    }
  });

  it("trims oversized /fork (tail) and /resume (head) select lists and pathological command descriptions", () => {
    const forkOpts = Array.from({ length: 15_000 }, (_, i) => ({
      value: `u-${i}`,
      label: `用户提问 ${i} ${"内容".repeat(40)}`,
    }));
    const resumeOpts = Array.from({ length: 15_000 }, (_, i) => ({
      value: `sess-${i}`,
      label: `会话标题 ${i} ${"详情".repeat(40)}`,
    }));
    const bounded = boundRuntimeCapabilities({
      commands: [
        { name: "fork", source: "builtin", argument: { kind: "select", required: true, options: forkOpts } },
        { name: "resume", source: "builtin", argument: { kind: "select", required: true, options: resumeOpts } },
      ],
    });
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(MAX_RUNTIME_CAPABILITIES_BYTES);
    const forkKept = bounded.commands.find(c => c.name === "fork")?.argument?.options ?? [];
    const resumeKept = bounded.commands.find(c => c.name === "resume")?.argument?.options ?? [];
    // fork keeps newest tail; resume keeps newest-first head
    expect(forkKept.at(-1)?.value).toBe("u-14999");
    expect(resumeKept[0]?.value).toBe("sess-0");

    // Pathological command description flood
    const hugeSkills: RuntimeCapabilities = {
      commands: [
        { name: "quit", source: "builtin", description: "Quit" },
        ...Array.from({ length: 1_500 }, (_, i) => ({
          name: `skill-${i}`,
          source: "skill" as const,
          description: "超长技能说明".repeat(400),
        })),
      ],
    };
    const fallback = boundRuntimeCapabilities(hugeSkills, 128 * 1024);
    expect(Buffer.byteLength(JSON.stringify(fallback), "utf8")).toBeLessThanOrEqual(128 * 1024);
    expect(fallback.commands.some(c => c.name === "quit")).toBe(true);

    // Exact tight budget edge case (maxBytes = 256 bytes)
    const tightFallback = boundRuntimeCapabilities(hugeSkills, 256);
    expect(Buffer.byteLength(JSON.stringify(tightFallback), "utf8")).toBeLessThanOrEqual(256);
  });
});
