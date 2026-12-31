import type { StagePluginSurface, StagePluginValue } from "@orbis/protocol";
import {
  resolveDeclarativeModifiers,
  type DeclarativePluginBinding,
  type ResolvedInputModifier,
  type StagePluginActivateResult,
  type StagePluginDeactivateReason,
  type StagePluginEnvironment,
  type StagePluginFocusTarget,
  type StagePluginHostCallbacks,
  type StagePluginInstance,
  type StagePluginInvokeInput,
  type StagePluginInvokeResult,
} from "./stage-plugin-types.js";

export class DeclarativeStagePluginInstance implements StagePluginInstance {
  readonly pluginId: string;
  readonly #surface: StagePluginSurface;
  readonly #initialState: Record<string, StagePluginValue>;
  readonly #bindings: Record<string, DeclarativePluginBinding>;
  readonly #env: StagePluginEnvironment;
  readonly #heldControls = new Map<
    string,
    { key: string; modifiers?: readonly ResolvedInputModifier[] }
  >();
  readonly #shuttleSpeedByControl = new Map<
    string,
    { speed: number; stopKey: string }
  >();
  readonly #toggleStates = new Map<string, boolean>();
  readonly #restorableToggles = new Map<
    string,
    { key: string; modifiers?: readonly ResolvedInputModifier[] }
  >();
  #target: StagePluginFocusTarget | undefined;
  #callbacks: StagePluginHostCallbacks | undefined;

  constructor(
    pluginId: string,
    surface: StagePluginSurface,
    initialState: Record<string, StagePluginValue> | undefined,
    bindings: Record<string, DeclarativePluginBinding>,
    env: StagePluginEnvironment,
  ) {
    this.pluginId = pluginId;
    this.#surface = surface;
    this.#initialState = { ...(initialState ?? {}) };
    this.#bindings = bindings;
    this.#env = env;
  }

