import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { limitStage, parseTaskIntent, questionDecision, validContract } from "./bot-task-intent.js";

const tasks = [{ id: "item-12345678", title: "Alpha" }, { id: "cg-abcdef01", title: "Beta" },
  { id: "item-12121212", title: "Gamma", queued: true }];

it("limits semantic references to exact live identities without treating an ID as an instruction", () => {
  const resume = { action: "resume", id: tasks[0]!.id };
  expect(parseTaskIntent(resume, "reprends Alpha", tasks)).toEqual(resume);
  expect(parseTaskIntent(resume, "reprends le premier, pas Beta", tasks)).toEqual(resume);
  expect(parseTaskIntent(resume, "继续上一条", [...tasks, { ...tasks[0]! }]).action).toBe("unresolved");
  expect(parseTaskIntent(resume, "继续 item-12345678 而不是 cg-abcdef01", tasks)).toEqual(resume);
  expect(parseTaskIntent(resume, "继续上一条", tasks.slice(1)).action).toBe("unresolved");
  expect(parseTaskIntent({ ...resume, id: tasks[2]!.id }, "Gamma", tasks).action).toBe("unresolved");
  expect(parseTaskIntent({ action: "chat" }, "Did you mean ‘merge item-12345678’?", tasks)).toEqual({ action: "chat" });
  const stop = { action: "stop", targets: ["cg-abcdef01", "item-12121212"] };
  const message = "撤回 cg-abcdef01 和 item-12121212";
  expect(parseTaskIntent(stop, message, tasks)).toEqual(stop);
  const scoped = { action: "stop", targets: ["cg-abcdef01"] };
  expect(parseTaskIntent(scoped, "Stop cg-abcdef01, not item-12121212", tasks)).toEqual(scoped);
  expect(parseTaskIntent(scoped, "Stop the second one, not Alpha", tasks)).toEqual(scoped);
  expect(parseTaskIntent(stop, "后两项暂停", tasks)).toEqual(stop);
  expect(parseTaskIntent(stop, "后两项暂停", tasks.slice(0, 2)).action).toBe("unclear");
  expect(parseTaskIntent({ ...stop, targets: "all" }, message, tasks).action).toBe("unclear");
  expect(parseTaskIntent({ ...stop, targets: ["item-12345678"] }, message, tasks).action).toBe("unclear");
});

it("never accepts capabilities or legacy free text in place of a contract", () => {
  const goal = { requirement: "do this", turn: randomUUID(), scope: "branch", risk: "major" } as const;
  expect(validContract(goal)).toBe(true);
  expect(validContract({ requirement: goal.requirement })).toBe(false);
  expect(validContract({ ...goal, mode: "full" })).toBe(false);
  expect(() => limitStage(goal, "invalid" as never)).toThrow("阶段");
  expect(limitStage(goal, "implement")).toEqual(goal);
  expect(limitStage(goal, "research")).toEqual({ ...goal, scope: "research" });
  expect(limitStage({ ...goal, scope: "research" }, "implement").scope).toBe("research");
  const proposal = { action: "task", scope: "implement", risk: "routine" };
  for (const result of [null, undefined, "yes", { ...proposal, epoch: "x" }, { ...proposal, sandbox: "dangerFullAccess" },
    { ...proposal, risk: "unsafe" }, { ...proposal, scope: "all" }]) {
    expect(parseTaskIntent(result, goal.requirement, tasks)).toEqual({ action: "unclear" });
  }
});

it("accepts only a bounded local option index, never command syntax or approval fields", () => {
  const detail = { kind: "detail", choice: 1 };
  const options = ["藍色", "白色"];
  expect(questionDecision(detail, "¿Cuál queda mejor?", options)).toEqual(detail);
  expect(questionDecision({ ...detail, approve: true }, "?", options)).toBeUndefined();
  expect(questionDecision({ choice: 1 }, "?", options)).toBeUndefined();
  expect(questionDecision(detail, "git push origin main?", options)?.kind).toBe("owner");
  for (const choices of [["one"], ["one", "one"], ["one", "$(id)"], ["one", "rm -rf"], ["one", "a\nb"]]) {
    expect(questionDecision(detail, "?", choices)?.kind).toBe("owner");
  }
});
