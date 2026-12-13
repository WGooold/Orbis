import { describe, expect, it } from "vitest";
import { hasVerifiedCheckJobs, resolveVerifiedChecks } from "./ci-verified-checks.mjs";
import { buildReleasePlan } from "./release-orchestrate.mjs";

const SHA = "ce0acf7fe710f36a1ad76eab15d6eff176c27a6f";

function makeJobs(names, overrides = {}) {
  return names.map(name => ({
    name,
    status: "completed",
    conclusion: overrides[name] ?? "success",
  }));
}

const FULL_CORE_JOBS = [
  "main / checks / Lint, types and build (Ubuntu)",
  "main / checks / Windows tests (1/4)",
  "main / checks / Windows tests (2/4)",
  "main / checks / Windows tests (3/4)",
  "main / checks / Windows tests (4/4)",
  "main / checks / Linux Relay compatibility and review integration tests",
  "main / checks / macOS Host compatibility tests",
];

// CI-PERF-05: a skipped or partial CI run must never bypass release or deploy gates.
describe("verified CI check reuse", () => {
  it("accepts an exact-SHA CI run only when every required job succeeded", () => {
    const runs = [{ id: 101, head_sha: SHA, status: "completed", conclusion: "success", path: ".github/workflows/ci.yml" }];
    expect(hasVerifiedCheckJobs(runs, () => makeJobs(FULL_CORE_JOBS), { sha: SHA, mode: "core-full" }))
      .toEqual({ verified: true, runId: 101 });
  });

  it("refuses documentation-only or partial CI runs where native compatibility was skipped", () => {
    const runs = [{ id: 102, head_sha: SHA, status: "completed", conclusion: "success", path: ".github/workflows/ci.yml" }];
    const baseOnly = makeJobs(FULL_CORE_JOBS, {
      "main / checks / Linux Relay compatibility and review integration tests": "skipped",
      "main / checks / macOS Host compatibility tests": "skipped",
    });
    expect(hasVerifiedCheckJobs(runs, () => baseOnly, { sha: SHA, mode: "core" }))
      .toEqual({ verified: true, runId: 102 });
    expect(hasVerifiedCheckJobs(runs, () => baseOnly, { sha: SHA, mode: "core-full" }))
      .toEqual({ verified: false, runId: null });
  });

  it("refuses mismatched SHA, failed runs, or non-CI workflows", () => {
    const runs = [
      { id: 1, head_sha: "0".repeat(40), status: "completed", conclusion: "success", path: ".github/workflows/ci.yml" },
      { id: 2, head_sha: SHA, status: "completed", conclusion: "failure", path: ".github/workflows/ci.yml" },
      { id: 3, head_sha: SHA, status: "completed", conclusion: "success", path: ".github/workflows/review-host.yml" },
    ];
    expect(hasVerifiedCheckJobs(runs, () => makeJobs(FULL_CORE_JOBS), { sha: SHA, mode: "core" }))
      .toEqual({ verified: false, runId: null });
  });

  it("verifies both iOS test and simulator jobs before skipping TestFlight pre-checks", () => {
    const runs = [{ id: 205, head_sha: SHA, status: "completed", conclusion: "success", path: ".github/workflows/ci.yml" }];
    expect(hasVerifiedCheckJobs(runs, () => makeJobs(["main / ios / tests", "main / ios / simulator"]), { sha: SHA, mode: "ios" }))
      .toEqual({ verified: true, runId: 205 });
    expect(hasVerifiedCheckJobs(runs, () => makeJobs(["main / ios / tests"]), { sha: SHA, mode: "ios" }))
      .toEqual({ verified: false, runId: null });
  });
});

