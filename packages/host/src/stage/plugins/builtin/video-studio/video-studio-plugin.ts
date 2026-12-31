import type { StagePluginSurface, StagePluginValue } from "@orbis/protocol";
import {
  resolveDeclarativeModifiers,
  type DeclarativeKeyCombo,
  type StagePluginActivateResult,
  type StagePluginDeactivateReason,
  type StagePluginDefinition,
  type StagePluginEnvironment,
  type StagePluginFocusTarget,
  type StagePluginHostCallbacks,
  type StagePluginInstance,
  type StagePluginInvokeInput,
  type StagePluginInvokeResult,
} from "../../stage-plugin-types.js";

export type VideoNleFamily = "jianying" | "davinci" | "premiere" | "finalcut";

interface VideoNleProfile {
  family: VideoNleFamily;
  nameZh: string;
  nameEn: string;
  splitCombo: DeclarativeKeyCombo;
  rippleTrimStartCombo: DeclarativeKeyCombo;
  rippleTrimEndCombo: DeclarativeKeyCombo;
  markerCombo: DeclarativeKeyCombo;
  undoCombo: DeclarativeKeyCombo;
  zoomInCombo: DeclarativeKeyCombo;
  zoomOutCombo: DeclarativeKeyCombo;
  fullscreenViewerCombo: DeclarativeKeyCombo;
  workspacePages?: ReadonlyArray<{
    id: string;
    label: string;
    labelEn: string;
    combo: DeclarativeKeyCombo;
  }>;
}

const NLE_PROFILES: Record<VideoNleFamily, VideoNleProfile> = {
  jianying: {
    family: "jianying",
    nameZh: "剪映专业版",
    nameEn: "CapCut Pro",
    splitCombo: { key: "b", modifiers: ["primary"] },
    rippleTrimStartCombo: { key: "q" },
    rippleTrimEndCombo: { key: "w" },
    markerCombo: { key: "m" },
    undoCombo: { key: "z", modifiers: ["primary"] },
    zoomInCombo: { key: "=", modifiers: ["primary"] },
    zoomOutCombo: { key: "-", modifiers: ["primary"] },
    fullscreenViewerCombo: { key: "f", modifiers: ["primary", "shift"] },
  },
  davinci: {
    family: "davinci",
    nameZh: "DaVinci Resolve",
    nameEn: "DaVinci Resolve",
    splitCombo: { key: "\\", modifiers: ["primary"] },
    rippleTrimStartCombo: { key: "[", modifiers: ["primary", "shift"] },
    rippleTrimEndCombo: { key: "]", modifiers: ["primary", "shift"] },
    markerCombo: { key: "m" },
    undoCombo: { key: "z", modifiers: ["primary"] },
    zoomInCombo: { key: "=", modifiers: ["primary"] },
    zoomOutCombo: { key: "-", modifiers: ["primary"] },
    fullscreenViewerCombo: { key: "f", modifiers: ["primary"] },
    workspacePages: [
      { id: "CUT", label: "快剪", labelEn: "Cut", combo: { key: "3", modifiers: ["shift"] } },
      { id: "EDIT", label: "剪辑", labelEn: "Edit", combo: { key: "4", modifiers: ["shift"] } },
      { id: "COLOR", label: "调色", labelEn: "Color", combo: { key: "6", modifiers: ["shift"] } },
      { id: "DELIVER", label: "交付", labelEn: "Deliver", combo: { key: "8", modifiers: ["shift"] } },
    ],
  },
  premiere: {
    family: "premiere",
    nameZh: "Premiere Pro",
    nameEn: "Premiere Pro",
    splitCombo: { key: "k", modifiers: ["primary"] },
    rippleTrimStartCombo: { key: "q" },
    rippleTrimEndCombo: { key: "w" },
    markerCombo: { key: "m" },
    undoCombo: { key: "z", modifiers: ["primary"] },
    zoomInCombo: { key: "=" },
    zoomOutCombo: { key: "-" },
    fullscreenViewerCombo: { key: "`", modifiers: ["ctrl"] },
  },
  finalcut: {
    family: "finalcut",
    nameZh: "Final Cut Pro",
    nameEn: "Final Cut Pro",
    splitCombo: { key: "b", modifiers: ["meta"] },
    rippleTrimStartCombo: { key: "[", modifiers: ["alt"] },
    rippleTrimEndCombo: { key: "]", modifiers: ["alt"] },
    markerCombo: { key: "m" },
    undoCombo: { key: "z", modifiers: ["meta"] },
    zoomInCombo: { key: "=", modifiers: ["meta"] },
    zoomOutCombo: { key: "-", modifiers: ["meta"] },
    fullscreenViewerCombo: { key: "1", modifiers: ["ctrl", "meta"] },
  },
};

