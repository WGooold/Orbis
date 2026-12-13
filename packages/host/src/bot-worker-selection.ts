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

// A vocabulary of native effort levels, not a classifier of owner prose.
// Neutral dynamic options ("auto", "default") are ignored when selecting the
// highest explicit tier, while opaque custom tiers still refuse guessing.
const ranks = new Map([
  ["none", 0], ["off", 0], ["关闭", 0],
  ["minimal", 1], ["极简", 1],
  ["low", 2], ["低", 2], ["敏捷", 2],
  ["medium", 3], ["mid", 3], ["中", 3], ["均衡", 3],
  ["high", 4], ["高", 4], ["深入", 4],
  ["xhigh", 5], ["x-high", 5], ["x_high", 5], ["extra high", 5], ["extra-high", 5], ["extra_high", 5],
  ["very high", 5], ["very-high", 5], ["very_high", 5], ["极高", 5], ["超深", 5],
  ["max", 6], ["maximum", 6], ["highest", 6], ["ultra", 6], ["最大", 6], ["最高", 6],
]);
const neutralThinking = new Set(["auto", "adaptive", "default", "dynamic", "自动", "默认"]);
const key = (s: string) => s.trim().toLowerCase();
const norm = (s: string) => key(s).replace(/[\s_-]+/g, "");
function isNeutral(choice: Choice): boolean {
  const v = key(choice.value);
  const l = key(choice.label);
  return (neutralThinking.has(v) && (ranks.get(l) === undefined))
    || (neutralThinking.has(l) && (ranks.get(v) === undefined));
}
function level(choice: Choice): number | "neutral" | undefined {
  const a = ranks.get(key(choice.value)) ?? ranks.get(norm(choice.value));
  const b = ranks.get(key(choice.label)) ?? ranks.get(norm(choice.label));
  if (a !== undefined && b !== undefined && a !== b) return undefined;
  const resolved = a ?? b;
  if (resolved !== undefined) return resolved;
  return isNeutral(choice) ? "neutral" : undefined;
}
export function choicesText(choices: readonly Choice[]): string {
  return JSON.stringify(choices.slice(0, 64).map(({ value, label }) => [value, label])).slice(0, 3200);
}
export function resolveWorkerChoice(field: keyof WorkerSelection, request: string, choices: readonly Choice[]): string {
  let matches: Choice[];
  const highest = field === "thinking" && request === "highest";
  if (highest) {
    const levels = choices.map(level);
    const hasUnknown = levels.some(n => n === undefined);
    const numeric = levels.map(n => (typeof n === "number" ? n : -1));
    const top = numeric.length ? Math.max(...numeric) : -1;
    matches = hasUnknown || top <= 0 ? [] : choices.filter((_, i) => numeric[i] === top);
  } else {
    const reqKey = key(request);
    matches = choices.filter(c => c.value === request || key(c.value) === reqKey || key(c.label) === reqKey);
    if (matches.length === 0) {
      const reqNorm = norm(request);
      if (reqNorm) {
        matches = choices.filter(c => norm(c.value) === reqNorm || norm(c.label) === reqNorm);
        if (matches.length === 0) {
          matches = choices.filter(c => norm(c.value).includes(reqNorm) || norm(c.label).includes(reqNorm));
        }
      }
    }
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
