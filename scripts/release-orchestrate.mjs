// CI-PERF-05: single-command release orchestrator preserving workflow run-path provenance.
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const PLATFORM_WORKFLOWS = {
  windows: "windows-host-build.yml",
  macos: "macos-host-build.yml",
  linux: "linux-host-build.yml",
  android: "android-build.yml",
};

export function buildReleasePlan(options) {
  const { tag, sha, platforms = ["windows", "macos", "linux"], deployRelay = true, androidReleaseTag, androidApkSha256, androidUniversalApkSha256 } = options;
  if (!/^v\d+\.\d+\.\d+$/u.test(tag ?? "")) throw new Error("Expected --tag vX.Y.Z");
  if (!/^[a-f0-9]{40}$/iu.test(sha ?? "")) throw new Error("Expected 40-char --sha");
  const selected = [...new Set(platforms)];
  if (!selected.length || selected.some(item => !Object.hasOwn(PLATFORM_WORKFLOWS, item))) {
    throw new Error("Select at least one valid platform: windows, macos, linux, android");
  }
  const androidInputs = [Boolean(androidReleaseTag), Boolean(androidApkSha256), Boolean(androidUniversalApkSha256)];
  if (androidInputs.some(Boolean) && !androidInputs.every(Boolean)) {
    throw new Error("Pass --android-release-tag, --android-apk-sha256, and --android-universal-apk-sha256 together");
  }
  return {
    tag,
    sha: sha.toLowerCase(),
    buildWorkflows: selected.map(platform => ({ platform, workflow: PLATFORM_WORKFLOWS[platform] })),
    publishRelease: true,
    deployRelay,
    androidReleaseTag: androidReleaseTag ?? null,
    androidApkSha256: androidApkSha256 ?? null,
    androidUniversalApkSha256: androidUniversalApkSha256 ?? null,
  };
}

// CI-PERF-13: address the exact dispatch. A time-window search can select an
// unrelated concurrent build (including a different signing policy) for this SHA.
function githubApi(repo, path, body) {
  const args = ["api", `repos/${repo}/${path}`, "-H", "X-GitHub-Api-Version: 2026-03-10"];
  if (body) args.push("--method", "POST", "--input", "-");
  return JSON.parse(execFileSync("gh", args, {
    encoding: "utf8", input: JSON.stringify(body), maxBuffer: 16 * 1024 * 1024,
  }));
}

export async function runRelease(plan, request, sleep = delay, now = () => performance.now()) {
  // CI-PERF-21: measure observed wall time, including dispatch, queue and polling.
  // A polling round can observe multiple builds finish together; never invent an order.
  const started = now();
  const timing = { tag: plan.tag, sha: plan.sha, stages: [], runs: [] };
  function checkSource() {
    for (const ref of ["main", plan.tag]) {
      if (request(`commits/${ref}`).sha !== plan.sha) throw new Error(`${ref} no longer matches ${plan.sha}`);
    }
  }
  async function stage(name, specs) {
    const start = now();
    const phase = { name, success: false };
    timing.stages.push(phase);
    try {
      checkSource();
      const runs = specs.map(({ workflow, inputs = {}, platform }) => {
        const { workflow_run_id: id } = request(`actions/workflows/${workflow}/dispatches`, { ref: "main", inputs });
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Unknown dispatch result for ${workflow}; check Actions before retrying`);
        console.log(`Dispatched ${workflow}: run ${id}`);
        const entry = { workflow, platform, id, stage: name };
        timing.runs.push(entry);
        return entry;
      });
      const pending = new Set(runs);
      while (pending.size) {
        const round = [...pending];
        for (const entry of round) {
          const { workflow, id } = entry;
          const run = request(`actions/runs/${id}`);
          if (run.id !== id || run.path !== `.github/workflows/${workflow}` || run.head_sha !== plan.sha ||
            run.head_branch !== "main" || run.event !== "workflow_dispatch") {
            throw new Error(`Unexpected release provenance for ${workflow} (${id})`);
          }
          if (run.status !== "completed") continue;
          entry.conclusion = run.conclusion;
          entry.observedAfterMs = Math.round(now() - start);
          if (run.conclusion !== "success") throw new Error(`${workflow} (${id}) concluded with ${run.conclusion}: ${run.html_url}`);
          pending.delete(entry);
        }
        if (pending.size) await sleep(15_000);
        else if (name === "build") timing.lastBuilds = round.map(entry => entry.platform);
      }
      phase.success = true;
      return runs;
    } finally {
      phase.wallMs = Math.round(now() - start);
    }
  }

  try {
    const builds = await stage("build", plan.buildWorkflows);
    const inputs = Object.fromEntries(builds.map(({ platform, id }) => [`${platform}_build_run_id`, String(id)]));
    await stage("publish", [{ workflow: "client-release.yml", inputs: { ...inputs, release_tag: plan.tag } }]);
    console.log(`Published release ${plan.tag}`);
    if (plan.deployRelay) {
      delete inputs.android_build_run_id;
      if (plan.androidReleaseTag) {
        inputs.android_release_tag = plan.androidReleaseTag;
        inputs.android_apk_sha256 = plan.androidApkSha256;
        inputs.android_universal_apk_sha256 = plan.androidUniversalApkSha256;
      }
      await stage("deploy", [{ workflow: "relay-deploy.yml", inputs }]);
      console.log(`Deployed Relay and website downloads for ${plan.tag}`);
    }
    return timing;
  } finally {
    timing.wallMs = Math.round(now() - started);
    console.log(JSON.stringify({ releaseTiming: timing }));
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", default: "WGooold/Orbis" },
      tag: { type: "string" },
      sha: { type: "string" },
      platforms: { type: "string", default: "windows,macos,linux" },
      "no-relay-deploy": { type: "boolean", default: false },
      "android-release-tag": { type: "string" },
      "android-apk-sha256": { type: "string" },
      "android-universal-apk-sha256": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const sha = values.sha ?? execFileSync("git", ["rev-parse", "--verify", `refs/tags/${values.tag}^{commit}`], { encoding: "utf8" }).trim();
  const plan = buildReleasePlan({
    tag: values.tag,
    sha,
    platforms: values.platforms.split(",").map(item => item.trim()).filter(Boolean),
    deployRelay: !values["no-relay-deploy"],
    androidReleaseTag: values["android-release-tag"],
    androidApkSha256: values["android-apk-sha256"],
    androidUniversalApkSha256: values["android-universal-apk-sha256"],
  });
  if (values["dry-run"]) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  await runRelease(plan, (path, body) => githubApi(values.repo, path, body));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