  async activate(
    target: StagePluginFocusTarget,
    callbacks: StagePluginHostCallbacks,
  ): Promise<StagePluginActivateResult> {
    this.#target = target;
    this.#callbacks = callbacks;
    this.#toggleStates.clear();
    this.#restorableToggles.clear();
    for (const [k, v] of Object.entries(this.#initialState)) {
      if (typeof v === "boolean") {
        this.#toggleStates.set(k, v);
      }
    }
    return {
      surface: this.#surface,
      state: { ...this.#initialState },
    };
  }

  async invoke(input: StagePluginInvokeInput): Promise<StagePluginInvokeResult | void> {
    const { controlId, event, value } = input;
    const binding = this.#bindings[controlId];
    if (!binding) return;
    const pid = this.#target?.pid;

    if (binding.kind === "hotkey" && event === "tap") {
      const mods = resolveDeclarativeModifiers(binding.modifiers, this.#env.platform);
      await this.#env.helper.sendInput({
        events: [
          {
            kind: "key",
            action: "press",
            key: binding.key,
            ...(mods ? { modifiers: mods } : {}),
            ...(pid !== undefined ? { targetPid: pid } : {}),
          },
        ],
      });
      if (binding.toggleState) {
        const next = !(this.#toggleStates.get(controlId) ?? false);
        this.#toggleStates.set(controlId, next);
        if (binding.restoreOnExit) {
          if (next) {
            this.#restorableToggles.set(controlId, {
              key: binding.key,
              ...(mods ? { modifiers: mods } : {}),
            });
          } else {
            this.#restorableToggles.delete(controlId);
          }
        }
        return { statePatch: { [controlId]: next } };
      }
      return;
    }

    if (binding.kind === "key_hold") {
      const mods = resolveDeclarativeModifiers(binding.modifiers, this.#env.platform);
      if (event === "down") {
        this.#heldControls.set(controlId, {
          key: binding.key,
          ...(mods ? { modifiers: mods } : {}),
        });
        await this.#env.helper.sendInput({
          events: [
            {
              kind: "key",
              action: "down",
              key: binding.key,
              ...(mods ? { modifiers: mods } : {}),
              ...(pid !== undefined ? { targetPid: pid } : {}),
            },
          ],
        });
        return { statePatch: { [controlId]: true } };
      }
      if (event === "up" || (event === "tap" && this.#heldControls.has(controlId))) {
        this.#heldControls.delete(controlId);
        await this.#env.helper.sendInput({
          events: [
            {
              kind: "key",
              action: "up",
              key: binding.key,
              ...(mods ? { modifiers: mods } : {}),
              ...(pid !== undefined ? { targetPid: pid } : {}),
            },
          ],
        });
        return { statePatch: { [controlId]: false } };
      }
      if (event === "tap") {
        await this.#env.helper.sendInput({
          events: [
            {
              kind: "key",
              action: "press",
              key: binding.key,
              ...(mods ? { modifiers: mods } : {}),
              ...(pid !== undefined ? { targetPid: pid } : {}),
            },
          ],
        });
      }
      return;
    }

    if (
      binding.kind === "segmented_hotkeys" &&
      (event === "change" || event === "tap") &&
      typeof value === "string"
    ) {
      const combo = binding.options[value];
      if (!combo) return;
      const mods = resolveDeclarativeModifiers(combo.modifiers, this.#env.platform);
      await this.#env.helper.sendInput({
        events: [
          {
            kind: "key",
            action: "press",
            key: combo.key,
            ...(mods ? { modifiers: mods } : {}),
            ...(pid !== undefined ? { targetPid: pid } : {}),
          },
        ],
      });
      return { statePatch: { [controlId]: value } };
    }

    if (binding.kind === "text_commit" && event === "tap") {
      await this.#env.helper.stageTextCommit?.({ text: binding.text });
      if (binding.pressEnter) {
        await this.#env.helper.sendInput({
          events: [
            {
              kind: "key",
              action: "press",
              key: "Enter",
              ...(pid !== undefined ? { targetPid: pid } : {}),
            },
          ],
        });
      }
      return;
    }

    if (binding.kind === "menu_invoke" && event === "tap") {
      await this.#env.helper.stageMenuInvoke?.({
        ...(pid !== undefined ? { pid } : {}),
        menuPath: [...binding.menuPath],
      });
      return;
    }

    if (binding.kind === "scrub_keys" && event === "change" && typeof value === "number") {
      const maxBurst = Math.max(1, Math.min(16, binding.maxBurst ?? 12));
      const steps = Math.max(-maxBurst, Math.min(maxBurst, Math.trunc(value)));
      if (steps === 0) return;
      const key = steps > 0 ? binding.incrementKey : binding.decrementKey;
      const count = Math.abs(steps);
      const mods = resolveDeclarativeModifiers(binding.modifiers, this.#env.platform);
      await this.#env.helper.sendInput({
        events: Array.from({ length: count }, () => ({
          kind: "key" as const,
          action: "press" as const,
          key,
          ...(mods ? { modifiers: mods } : {}),
          ...(pid !== undefined ? { targetPid: pid } : {}),
        })),
      });
      return;
    }

    if (binding.kind === "shuttle_jkl") {
      if (event === "change" && typeof value === "number") {
        const maxBurst = Math.max(1, Math.min(16, binding.maxBurst ?? 12));
        const steps = Math.max(-maxBurst, Math.min(maxBurst, Math.trunc(value)));
        if (steps === 0) return;
        const stopKey = binding.stopKey ?? "k";
        const decKey = binding.decrementKey ?? "ArrowLeft";
        const incKey = binding.incrementKey ?? "ArrowRight";
        const stepKey = steps > 0 ? incKey : decKey;
        const mods = resolveDeclarativeModifiers(binding.jogModifiers, this.#env.platform);
        const events: Array<{
          kind: "key";
          action: "press";
          key: string;
          modifiers?: ResolvedInputModifier[];
          targetPid?: number;
        }> = [];
        if ((this.#shuttleSpeedByControl.get(controlId)?.speed ?? 0) !== 0) {
          this.#shuttleSpeedByControl.delete(controlId);
          events.push({
            kind: "key",
            action: "press",
            key: stopKey,
            ...(pid !== undefined ? { targetPid: pid } : {}),
          });
        }
        for (let i = 0; i < Math.abs(steps); i++) {
          events.push({
            kind: "key",
            action: "press",
            key: stepKey,
            ...(mods ? { modifiers: mods } : {}),
            ...(pid !== undefined ? { targetPid: pid } : {}),
          });
        }
        await this.#env.helper.sendInput({ events });
        const stepLabel = steps > 0 ? `+${steps}f` : `${steps}f`;
        return { statePatch: { [controlId]: stepLabel } };
      }

      if (event === "shuttle" && typeof value === "number") {
        const targetSpeed = Math.max(-3, Math.min(3, Math.trunc(value)));
        const reverseKey = binding.reverseKey ?? "j";
        const stopKey = binding.stopKey ?? "k";
        const forwardKey = binding.forwardKey ?? "l";
        const prevSpeed = this.#shuttleSpeedByControl.get(controlId)?.speed ?? 0;
        if (targetSpeed === prevSpeed) return;

        const keysToPress: string[] = [];
        if (targetSpeed === 0) {
          this.#shuttleSpeedByControl.delete(controlId);
          keysToPress.push(stopKey);
        } else {
          this.#shuttleSpeedByControl.set(controlId, { speed: targetSpeed, stopKey });
          const sameSign =
            (prevSpeed > 0 && targetSpeed > 0) || (prevSpeed < 0 && targetSpeed < 0);
          const stepKey = targetSpeed > 0 ? forwardKey : reverseKey;
          if (sameSign && Math.abs(targetSpeed) > Math.abs(prevSpeed)) {
            const deltaPresses = Math.abs(targetSpeed) - Math.abs(prevSpeed);
            for (let i = 0; i < deltaPresses; i++) keysToPress.push(stepKey);
          } else {
            if (prevSpeed !== 0) keysToPress.push(stopKey);
            for (let i = 0; i < Math.abs(targetSpeed); i++) keysToPress.push(stepKey);
          }
        }

        await this.#env.helper.sendInput({
          events: keysToPress.map((key) => ({
            kind: "key" as const,
            action: "press" as const,
            key,
            ...(pid !== undefined ? { targetPid: pid } : {}),
          })),
        });
        const badge =
          targetSpeed === 0
            ? "0x"
            : targetSpeed > 0
              ? `+${targetSpeed}x`
              : `${targetSpeed}x`;
        return { statePatch: { [controlId]: badge } };
      }
    }
  }

  async interruptControl(): Promise<void> {
    const patch = await this.#releaseHeldAndShuttle();
    if (Object.keys(patch).length > 0) {
      this.#callbacks?.onStatePatched(patch);
    }
  }

  async deactivate(reason: StagePluginDeactivateReason): Promise<void> {
    await this.#releaseHeldAndShuttle();
    if (reason !== "focus_changed" && this.#restorableToggles.size > 0) {
      const pid = this.#target?.pid;
      const restoreEvents = [...this.#restorableToggles.values()].map((t) => ({
        kind: "key" as const,
        action: "press" as const,
        key: t.key,
        ...(t.modifiers ? { modifiers: [...t.modifiers] } : {}),
        ...(pid !== undefined ? { targetPid: pid, background: true } : {}),
      }));
      this.#restorableToggles.clear();
      await this.#env.helper.sendInput({ events: restoreEvents }).catch(() => {});
    } else {
      this.#restorableToggles.clear();
    }
    this.#callbacks = undefined;
  }

  async #releaseHeldAndShuttle(): Promise<Record<string, StagePluginValue>> {
    const pid = this.#target?.pid;
    const patch: Record<string, StagePluginValue> = {};
    const events: Array<{
      kind: "key";
      action: "up" | "press";
      key: string;
      modifiers?: ResolvedInputModifier[];
      targetPid?: number;
      background?: boolean;
    }> = [];

    for (const [ctrlId, held] of this.#heldControls.entries()) {
      patch[ctrlId] = false;
      events.push({
        kind: "key",
        action: "up",
        key: held.key,
        ...(held.modifiers ? { modifiers: [...held.modifiers] } : {}),
        ...(pid !== undefined ? { targetPid: pid } : {}),
      });
    }
    this.#heldControls.clear();

    for (const [ctrlId, activeShuttle] of this.#shuttleSpeedByControl.entries()) {
      if (activeShuttle.speed !== 0) {
        patch[ctrlId] = "0x";
        events.push({
          kind: "key",
          action: "press",
          key: activeShuttle.stopKey,
          ...(pid !== undefined ? { targetPid: pid, background: true } : {}),
        });
      }
    }
    this.#shuttleSpeedByControl.clear();

    if (events.length > 0) {
      await this.#env.helper.sendInput({ events }).catch(() => {});
    }
    return patch;
  }
}
