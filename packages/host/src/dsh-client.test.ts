import { afterEach, describe, expect, it, vi } from "vitest";
import { DshAcpClient, DshUnconfirmedError } from "./dsh-client.js";

const clients: DshAcpClient[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.stop(); });

async function fixture() {
  const script = `
    const readline = require("node:readline");
    const input = readline.createInterface({ input: process.stdin });
    let cancelled, prompt;
    const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    input.on("line", line => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") send(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, close: {} } } });
      if (frame.method === "session/prompt") prompt = frame.id;
      if (frame.method === "session/close") send(frame.id, {});
      if (frame.method === "$/cancel_request") {
        cancelled = frame.params.requestId;
        if (prompt) {
          send(cancelled, { ignored: true });
          send(prompt, { stopReason: "end_turn" });
        }
      }
      if (frame.method === "echo") {
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { text: "中文", cancelled } }) + "\\n");
        const split = bytes.indexOf(Buffer.from("中")) + 1;
        process.stdout.write(bytes.subarray(0, split));
        setTimeout(() => process.stdout.write(bytes.subarray(split)), 10);
      }
      if (frame.method === "invalid") process.stdout.write("not JSON\\n");
    });
  `;
  const client = await DshAcpClient.create({ cli: { command: process.execPath, prefixArgs: ["-e", script, "--"] }, timeoutMs: 5000 });
  clients.push(client);
  return client;
}

describe("DSH ACP transport", () => {
  it("reports pre-session approval immediately instead of hanging initialization", async () => {
    const script = `
      const input = require("node:readline").createInterface({ input: process.stdin });
      input.on("line", line => {
        const frame = JSON.parse(line);
        if (frame.method === "initialize") process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:"startup-approval",method:"workspace/approve",params:{}})+"\\n");
      });
    `;
    await expect(DshAcpClient.create({ cli: { command: process.execPath, prefixArgs: ["-e", script, "--"] }, timeoutMs: 1000 }))
      .rejects.toThrow("启动需要尚不支持的原生交互");
  });

  it("decodes UTF-8 across stdout chunks and cancels timed-out reads without losing the connection", async () => {
    const client = await fixture();
    await expect(client.request("session/list", {}, 30)).rejects.toThrow("超时");
    await expect(client.request("echo", {})).resolves.toEqual({ text: "中文", cancelled: 2 });
  });

  it("cancels only the timed-out mutation and leaves other sessions connected", async () => {
    const client = await fixture();
    client.onExit = vi.fn();
    const live = expect(client.request("session/prompt", { sessionId: "live" }, 0)).resolves.toEqual({ stopReason: "end_turn" });
    await expect(client.request("session/new", {}, 30)).rejects.toBeInstanceOf(DshUnconfirmedError);
    await live;
    expect(client.onExit).not.toHaveBeenCalled();
    await expect(client.request("echo", {})).resolves.toMatchObject({ cancelled: 3 });
  });

  it("releases a hanging prompt only on close of its own session", async () => {
    const client = await fixture();
    const pending = client.request("session/prompt", { sessionId: "live" }, 0);
    const rejected = expect(pending).rejects.toBeInstanceOf(DshUnconfirmedError);
    await client.request("session/close", { sessionId: "other" });
    expect(await Promise.race([pending, Promise.resolve("pending")])).toBe("pending");
    await client.request("session/close", { sessionId: "live" });
    await rejected;
    await expect(client.request("echo", {})).resolves.toMatchObject({ text: "中文" });
  });

  it("rejects pending work and closes on a malformed frame", async () => {
    const client = await fixture();
    await expect(client.request("invalid", {})).rejects.toThrow("无效的 ACP");
    await expect(client.request("echo", {})).rejects.toThrow("离线");
  });
});
