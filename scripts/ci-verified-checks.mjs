// CI-PERF-05: reuse completed CI gate runs for the exact commit SHA without weakening job coverage.
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const CORE_BASE_JOBS = [
  "Lint, types and build (Ubuntu)",
  "Windows tests (1/4)",
  "Windows tests (2/4)",
  "Windows tests (3/4)",
  "Windows tests (4/4)",
];

const CORE_NATIVE_JOBS = [
  "Linux Relay compatibility and review integration tests",
  "macOS Host compatibility tests",
];

const IOS_JOBS = [
  "ios / tests",
  "ios / simulator",
];

function jobMatchesSuffix(jobName, suffix) {
  return jobName === suffix || jobName.endsWith(` / ${suffix}`);
}

export function hasVerifiedCheckJobs(runs, getJobs, { sha, mode = "core" }) {
  if (!/^[a-f0-9]{40}$/iu.test(sha ?? "")) return { verified: false, runId: null };
  const coreJobs = mode === "core-full" ? [...CORE_BASE_JOBS, ...CORE_NATIVE_JOBS] : CORE_BASE_JOBS;
  const allowedPaths = mode === "ios"
    ? new Set([".github/workflows/ci.yml", ".github/workflows/ios-build.yml"])
    : new Set([".github/workflows/ci.yml"]);

  for (const run of Array.isArray(runs) ? runs : []) {
    if (
      !run ||
      typeof run.id !== "number" ||
      run.head_sha !== sha ||
      run.status !== "completed" ||
      run.conclusion !== "success" ||
      !allowedPaths.has(run.path)
    ) {
      continue;
    }
    const jobs = getJobs(run.id);
    if (!Array.isArray(jobs)) continue;
    // Standalone ios-build has no caller prefix. Never match unrelated bare jobs in CI.
    const standalone = run.path === ".github/workflows/ios-build.yml";
    const required = mode !== "ios" ? coreJobs : standalone ? ["tests", "simulator"] : IOS_JOBS;
    const allPassed = required.every(suffix =>
      jobs.some(job =>
        job &&
        typeof job.name === "string" &&
        (standalone ? job.name === suffix : jobMatchesSuffix(job.name, suffix)) &&
        job.status === "completed" &&
        job.conclusion === "success",
      ),
    );
    if (allPassed) return { verified: true, runId: run.id };
  }
  return { verified: false, runId: null };
}

// CI-PERF-11: the signed Host builds already run in parallel with preflight. Give a
// concurrent main CI a bounded head start, not an unconditional delay on every dispatch.
export async function resolveVerifiedChecks({ sha, mode, waitSeconds = 0 }, {
  listRuns, getRun, getJobs, now = Date.now, sleep = delay,
}) {
  const deadline = now() + waitSeconds * 1000;
  const runs = listRuns();
  const result = hasVerifiedCheckJobs(runs, getJobs, { sha, mode });
  if (result.verified || mode !== "core" || !waitSeconds) return result;

  const pending = run => run?.path === ".github/workflows/ci.yml" && run.head_sha === sha &&
    run.head_branch === "main" && run.event === "push" && ["queued", "in_progress"].includes(run.status);
  const candidate = runs.find(pending);
  if (!candidate || !Number.isSafeInteger(candidate.id)) return result;

  // Slow iOS/deployment lanes can outlast the Windows build. Fall back to local checks
  // instead of serializing them behind an unrelated job or a failed check.
  let run = candidate;
  while (pending(run)) {
    const jobs = getJobs(run.id);
    if (jobs.some(job => ["failure", "cancelled", "timed_out"].includes(job.conclusion) ||
      (job.conclusion !== "skipped" && /^main \/ (ios|deploy) \/ /u.test(job.name)))) return result;
    const remaining = deadline - now();
    if (remaining <= 0) return result;
    await sleep(Math.min(15_000, remaining));
    run = getRun(candidate.id);
    if (run?.id !== candidate.id || run.run_attempt !== candidate.run_attempt) return result;
    if (run.status === "completed") {
      // Never reuse an in-progress job snapshot, even when it already looks green.
      return hasVerifiedCheckJobs([run], getJobs, { sha, mode });
    }
  }
  return result;
}

function ghJson(args) {
  const output = execFileSync("gh", args, { encoding: "utf8", timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(output);
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string" },
      sha: { type: "string" },
      mode: { type: "string", default: "core" },
      "wait-seconds": { type: "string", default: "0" },
    },
  });
  const waitSeconds = Number(values["wait-seconds"]);
  if (!values.repo || !/^[a-f0-9]{40}$/iu.test(values.sha ?? "") || !["core", "core-full", "ios"].includes(values.mode) ||
    !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 360) {
    throw new Error("Usage: node scripts/ci-verified-checks.mjs --repo owner/name --sha <40-hex> [--mode core|core-full|ios] [--wait-seconds 0..360]");
  }
  const endpoint = `repos/${values.repo}/actions/runs`;
  const query = path => ghJson(["api", endpoint + path]);
  try {
    const result = await resolveVerifiedChecks({ sha: values.sha, mode: values.mode, waitSeconds }, {
      listRuns: () => query(`?head_sha=${values.sha}&per_page=100`).workflow_runs,
      getRun: id => query(`/${id}`),
      getJobs: id => query(`/${id}/jobs?per_page=100`).jobs,
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error("Unable to confirm CI coverage; running the required checks here.");
    console.log(JSON.stringify({ verified: false, runId: null }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
