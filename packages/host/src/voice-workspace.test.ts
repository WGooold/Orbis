import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROTOCOL_VERSION } from "@orbis/protocol";
import { describe, expect, it } from "vitest";

import {
  isSafeVoiceContextPath,
  parseVoiceWorkspaceRequest,
  readVoiceWorkspaceContext,
} from "./voice-workspace.js";

describe("ADR-0124 voice workspace symbol context", () => {
  it("validates voice.workspace.request strictly and rejects arbitrary path injection", () => {
    expect(
      parseVoiceWorkspaceRequest({
        type: "voice.workspace.request",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-1",
        runtimeId: "rt-1",
      }),
    ).toEqual({
      type: "voice.workspace.request",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-1",
      runtimeId: "rt-1",
    });

    expect(
      parseVoiceWorkspaceRequest({
        type: "voice.workspace.request",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-2",
      }),
    ).toEqual({
      type: "voice.workspace.request",
      protocolVersion: PROTOCOL_VERSION,
      requestId: "req-2",
    });

    // Reject phone-supplied cwd or unknown keys
    expect(
      parseVoiceWorkspaceRequest({
        type: "voice.workspace.request",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "req-3",
        cwd: "/etc",
      }),
    ).toBeUndefined();
  });

  it("filters out sensitive secret/credential/key filenames while keeping normal code files", () => {
    expect(isSafeVoiceContextPath("ios/Orbis/Orbis/VoiceInputController.swift")).toBe(true);
    expect(isSafeVoiceContextPath("packages/host/src/host-service.ts")).toBe(true);
    expect(isSafeVoiceContextPath("package.json")).toBe(true);

    expect(isSafeVoiceContextPath(".env")).toBe(false);
    expect(isSafeVoiceContextPath(".env.production")).toBe(false);
    expect(isSafeVoiceContextPath("config/client_secret.json")).toBe(false);
    expect(isSafeVoiceContextPath("certs/server.pem")).toBe(false);
    expect(isSafeVoiceContextPath("orbis-signing.keychain-db")).toBe(false);
    expect(isSafeVoiceContextPath("keys/api_token.ts")).toBe(false);
    expect(isSafeVoiceContextPath("id_ed25519")).toBe(false);
  });

  it("harvests sanitized git filenames, branches, and package manager from a workspace directory", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "orbis-voice-ws-"));
    try {
      mkdirSync(path.join(tmp, "src"), { recursive: true });
      writeFileSync(path.join(tmp, "package.json"), "{}");
      writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(tmp, ".env.local"), "API_KEY=do_not_expose\n");
      writeFileSync(path.join(tmp, "src", "VoiceInputController.swift"), "// swift\n");
      writeFileSync(path.join(tmp, "src", "secret_tokens.json"), "{}\n");

      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
      execFileSync("git", ["init", "-b", "feat/voice-pipeline"], { cwd: tmp, env, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, env, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, env, stdio: "ignore" });
      execFileSync("git", ["add", "."], { cwd: tmp, env, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, env, stdio: "ignore" });

      const ctx = await readVoiceWorkspaceContext(tmp, false);
      expect(ctx.packageManager).toBe("pnpm");
      expect(ctx.files).toContain("package.json");
      expect(ctx.files).toContain("VoiceInputController.swift");
      expect(ctx.files).not.toContain(".env.local");
      expect(ctx.files).not.toContain("secret_tokens.json");
      expect(ctx.branches).toContain("feat/voice-pipeline");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
