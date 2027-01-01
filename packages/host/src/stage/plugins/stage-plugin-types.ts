import type {
  RemoteDesktopStageRect,
  StagePluginActionEvent,
  StagePluginImuSample,
  StagePluginScalarValue,
  StagePluginSurface,
  StagePluginValue,
} from "@orbis/protocol";
import type { DesktopHelperDriver } from "../../remote-desktop-helper-client.js";

export interface StagePluginFocusTarget {
  deviceId: string;
  sessionId: string;
  windowId: string | null;
  pid?: number | undefined;
  appName?: string | undefined;
  bundleId?: string | undefined;
  windowTitle?: string | undefined;
  activeDocumentPath?: string | undefined;
  windowRect?: RemoteDesktopStageRect | undefined;
  dpiScalePercent?: number | undefined;
}

export interface StagePluginMatchRule {
  bundleIds?: readonly string[] | undefined;
  exeStems?: readonly string[] | undefined;
  appNames?: readonly string[] | undefined;
  titleSubstrings?: readonly string[] | undefined;
}

export type DeclarativeModifier = "shift" | "ctrl" | "alt" | "meta" | "primary";
export type ResolvedInputModifier = "shift" | "ctrl" | "alt" | "meta";

export function resolveDeclarativeModifiers(
  modifiers: readonly DeclarativeModifier[] | undefined,
  platform: NodeJS.Platform | undefined,
): ResolvedInputModifier[] | undefined {
  if (!modifiers || modifiers.length === 0) return undefined;
  const primary: ResolvedInputModifier = platform === "darwin" ? "meta" : "ctrl";
  const out = new Set<ResolvedInputModifier>();
  for (const mod of modifiers) {
    out.add(mod === "primary" ? primary : mod);
  }
  return out.size > 0 ? [...out] : undefined;
}

export interface DeclarativeKeyCombo {
  key: string;
  modifiers?: readonly DeclarativeModifier[] | undefined;
}

export type DeclarativePluginBinding =
  | {
      kind: "hotkey";
      key: string;
      modifiers?: readonly DeclarativeModifier[] | undefined;
      toggleState?: boolean | undefined;
      restoreOnExit?: boolean | undefined;
    }
  | {
      kind: "key_hold";
      key: string;
      modifiers?: readonly DeclarativeModifier[] | undefined;
    }
  | {
      kind: "segmented_hotkeys";
      options: Record<string, DeclarativeKeyCombo>;
    }
  | {
      kind: "text_commit";
      text: string;
      pressEnter?: boolean | undefined;
    }
  | {
      kind: "menu_invoke";
      menuPath: readonly number[];
    }
  | {
      kind: "scrub_keys";
      decrementKey: string;
      incrementKey: string;
      modifiers?: readonly DeclarativeModifier[] | undefined;
      maxBurst?: number | undefined;
    }
  | {
      kind: "shuttle_jkl";
      reverseKey?: string | undefined;
      stopKey?: string | undefined;
      forwardKey?: string | undefined;
      decrementKey?: string | undefined;
      incrementKey?: string | undefined;
      jogModifiers?: readonly DeclarativeModifier[] | undefined;
      maxBurst?: number | undefined;
    };

export type StagePluginRuntimeSpec =
  | {
      kind: "declarative";
      surface: StagePluginSurface;
      initialState?: Record<string, StagePluginValue> | undefined;
      bindings: Record<string, DeclarativePluginBinding>;
    }
  | {
      kind: "stdio";
      command: string;
      args?: readonly string[] | undefined;
      cwd?: string | undefined;
      activateTimeoutMs?: number | undefined;
      invokeTimeoutMs?: number | undefined;
    };

export interface StagePluginDescriptor {
  id: string;
  match: StagePluginMatchRule;
  runtime: StagePluginRuntimeSpec;
  trusted: boolean;
  manifestPath?: string | undefined;
}

export interface StagePluginHostCallbacks {
  onSurfaceUpdated: (
    surface: StagePluginSurface | null,
    state: Record<string, StagePluginValue>,
  ) => void;
  onStatePatched: (
    patch: Record<string, StagePluginValue>,
    notice?: string,
    noticeEn?: string,
  ) => void;
  onUnexpectedExit?: (() => void) | undefined;
  log?: ((line: string) => void) | undefined;
}

export interface StagePluginActivateResult {
  surface: StagePluginSurface;
  state: Record<string, StagePluginValue>;
}

export interface StagePluginInvokeInput {
  controlId: string;
  event: StagePluginActionEvent;
  value?: StagePluginScalarValue | undefined;
  imu?: StagePluginImuSample | undefined;
}

export interface StagePluginInvokeResult {
  surface?: StagePluginSurface | undefined;
  statePatch?: Record<string, StagePluginValue> | undefined;
  notice?: string | undefined;
  noticeEn?: string | undefined;
}

export type StagePluginDeactivateReason =
  | "focus_changed"
  | "stage_exited"
  | "disconnected"
  | "feature_withdrawn"
  | "shutdown";

export interface StagePluginInstance {
  readonly pluginId: string;
  activate(
    target: StagePluginFocusTarget,
    callbacks: StagePluginHostCallbacks,
  ): Promise<StagePluginActivateResult | null>;
  invoke(input: StagePluginInvokeInput): Promise<StagePluginInvokeResult | void>;
  interruptControl?(): Promise<void>;
  deactivate(reason: StagePluginDeactivateReason): Promise<void>;
}

export interface StagePluginEnvironment {
  helper: DesktopHelperDriver;
  stateDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  log?: ((line: string) => void) | undefined;
  requestGracefulAppRelaunch?: (() => Promise<boolean>) | undefined;
}
