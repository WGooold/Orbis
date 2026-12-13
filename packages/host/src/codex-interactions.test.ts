import { describe, expect, it } from "vitest";
import { RuntimeEventSchema } from "@orbis/protocol";
import { codexDecline, prepareCodexInteraction } from "./codex-interactions.js";
import { codexPermissions } from "./codex-permissions.js";

const base = { runtimeId: "codex:thread-1", requestId: "mobile-request", extensionId: "codex", expiresAt: Date.now() + 300_000 };
const commandMethod = "item/commandExecution/requestApproval";

describe("Codex interaction wire contracts", () => {
  it("shows complete string commands, reasons and permission scope and only offers advertised decisions", () => {
    const interaction = prepareCodexInteraction(commandMethod, { command: "Get-Content D:/private/file",
      reason: "Read requested report", cwd: "D:/repo", additionalPermissions: { fileSystem: { read: ["D:/private"] } },
      availableDecisions: ["decline", "acceptForSession"],
    }, base);
    expect(interaction.request.argumentSummary).toBe("Get-Content D:/private/file");
    expect(interaction.request.description).toContain("D:/private");
    expect(interaction.request.description).toContain("Read requested report");
    expect(interaction.decode({ kind: "select", value: "1" })).toEqual({ decision: "acceptForSession" });
    expect(() => interaction.decode({ kind: "confirm", value: true })).toThrow();
    expect(() => interaction.decode({ kind: "select", value: "2" })).toThrow();
    expect(RuntimeEventSchema.safeParse({ type: "interaction.requested", request: interaction.request }).success).toBe(true);
  });

  it("preserves full long commands and includes the pending file diff", () => {
    const command = "Write-Output " + "a".repeat(5000);
    const long = prepareCodexInteraction(commandMethod, { command }, base);
    expect(long.request.description).toContain(command);
    const file = prepareCodexInteraction("item/fileChange/requestApproval", { grantRoot: "D:/shared" }, base,
      { changes: [{ path: "D:/shared/file", diff: "-old\n+new" }] });
    expect(file.request.argumentSummary).toContain("D:/shared/file");
    expect(file.request.description).toContain("D:/shared");
  });

  it("round-trips command and network rules without trusting phone-supplied rule content", () => {
    const decision = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "example.com", action: "allow" } } };
    const interaction = prepareCodexInteraction(commandMethod, {
      networkApprovalContext: { host: "example.com", protocol: "https", port: 443 }, availableDecisions: [decision, "decline"],
    }, base);
    expect(interaction.request.title).toBe("批准网络访问");
    expect(interaction.request.description).toContain("https://example.com:443");
    expect(interaction.decode({ kind: "select", value: "0" })).toEqual({ decision });
  });

  it("grants exactly requested permissions for the chosen scope, and refuses with an empty grant", () => {
    const permissions = { network: { enabled: true }, fileSystem: { write: ["D:/output"] } };
    const interaction = prepareCodexInteraction("item/permissions/requestApproval", { permissions }, base);
    expect(interaction.decode({ kind: "select", value: "0" })).toEqual({ permissions, scope: "turn" });
    expect(interaction.decode({ kind: "select", value: "1" })).toEqual({ permissions, scope: "session" });
    expect(interaction.decode({ kind: "select", value: "2" })).toEqual({ permissions: {}, scope: "turn" });
    expect(interaction.decode({ kind: "cancel" })).toEqual(interaction.decline);
  });

  it("maps a mixed questionnaire to Codex answers, including free text and secret fields", () => {
    const interaction = prepareCodexInteraction("item/tool/requestUserInput", { questions: [
      { id: "scope", header: "Scope", question: "Where?", isOther: true, options: [{ label: "Local", description: "Here" }] },
      { id: "token", header: "Token", question: "Token?", isSecret: true, options: null },
    ] }, base);
    expect(RuntimeEventSchema.safeParse({ type: "interaction.requested", request: interaction.request }).success).toBe(true);
    expect(interaction.request).toMatchObject({ kind: "questionnaire", questions: [{ id: "scope" }, { id: "token", secret: true, options: [], allowOther: true }] });
    expect(interaction.decode({ kind: "questionnaire", answers: [
      { id: "token", values: [], other: "secret-example" }, { id: "scope", values: ["0"] },
    ] })).toEqual({ answers: { scope: { answers: ["Local"] }, token: { answers: ["secret-example"] } } });
    expect(() => interaction.decode({ kind: "questionnaire", answers: [{ id: "scope", values: ["unknown"] }] })).toThrow();
    expect(interaction.decode({ kind: "cancel" })).toEqual({ answers: {} });
  });

  // Synthetic app-server message-only form, not a captured Computer Use request.
  it("round-trips only the MCP persistence modes advertised for this request", () => {
    const form = (persist: unknown) => prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", serverName: "example", message: "Always allow?", environmentId: "test-environment",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist, tool_name: "example_tool",
        tool_params_display: [{ name: "app", display_name: "Application", value: "Editor" }], tool_params: { hidden: "ignored" } },
    }, base);
    const interaction = form(["always", "session", "always", "unknown"]);
    const request = interaction.request;
    expect(request.kind).toBe("select");
    if (request.kind !== "select") throw new Error("missing MCP choices");
    expect(request.options.map(o => o.label)).toEqual(["允许一次", "本会话允许", "始终允许 (Always Allow)", "取消"]);
    for (const detail of ["example_tool", "Application", "Editor", "test-environment"]) expect(request.description).toContain(detail);
    expect(request.description).not.toContain("ignored");
    expect(interaction.decode({ kind: "select", value: "0" })).toEqual({ action: "accept", content: null, _meta: null });
    for (const [value, persist] of [["1", "session"], ["2", "always"]] as const) {
      expect(interaction.decode({ kind: "select", value })).toEqual({ action: "accept", content: null, _meta: { persist } });
    }
    expect(interaction.decode({ kind: "select", value: "3" })).toMatchObject({ action: "cancel" });
    expect(interaction.decode({ kind: "cancel" })).toEqual({ action: "cancel", content: null, _meta: { codex_approval_cancellation_reason: "user" } });
    expect(() => interaction.decode({ kind: "confirm", value: true })).toThrow();
    expect(() => interaction.decode({ kind: "select", value: "always" })).toThrow();
    expect(form("always").decode({ kind: "select", value: "1" })).toMatchObject({ _meta: { persist: "always" } });
    for (const unsupported of [undefined, true, "ALWAYS", { always: true }]) {
      expect(form(unsupported).request).toMatchObject({ kind: "select", options: [{ label: "允许一次" }, { label: "取消" }] });
    }
  });

  // Only Codex's own Apps tool policy identifies the persisted connector/tool key.
  it("binds the advertised Always value to an unambiguous Apps tool, not text or registration names", () => {
    const request = (extra = {}, patch = {}, apps = new Map([["example", "app_test"]])) => prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", serverName: "codex_apps", threadId: "thread", turnId: "t", environmentId: null,
      message: "Always Allow", requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", source: "connector", connector_id: "app_test", tool_name: "example",
        persist: ["session", "always"], ...extra }, ...patch,
    }, base, undefined, apps);
    expect(request({}, {}, new Map()).mcpAlways).toBeUndefined();
    expect(request({}, {}, new Map([["example", "other"]])).mcpAlways).toBeUndefined();
    const interaction = request();
    expect(interaction.mcpAlways).toEqual({ server: "codex_apps", connector: "app_test", tool: "example", turnId: "t", value: "2" });
    expect(interaction.request.description).toContain("app_test");
    expect(interaction.decode({ kind: "select", value: interaction.mcpAlways!.value }))
      .toEqual({ action: "accept", content: null, _meta: { persist: "always" } });
    expect(request({ persist: "always" }).mcpAlways?.value).toBe("1");
    for (const bad of [{ persist: "session" }, { persist: "Always Allow" }, { persist: ["always", "always"] },
      { approvals_reviewer: "guardian" }, { codex_conversation_grant: true }, { link_id: "external" }, { connector_id: "" }, { connector_id: "a\nb" },
      { source: "user" }, { tool_name: null }, { codex_sensitive_action: true }, { codex_requires_user_input: true },
      { codex_approval_kind: "browser_auth" }, { scope: "unknown" }]) expect(request(bad).mcpAlways).toBeUndefined();
    for (const bad of [{ serverName: "example" }, { environmentId: "remote" }, { environmentId: undefined },
      { requestedSchema: { type: "object", properties: {}, required: "unknown" } }, { turnId: null }]) {
      expect(request({}, bad).mcpAlways).toBeUndefined();
    }
  });

  it("keeps real MCP fields as user answers, not persistence grants", () => {
    const form = prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", _meta: { persist: "always" }, requestedSchema: { type: "object", required: ["choice"],
        properties: { choice: { type: "string", oneOf: [{ title: "Always Allow", const: "native-value" }] } } },
    }, base);
    expect(form.request).toMatchObject({ kind: "questionnaire", questions: [{ options: [{ label: "Always Allow" }] }] });
    expect(form.decode({ kind: "questionnaire", answers: [{ id: "choice", values: ["0"] }] }))
      .toEqual({ action: "accept", content: { choice: "native-value" } });
  });

  it("elicitation forms validate typed values before returning MCP content", () => {
    const interaction = prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", serverName: "demo", message: "Set up the task", requestedSchema: {
        type: "object", required: ["enabled", "count"], properties: {
          enabled: { type: "boolean" }, count: { type: "integer", minimum: 1, maximum: 5 },
          color: { type: "string", enum: ["red", "blue"] },
        },
      },
    }, base);
    const answer = { kind: "questionnaire" as const, answers: [
      { id: "enabled", values: ["0"] }, { id: "count", values: [], other: "3" }, { id: "color", values: ["omit"] },
    ] };
    expect(interaction.decode(answer)).toEqual({ action: "accept", content: { enabled: true, count: 3 } });
    expect(() => interaction.decode({ ...answer, answers: answer.answers.map((a) => a.id === "count" ? { ...a, other: "99" } : a) })).toThrow("数值范围");
    expect(interaction.decode({ kind: "cancel" })).toEqual({ action: "cancel", content: null });
  });

  it("supports empty enum arrays while rejecting contradictory and undersized selections", () => {
    const form = (minItems?: number) => prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", requestedSchema: { type: "object", required: ["tags"], properties: {
        tags: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems },
      } },
    }, base);
    const answer = (values: string[]) => ({ kind: "questionnaire" as const, answers: [{ id: "tags", values }] });
    expect(form().decode(answer(["empty"]))).toEqual({ action: "accept", content: { tags: [] } });
    expect(() => form().decode(answer(["empty", "0"]))).toThrow("不能");
    expect(() => form(2).decode(answer(["empty"]))).toThrow("无效选项");
    expect(() => form(2).decode(answer(["0"]))).toThrow("选择数量");
    expect(form(2).decode(answer(["0", "1"]))).toEqual({ action: "accept", content: { tags: ["a", "b"] } });
  });

  it("rejects ambiguous duplicate question IDs and preserves special object field names", () => {
    const q = { id: "q", question: "Explain", options: null };
    expect(() => prepareCodexInteraction("item/tool/requestUserInput", { questions: [q, q] }, base)).toThrow("重复");
    const interaction = prepareCodexInteraction("mcpServer/elicitation/request", {
      mode: "form", requestedSchema: { type: "object", required: ["__proto__"],
        properties: { ["__proto__"]: { type: "string" } } },
    }, base);
    const result = interaction.decode({ kind: "questionnaire", answers: [{ id: "__proto__", values: [], other: "text" }] });
    expect(JSON.parse(JSON.stringify(result))).toEqual({ action: "accept", content: { ["__proto__"]: "text" } });
  });

  it("URL approval requires explicit completion and excludes non-web schemes", () => {
    const params = { mode: "url", serverName: "demo", message: "Connect", url: "https://example.com/connect" };
    const interaction = prepareCodexInteraction("mcpServer/elicitation/request", params, base);
    expect(interaction.request).toMatchObject({ externalUrl: params.url, confirmLabel: "我已完成网页操作" });
    expect(interaction.decode({ kind: "confirm", value: true })).toEqual({ action: "accept", content: null });
    expect(() => prepareCodexInteraction("mcpServer/elicitation/request", { ...params, url: "file:///C:/private" }, base)).toThrow();
    expect(codexDecline("mcpServer/elicitation/request")).toEqual({ action: "decline", content: null });
    expect(codexDecline("unknown")).toBeUndefined();
  });

  it("reports effective session permissions without guessing missing state", () => {
    expect(codexPermissions({})).toBeUndefined();
    expect(codexPermissions({ approvalPolicy: "never", sandbox: { type: "readOnly" }, approvalsReviewer: "user" }))
      .toMatchObject({ sandbox: "readOnly", approvalPolicy: "never", networkAccess: false, reviewer: "user" });
    expect(codexPermissions({ approvalPolicy: "on-request", sandboxPolicy: {
      type: "workspaceWrite", networkAccess: true, writableRoots: ["D:/repo"],
    }, activePermissionProfile: { id: ":workspace" } })).toMatchObject({ networkAccess: true, writableRoots: ["D:/repo"], profile: ":workspace" });
  });
});
