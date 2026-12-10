import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ORBIS_GITHUB_REPO,
  checkOrbisStarred,
  findGitHubCliBinary,
  runOrbisStarredCheck,
  starOrbisRepo,
  type GitHubCliExecutor,
} from "./github-star.js";
import { githubCliEnvironment, mergeLoginEnvironment, recordGitHubCliShellContext, resetGitHubCliShellContextForTest } from "./login-shell-env.js";

const tempDirs: string[] = [];
afterEach(async () => {
  resetGitHubCliShellContextForTest();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("github-star (Orca-aligned gh CLI integration)", () => {
  it("returns true when gh api --include reports HTTP 204 or 200", async () => {
    const calls: string[][] = [];
    const exec: GitHubCliExecutor = async args => {
      calls.push([...args]);
      return { stdout: "HTTP/2.0 204 No Content\r\n\r\n", stderr: "" };
    };
    await expect(runOrbisStarredCheck(exec)).resolves.toBe(true);
    expect(calls).toEqual([["api", "--include", `user/starred/${ORBIS_GITHUB_REPO}`]]);

    await expect(runOrbisStarredCheck(async () => ({ stdout: "HTTP/1.1 200 OK\n", stderr: "" }))).resolves.toBe(true);
  });

  it("returns false only on confirmed HTTP 404 and null when unauthenticated or missing", async () => {
    const notFoundExec: GitHubCliExecutor = async () => {
      const err = new Error("Command failed") as Error & { stderr?: string };
      err.stderr = "HTTP/2.0 404 Not Found\ngh: Not Found (HTTP 404)";
      throw err;
    };
    await expect(runOrbisStarredCheck(notFoundExec)).resolves.toBe(false);

    const unauthorizedExec: GitHubCliExecutor = async () => {
      const err = new Error("gh: To get started with GitHub CLI, please run: gh auth login (HTTP 401)") as Error & { stderr?: string };
      err.stderr = "HTTP 401 Unauthorized";
      throw err;
    };
    await expect(runOrbisStarredCheck(unauthorizedExec)).resolves.toBeNull();

    const missingExec: GitHubCliExecutor = async () => {
      const err = new Error("spawn gh ENOENT") as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    };
    await expect(runOrbisStarredCheck(missingExec)).resolves.toBeNull();
  });

  it("deduplicates concurrent checkOrbisStarred probes", async () => {
    let invocations = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const exec: GitHubCliExecutor = async () => {
      invocations += 1;
      await gate;
      return { stdout: "HTTP/2.0 204 No Content\n", stderr: "" };
    };

    const first = checkOrbisStarred(exec);
    const second = checkOrbisStarred(exec);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(invocations).toBe(1);
  });

  it("stars WGooold/Orbis via PUT user/starred/WGooold/Orbis and reports boolean outcome", async () => {
    const calls: string[][] = [];
    const okExec: GitHubCliExecutor = async args => {
      calls.push([...args]);
      return { stdout: "", stderr: "" };
    };
    await expect(starOrbisRepo(okExec)).resolves.toBe(true);
    expect(calls).toEqual([["api", "-X", "PUT", `user/starred/${ORBIS_GITHUB_REPO}`]]);

    const failExec: GitHubCliExecutor = async () => {
      throw new Error("HTTP 403 Resource not accessible by integration");
    };
    await expect(starOrbisRepo(failExec)).resolves.toBe(false);
  });

  it("isolates gh CLI shell config and proxy context from Host process env", () => {
    const expectedPath = ["/opt/homebrew/bin", "/usr/bin"].join(delimiter);
    const hostEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const login = {
      PATH: expectedPath,
      GH_CONFIG_DIR: "/Users/dev/.config/gh-work",
      GH_HOST: "github.com",
      HTTPS_PROXY: "http://proxy.example.test:8080",
    };
    mergeLoginEnvironment(hostEnv, login);
    recordGitHubCliShellContext(login);
    expect(hostEnv.GH_CONFIG_DIR).toBeUndefined();
    expect(hostEnv.HTTPS_PROXY).toBeUndefined();

    const ghEnv = githubCliEnvironment(hostEnv);
    expect(ghEnv).toMatchObject({
      PATH: expectedPath,
      GH_CONFIG_DIR: "/Users/dev/.config/gh-work",
      GH_HOST: "github.com",
      HTTPS_PROXY: "http://proxy.example.test:8080",
      GH_PROMPT_DISABLED: "1",
      GH_TELEMETRY: "false",
    });
  });

  it.runIf(process.platform !== "win32")("locates gh in user ~/.local/bin when absent from minimal GUI PATH", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-gh-star-"));
    tempDirs.push(root);
    const localBin = join(root, ".local", "bin");
    await mkdir(localBin, { recursive: true });
    const fakeGh = join(localBin, "gh");
    await writeFile(fakeGh, "stub", "utf8");
    await chmod(fakeGh, 0o755);

    const found = await findGitHubCliBinary({ PATH: "/usr/bin:/bin", HOME: root, ORBIS_QA_HOME: root }, "darwin", root);
    expect(found).toBe(fakeGh);
  });
});
