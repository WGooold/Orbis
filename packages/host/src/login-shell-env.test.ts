import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { githubCliEnvironment, mergeLoginEnvironment, mergeWindowsEnvironment, parseLoginEnvironment, readLoginShellEnvironment, recordGitHubCliShellContext, resetGitHubCliShellContextForTest } from "./login-shell-env.js";

const dirs: string[] = [];
afterEach(async () => { resetGitHubCliShellContextForTest(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe("login shell environment", () => {
  // SC82: GUI refresh retains explicit paths/config and adopts installer additions only.
  it("refreshes Windows paths without changing the selected runtime or retaining conflicting Path keys", () => {
    const target: NodeJS.ProcessEnv = { Path: '"C:\\chosen Node";C:\\Windows', USERPROFILE: "C:\\Users\\中文", CODEX_HOME: "C:\\explicit" };
    mergeWindowsEnvironment(target, { PATH: 'c:\\WINDOWS;%USERPROFILE%\\.pi\\agent\\bin', CODEX_HOME: "C:\\registry", DSH_HOME: "C:\\dsh" });
    expect(target.PATH).toBe("C:\\chosen Node;C:\\Windows;C:\\Users\\中文\\.pi\\agent\\bin");
    expect(target.Path).toBeUndefined();
    expect(target.CODEX_HOME).toBe("C:\\explicit");
    expect(target.DSH_HOME).toBe("C:\\dsh");
  });

  it("keeps PATH on the first refresh when Windows preserves the inherited Path spelling", () => {
    // Windows updates an existing variable without changing its original spelling.
    const target = new Proxy<NodeJS.ProcessEnv>({ Path: "D:\\agy\\bin" }, {
      set(env, key, value) {
        return Reflect.set(env, key === "PATH" && Object.hasOwn(env, "Path") ? "Path" : key, value);
      },
    });
    for (let pass = 0; pass < 2; pass++) {
      mergeWindowsEnvironment(target, { PATH: "D:\\tools;d:\\AGY\\bin" });
      expect(target.PATH).toBe("D:\\agy\\bin;D:\\tools");
      expect(Object.keys(target)).toEqual(["PATH"]);
    }
  });

  it("adopts agent homes and manager context used by native launchers", () => {
    const target: NodeJS.ProcessEnv = { PATH: "/host", CODEX_HOME: "/explicit" };
    mergeLoginEnvironment(target, { PATH: "/tools", CODEX_HOME: "/other", DSH_HOME: "/dsh", PI_MANAGED_INSTALL_ROOT: "/pi/install", FNM_MULTISHELL_PATH: "/fnm/session", HOMEBREW_PREFIX: "/custom/brew", CODEX_INSTALL_DIR: "/custom/codex/bin" });
    expect(target).toMatchObject({ CODEX_HOME: "/explicit", DSH_HOME: "/dsh", PI_MANAGED_INSTALL_ROOT: "/pi/install", FNM_MULTISHELL_PATH: "/fnm/session", HOMEBREW_PREFIX: "/custom/brew", CODEX_INSTALL_DIR: "/custom/codex/bin" });
  });
  it("adopts the terminal's OpenCode config roots without importing its credentials", () => {
    const target: NodeJS.ProcessEnv = { OPENCODE_CONFIG_DIR: "/explicit" };
    mergeLoginEnvironment(target, { OPENCODE_CONFIG_DIR: "/terminal", XDG_CONFIG_HOME: "/xdg", OPENCODE_PASSWORD: "private" });
    expect(target).toEqual({ PATH: "", OPENCODE_CONFIG_DIR: "/explicit", XDG_CONFIG_HOME: "/xdg" });
    const fromLogin: NodeJS.ProcessEnv = {};
    mergeLoginEnvironment(fromLogin, { OPENCODE_CONFIG_DIR: "/terminal" });
    expect(fromLogin.OPENCODE_CONFIG_DIR).toBe("/terminal");
  });

  it("ignores whatever the startup files print around the environment block", () => {
    const block = ["PATH=/opt/tools/bin:/usr/bin", "PI_CODING_AGENT_DIR=/Users/a/pi agent", "MULTI=a\nb"].join("\0");
    expect(parseLoginEnvironment(`Welcome!\n__ORBIS_LOGIN_ENV__${block}\0__ORBIS_LOGIN_ENV__bye`))
      .toEqual({ PATH: "/opt/tools/bin:/usr/bin", PI_CODING_AGENT_DIR: "/Users/a/pi agent", MULTI: "a\nb" });
    expect(parseLoginEnvironment("no markers")).toBeUndefined();
  });

  it("puts the user's PATH first, keeps Host entries, and never overrides explicit values", () => {
    const target: NodeJS.ProcessEnv = { PATH: ["/usr/bin", "/bin", "/host/only"].join(delimiter), PI_CODING_AGENT_DIR: "/explicit" };
    mergeLoginEnvironment(target, { PATH: ["/Users/a/.nvm/bin", "/usr/bin"].join(delimiter), PI_CODING_AGENT_DIR: "/from-shell", NVM_DIR: "/Users/a/.nvm", SECRET: "x" });
    expect(target).toEqual({ PATH: ["/Users/a/.nvm/bin", "/usr/bin", "/bin", "/host/only"].join(delimiter), PI_CODING_AGENT_DIR: "/explicit", NVM_DIR: "/Users/a/.nvm" });
  });

  it.runIf(process.platform !== "win32")("reads PATH that only the user's zsh startup files define", async () => {
    const home = await mkdtemp(join(tmpdir(), "orbis-login-env-")); dirs.push(home);
    await writeFile(join(home, ".zprofile"), "echo 'profile noise'\nexport PATH=\"/from/zprofile:$PATH\"\n");
    await writeFile(join(home, ".zshrc"), "echo 'rc noise'\nexport PI_CODING_AGENT_DIR=\"$HOME/custom pi\"\n");
    const env = await readLoginShellEnvironment({ shell: "/bin/zsh", env: { HOME: home, ZDOTDIR: home, PATH: "/usr/bin:/bin" } });
    expect(env?.PATH?.split(":")[0]).toBe("/from/zprofile");
    expect(env?.PI_CODING_AGENT_DIR).toBe(join(home, "custom pi"));
  });

  it.runIf(process.platform !== "win32")("gives up on a shell that hangs instead of blocking Host startup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-login-hang-")); dirs.push(dir);
    const shell = join(dir, "hang.sh");
    await writeFile(shell, "#!/bin/sh\nsleep 30\n"); await chmod(shell, 0o755);
    const started = Date.now();
    await expect(readLoginShellEnvironment({ shell, timeoutMs: 300 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    await expect(readLoginShellEnvironment({ shell: join(dir, "missing-shell") })).resolves.toBeUndefined();
  });

  it("supplies GitHub CLI config and proxy context to gh calls without polluting Host process env", () => {
    const expectedPath = ["/opt/homebrew/bin", "/usr/bin"].join(delimiter);
    const hostEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const login = {
      PATH: expectedPath,
      GH_CONFIG_DIR: "/Users/a/.config/gh-custom",
      HTTPS_PROXY: "http://proxy.example.test:8080",
    };
    mergeLoginEnvironment(hostEnv, login);
    recordGitHubCliShellContext(login);
    expect(hostEnv.GH_CONFIG_DIR).toBeUndefined();
    expect(hostEnv.HTTPS_PROXY).toBeUndefined();

    const ghEnv = githubCliEnvironment(hostEnv);
    expect(ghEnv).toMatchObject({
      PATH: expectedPath,
      GH_CONFIG_DIR: "/Users/a/.config/gh-custom",
      HTTPS_PROXY: "http://proxy.example.test:8080",
      GH_PROMPT_DISABLED: "1",
      GH_TELEMETRY: "false",
    });
    expect(githubCliEnvironment({ ...hostEnv, GH_CONFIG_DIR: "/explicit/gh" }).GH_CONFIG_DIR).toBe("/explicit/gh");
  });
});
