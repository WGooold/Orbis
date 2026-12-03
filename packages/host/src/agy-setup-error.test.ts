import { describe, expect, it } from "vitest";
import { AcpCleanupError, AcpResponseError } from "./acp-client.js";
import { AgyCliIncompatibleError, AgyCliMissingError, AgyCredentialRejectedError, AgyProfileLockedError } from "./agy-client.js";
import { AgyInvalidLoginCodeError, AgyLoginExpiredError, AgyLoginStartError } from "./agy-login.js";
import { AGY_SETUP_ERROR_CODES, classifyAgySetupError } from "./agy-setup-error.js";

describe("AGY-19 setup and login error classification", () => {
  it("maps lock, CLI, pre-login, code format and auth rejection failures without echoing secret text", () => {
    expect(classifyAgySetupError("agy.setup.login.start", new AgyProfileLockedError())).toBe("profileBusy");
    expect(classifyAgySetupError("agy.setup.login.start", new AcpCleanupError("stuck", 1234))).toBe("profileBusy");
    expect(classifyAgySetupError("agy.setup.login.start", new AgyCliMissingError())).toBe("cliMissing");
    expect(classifyAgySetupError("agy.setup.login.start", new AgyCliIncompatibleError("old version"))).toBe("cliIncompatible");
    expect(classifyAgySetupError("agy.setup.login.start", new AgyLoginStartError("link timeout"))).toBe("loginStartFailed");
    expect(classifyAgySetupError("agy.setup.login.start", new Error("请先在 Host 本机停用 Antigravity CLI"))).toBe("agentEnabled");
    expect(classifyAgySetupError("agy.setup.login.start", new Error("Antigravity 登录流程已在进行"))).toBe("loginBusy");
    expect(classifyAgySetupError("agy.setup.login.start", new Error("unexpected internal failure secret-token-xyz"))).toBe("loginStartFailed");
    expect(classifyAgySetupError("agy.setup.login.complete", new AgyInvalidLoginCodeError())).toBe("invalidCode");
    expect(classifyAgySetupError("agy.setup.login.complete", new AgyLoginExpiredError("expired"))).toBe("loginExpired");
    expect(classifyAgySetupError("agy.setup.login.complete", new AgyProfileLockedError())).toBe("profileBusy");
    expect(classifyAgySetupError("agy.setup.login.complete", new Error("Antigravity CLI 未确认 Google 登录"))).toBe("loginFailed");
    expect(classifyAgySetupError("agy.setup.login.start", new AcpResponseError(-32000))).toBe("loginFailed");
    expect(classifyAgySetupError("agy.setup.verify", new AgyCredentialRejectedError())).toBe("rejected");
    for (const code of AGY_SETUP_ERROR_CODES) expect(code).toMatch(/^[A-Za-z]+$/);
  });
});
