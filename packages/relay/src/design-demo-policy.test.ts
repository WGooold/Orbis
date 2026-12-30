import { afterEach, describe, expect, it, vi } from "vitest";
import { setupBot } from "./web/design-demo.js";

// Test the same dispatch and cancellation timers used by the phone without a browser dependency.
function dispatch() {
  vi.useFakeTimers();
  const decision = { innerHTML: "" };
  const sheet = { hidden: true, querySelector: () => ({ addEventListener() {} }) };
  const list = { querySelectorAll: () => [] };
  const nodes: Record<string, unknown> = {
    "#pipeline": { insertAdjacentHTML() {} }, "#workers": list, "#decision": decision,
    ".changes-sheet": sheet, "#bot-state": {},
  };
  const listeners: Record<string, (event: unknown) => void> = {};
  const root = {
    dataset: { phase: 0 }, querySelector: (key: string) => nodes[key],
    addEventListener(name: string, fn: (event: unknown) => void) { listeners[name] = fn; },
  };
  vi.stubGlobal("document", { querySelector: () => root });
  vi.stubGlobal("IntersectionObserver", class { observe() {} });
  setupBot();
  function click(id: string, choice?: string) {
    const button = { id, dataset: { choice }, hasAttribute: (key: string) => id === key };
    listeners.click!({ target: { closest: () => button } });
  }
  return { click, decision, state: root.dataset };
}

describe("Bot dispatch demo", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each(["压缩导出", "保留原图"])("waits for a decision after cross-review and applies %s once", choice => {
    const { click, decision, state } = dispatch();
    click("data-dispatch");
    click("", choice);
    expect(state.phase).toBe(1);
    vi.advanceTimersToNextTimer();
    vi.advanceTimersToNextTimer();
    expect(decision.innerHTML).toContain("交叉审查");
    vi.runAllTimers();
    expect(decision.innerHTML).toContain("需要你决定");
    click("", choice);
    click("", "过期决策");
    expect(decision.innerHTML).toContain(`已采用「${choice}」`);
  });

  it("does not deliver stale decisions after a reset", () => {
    const { click, decision } = dispatch();
    click("data-dispatch");
    vi.advanceTimersToNextTimer();
    click("bot-reset");
    vi.runAllTimers();
    expect(decision.innerHTML).toContain("并行派工");
    expect(decision.innerHTML).not.toContain("需要你决定");
  });
});
