import { describe, expect, it } from "vitest";
import { buildReleasePlan, runRelease } from "./release-orchestrate.mjs";

const sha = "1".repeat(40);
const tag = "v0.1.30";
const plan = buildReleasePlan({ sha, tag, platforms: ["windows", "android"] });

// CI-PERF-13: simulate an entire release with no writes to GitHub, including
// a ref moving while builds run, and verify that no further dispatch is made.
function simulate({ moveAfter, movedRef = "main", override, missingId = false } = {}) {
  const dispatched = [];
  const events = [];
  const request = (path, body) => {
    if (path.startsWith("commits/")) {
      expect(["commits/main", `commits/${tag}`]).toContain(path);
      return { sha: path === `commits/${movedRef}` && moveAfter === dispatched.length ? "2".repeat(40) : sha };
    }
    if (body) {
      expect(body.ref).toBe("main");
      const workflow = path.match(/^actions\/workflows\/(.+)\/dispatches$/u)[1];
      events.push(workflow);
      dispatched.push({ workflow, inputs: body.inputs });
      return missingId ? {} : { workflow_run_id: dispatched.length };
    }
    const id = Number(path.match(/^actions\/runs\/(\d+)$/u)[1]);
    events.push(id);
    return {
      id, head_branch: "main", event: "workflow_dispatch", head_sha: sha,
      path: `.github/workflows/${dispatched[id - 1].workflow}`, status: "completed", conclusion: "success", ...override,
    };
  };
  return { dispatched, events, request, run: () => runRelease(plan, request) };
}

describe("release dispatch identity", () => {
  it("dispatches every platform before polling and promotes the exact IDs", async () => {
    const test = simulate();
    await test.run();
    expect(test.events).toEqual(["windows-host-build.yml", "android-build.yml", 1, 2, "client-release.yml", 3, "relay-deploy.yml", 4]);
    expect(test.dispatched[2].inputs).toEqual({ release_tag: tag, windows_build_run_id: "1", android_build_run_id: "2" });
    expect(test.dispatched[3].inputs).toEqual({ windows_build_run_id: "1" });
  });
  it("rejects source drift before building, publishing or deploying", async () => {
    for (const moveAfter of [0, 2, 3]) {
      const test = simulate({ moveAfter });
      await expect(test.run()).rejects.toThrow(/no longer matches/u);
      expect(test.dispatched).toHaveLength(moveAfter);
    }
    const movedTag = simulate({ moveAfter: 0, movedRef: tag });
    await expect(movedTag.run()).rejects.toThrow(/no longer matches/u);
    expect(movedTag.dispatched).toHaveLength(0);
  });
  it("does not guess the run or redispatch on a missing receipt", async () => {
    const test = simulate({ missingId: true });
    await expect(test.run()).rejects.toThrow(/Unknown dispatch/u);
    expect(test.dispatched).toHaveLength(1);
  });
  it("never promotes mismatched or unsuccessful builds", async () => {
    for (const override of [{ id: 7 }, { head_sha: "0".repeat(40) }, { path: "other" }, { event: "push" }, { head_branch: "other" }, { conclusion: "failure" }]) {
      const test = simulate({ override });
      await expect(test.run()).rejects.toThrow(/provenance|concluded/u);
      expect(test.dispatched).toHaveLength(2);
    }
  });
});

// CI-PERF-21: dispatches overlap, so elapsed time is not the sum of build durations.
describe("release wall-clock diagnostics", () => {
  it("counts concurrent builds once and stops polling completed runs", async () => {
    const { request, events } = simulate();
    let clock = 0;
    const timing = await runRelease(plan, (path, body) => {
      const response = request(path, body);
      if (response.id === 2 && !clock) return { ...response, status: "in_progress" };
      if (response.id === 3) clock += 600;
      if (response.id === 4) clock += 900;
      return response;
    }, async ms => { clock += ms; }, () => clock);
    expect(events.filter(item => typeof item === "number")).toEqual([1, 2, 2, 3, 4]);
    expect(timing.lastBuilds).toEqual(["android"]);
    expect(timing.stages.map(s => s.wallMs)).toEqual([15_000, 600, 900]);
    expect(timing.wallMs).toBe(16_500);
  });
  it("keeps ties and reports no deploy stage when only publishing", async () => {
    const { request } = simulate();
    const timing = await runRelease({ ...plan, deployRelay: false }, request);
    expect(timing.lastBuilds).toEqual(["windows", "android"]);
    expect(timing.stages.map(s => s.name)).toEqual(["build", "publish"]);
  });
});
