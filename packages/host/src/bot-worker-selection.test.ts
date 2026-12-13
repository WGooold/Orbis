import { describe, expect, it } from "vitest";
import { assertWorkerSelection, resolveWorkerCatalog, resolveWorkerChoice, workerSelection } from "./bot-worker-selection.js";

const model = { value: "native/model", label: "Model", thinking: ["xhigh", "low", "high"].map(value => ({ value, label: value })) };
const catalog = { binding: "fixture", defaults: { model: model.value }, models: [model], permissions: [] };
describe("worker native catalogs", () => {
  it("resolves exact names, default model and independent choices, never tool permissions", () => {
    expect(resolveWorkerCatalog(catalog, { thinking: "highest" })).toEqual({ model: model.value, thinking: "xhigh" });
    expect(resolveWorkerCatalog(catalog, { model: "Model" })).toEqual({ model: model.value });
    const request = { model: model.value, permissions: { sandbox: "other" } };
    expect(workerSelection(request)).toEqual({ model: model.value });
    expect(workerSelection({})).toBeUndefined();
  });
  it("does not guess opaque variants, duplicate labels, defaults, unsupported thinking or changed selections", () => {
    expect(() => resolveWorkerCatalog({ ...catalog, defaults: {} }, { thinking: "high" })).toThrow("默认模型");
    expect(() => resolveWorkerCatalog({ ...catalog, models: [model, { ...model, value: "second" }] }, { model: "Model" })).toThrow("不唯一");
    expect(() => resolveWorkerCatalog({ ...catalog, models: [{ ...model, thinking: [] }] }, { thinking: "highest" })).toThrow("最高");
    expect(() => resolveWorkerChoice("thinking", "highest", [{ value: "red", label: "Custom" }])).toThrow("Custom");
    expect(() => assertWorkerSelection({ thinking: "high" }, { thinking: "medium" })).toThrow("未确认");
  });
});
