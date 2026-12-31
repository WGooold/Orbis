import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupBot } from "./web/design-demo.js";

const langSource = readFileSync(new URL("./web/lang.js", import.meta.url), "utf8");
const siteSource = readFileSync(new URL("./web/site.js", import.meta.url), "utf8");
const downloadSource = siteSource.slice(0, siteSource.indexOf("void loadDownloads();"));

interface BootOptions {
  search?: string;
  stored?: string | null;
  languages?: string[];
  language?: string;
}

function bootLang(options: BootOptions = {}) {
  let saved = options.stored ?? null;
  let replacedUrl = "";
  const root = { lang: "zh-CN" };
  const footerBtn = {
    textContent: "English",
    attrs: {} as Record<string, string>,
    events: {} as Record<string, () => void>,
    setAttribute(k: string, v: string) { this.attrs[k] = v; },
    addEventListener(k: string, fn: () => void) { this.events[k] = fn; },
  };
  const windowObj: Record<string, any> = {
    location: {
      search: options.search ?? "",
      href: `https://orbising.com/${options.search ?? ""}#stage`,
    },
    history: {
      replaceState(_state: unknown, _title: string, url: string) {
        replacedUrl = url;
        const parsed = new URL(url, "https://orbising.com");
        windowObj.location.search = parsed.search;
        windowObj.location.href = parsed.href;
      },
    },
    navigator: {
      languages: options.languages,
      language: options.language,
    },
    localStorage: {
      getItem: (key: string) => (key === "orbis.lang" ? saved : null),
      setItem: (key: string, val: string) => { if (key === "orbis.lang") saved = val; },
    },
  };
  const documentObj = {
    readyState: "complete",
    title: "",
    documentElement: root,
    createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text }),
    querySelector: () => null,
    getElementById: (id: string) => (id === "footer-lang" ? footerBtn : null),
    addEventListener: () => {},
  };
  runInNewContext(langSource, { window: windowObj, document: documentObj, URL, URLSearchParams });
  return {
    orbisLang: windowObj.orbisLang,
    root,
    footerBtn,
    saved: () => saved,
    replacedUrl: () => replacedUrl,
  };
}

