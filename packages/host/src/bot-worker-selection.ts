import type { SessionConfigurationCatalog } from "@orbis/protocol";

/** Only these two fields cross the foreman boundary. Never spread tool input into native settings. */
export type WorkerSelection = { model?: string | undefined; thinking?: string | undefined };
export type WorkerBinding = {
  requested: WorkerSelection;
  confirmed: WorkerSelection;
  generation?: string;
  revision?: number;
  blocked?: string;
};
type Choice = { value: string; label: string };

export function workerSelection(input: WorkerSelection): WorkerSelection | undefined {
  const result: WorkerSelection = {};
  for (const key of ["model", "thinking"] as const) {
    const value = input[key];
    if (value == null) continue;
    if (typeof value !== "string" || !value.trim() || value.length > (key === "model" ? 1024 : 64)) {
      throw new Error(`无效的 ${key} 请求`);
    }
    result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

// A closed vocabulary of native effort levels, not a classifier of owner prose.
// A provider-specific variant or a mixed/ambiguous scale has no inferred order.
const ranks = new Map([
  ["none", 0], ["off", 0], ["minimal", 1], ["low", 2], ["medium", 3], ["high", 4],
  ["xhigh", 5], ["extra high", 5], ["max", 6], ["maximum", 6], ["highest", 6],
]);
const key = (s: string) => s.trim().toLowerCase();
function level(choice: Choice): number | undefined {
  const a = ranks.get(key(choice.value)), b = ranks.get(key(choice.label));
  return a !== undefined && b !== undefined && a !== b ? undefined : a ?? b;
}
export function choicesText(choices: readonly Choice[]): string {
  return JSON.stringify(choices.slice(0, 32).map(({ value, label }) => [value, label])).slice(0, 1600);
}
export function resolveWorkerChoice(field: keyof WorkerSelection, request: string, choices: readonly Choice[]): string {
  let matches: Choice[];
  const highest = field === "thinking" && request === "highest";
  if (highest) {
    const levels = choices.map(level);
    const top = Math.max(...levels.map(n => n ?? -1));
    matches = levels.includes(undefined) || top <= 0 ? [] : choices.filter((_, i) => levels[i] === top);
  } else {
    matches = choices.filter(c => c.value === request || key(c.label) === key(request));
  }
  if (matches.length !== 1 || !matches[0]?.value || choices.filter(c => c.value === matches[0]!.value).length !== 1) {
    throw new Error(`${highest ? "无法唯一确定最高思考档" : `${field} 不可用或不唯一`}；可用选项 [值,名称]：${choicesText(choices)}`);
  }
  return matches[0].value;
}

export function resolveWorkerCatalog(catalog: SessionConfigurationCatalog, request: WorkerSelection): WorkerSelection {
  const model = request.model === undefined ? catalog.defaults.model : resolveWorkerChoice("model", request.model, catalog.models);
  const rows = catalog.models.filter(row => row.value === model);
  if (!model || rows.length !== 1) throw new Error(`无法确认默认模型，请指定 model：${choicesText(catalog.models)}`);
  return { model, ...(request.thinking === undefined ? {} : {
    thinking: resolveWorkerChoice("thinking", request.thinking, rows[0]!.thinking),
  }) };
}

export function assertWorkerSelection(expected: WorkerSelection, current: WorkerSelection): void {
  for (const name of ["model", "thinking"] as const) {
    if (expected[name] !== undefined && current[name] !== expected[name]) {
      throw new Error(`原生 ${name} 未确认或已改变（要求 ${expected[name]}，当前 ${current[name] ?? "未知"}），已阻止发送`);
    }
  }
}