export function resolveVideoNleFamily(target: StagePluginFocusTarget): VideoNleFamily {
  const hay = [
    target.bundleId ?? "",
    target.appName ?? "",
    target.windowTitle ?? "",
  ]
    .join(" ")
    .toLowerCase();

  if (hay.includes("davinci") || hay.includes("blackmagic") || /\bresolve(?:\.exe|\b)/.test(hay)) {
    return "davinci";
  }
  if (hay.includes("premiere")) {
    return "premiere";
  }
  if (hay.includes("final cut") || hay.includes("finalcut")) {
    return "finalcut";
  }
  return "jianying";
}

export const VIDEO_STUDIO_PLUGIN_DEFINITION: StagePluginDefinition = {
  id: "video-studio",
  match: {
    bundleIds: [
      "com.lemon.lvpro",
      "com.lemon.ee.lv",
      "com.bytedance.capcut*",
      "com.blackmagic-design.davinciresolve*",
      "com.adobe.premierepro*",
      "com.apple.finalcut*",
    ],
    exeStems: [
      "jianyingpro",
      "capcut",
      "resolve",
      "adobe premiere pro",
    ],
    appNames: [
      "剪映",
      "剪映专业版",
      "jianyingpro",
      "capcut",
      "davinci resolve",
      "adobe premiere pro",
      "premiere pro",
      "final cut pro",
    ],
  },
  createInstance(env: StagePluginEnvironment): StagePluginInstance {
    return new VideoStudioPluginInstance(env);
  },
};

export class VideoStudioPluginInstance implements StagePluginInstance {
  readonly pluginId = "video-studio";
  readonly #env: StagePluginEnvironment;

  #target: StagePluginFocusTarget | undefined;
  #profile: VideoNleProfile = NLE_PROFILES.jianying;
  #playing = false;
  #shuttleSpeed = 0;
  #accumulatedJogFrames = 0;
  #zoomLevel = 0;
  #cleanViewerOwned = false;
  #workspacePage = "EDIT";
  #lastActionZh = "飞梭就绪";
  #lastActionEn = "Jog Deck Ready";

  constructor(env: StagePluginEnvironment) {
    this.#env = env;
  }

  async activate(
    target: StagePluginFocusTarget,
    _callbacks: StagePluginHostCallbacks,
  ): Promise<StagePluginActivateResult> {
    this.#target = target;
    const family = resolveVideoNleFamily(target);
    this.#profile = NLE_PROFILES[family];
    this.#playing = false;
    this.#shuttleSpeed = 0;
    this.#accumulatedJogFrames = 0;
    this.#zoomLevel = 0;
    this.#cleanViewerOwned = false;
    this.#workspacePage = "EDIT";
    this.#lastActionZh = "飞梭逐帧就绪";
    this.#lastActionEn = "Frame Jog Ready";

    const isCapCutBrand =
      family === "jianying" &&
      `${target.bundleId ?? ""} ${target.appName ?? ""}`.toLowerCase().includes("capcut");
    if (isCapCutBrand) {
      this.#profile = { ...this.#profile, nameZh: "CapCut", nameEn: "CapCut" };
    }

    return {
      surface: this.#buildSurface(),
      state: this.#collectState(),
    };
  }