// CI-PERF-11: never substitute an active, failed, or unrelated CI run for Host checks.
describe("concurrent CI preflight", () => {
  const pending = {
    id: 101, head_sha: SHA, path: ".github/workflows/ci.yml", head_branch: "main",
    event: "push", status: "in_progress", run_attempt: 1,
  };
  const passed = { ...pending, status: "completed", conclusion: "success" };
  const fallback = { verified: false, runId: null };
  const verified = { verified: true, runId: 101 };

  async function simulate({ runs = [pending], next = passed, active = [], final = makeJobs(FULL_CORE_JOBS), waitSeconds = 360 } = {}) {
    let elapsed = 0;
    const result = await resolveVerifiedChecks({ sha: SHA, mode: "core", waitSeconds }, {
      listRuns: () => runs,
      getRun: id => { expect(id).toBe(101); return next; },
      getJobs: () => elapsed || runs[0]?.status === "completed" ? final : active,
      now: () => elapsed,
      sleep: ms => { elapsed += ms; },
    });
    return { result, elapsed };
  }

  it("rechecks the completed snapshot and never waits on an already verified commit", async () => {
    expect(await simulate()).toEqual({ result: verified, elapsed: 15_000 });
    expect(await simulate({ runs: [passed] })).toEqual({ result: verified, elapsed: 0 });
    expect((await simulate({ active: makeJobs(FULL_CORE_JOBS), final: makeJobs(FULL_CORE_JOBS.slice(1)) })).result).toEqual(fallback);
  });
  it("does not wait for other commits, PRs, unrelated workflows, iOS builds or known failures", async () => {
    for (const change of [{ head_sha: "0".repeat(40) }, { event: "pull_request" }, { head_branch: "other" }, { path: "different" }]) {
      expect(await simulate({ runs: [{ ...pending, ...change }] })).toEqual({ result: fallback, elapsed: 0 });
    }
    for (const active of [[{ name: "main / ios / tests", conclusion: null }], [{ conclusion: "failure" }]]) {
      expect(await simulate({ active })).toEqual({ result: fallback, elapsed: 0 });
    }
    const skipped = [{ name: "main / ios / tests", conclusion: "skipped" }];
    expect((await simulate({ active: skipped })).result).toEqual(verified);
  });
  it("falls back on deadline, cancellation, rerun or wrong run identity", async () => {
    expect(await simulate({ next: pending, waitSeconds: 19 })).toEqual({ result: fallback, elapsed: 19_000 });
    expect(await simulate({ waitSeconds: 0 })).toEqual({ result: fallback, elapsed: 0 });
    for (const change of [{ conclusion: "cancelled" }, { run_attempt: 2 }, { id: 102 }, { head_sha: "f".repeat(40) }]) {
      expect((await simulate({ next: { ...passed, ...change } })).result).toEqual(fallback);
    }
  });
  it("allows both standalone iOS jobs only in ios-build and refuses an old build-only job", () => {
    const ios = { ...passed, path: ".github/workflows/ios-build.yml" };
    const check = (run, names) => hasVerifiedCheckJobs([run], () => makeJobs(names), { sha: SHA, mode: "ios" });
    expect(check(ios, ["tests", "simulator"])).toEqual(verified);
    expect(check(ios, ["build"])).toEqual(fallback);
    expect(check(ios, ["simulator"])).toEqual(fallback);
    expect(check(passed, ["tests", "simulator"])).toEqual(fallback);
  });
});

describe("release orchestrator plan validation", () => {
  it("includes the CLI check/build lane by default and can release Linux alone", () => {
    const linux = { platform: "linux", workflow: "linux-host-build.yml" };
    expect(buildReleasePlan({ tag: "v0.1.27", sha: SHA }).buildWorkflows).toContainEqual(linux);
    expect(buildReleasePlan({ tag: "v0.1.27", sha: SHA, platforms: ["linux"] }).buildWorkflows).toEqual([linux]);
  });
  it("preserves exact workflow paths and requires paired Android release inputs", () => {
    const plan = buildReleasePlan({ tag: "v0.1.25", sha: SHA, platforms: ["windows", "macos", "windows"] });
    expect(plan.buildWorkflows).toEqual([
      { platform: "windows", workflow: "windows-host-build.yml" },
      { platform: "macos", workflow: "macos-host-build.yml" },
    ]);
    expect(() => buildReleasePlan({ tag: "v0.1.25", sha: SHA, androidReleaseTag: "android-v0.1.61" }))
      .toThrow(/together/u);
  });
});
