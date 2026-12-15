import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DISPLAY_PROJECTION_VERSION, RuntimeEventSchema, selectSessionSyncSnapshot, type ChatMessage, type RuntimeEvent } from "@orbis/protocol";
import { DeviceMessageRendering } from "./device-message-rendering.js";
import { MessageFileReferences } from "./message-file-references.js";

const cwd = process.cwd();
const native = ':codex-file-citation{path="doc/final answer.md" purpose=output}';
const assistant = (text = native): ChatMessage => ({ messageId: "m1", role: "assistant", timestamp: 1, content: [{ type: "text", text }] });
function renderer() {
  const engine = new DeviceMessageRendering(new MessageFileReferences());
  return (event: RuntimeEvent, rich: boolean, observed = false, codex = true) => {
    if (observed) engine.observe("runtime", event);
    const envelope = engine.project(rich ? "phone" : "old", { type: "runtime.event", runtimeId: "runtime", event }, { rich, codex, cwd });
    return RuntimeEventSchema.parse((envelope as { event: unknown }).event);
  };
}

describe("MSG-RENDER-01 device message rendering", () => {
  it("gates rich blocks and does not treat another backend's Markdown as a Codex directive", () => {
    const render = renderer(), event = { type: "message.finished", message: assistant() } as const;
    expect(render(event, true)).toMatchObject({ message: { content: [{ type: "render", renderKind: "file_reference", text: "final answer.md",
      file: { fileName: "final answer.md", referenceId: expect.stringMatching(/^orbis-message-file:[a-f0-9]{64}$/) } }] } });
    expect(render(event, false)).toEqual({ ...event, message: assistant("final answer.md") });
    expect(render(event, true, false, false)).toEqual(event);
  });

  it("uses the output file card for an available image path, with no path or action for older clients", () => {
    const engine = new DeviceMessageRendering(new MessageFileReferences());
    const message: ChatMessage = { ...assistant(), content: [{ type: "render", renderKind: "codex_generated_image", text: "生成图片暂不可显示" }] };
    const envelope = { type: "runtime.event", runtimeId: "runtime", event: { type: "message.finished", message } };
    const path = join(cwd, "image.png");
    const project = (rich: boolean, generatedImagePath?: () => string) => engine.project("phone", envelope, { codex: true, rich, ...(generatedImagePath ? { generatedImagePath } : {}) });
    expect(project(true, () => path)).toMatchObject({ event: { message: { content: [{ type: "render", renderKind: "file_reference", purpose: "output",
      text: "image.png", file: { fileName: "image.png", referenceId: expect.stringMatching(/^orbis-message-file:/) } }] } } });
    expect(JSON.stringify(project(true, () => path))).not.toContain(path);
    expect(project(true)).toEqual(envelope);
    expect(project(false, () => path)).toMatchObject({ event: { message: { content: [{ type: "text", text: "生成图片暂不可显示" }] } } });
  });

  it("withholds split directives even when no device saw the beginning; repeated projection does not append twice", () => {
    const render = renderer();
    const first = { type: "message.delta", messageId: "m1", delta: "Look here: :codex-file" } as const;
    expect(render(first, false, true)).toMatchObject({ delta: "Look here: " });
    const second = { type: "message.delta", messageId: "m1", delta: '-citation{path="file.txt:3"} done.' } as const;
    expect(render(second, true, true)).toMatchObject({ delta: "file.txt:3 done." });
    expect(render(second, false)).toMatchObject({ delta: "file.txt:3 done." });
  });

  it("projects history, live patches and explicit entries without changing the source batch", () => {
    const message = assistant();
    const entry = { entryId: "m1", parentId: null, type: "message", timestamp: "2026-11-19T00:00:00Z", data: { message } };
    const history = selectSessionSyncSnapshot([entry], "session", "m1", { sessionId: "session", syncId: "s", range: "preview" });
    const before = structuredClone(history);
    expect(renderer()(history, true)).toMatchObject({ display: { projectionVersion: DISPLAY_PROJECTION_VERSION,
      entries: [{ message: { content: [{ type: "render" }] } }] } });
    expect(renderer()(history, false)).toMatchObject({ display: { projectionVersion: 3,
      entries: [{ message: { content: [{ type: "text", text: "final answer.md" }] } }] } });
    expect(history).toEqual(before);
    const patch = { type: "session.patch", sessionId: "session", source: { epoch: "a", seq: 2, ready: true }, baseSeq: 1, seq: 2,
      checkpointId: "a:2", head: { leafId: "m1" }, headCompleteness: "complete", live: { complete: true, tools: [], turn: null,
        messages: [{ message: assistant("text :codex-file-citation{path="), finished: false, contentComplete: false }] } } as const;
    expect(renderer()(RuntimeEventSchema.parse(patch), true)).toMatchObject({ live: { messages: [{ message: assistant("text ") }] } });
    expect(renderer()({ type: "session.entry.result", requestId: "r", entryId: "m1", entry }, false)).toMatchObject({ entry: { data: { message: assistant("final answer.md") } } });
  });

  // SC121: classify on completed explicit file destinations, not textual hints or streaming/tool output.
  it("projects workspace deliveries once and leaves non-files and external locations alone", () => {
    const render = renderer();
    const text = ["[报告](reports/summary.pdf)", "![截图](./shot.png)", "[重复](shot.png)",
      `[同一张图](<${pathToFileURL(join(cwd, "shot.png")).href}>)`, "[视频](./clip.mp4)", "[表格](data.xlsx)",
      "[完整产物](bundle.zip)", "只是提到 image.jpeg", "`[代码](inside.txt)`", "```md\n[示例](code.png)\n```",
      "<span>[片段](tag.pdf)</span>", "[外链](https://example.invalid/foreign.pdf)", "[虚拟沙箱](sandbox:/mnt/data/output.pdf)",
      "[父目录](%2e%2e/private.pdf)", `[外部路径](<${pathToFileURL(resolve(cwd, "../external.pdf")).href}>)`,
      "![数据](data:image/png;base64,AAAB)", "[站外](//example.invalid/demo.mp4)"].join("\n\n");
    const event = { type: "message.finished", message: assistant(text) } as const;
    const result = render(event, true, false, false);
    expect(result.type).toBe("message.finished");
    if (result.type !== "message.finished") throw new Error("expected completed reply");
    expect(result.message.content.filter(block => block.type === "render").map(block => block.file?.fileName))
      .toEqual(["summary.pdf", "shot.png", "clip.mp4", "data.xlsx", "bundle.zip"]);
    expect(result.message.content[0]).toEqual(event.message.content[0]);
    expect(render(event, false, false, false)).toEqual(event);
    expect(render({ ...event, type: "message.started" }, true, false, false)).toEqual({ ...event, type: "message.started" });
    expect(render({ ...event, message: { ...event.message, role: "user" } }, true, false, false)).toEqual({ ...event, message: { ...event.message, role: "user" } });
    expect(render({ ...event, message: { ...event.message, role: "tool" } }, true, false, false)).toEqual({ ...event, message: { ...event.message, role: "tool" } });
  });

  it("preserves file identities across history and avoids duplicate output cards, without hiding source citations", () => {
    const render = renderer();
    const message = assistant(':codex-file-citation{path="doc/summary.pdf" purpose=output}\n[报告](doc/summary.pdf)\n' +
      ':codex-file-citation{path="notes.txt" purpose=source}\n[notes](notes.txt)');
    const event = { type: "message.finished", message } as const;
    const live = render(event, true);
    if (live.type !== "message.finished") throw new Error("expected finished reply");
    const output = live.message.content.filter(block => block.type === "render");
    expect(output.map(block => block.file?.fileName)).toEqual(["summary.pdf", "notes.txt"]);
    const entry = { entryId: "m1", parentId: null, type: "message", timestamp: "2026-11-21T00:00:00Z", data: { message } };
    const history = selectSessionSyncSnapshot([entry], "session", "m1", { sessionId: "session", syncId: "s", range: "preview" });
    expect(render(history, true)).toMatchObject({ display: { entries: [{ message: live.message }] } });
    expect(render({ type: "session.entry.result", requestId: "r", entryId: "m1", entry }, true))
      .toMatchObject({ entry: { data: { message: live.message } } });
  });

  it("projects Bot upload cards in both history views, replaces Codex image placeholders and downgrades to filenames", () => {
    const runtimeId = "orbis-bot:reviewer";
    const image = join(cwd, ".orbis-uploads", "b".repeat(64), "screen.png");
    const message: ChatMessage = {
      messageId: "u", role: "user", timestamp: 1, content: [
        { type: "text", text: `看图\n\n附件路径：\n${image}` },
        { type: "render", renderKind: "image", text: "图片内容暂不可显示" },
      ],
    };
    const engine = new DeviceMessageRendering(new MessageFileReferences());
    const project = (event: RuntimeEvent, rich = true) => {
      const wire = engine.project("phone", { type: "runtime.event", runtimeId, event }, { rich, codex: false, cwd });
      expect(JSON.stringify(wire)).not.toContain(".orbis-uploads");
      return RuntimeEventSchema.parse((wire as { event: unknown }).event);
    };
    const entry = { entryId: "u", parentId: null, type: "message", timestamp: new Date(1).toISOString(), data: { message } };
    const history = selectSessionSyncSnapshot([entry], runtimeId, "u", { sessionId: runtimeId, syncId: "s", range: "preview" });
    const started = project({ type: "message.started", message });
    if (started.type !== "message.started") throw new Error("missing start");
    const { content } = started.message;
    expect(content).toMatchObject([
      { type: "text", text: "看图" },
      { type: "render", renderKind: "file_reference", file: { fileName: "screen.png", referenceId: expect.stringMatching(/^orbis-message-file:/) } },
    ]);
    expect(project(history)).toMatchObject({
      display: { entries: [{ message: { content } }] }, entries: [{ data: { message: { content } } }],
    });
    expect(project(history, false)).toMatchObject({
      display: { entries: [{ message: { content: [{ type: "text", text: "看图" }, { type: "text", text: "screen.png" }] } }] },
    });
    expect(project({ type: "session.entry.result", requestId: "r", entryId: "u", entry }))
      .toMatchObject({ entry: { data: { message: { content } } } });
    expect(history.entries[0]?.data.message).toMatchObject({ content: [{ text: expect.stringContaining(image) }, { renderKind: "image" }] });
  });

  // CHAT-IMAGE-THUMB-01: staged user uploads project into render file_reference blocks while arbitrary paths stay text.
  it("projects staged user uploads across Codex/Claude/DSH, legacy AGY, and Pi without leaking raw paths", () => {
    const render = renderer();
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const uploadA = join(cwd, ".orbis-uploads", shaA, "screen.png");
    const uploadB = join(cwd, ".orbis-uploads", shaB, "notes.pdf");

    const standardUser: ChatMessage = {
      messageId: "u1", role: "user", timestamp: 2,
      content: [{ type: "text", text: `看看这两张\n\n附件路径：\n${uploadA}\n${uploadB}` }],
    };
    const projectedStandard = render({ type: "message.finished", message: standardUser }, true, false, false);
    expect(projectedStandard).toMatchObject({
      type: "message.finished",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看看这两张" },
          { type: "render", renderKind: "file_reference", text: "screen.png", file: { fileName: "screen.png", referenceId: expect.stringMatching(/^orbis-message-file:[a-f0-9]{64}$/) } },
          { type: "render", renderKind: "file_reference", text: "notes.pdf", file: { fileName: "notes.pdf", referenceId: expect.stringMatching(/^orbis-message-file:[a-f0-9]{64}$/) } },
        ],
      },
    });
    expect(JSON.stringify(projectedStandard)).not.toContain(uploadA);
    // Legacy client without rich rendering keeps original plain text.
    expect(render({ type: "message.finished", message: standardUser }, false, false, false)).toEqual({
      type: "message.finished", message: standardUser,
    });

    // Legacy AGY JSON array suffix format.
    const legacyAgyUser: ChatMessage = {
      messageId: "u2", role: "user", timestamp: 3,
      content: [{ type: "text", text: `帮我看下\n\nAttachments (local paths): ${JSON.stringify([uploadA])}` }],
    };
    expect(render({ type: "message.finished", message: legacyAgyUser }, true, false, false)).toMatchObject({
      message: {
        content: [
          { type: "text", text: "帮我看下" },
          { type: "render", renderKind: "file_reference", text: "screen.png", file: { fileName: "screen.png" } },
        ],
      },
    });

    // Pi separate `[附件] <path>` part format.
    const piUser: ChatMessage = {
      messageId: "u3", role: "user", timestamp: 4,
      content: [{ type: "text", text: "看图" }, { type: "text", text: `[附件] ${uploadA}` }],
    };
    expect(render({ type: "message.finished", message: piUser }, true, false, false)).toMatchObject({
      message: {
        content: [
          { type: "text", text: "看图" },
          { type: "render", renderKind: "file_reference", text: "screen.png", file: { fileName: "screen.png" } },
        ],
      },
    });

    // Live (unfinished) user message in session.patch is also projected immediately without raw paths.
    const livePatch = RuntimeEventSchema.parse({
      type: "session.patch", sessionId: "session", source: { epoch: "a", seq: 2, ready: true }, baseSeq: 1, seq: 2,
      checkpointId: "a:2", head: { leafId: null }, headCompleteness: "complete",
      live: { complete: true, tools: [], turn: null, messages: [{ message: standardUser, finished: false, contentComplete: false }] },
    });
    expect(render(livePatch, true, false, false)).toMatchObject({
      live: { messages: [{ message: { content: [{ type: "text", text: "看看这两张" }, { type: "render", text: "screen.png" }, { type: "render", text: "notes.pdf" }] } }] },
    });

    // Arbitrary paths outside `.orbis-uploads/<sha256>/` are never promoted to file references.
    const unsafeUser: ChatMessage = {
      messageId: "u4", role: "user", timestamp: 5,
      content: [{ type: "text", text: `check\n\n附件路径：\n${join(cwd, "secret.png")}` }],
    };
    expect(render({ type: "message.finished", message: unsafeUser }, true, false, false)).toEqual({
      type: "message.finished", message: unsafeUser,
    });

    // Assistant output images in additional raster formats (webp/gif) also emit file_reference cards.
    const webpReply = render({ type: "message.finished", message: assistant("![动图](preview/demo.webp)") }, true, false, false);
    expect(webpReply).toMatchObject({
      message: {
        content: [
          { type: "text", text: "![动图](preview/demo.webp)" },
          { type: "render", renderKind: "file_reference", purpose: "output", text: "demo.webp", file: { fileName: "demo.webp" } },
        ],
      },
    });
  });
});
