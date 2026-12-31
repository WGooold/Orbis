/**
 * Official zero-code `declarative` starter plugin manifests (`plugin.json`) for NLE video editors.
 *
 * Every pack here runs 100% through the public `DeclarativeStagePluginInstance` JSON runtime —
 * zero privileged TypeScript code in `@orbis/host`. Users can edit `<stateDir>/stage-plugins/<id>/plugin.json`
 * directly and see live hot-reload on their mobile Mist Porcelain console.
 */

export interface StarterPackFileMap {
  readonly id: string;
  readonly trustedStdio?: boolean | undefined;
  readonly files: Readonly<Record<string, string>>;
}

function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export const VIDEO_CUT_STARTER_PACK: StarterPackFileMap = {
  id: "video-cut",
  files: {
    "plugin.json": prettyJson({
      schemaVersion: 1,
      id: "video-cut",
      match: {
        bundleIds: [
          "com.lemon.lvpro",
          "com.lemon.ee.lv",
          "com.apple.FinalCut",
          "com.apple.FinalCutTrial",
        ],
        exeStems: ["jianyingpro", "capcut", "vegas"],
        appNames: ["剪映专业版", "剪映", "CapCut", "Final Cut Pro"],
      },
      runtime: {
        kind: "declarative",
        surface: {
          pluginId: "video-cut",
          title: "视频飞梭快剪台",
          titleEn: "Shuttle Cut Deck",
          shortTitle: "快剪台",
          shortTitleEn: "Cut Deck",
          icon: "dial.medium.fill",
          pinnedIds: ["play_pause", "split_clip", "ripple_trim_start", "ripple_trim_end"],
          sections: [
            {
              id: "shuttle_wheel",
              title: "逐帧飞梭与变速检片",
              titleEn: "Jog Wheel & J·K·L Shuttle",
              controls: [
                {
                  kind: "dial",
                  id: "transport_dial",
                  label: "逐帧拨盘 · 外圈变速穿梭",
                  labelEn: "Frame Jog · Outer J·K·L Shuttle",
                  shuttle: true,
                  stepLabel: "1 帧",
                },
              ],
            },
            {
              id: "quick_cut",
              title: "单手波纹快剪",
              titleEn: "One-Hand Ripple Cut",
              controls: [
                {
                  kind: "button",
                  id: "play_pause",
                  label: "播放 / 暂停",
                  labelEn: "Play / Pause",
                  icon: "playpause.fill",
                  behavior: "tap",
                  tone: "accent",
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
                  label: "波纹裁头 Q",
                  labelEn: "Ripple In (Q)",
                  icon: "arrow.right.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "ripple_trim_end",
                  label: "波纹裁尾 W",
                  labelEn: "Ripple Out (W)",
                  icon: "arrow.left.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "add_marker",
                  label: "打拍点标记",
                  labelEn: "Beat Marker",
                  icon: "bookmark.fill",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "undo_edit",
                  label: "撤销上步",
                  labelEn: "Undo",
                  icon: "arrow.uturn.backward",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "clean_viewer",
                  label: "全屏检片",
                  labelEn: "Cinema View",
                  icon: "arrow.up.left.and.arrow.down.right",
                  behavior: "toggle",
                },
                {
                  kind: "scrub",
                  id: "timeline_zoom",
                  label: "时间线无级缩放",
                  labelEn: "Timeline Zoom",
                  icon: "plus.magnifyingglass",
                },
              ],
            },
          ],
        },
        initialState: {
          transport_dial: "0x",
          clean_viewer: false,
        },
        bindings: {
          transport_dial: {
            kind: "shuttle_jkl",
            reverseKey: "j",
            stopKey: "k",
            forwardKey: "l",
            decrementKey: "ArrowLeft",
            incrementKey: "ArrowRight",
            maxBurst: 12,
          },
          play_pause: { kind: "hotkey", key: "Space" },
          split_clip: { kind: "hotkey", key: "b", modifiers: ["primary"] },
          ripple_trim_start: { kind: "hotkey", key: "q" },
          ripple_trim_end: { kind: "hotkey", key: "w" },
          add_marker: { kind: "hotkey", key: "m" },
          undo_edit: { kind: "hotkey", key: "z", modifiers: ["primary"] },
          clean_viewer: {
            kind: "hotkey",
            key: "f",
            modifiers: ["primary", "shift"],
            toggleState: true,
            restoreOnExit: true,
          },
          timeline_zoom: {
            kind: "scrub_keys",
            decrementKey: "-",
            incrementKey: "=",
            modifiers: ["primary"],
            maxBurst: 6,
          },
        },
      },
    }),
  },
};

