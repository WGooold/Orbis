import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const siteSource = readFileSync(new URL("./web/site.js", import.meta.url), "utf8");
const downloadSource = siteSource.slice(0, siteSource.indexOf("void loadDownloads();"));

class MockElement {
  tag: string;
  className = "";
  textContent = "";
  href = "";
  value = "";
  hidden = false;
  attributes: Record<string, string> = {};
  children: Array<MockElement | string> = [];
  classes = new Set<string>();
  events: Record<string, (event: any) => void> = {};
  classList = {
    toggle: (name: string, force?: boolean) => {
      if (force === undefined) {
        if (this.classes.has(name)) this.classes.delete(name); else this.classes.add(name);
      } else if (force) this.classes.add(name); else this.classes.delete(name);
    },
    remove: (name: string) => { this.classes.delete(name); },
    contains: (name: string) => this.classes.has(name),
  };
  constructor(tag = "div") { this.tag = tag; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  getAttribute(name: string) { return this.attributes[name]; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  addEventListener(name: string, fn: (event: any) => void) { this.events[name] = fn; }
  append(...items: Array<MockElement | string>) { this.children.push(...items); }
  replaceChildren(...items: Array<MockElement | string>) { this.children = [...items]; }
  allText(): string {
    return this.children.length > 0
      ? this.children.map(item => typeof item === "string" ? item : item.allText()).join("")
      : this.textContent;
  }
}

const sampleSiteData = {
  windows: [
    { name: "OrbisHost-0.1.25-windows-x64-setup.exe", url: "downloads/OrbisHost-0.1.25-windows-x64-setup.exe", checksumUrl: "downloads/OrbisHost-0.1.25-windows-x64-setup.exe.sha256", bytes: 15728640 },
    { name: "OrbisHost-0.1.25-windows-x64.zip", url: "downloads/OrbisHost-0.1.25-windows-x64.zip", checksumUrl: "downloads/OrbisHost-0.1.25-windows-x64.zip.sha256", bytes: 14680064 },
  ],
  macos: [
    { name: "OrbisHost-0.1.25-macos-arm64.dmg", url: "downloads/OrbisHost-0.1.25-macos-arm64.dmg", checksumUrl: "downloads/OrbisHost-0.1.25-macos-arm64.dmg.sha256", bytes: 18874368 },
    { name: "OrbisHost-0.1.25-macos-x64.dmg", url: "downloads/OrbisHost-0.1.25-macos-x64.dmg", checksumUrl: "downloads/OrbisHost-0.1.25-macos-x64.dmg.sha256", bytes: 19922944 },
  ],
  linux: [
    { name: "OrbisHost-0.1.27-linux-x64-cli.tar.gz", url: "https://downloads.example/downloads/OrbisHost-0.1.27-linux-x64-cli.tar.gz", bytes: 20971520 },
    { name: "OrbisHost-0.1.27-linux-arm64-cli.tar.gz", url: "https://downloads.example/downloads/OrbisHost-0.1.27-linux-arm64-cli.tar.gz", bytes: 20971520 },
  ],
  android: "https://orbising.com/downloads/orbis.apk",
  androidVersion: "0.1.49",
  ios: "https://testflight.apple.com/join/9zGP1NZX",
};

async function runDownloads(nav: Record<string, any>, apiData: any = sampleSiteData) {
  const elements: Record<string, MockElement> = {
    "primary-download": new MockElement("a"),
    "primary-download-label": new MockElement("span"),
    "download-more-toggle": new MockElement("button"),
    "download-more-text": new MockElement("span"),
    "download-drawer": new MockElement("div"),
    "device-recommendation": new MockElement("p"),
    "host-card": new MockElement("article"),
    "app-card": new MockElement("article"),
    "host-recommend": new MockElement("span"),
    "app-recommend": new MockElement("span"),
    "host-platform": new MockElement("select"),
    "app-platform": new MockElement("select"),
    "host-requirement": new MockElement("p"),
    "app-requirement": new MockElement("p"),
    "host-version": new MockElement("span"),
    "app-version": new MockElement("span"),
    "host-downloads": new MockElement("div"),
    "app-downloads": new MockElement("div"),
  };
  elements["download-drawer"]!.hidden = true;
  elements["device-recommendation"]!.hidden = true;
  elements["host-recommend"]!.hidden = true;
  elements["app-recommend"]!.hidden = true;
  elements["host-platform"]!.value = "windows";
  elements["app-platform"]!.value = "android";

  const context: Record<string, any> = {
    navigator: nav,
    document: {
      getElementById: (id: string) => elements[id],
      createElement: (tag: string) => new MockElement(tag),
    },
    fetch: async () => apiData
      ? { ok: true, json: async () => apiData }
      : { ok: false, json: async () => ({}) },
  };
  runInNewContext(`${downloadSource}\nthis.loadDownloads = loadDownloads;`, context);
  await context.loadDownloads();
  return elements;
}

describe("public site download cards and device recommendation", () => {
  // LINUX-HOST-PACKAGE-05: don't route an ARM server or an Android browser to the x64 CLI.
  it.each([["x86_64", "x64"], ["aarch64", "arm64"]])("selects the published Linux CLI for %s", async (machine, target) => {
    const el = await runDownloads({ userAgent: `Mozilla/5.0 (X11; Linux ${machine})`, platform: `Linux ${machine}` });
    expect(el["host-platform"]!.value).toBe(`linux-${target}`);
    // LINUX-HOST-DOWNLOAD-07: CDN rewriting must not strand the CLI at an unsupported mirror.
    expect((el["host-downloads"]!.children[0] as MockElement).href).toBe(`./downloads/OrbisHost-0.1.27-linux-${target}-cli.tar.gz`);
  });

  it("shows Linux as pending rather than offering Windows when there is no Linux archive", async () => {
    const el = await runDownloads({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)", platform: "Linux x86_64" }, { ...sampleSiteData, linux: [] });
    expect(el["host-platform"]!.value).toBe("linux-x64");
    expect(el["host-downloads"]!.children).toHaveLength(0);
    expect(el["device-recommendation"]!.hidden).toBe(true);
  });
  it("omits SHA-256, portable ZIP, and redundant instructional copy", async () => {
    const html = readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
    expect(html).not.toContain('id="host-detail"');
    expect(html).not.toContain('id="host-note"');
    expect(html).not.toContain('id="app-detail"');
    expect(html).not.toContain('id="app-note"');

    const el = await runDownloads({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", platform: "Win32" });
    const hostLinks = el["host-downloads"]!.children as MockElement[];
    expect(hostLinks).toHaveLength(1);
    expect(hostLinks[0]!.href).toBe("downloads/OrbisHost-0.1.25-windows-x64-setup.exe");
    expect(hostLinks[0]!.textContent).toBe("下载 Windows 版（15 MB）");

    const appLinks = el["app-downloads"]!.children as MockElement[];
    expect(appLinks).toHaveLength(1);
    expect(appLinks[0]!.href).toBe("https://orbising.com/downloads/orbis.apk");
    expect(appLinks[0]!.textContent).toBe("下载 Android 版");
  });

  // SITE-ANDROID-DUAL-01: the primary link stays first; show a compatibility link only when published.
  it("offers the Android compatibility APK without replacing the primary download", async () => {
    const nav = { userAgent: "Mozilla/5.0 (Linux; Android 15)", platform: "Linux armv8l" };
    const androidUniversal = "https://orbising.com/downloads/orbis-universal.apk";
    const el = await runDownloads(nav, { ...sampleSiteData, androidUniversal });
    expect(el["app-downloads"]!.children).toMatchObject([
      { href: sampleSiteData.android, textContent: "下载 Android 版" },
      { href: androidUniversal, textContent: "通用兼容版（其他架构）" },
    ]);
    for (const unavailable of [null, "http://orbising.com/downloads/orbis-universal.apk"]) {
      const fallback = await runDownloads(nav, { ...sampleSiteData, androidUniversal: unavailable });
      expect(fallback["app-downloads"]!.children).toMatchObject([{ href: sampleSiteData.android }]);
    }
  });

  it("recommends and selects the matching platform for Windows, macOS Silicon, Android, and iOS", async () => {
    const macArm = await runDownloads({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      userAgentData: { getHighEntropyValues: async () => ({ architecture: "arm" }) },
    });
    expect(macArm["host-platform"]!.value).toBe("macos-arm64");
    expect(macArm["device-recommendation"]!.hidden).toBe(false);
    expect(macArm["device-recommendation"]!.allText()).toContain("Orbis Host（macOS，Apple Silicon）");
    expect(macArm["host-card"]!.classList.contains("is-recommended")).toBe(true);
    expect(macArm["host-recommend"]!.hidden).toBe(false);
    expect(macArm["app-recommend"]!.hidden).toBe(true);

    const ios = await runDownloads({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    expect(ios["app-platform"]!.value).toBe("ios");
    expect(ios["device-recommendation"]!.allText()).toContain("Orbis App（iOS）");
    expect(ios["app-card"]!.classList.contains("is-recommended")).toBe(true);
    expect(ios["host-card"]!.classList.contains("is-recommended")).toBe(false);

    const android = await runDownloads({
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
      platform: "Linux armv8l",
    });
    expect(android["app-platform"]!.value).toBe("android");
    expect(android["device-recommendation"]!.allText()).toContain("Orbis App（Android）");
    expect(android["app-card"]!.classList.contains("is-recommended")).toBe(true);
  });

  it("falls back to default Windows selection if macOS release is not published yet", async () => {
    const macNoRelease = await runDownloads(
      { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel" },
      { ...sampleSiteData, macos: [] },
    );
    expect(macNoRelease["host-platform"]!.value).toBe("windows");
    expect(macNoRelease["host-version"]!.textContent).toBe("预览版 0.1.25");
    expect(macNoRelease["device-recommendation"]!.allText()).toContain("Orbis Host（macOS）");
  });

  it("places the recommended download hero at the top beside the GitHub link and toggles all platforms", async () => {
    const html = readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
    expect(html.indexOf('id="download"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="download"')).toBeLessThan(html.indexOf('class="agent-theatre"'));
    expect(html).toContain('<span>查看 GitHub 仓库</span>');
    expect(html).toContain('id="download-drawer" hidden');

    const macArm = await runDownloads({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      platform: "MacIntel",
      userAgentData: { getHighEntropyValues: async () => ({ architecture: "arm" }) },
    });
    expect(macArm["primary-download"]!.href).toBe("downloads/OrbisHost-0.1.25-macos-arm64.dmg");
    expect(macArm["primary-download-label"]!.textContent).toBe("下载 macOS 版");
    expect(macArm["download-more-text"]!.textContent).toBe("也支持 Intel / Windows / Linux CLI / Android / iOS");
    expect(macArm["download-drawer"]!.hidden).toBe(true);

    macArm["download-more-toggle"]!.events.click!({});
    expect(macArm["download-drawer"]!.hidden).toBe(false);
    expect(macArm["download-more-toggle"]!.attributes["aria-expanded"]).toBe("true");

    macArm["download-more-toggle"]!.events.click!({});
    expect(macArm["download-drawer"]!.hidden).toBe(true);
    expect(macArm["download-more-toggle"]!.attributes["aria-expanded"]).toBe("false");

    const ios = await runDownloads({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    expect(ios["primary-download"]!.href).toBe("https://testflight.apple.com/join/9zGP1NZX");
    expect(ios["primary-download-label"]!.textContent).toBe("加入 iOS 测试");
  });
});
