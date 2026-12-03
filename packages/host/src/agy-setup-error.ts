import { AcpCleanupError, AcpResponseError } from "./acp-client.js";
import { AgyCliIncompatibleError, AgyCliMissingError, AgyCredentialRejectedError, AgyProfileLockedError } from "./agy-client.js";
import { AgyInvalidLoginCodeError, AgyLoginExpiredError, AgyLoginStartError } from "./agy-login.js";

export const AGY_SETUP_ERROR_CODES = [
  "profileBusy",
  "agentEnabled",
  "loginBusy",
  "cliMissing",
  "cliIncompatible",
  "loginStartFailed",
  "loginExpired",
  "invalidCode",
  "invalid",
  "rejected",
  "unavailable",
  "loginFailed",
  "applyError",
] as const;

export type AgySetupErrorCode = typeof AGY_SETUP_ERROR_CODES[number];

/**
 * AGY-15 / AGY-16: never serialize raw exception messages across the desktop credential bridge.
 * Map known failure classes to a closed set of status codes so Qt can display the accurate cause.
 */
export function classifyAgySetupError(method: string, error: unknown): AgySetupErrorCode {
  if (error instanceof AgyProfileLockedError || error instanceof AcpCleanupError) return "profileBusy";
  if (error instanceof AgyCliMissingError) return "cliMissing";
  if (error instanceof AgyCliIncompatibleError) return "cliIncompatible";
  if (error instanceof AgyInvalidLoginCodeError) return "invalidCode";
  if (error instanceof AgyLoginExpiredError) return "loginExpired";
  if (error instanceof AgyLoginStartError) return "loginStartFailed";
  if (error instanceof AgyCredentialRejectedError || error instanceof AcpResponseError && error.code === -32000) {
    return method.startsWith("agy.setup.login.") ? "loginFailed" : "rejected";
  }
  const message = error instanceof Error ? error.message : "";
  if (message === "请先在 Host 本机停用 Antigravity CLI") return "agentEnabled";
  if (message === "Antigravity 登录流程已在进行" || message === "请先取消进行中的登录") return "loginBusy";
  if (message === "没有待完成的 Antigravity 登录") return "loginExpired";
  if (message === "Google 登录设置无效" || message === "Antigravity CLI 认证设置无效" || message === "当前不是 Google 登录方式") return "invalid";
  if (message === "Antigravity CLI 专用目录已被占用") return "profileBusy";
  if (message === "未找到 Antigravity CLI；请使用 Host 可见的安装路径") return "cliMissing";
  if (message === "Antigravity CLI 专用目录或进程不可用" || message === "Antigravity CLI 设置不可用") return "unavailable";
  if (method === "agy.setup.login.start") {
    if (message.includes("未确认") || message === "Antigravity ACP rejected the request") return "loginFailed";
    return "loginStartFailed";
  }
  if (method === "agy.setup.login.complete") return "loginFailed";
  if (method === "agy.setup.retry" || method === "agy.setup.verify") return "unavailable";
  return "applyError";
}