  async invoke(input: StagePluginInvokeInput): Promise<StagePluginInvokeResult | void> {
    const { controlId, event, value } = input;

    if (controlId === "clean_viewer_toggle" && event === "tap") {
      await this.#sendCombo(this.#profile.fullscreenViewerCombo);
      this.#cleanViewerOwned = !this.#cleanViewerOwned;
      this.#lastActionZh = this.#cleanViewerOwned ? "已开启全屏检片" : "已退出全屏检片";
      this.#lastActionEn = this.#cleanViewerOwned ? "Cinema Viewer On" : "Cinema Viewer Off";
      return { statePatch: this.#collectState() };
    }

    if (
      controlId === "workspace_page" &&
      (event === "change" || event === "tap") &&
      typeof value === "string"
    ) {
      const page = this.#profile.workspacePages?.find((p) => p.id === value);
      if (!page) return;
      await this.#sendCombo(page.combo);
      this.#workspacePage = page.id;
      this.#lastActionZh = `已切至${page.label}页`;
      this.#lastActionEn = `${page.labelEn} Page`;
      return { statePatch: this.#collectState() };
    }

    if (controlId === "transport_dial") {
      if (event === "change" && typeof value === "number") {
        const steps = Math.max(-12, Math.min(12, Math.trunc(value)));
        if (steps === 0) return;
        if (this.#shuttleSpeed !== 0) {
          this.#shuttleSpeed = 0;
          await this.#sendKey("k", 1);
        }
        this.#playing = false;
        this.#accumulatedJogFrames += steps;
        await this.#sendKey(steps > 0 ? "ArrowRight" : "ArrowLeft", Math.abs(steps));
        const sign = this.#accumulatedJogFrames >= 0 ? "+" : "";
        this.#lastActionZh = `逐帧微调 ${sign}${this.#accumulatedJogFrames}f`;
        this.#lastActionEn = `Jog ${sign}${this.#accumulatedJogFrames}f`;
        return { statePatch: this.#collectState() };
      }

      if (event === "shuttle" && typeof value === "number") {
        const targetSpeed = Math.max(-3, Math.min(3, Math.trunc(value)));
        if (targetSpeed === this.#shuttleSpeed) return;
        const prev = this.#shuttleSpeed;
        this.#shuttleSpeed = targetSpeed;

        const keys: string[] = [];
        if (targetSpeed === 0) {
          keys.push("k");
          this.#playing = false;
          this.#lastActionZh = "穿梭刹停";
          this.#lastActionEn = "Shuttle Parked";
        } else {
          this.#playing = true;
          const sameSign = (prev > 0 && targetSpeed > 0) || (prev < 0 && targetSpeed < 0);
          const stepKey = targetSpeed > 0 ? "l" : "j";
          if (sameSign && Math.abs(targetSpeed) > Math.abs(prev)) {
            for (let i = 0; i < Math.abs(targetSpeed) - Math.abs(prev); i++) keys.push(stepKey);
          } else {
            if (prev !== 0) keys.push("k");
            for (let i = 0; i < Math.abs(targetSpeed); i++) keys.push(stepKey);
          }
          const mult = targetSpeed > 0 ? `+${targetSpeed}x` : `${targetSpeed}x`;
          this.#lastActionZh = `变速穿梭 ${mult}`;
          this.#lastActionEn = `Shuttle ${mult}`;
        }

        await this.#sendKeySequence(keys);
        return { statePatch: this.#collectState() };
      }
    }

    if (controlId === "play_pause" && event === "tap") {
      this.#shuttleSpeed = 0;
      this.#playing = !this.#playing;
      this.#accumulatedJogFrames = 0;
      await this.#sendKey("Space", 1);
      this.#lastActionZh = this.#playing ? "时间线播放中" : "已暂停";
      this.#lastActionEn = this.#playing ? "Playing" : "Paused";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "split_clip" && event === "tap") {
      this.#accumulatedJogFrames = 0;
      await this.#sendCombo(this.#profile.splitCombo);
      this.#lastActionZh = "已在播放头分割片段";
      this.#lastActionEn = "Split at Playhead";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "ripple_trim_start" && event === "tap") {
      this.#accumulatedJogFrames = 0;
      await this.#sendCombo(this.#profile.rippleTrimStartCombo);
      this.#lastActionZh = "已波纹裁剪片头";
      this.#lastActionEn = "Ripple Trimmed Start";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "ripple_trim_end" && event === "tap") {
      this.#accumulatedJogFrames = 0;
      await this.#sendCombo(this.#profile.rippleTrimEndCombo);
      this.#lastActionZh = "已波纹裁剪片尾";
      this.#lastActionEn = "Ripple Trimmed End";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "add_marker" && event === "tap") {
      await this.#sendCombo(this.#profile.markerCombo);
      this.#lastActionZh = "已打拍点标记";
      this.#lastActionEn = "Added Beat Marker";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "undo_edit" && event === "tap") {
      await this.#sendCombo(this.#profile.undoCombo);
      this.#lastActionZh = "已撤销上步剪辑";
      this.#lastActionEn = "Undid Last Edit";
      return { statePatch: this.#collectState() };
    }

    if (controlId === "timeline_zoom" && event === "change" && typeof value === "number") {
      const steps = Math.max(-6, Math.min(6, Math.trunc(value)));
      if (steps === 0) return;
      this.#zoomLevel = Math.max(-12, Math.min(12, this.#zoomLevel + steps));
      const combo = steps > 0 ? this.#profile.zoomInCombo : this.#profile.zoomOutCombo;
      for (let i = 0; i < Math.abs(steps); i++) {
        await this.#sendCombo(combo);
      }
      return { statePatch: this.#collectState() };
    }
  }

  async interruptControl(): Promise<void> {
    if (this.#shuttleSpeed !== 0) {
      this.#shuttleSpeed = 0;
      const pid = this.#target?.pid;
      await this.#env.helper
        .sendInput({
          events: [
            {
              kind: "key",
              action: "press",
              key: "k",
              ...(pid !== undefined ? { targetPid: pid, background: true } : {}),
            },
          ],
        })
        .catch(() => {});
    }
  }

  async deactivate(reason: StagePluginDeactivateReason): Promise<void> {
    await this.interruptControl();
    if (this.#cleanViewerOwned) {
      this.#cleanViewerOwned = false;
      if (reason !== "focus_changed") {
        await this.#sendCombo(this.#profile.fullscreenViewerCombo).catch(() => {});
      }
    }
  }

  async #sendCombo(combo: DeclarativeKeyCombo): Promise<void> {
    const pid = this.#target?.pid;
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
  }

  async #sendKey(key: string, count: number): Promise<void> {
    const pid = this.#target?.pid;
    await this.#env.helper.sendInput({
      events: Array.from({ length: count }, () => ({
        kind: "key" as const,
        action: "press" as const,
        key,
        ...(pid !== undefined ? { targetPid: pid } : {}),
      })),
    });
  }

  async #sendKeySequence(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const pid = this.#target?.pid;
    await this.#env.helper.sendInput({
      events: keys.map((key) => ({
        kind: "key" as const,
        action: "press" as const,
        key,
        ...(pid !== undefined ? { targetPid: pid } : {}),
      })),
    });
  }