export const DAVINCI_STUDIO_STARTER_PACK: StarterPackFileMap = {
  id: "davinci-studio",
  files: {
    "plugin.json": prettyJson({
      schemaVersion: 1,
      id: "davinci-studio",
      match: {
        bundleIds: ["com.blackmagic-design.DaVinciResolve*"],
        exeStems: ["resolve"],
        appNames: ["DaVinci Resolve"],
      },
      runtime: {
        kind: "declarative",
        surface: {
          pluginId: "davinci-studio",
          title: "达芬奇飞梭调色剪辑台",
          titleEn: "DaVinci Speed & Color Deck",
          shortTitle: "达芬奇台",
          shortTitleEn: "Resolve",
          icon: "camera.aperture",
          pinnedIds: ["play_pause", "split_clip", "ripple_trim_start", "clean_viewer"],
          sections: [
            {
              id: "resolve_pages",
              title: "工作区秒切与机械飞梭",
              titleEn: "Workspace & Speed Dial",
              controls: [
                {
                  kind: "segmented",
                  id: "workspace_page",
                  label: "工作区",
                  labelEn: "Page",
                  options: [
                    { id: "CUT", label: "快编", labelEn: "Cut" },
                    { id: "EDIT", label: "剪辑", labelEn: "Edit" },
                    { id: "COLOR", label: "调色", labelEn: "Color" },
                    { id: "DELIVER", label: "交付", labelEn: "Deliver" },
                  ],
                },
                {
                  kind: "dial",
                  id: "transport_dial",
                  label: "逐帧拨盘 · J·K·L 穿梭",
                  labelEn: "Frame Jog · J·K·L Shuttle",
                  shuttle: true,
                  stepLabel: "1 帧",
                },
              ],
            },
            {
              id: "resolve_cut",
              title: "精准快剪与纯净监看",
              titleEn: "Precision Trim & Cinema View",
              controls: [
                {
                  kind: "button",
                  id: "play_pause",
                  label: "播放 / 暂停",
                  labelEn: "Play / Pause",
                  icon: "playpause.fill",
                  behavior: "tap",
                  tone: "accent",
                },
                {
                  kind: "button",
                  id: "split_clip",
                  label: "刀片切开",
                  labelEn: "Razor Split",
                  icon: "scissors",
                  behavior: "tap",
                  tone: "accent",
                },
                {
                  kind: "button",
                  id: "ripple_trim_start",
                  label: "波纹裁头",
                  labelEn: "Ripple Start",
                  icon: "arrow.right.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "ripple_trim_end",
                  label: "波纹裁尾",
                  labelEn: "Ripple End",
                  icon: "arrow.left.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "add_marker",
                  label: "帧标记 M",
                  labelEn: "Marker",
                  icon: "bookmark.fill",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "clean_viewer",
                  label: "纯净影院监看",
                  labelEn: "Cinema Viewer",
                  icon: "arrow.up.left.and.arrow.down.right",
                  behavior: "toggle",
                },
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
        },
        initialState: {
          workspace_page: "EDIT",
          transport_dial: "0x",
          clean_viewer: false,
        },
        bindings: {
          workspace_page: {
            kind: "segmented_hotkeys",
            options: {
              CUT: { key: "2", modifiers: ["shift"] },
              EDIT: { key: "4", modifiers: ["shift"] },
              COLOR: { key: "6", modifiers: ["shift"] },
              DELIVER: { key: "8", modifiers: ["shift"] },
            },
          },
          transport_dial: {
            kind: "shuttle_jkl",
            reverseKey: "j",
            stopKey: "k",
            forwardKey: "l",
            decrementKey: "ArrowLeft",
            incrementKey: "ArrowRight",
            maxBurst: 12,
          },
          play_pause: { kind: "hotkey", key: "Space" },
          split_clip: { kind: "hotkey", key: "\\", modifiers: ["primary"] },
          ripple_trim_start: { kind: "hotkey", key: "[", modifiers: ["primary", "shift"] },
          ripple_trim_end: { kind: "hotkey", key: "]", modifiers: ["primary", "shift"] },
          add_marker: { kind: "hotkey", key: "m" },
          clean_viewer: {
            kind: "hotkey",
            key: "f",
            modifiers: ["primary"],
            toggleState: true,
            restoreOnExit: true,
          },
          timeline_zoom: {
            kind: "scrub_keys",
            decrementKey: "-",
            incrementKey: "=",
            modifiers: ["primary"],
            maxBurst: 6,
          },
        },
      },
    }),
  },
};

export const PREMIERE_STUDIO_STARTER_PACK: StarterPackFileMap = {
  id: "premiere-studio",
  files: {
    "plugin.json": prettyJson({
      schemaVersion: 1,
      id: "premiere-studio",
      match: {
        bundleIds: ["com.adobe.PremierePro*"],
        exeStems: ["adobe premiere pro"],
        appNames: ["Adobe Premiere Pro", "Premiere Pro"],
      },
      runtime: {
        kind: "declarative",
        surface: {
          pluginId: "premiere-studio",
          title: "Premiere 飞梭快剪台",
          titleEn: "Premiere Shuttle Deck",
          shortTitle: "PR 快剪",
          shortTitleEn: "Premiere",
          icon: "film.stack",
          pinnedIds: ["play_pause", "split_clip", "ripple_trim_start", "ripple_trim_end"],
          sections: [
            {
              id: "pr_shuttle",
              title: "逐帧飞梭与变速检片",
              titleEn: "Frame Jog & J·K·L Shuttle",
              controls: [
                {
                  kind: "dial",
                  id: "transport_dial",
                  label: "逐帧拨盘 · 外圈变速穿梭",
                  labelEn: "Frame Jog · Outer J·K·L Shuttle",
                  shuttle: true,
                  stepLabel: "1 帧",
                },
              ],
            },
            {
              id: "pr_cut",
              title: "波纹快剪与节目监看",
              titleEn: "Ripple Cut & Program Monitor",
              controls: [
                {
                  kind: "button",
                  id: "play_pause",
                  label: "播放 / 暂停",
                  labelEn: "Play / Pause",
                  icon: "playpause.fill",
                  behavior: "tap",
                  tone: "accent",
                },
                {
                  kind: "button",
                  id: "split_clip",
                  label: "剃刀切开",
                  labelEn: "Add Edit",
                  icon: "scissors",
                  behavior: "tap",
                  tone: "accent",
                },
                {
                  kind: "button",
                  id: "ripple_trim_start",
                  label: "波纹裁头 Q",
                  labelEn: "Ripple In (Q)",
                  icon: "arrow.right.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "ripple_trim_end",
                  label: "波纹裁尾 W",
                  labelEn: "Ripple Out (W)",
                  icon: "arrow.left.to.line",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "add_marker",
                  label: "标记点 M",
                  labelEn: "Marker",
                  icon: "bookmark.fill",
                  behavior: "tap",
                },
                {
                  kind: "button",
                  id: "clean_viewer",
                  label: "最大化监看",
                  labelEn: "Max Frame",
                  icon: "arrow.up.left.and.arrow.down.right",
                  behavior: "toggle",
                },
                {
                  kind: "scrub",
                  id: "timeline_zoom",
                  label: "轨道缩放",
                  labelEn: "Track Zoom",
                  icon: "plus.magnifyingglass",
                },
              ],
            },
          ],
        },
        initialState: {
          transport_dial: "0x",
          clean_viewer: false,
        },
        bindings: {
          transport_dial: {
            kind: "shuttle_jkl",
            reverseKey: "j",
            stopKey: "k",
            forwardKey: "l",
            decrementKey: "ArrowLeft",
            incrementKey: "ArrowRight",
            maxBurst: 12,
          },
          play_pause: { kind: "hotkey", key: "Space" },
          split_clip: { kind: "hotkey", key: "k", modifiers: ["primary"] },
          ripple_trim_start: { kind: "hotkey", key: "q" },
          ripple_trim_end: { kind: "hotkey", key: "w" },
          add_marker: { kind: "hotkey", key: "m" },
          clean_viewer: {
            kind: "hotkey",
            key: "`",
            toggleState: true,
            restoreOnExit: true,
          },
          timeline_zoom: {
            kind: "scrub_keys",
            decrementKey: "-",
            incrementKey: "=",
            maxBurst: 6,
          },
        },
      },
    }),
  },
};
