import { execFile, type ExecFileOptions } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32");
const powershell = join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");

// Only fixed, local messages may reach the desktop. In particular, execFile errors include argv.
export class AdminError extends Error {}

/** Public connection parameters. The pin is the Host's *public* certificate, not a credential. */
export interface AdminEndpoint {
  port: number;
  cert: string;
  ticketPath: string;
}

export async function isAdministrator(): Promise<boolean> {
  if (process.platform === "darwin") return process.getuid?.() === 0;
  if (process.platform !== "win32") return false;
  const check = "$ErrorActionPreference = 'Stop'; $p = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); " +
    "$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)";
  return exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", check], { windowsHide: true, timeout: 5_000 })
    .then(({ stdout }) => stdout.trim() === "True", () => false);
}

/** Windows ignores POSIX modes. Limit the ticket directory before writing anything into it,
 * even if a custom Host state directory inherits a shared ACL. The UAC account may differ. */
export async function protectTicketDirectory(path: string, signal: AbortSignal): Promise<void> {
  if (process.platform !== "win32") return;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$acl = [Security.AccessControl.DirectorySecurity]::new()",
    "$acl.SetAccessRuleProtection($true, $false)",
    "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))",
    "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($admins, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))",
    "[IO.Directory]::SetAccessControl($env:ORBIS_TICKET_DIR, $acl)",
  ].join("\n");
  await exec(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 5_000, cwd: system32, signal,
    env: { SystemRoot: process.env.SystemRoot, PATH: system32, ORBIS_TICKET_DIR: path },
  });
}

/** The only entry point that prompts. No MCP tool name, arguments or user-supplied command enters this launcher. */
export async function launchAdminWorker(endpoint: AdminEndpoint, signal: AbortSignal,
  platform = process.platform,
  run: (program: string, args: string[], options: ExecFileOptions) => Promise<unknown> = exec): Promise<void> {
  const entry = fileURLToPath(new URL("./admin-worker.js", import.meta.url));
  const descriptor = Buffer.from(JSON.stringify(endpoint)).toString("base64url");
  try {
    if (platform === "darwin") {
      // Use argv + quoted form, including for the bundled Node path. Redirect all three streams
      // so the authorization dialog does not have to live as long as the worker.
      await run("/usr/bin/osascript", ["-e", "on run argv", "-e",
        'do shell script ("/usr/bin/env -i HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin " & quoted form of (item 1 of argv) & " " & quoted form of (item 2 of argv) & " " & quoted form of (item 3 of argv) & " </dev/null >/dev/null 2>&1 &") with administrator privileges',
        "-e", "end run", process.execPath, entry, descriptor], { signal });
    } else if (platform === "win32") {
      // Start-Process joins ArgumentList with spaces. Pass a single string with the path
      // double-quoted; use environment variables as data, not PowerShell source code.
      const script = [
        `$arguments = '"' + $env:ORBIS_WORKER + '" ' + $env:ORBIS_ENDPOINT`,
        "try { Start-Process -FilePath $env:ORBIS_NODE -ArgumentList $arguments -WorkingDirectory $env:SystemRoot -Verb RunAs -WindowStyle Hidden -ErrorAction Stop }",
        "catch { for ($e = $_.Exception; $null -ne $e; $e = $e.InnerException) { if ($e.NativeErrorCode -eq 1223) { exit 1223 } }; exit 1 }",
      ].join("\n");
      const { SystemRoot, USERPROFILE, LOCALAPPDATA, TEMP, TMP } = process.env;
      await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, signal, cwd: system32,
        env: { SystemRoot, USERPROFILE, LOCALAPPDATA, TEMP, TMP, PATH: system32,
          ORBIS_NODE: process.execPath, ORBIS_WORKER: entry, ORBIS_ENDPOINT: descriptor },
      });
    } else {
      throw new AdminError("仅 macOS 和 Windows 支持系统管理员授权");
    }
  } catch (error) {
    if (error instanceof AdminError) throw error;
    const failure = error as { code?: number; stderr?: string };
    if (failure.code === 1223 || failure.stderr?.includes("-128")) throw new AdminError("已取消系统管理员授权");
    throw new AdminError("系统管理员授权失败，请检查系统权限后重试");
  }
}
