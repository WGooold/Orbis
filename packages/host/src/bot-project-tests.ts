import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export class Rework extends Error {
  constructor(reason: string, readonly sourceOnly = false) { super(reason); }
}

type Git = (repo: string, ...args: string[]) => Promise<string>;
const suite = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const script = /\.[cm]?[jt]sx?$/;

// Run the project's installed runner, not package scripts or a worker command.
// The sandbox can read the disposable snapshot, installed dependencies and
// system libraries. No writes, subprocesses, network, user home or Git data.
async function vitest(dir: string, modules: string, config: string, tests: string[], control: boolean) {
  const node = await realpath(process.execPath);
  const profile = `(version 1)(deny default)
    (allow process-exec (literal ${JSON.stringify(node)}))
    (allow file-read-metadata sysctl-read)
    (allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom")
      (subpath "/System/Library") (subpath "/usr/lib") (subpath "/private/etc/ssl")
      (literal ${JSON.stringify(node)}) (subpath ${JSON.stringify(modules)}) (subpath ${JSON.stringify(dir)}))`;
  const args = ["-p", profile, node, "--max-old-space-size=768", join(modules, "vitest/vitest.mjs"), "run",
    ...tests, "--config", config, "--configLoader", "runner", "--pool=threads", "--maxWorkers=1", "--no-cache", "--reporter=json"];
  const result = await run("/usr/bin/sandbox-exec", args, { cwd: dir, timeout: 60_000, killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024, env: { HOME: dir, TMPDIR: dir, CI: "true", PATH: "/usr/bin" } })
    .then(({ stdout }) => ({ code: 0, stdout }), (err: { code?: number; stdout?: string }) => ({ code: err.code, stdout: err.stdout }));
  if (result.code !== (control ? 1 : 0) || !result.stdout) return null;
  type Report = { success: boolean; testResults: { name: string; assertionResults: { fullName: string; status: string }[] }[] };
  const report: Report = JSON.parse(result.stdout);
  if (report.success !== !control || report.testResults.length !== tests.length) return null;
  const assertions = new Map<string, string>();
  for (const file of report.testResults) {
    const path = relative(dir, file.name);
    if (!tests.includes(path) || !file.assertionResults.length) return null;
    for (const a of file.assertionResults) {
      if (a.status !== "passed" && (!control || a.status !== "failed")) return null;
      const key = `${path}:${a.fullName}`;
      if (!a.fullName || assertions.has(key)) return null;
      assertions.set(key, a.status);
    }
  }
  return assertions;
}

// Only accept a real regression: the same test must pass on the integrated
// tree and fail with the previous implementation. Exit codes, empty suites,
// broken imports, skipped tests and a worker's own green report aren't proof.
export async function projectTests(repo: string, base: string, commit: string, files: string[], git: Git,
  checkout: (dir: string) => Promise<void>) {
  const code = files.filter(n => !/\.(md|txt|rst)$/i.test(n));
  const sources = code.filter(n => !suite.test(n));
  const unavailable = "缺少可隔离执行的相关项目测试，保留工作树";
  if (process.platform !== "darwin" || !sources.length || code.some(n => !script.test(n) ||
      !/^[\w./-]+$/.test(n) || n.startsWith("-") || /(^|\/)(node_modules|vitest|vite|tsconfig|setup)([./-]|$)/i.test(n))) throw new Error(unavailable);
  const modules = await realpath(join(repo, "node_modules")).catch(() => "");
  if (basename(modules) !== "node_modules" || !await git(repo, "ls-tree", base, "--", "package.json") ||
      await git(repo, "ls-tree", commit, "--", "node_modules", ".orbis-index")) throw new Error(unavailable);
  const manifest = JSON.parse(await git(repo, "cat-file", "blob", `${base}:package.json`));
  if (!manifest?.devDependencies?.vitest && !manifest?.dependencies?.vitest) throw new Error(unavailable);
  const entries = new Set((await git(repo, "ls-tree", "-r", "--name-only", "-z", commit)).split("\0"));
  const tests = [...entries].filter(n => suite.test(n) && sources.some(s => s.replace(script, "") === n.replace(suite, "")));
  if (sources.some(s => !tests.some(n => n.replace(suite, "") === s.replace(script, "")))) {
    throw new Rework("为每个改动模块补同目录同名 .test.ts 或 .spec.js 的 Vitest 回归用例，旧实现应失败，新实现应通过。");
  }
  if (tests.length > 12 || tests.some(n => !/^[\w./-]+$/.test(n) || n.startsWith("-")) ||
      code.some(n => suite.test(n) && !tests.includes(n))) throw new Error(unavailable);
  const scratch = await mkdtemp(join(dirname(repo), ".orbis-check-"));
  try {
    await checkout(scratch);
    const config = ["ts", "mts", "js", "mjs"].map(ext => `vitest.config.${ext}`).find(n => entries.has(n));
    const path = config ?? ".orbis-check.mjs";
    if (!config) await writeFile(join(scratch, path), "export default {}", { flag: "wx" });
    await symlink(modules, join(scratch, "node_modules"));
    for (const n of new Set([...code, ...tests, ...(config ? [config] : [])])) {
      const file = resolve(scratch, n);
      if (await realpath(file) !== file || await git(repo, "hash-object", "--no-filters", file) !== await git(repo, "rev-parse", `${commit}:${n}`)) throw new Error(unavailable);
    }
    const actual = await vitest(scratch, modules, path, tests, false);
    if (!actual?.size) throw new Rework(`隔离 Vitest 未通过或无有效断言：${tests.join(", ").slice(0, 180)}`);
    for (const n of sources) {
      const exists = await git(repo, "ls-tree", base, "--", n);
      if (exists) await writeFile(join(scratch, n), await git(repo, "cat-file", "blob", `${base}:${n}`));
      else await unlink(join(scratch, n));
    }
    const old = await vitest(scratch, modules, path, tests, true);
    const failures = [...(old ?? [])].filter(([id, status]) => status === "failed" && actual.has(id));
    if (!old || old.size !== actual.size || [...old.keys()].some(k => !actual.has(k)) || !tests.every(n => failures.some(([id]) => id.startsWith(`${n}:`)))) {
      throw new Rework("回归用例未区分新旧实现：须在旧实现上出现同名用例失败，在新实现上全部通过；不要跳过测试。");
    }
    const digest = createHash("sha256").update(JSON.stringify([[...actual.keys()].sort(), failures.map(([id]) => id).sort()])).digest("hex").slice(0, 12);
    return `diff --check · Vitest ${actual.size} 通过，旧实现 ${failures.length} 失败 · ${digest} · ${tests.join(", ")}`.slice(0, 250);
  } catch (err) {
    // Don't expose raw test stdout, stderr or paths to the model.
    if (err instanceof Rework) throw err;
    throw new Error(unavailable);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