  #buildSurface(): StagePluginSurface {
    const pages = this.#profile.workspacePages;
    return {
      pluginId: "video-studio",
      title: `${this.#profile.nameZh} 飞梭剪辑台`,
      titleEn: `${this.#profile.nameEn} Speed Deck`,
      shortTitle: "飞梭台",
      shortTitleEn: "Edit Deck",
      icon: "dial.medium.fill",
      status: {
        id: "nle_status",
        actionId: "clean_viewer_toggle",
        actionLabel: "纯净检片",
        actionLabelEn: "Clean View",
        actionIcon: "arrow.up.left.and.arrow.down.right",
      },
      sections: [
        {
          id: "jog_transport",
          title: "机械飞梭与变速检片",
          titleEn: "Tactile Jog & Shuttle Wheel",
          controls: [
            ...(pages
              ? [
                  {
                    kind: "segmented" as const,
                    id: "workspace_page",
                    options: pages.map((p) => ({
                      id: p.id,
                      label: p.label,
                      labelEn: p.labelEn,
                    })),
                  },
                ]
              : []),
            {
              kind: "dial",
              id: "transport_dial",
              label: "逐帧飞梭盘",
              labelEn: "Jog / Shuttle",
              icon: "dial.medium.fill",
              unit: "f",
              shuttle: true,
              stepLabel: "内圈逐帧 · 外圈穿梭",
              stepLabelEn: "Inner Frame · Outer JKL",
            },
          ],
        },
        {
          id: "ripple_cut",
          title: "单手波纹快剪",
          titleEn: "One-Hand Ripple Cut",
          controls: [
            {
              kind: "button",
              id: "play_pause",
              label: "播放 / 暂停",
              labelEn: "Play / Pause",
              icon: "play.fill",
              behavior: "toggle",
            },
            {
              kind: "button",
              id: "split_clip",
              label: "一刀分割",
              labelEn: "Blade Split",
              icon: "scissors",
              behavior: "tap",
              tone: "accent",
            },
            {
              kind: "button",
              id: "ripple_trim_start",
              label: "波纹删前",
              labelEn: "Trim Start",
              icon: "arrow.left.to.line",
              behavior: "tap",
            },
            {
              kind: "button",
              id: "ripple_trim_end",
              label: "波纹删后",
              labelEn: "Trim End",
              icon: "arrow.right.to.line",
              behavior: "tap",
            },
            {
              kind: "button",
              id: "add_marker",
              label: "拍点打标",
              labelEn: "Add Marker",
              icon: "bookmark.fill",
              behavior: "tap",
            },
            {
              kind: "button",
              id: "undo_edit",
              label: "撤销剪辑",
              labelEn: "Undo",
              icon: "arrow.uturn.backward",
              behavior: "tap",
            },
          ],
        },
        {
          id: "timeline_view",
          title: "轨道视野",
          titleEn: "Timeline Scale",
          controls: [
            {
              kind: "scrub",
              id: "timeline_zoom",
              label: "时间线缩放",
              labelEn: "Timeline Zoom",
              icon: "plus.magnifyingglass",
            },
          ],
        },
      ],
      pinnedIds: ["play_pause", "split_clip", "ripple_trim_start", "ripple_trim_end"],
    };
  }

  #collectState(): Record<string, StagePluginValue> {
    let dialReadout: string;
    if (this.#shuttleSpeed !== 0) {
      dialReadout = this.#shuttleSpeed > 0 ? `▶▶ +${this.#shuttleSpeed}x` : `◀◀ ${this.#shuttleSpeed}x`;
    } else if (this.#accumulatedJogFrames !== 0) {
      const sign = this.#accumulatedJogFrames > 0 ? "+" : "";
      dialReadout = `${sign}${this.#accumulatedJogFrames}f`;
    } else {
      dialReadout = this.#playing ? "▶ 1x" : "0f";
    }

    return {
      nle_status: {
        text: `${this.#profile.nameZh} · ${this.#lastActionZh}`,
        textEn: `${this.#profile.nameEn} · ${this.#lastActionEn}`,
        tone: this.#shuttleSpeed !== 0 || this.#playing ? "live" : "neutral",
        actionLabel: this.#cleanViewerOwned ? "退出检片" : "纯净检片",
        actionLabelEn: this.#cleanViewerOwned ? "Exit Full" : "Clean View",
        actionIcon: this.#cleanViewerOwned
          ? "arrow.down.right.and.arrow.up.left"
          : "arrow.up.left.and.arrow.down.right",
      },
      ...(this.#profile.workspacePages ? { workspace_page: this.#workspacePage } : {}),
      transport_dial: dialReadout,
      play_pause: this.#playing,
      timeline_zoom: this.#zoomLevel,
    };
  }
}