describe("public site language auto-detection and switching", () => {
  it("auto-detects English for non-Chinese browser locales and Chinese for zh-* locales", () => {
    expect(bootLang({ languages: ["en-US", "en"] }).root.lang).toBe("en");
    expect(bootLang({ languages: ["ja-JP", "en-US"] }).root.lang).toBe("en");
    expect(bootLang({ languages: ["de-DE"] }).root.lang).toBe("en");
    expect(bootLang({ language: "fr-FR" }).root.lang).toBe("en");

    expect(bootLang({ languages: ["zh-CN", "en-US"] }).root.lang).toBe("zh-CN");
    expect(bootLang({ languages: ["zh-TW", "zh"] }).root.lang).toBe("zh-CN");
    expect(bootLang({ language: "zh-HK" }).root.lang).toBe("zh-CN");
  });

  it("honors ?lang= query override above saved preference, and saved preference above browser locale", () => {
    expect(bootLang({ search: "?lang=en", stored: "zh-CN", languages: ["zh-CN"] }).root.lang).toBe("en");
    expect(bootLang({ search: "?lang=zh", stored: "en", languages: ["en-US"] }).root.lang).toBe("zh-CN");
    expect(bootLang({ stored: "en", languages: ["zh-CN"] }).root.lang).toBe("en");
    expect(bootLang({ stored: "zh-CN", languages: ["en-US"] }).root.lang).toBe("zh-CN");
  });

  it("persists manual toggles, updates an active ?lang= query param, and notifies subscribers", () => {
    const ctx = bootLang({ search: "?lang=en&step=2", languages: ["en-US"] });
    const events: string[] = [];
    ctx.orbisLang.subscribe((lang: string) => events.push(lang));
    expect(ctx.footerBtn.textContent).toBe("简体中文");

    ctx.footerBtn.events.click!();
    expect(ctx.root.lang).toBe("zh-CN");
    expect(ctx.saved()).toBe("zh-CN");
    expect(ctx.replacedUrl()).toBe("/?lang=zh&step=2#stage");
    expect(ctx.footerBtn.textContent).toBe("English");
    expect(events).toEqual(["zh-CN"]);
  });

  it("renders idiomatic English download recommendations and re-renders live when language flips", async () => {
    class MockEl {
      textContent = "";
      href = "";
      value = "";
      hidden = false;
      children: Array<MockEl | string> = [];
      classList = { toggle() {}, remove() {} };
      setAttribute() {}
      removeAttribute() {}
      addEventListener() {}
      append(...items: Array<MockEl | string>) { this.children.push(...items); }
      replaceChildren(...items: Array<MockEl | string>) { this.children = [...items]; }
      allText(): string {
        return this.children.length
          ? this.children.map(item => (typeof item === "string" ? item : item.allText())).join("")
          : this.textContent;
      }
    }
    const ids = [
      "primary-download", "primary-download-label", "download-more-toggle", "download-more-text",
      "download-drawer", "device-recommendation", "host-card", "app-card", "host-recommend",
      "app-recommend", "host-platform", "app-platform", "host-requirement", "app-requirement",
      "host-version", "app-version", "host-downloads", "app-downloads",
    ];
    const el = Object.fromEntries(ids.map(id => [id, new MockEl()])) as Record<string, MockEl>;
    el["host-platform"]!.value = "windows";
    el["app-platform"]!.value = "android";

    let subscriber: (() => void) | undefined;
    const docRoot = { lang: "en" };
    const apiData = {
      windows: [{ name: "OrbisHost-0.1.38-windows-x64-setup.exe", url: "downloads/OrbisHost-0.1.38-windows-x64-setup.exe", bytes: 15728640 }],
      macos: [{ name: "OrbisHost-0.1.38-macos-arm64.dmg", url: "downloads/OrbisHost-0.1.38-macos-arm64.dmg", bytes: 18874368 }],
      linux: [],
      android: "https://downloads.orbising.com/downloads/orbis.apk",
      androidUniversal: "https://downloads.orbising.com/downloads/orbis-universal.apk",
      androidVersion: "0.1.83",
      ios: "https://testflight.apple.com/join/9zGP1NZX",
    };
    let resolveFetch!: (val: any) => void;
    const vmCtx: Record<string, any> = {
      navigator: {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        userAgentData: { getHighEntropyValues: async () => ({ architecture: "arm" }) },
      },
      window: { orbisLang: { subscribe(fn: () => void) { subscriber = fn; } } },
      document: {
        documentElement: docRoot,
        getElementById: (id: string) => el[id],
        createElement: () => new MockEl(),
      },
      fetch: () => new Promise(resolve => { resolveFetch = resolve; }),
    };
    runInNewContext(`${downloadSource}\nthis.loadDownloads = loadDownloads;`, vmCtx);
    const pendingLoad = vmCtx.loadDownloads();

    // Before /v1/site resolves, loading placeholders must already be localized in English
    expect(el["host-version"]!.textContent).toBe("Checking version…");
    expect(el["host-downloads"]!.textContent).toBe("Loading download options…");
    expect(el["app-version"]!.textContent).toBe("Checking version…");
    expect(el["app-downloads"]!.textContent).toBe("Loading download options…");

    resolveFetch({ ok: true, json: async () => apiData });
    await pendingLoad;

    expect(el["primary-download-label"]!.textContent).toBe("Download for macOS");
    expect(el["download-more-text"]!.textContent).toBe("Also on Intel Mac · Windows · Linux CLI · Android · iOS");
    expect(el["device-recommendation"]!.allText()).toBe("RecommendedGet Orbis Host (macOS, Apple Silicon)");
    expect((el["host-downloads"]!.children[0] as MockEl).textContent).toBe("Download for macOS (18 MB)");
    expect((el["app-downloads"]!.children[0] as MockEl).textContent).toBe("Download Android APK");
    expect((el["app-downloads"]!.children[1] as MockEl).textContent).toBe("Universal APK (other ABIs)");

    docRoot.lang = "zh-CN";
    subscriber?.();
    expect(el["primary-download-label"]!.textContent).toBe("下载 macOS 版");
    expect((el["host-downloads"]!.children[0] as MockEl).textContent).toBe("下载 macOS 版（18 MB）");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("preserves Bot decision state across live English and Chinese toggles", () => {
    vi.useFakeTimers();
    let onLangChange: (() => void) | undefined;
    const docRoot = { lang: "en" };
    const decision = { innerHTML: "" };
    const sheet = { hidden: true, querySelector: () => ({ addEventListener() {} }) };
    const list = { innerHTML: "", querySelectorAll: () => [] };
    const nodes: Record<string, unknown> = {
      "#pipeline": { insertAdjacentHTML() {}, querySelectorAll: () => [] },
      "#workers": list,
      "#decision": decision,
      ".changes-sheet": sheet,
      "#bot-state": { textContent: "" },
    };
    const listeners: Record<string, (event: unknown) => void> = {};
    const root = {
      dataset: { phase: 0 },
      querySelector: (key: string) => nodes[key],
      addEventListener(name: string, fn: (event: unknown) => void) { listeners[name] = fn; },
    };
    vi.stubGlobal("window", { orbisLang: { subscribe(fn: () => void) { onLangChange = fn; } } });
    vi.stubGlobal("document", { documentElement: docRoot, querySelector: () => root });
    vi.stubGlobal("IntersectionObserver", class { observe() {} });

    setupBot();
    expect(decision.innerHTML).toContain("Dispatch in parallel");
    listeners.click!({ target: { closest: () => ({ id: "data-dispatch", dataset: {}, hasAttribute: (k: string) => k === "data-dispatch" }) } });
    vi.runAllTimers();
    expect(decision.innerHTML).toContain("Your decision");
    expect(decision.innerHTML).toContain("Keep originals");

    listeners.click!({ target: { closest: () => ({ id: "", dataset: { choice: "original" }, hasAttribute: () => false }) } });
    expect(decision.innerHTML).toContain("Applied: Keep originals");

    docRoot.lang = "zh-CN";
    onLangChange?.();
    expect(decision.innerHTML).toContain("已采用「保留原图」");
  });
});
