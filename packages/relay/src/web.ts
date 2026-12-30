import { lstat, readdir, readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { jsonResponse } from "./http-utils.js";

const wechatGroupQrPath = "/downloads/wechat-group.png";
const bundledWechatGroupQrPath = "/assets/promo/weixinqrcode.png";

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/admin/": ["admin.html", "text/html; charset=utf-8"],
  "/assets/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/assets/site.js": ["site.js", "text/javascript; charset=utf-8"],
  "/assets/admin.js": ["admin.js", "text/javascript; charset=utf-8"],
  "/assets/orbis.png": ["orbis.png", "image/png"],
  "/assets/tokens.css": ["tokens.css", "text/css; charset=utf-8"],
  "/assets/design-demo.js": ["design-demo.js", "text/javascript; charset=utf-8"],
  "/assets/design-demo.css": ["design-demo.css", "text/css; charset=utf-8"],
  "/assets/feature-demos.js": ["feature-demos.js", "text/javascript; charset=utf-8"],
  "/assets/feature-demos.css": ["feature-demos.css", "text/css; charset=utf-8"],
  "/assets/mcp-section.js": ["mcp-section.js", "text/javascript; charset=utf-8"],
  "/assets/mcp-section.css": ["mcp-section.css", "text/css; charset=utf-8"],
  "/assets/bot-section.js": ["bot-section.js", "text/javascript; charset=utf-8"],
  "/assets/bot-section.css": ["bot-section.css", "text/css; charset=utf-8"],
  "/assets/design-system.css": ["design-system.css", "text/css; charset=utf-8"],
  "/assets/cinema.css": ["cinema.css", "text/css; charset=utf-8"],
  "/assets/cinema.js": ["cinema.js", "text/javascript; charset=utf-8"],
  "/assets/stage/stage.css": ["stage/stage.css", "text/css; charset=utf-8"],
  "/assets/stage/blender.js": ["stage/blender.js", "text/javascript; charset=utf-8"],
  "/assets/stage/demo.js": ["stage/demo.js", "text/javascript; charset=utf-8"],
  "/assets/stage/draw.js": ["stage/draw.js", "text/javascript; charset=utf-8"],
  "/assets/stage/editor.js": ["stage/editor.js", "text/javascript; charset=utf-8"],
  "/assets/stage/excel.js": ["stage/excel.js", "text/javascript; charset=utf-8"],
  "/assets/stage/figma.js": ["stage/figma.js", "text/javascript; charset=utf-8"],
  "/assets/stage/metal.js": ["stage/metal.js", "text/javascript; charset=utf-8"],
  "/assets/stage/panels.js": ["stage/panels.js", "text/javascript; charset=utf-8"],
  "/assets/stage/premiere.js": ["stage/premiere.js", "text/javascript; charset=utf-8"],
  "/assets/stage/source.js": ["stage/source.js", "text/javascript; charset=utf-8"],
  "/assets/stage/assets/app-blender.svg": ["stage/assets/app-blender.svg", "image/svg+xml"],
  "/assets/stage/assets/app-cursor.svg": ["stage/assets/app-cursor.svg", "image/svg+xml"],
  "/assets/stage/assets/app-excel.svg": ["stage/assets/app-excel.svg", "image/svg+xml"],
  "/assets/stage/assets/app-figma.svg": ["stage/assets/app-figma.svg", "image/svg+xml"],
  "/assets/stage/assets/app-premiere.svg": ["stage/assets/app-premiere.svg", "image/svg+xml"],
  "/assets/stage/assets/app-xcode.png": ["stage/assets/app-xcode.png", "image/png"],
  "/assets/stage/assets/camera-desk.jpg": ["stage/assets/camera-desk.jpg", "image/jpeg"],
  "/assets/stage/assets/dial-film.jpg": ["stage/assets/dial-film.jpg", "image/jpeg"],
  "/assets/stage/assets/grain.png": ["stage/assets/grain.png", "image/png"],
  "/assets/stage/assets/keys-film.jpg": ["stage/assets/keys-film.jpg", "image/jpeg"],
  "/assets/stage/assets/orbis-icon.png": ["stage/assets/orbis-icon.png", "image/png"],
  "/assets/stage/assets/studio-cmf-shot.jpg": ["stage/assets/studio-cmf-shot.jpg", "image/jpeg"],
  "/assets/phone3d.css": ["phone3d.css", "text/css; charset=utf-8"],
  "/assets/phone3d.js": ["phone3d.js", "text/javascript; charset=utf-8"],
  "/assets/film-source.css": ["film-source.css", "text/css; charset=utf-8"],
  "/assets/promo/pair-surface-mask.svg": ["promo/pair-surface-mask.svg", "image/svg+xml"],
  "/assets/film.css": ["film.css", "text/css; charset=utf-8"],
  "/assets/film-markup.js": ["film-markup.js", "text/javascript; charset=utf-8"],
  "/assets/film-timeline.js": ["film-timeline.js", "text/javascript; charset=utf-8"],
  "/assets/film.js": ["film.js", "text/javascript; charset=utf-8"],
  "/assets/vendor/NOTICE.txt": ["vendor/NOTICE.txt", "text/plain; charset=utf-8"],
  "/assets/vendor/gsap.min.js": ["vendor/gsap.min.js", "text/javascript; charset=utf-8"],
  "/assets/promo/icons/material-lock.svg": ["promo/icons/material-lock.svg", "image/svg+xml"],
  "/assets/promo/icons/material-chat-fill.svg": ["promo/icons/material-chat-fill.svg", "image/svg+xml"],
  "/assets/promo/icons/material-gear-fill.svg": ["promo/icons/material-gear-fill.svg", "image/svg+xml"],
  "/assets/promo/icons/material-tune-fill.svg": ["promo/icons/material-tune-fill.svg", "image/svg+xml"],
  "/assets/promo/icons/material-chevron-down.svg": ["promo/icons/material-chevron-down.svg", "image/svg+xml"],
  "/assets/promo/icons/material-arrow-right.svg": ["promo/icons/material-arrow-right.svg", "image/svg+xml"],
  "/assets/promo/icons/material-arrow-left.svg": ["promo/icons/material-arrow-left.svg", "image/svg+xml"],
  "/assets/promo/icons/material-arrow-up.svg": ["promo/icons/material-arrow-up.svg", "image/svg+xml"],
  "/assets/promo/icons/material-arrow-down.svg": ["promo/icons/material-arrow-down.svg", "image/svg+xml"],
  "/assets/promo/icons/material-refresh.svg": ["promo/icons/material-refresh.svg", "image/svg+xml"],
  "/assets/promo/icons/material-close.svg": ["promo/icons/material-close.svg", "image/svg+xml"],
  "/assets/promo/icons/material-check.svg": ["promo/icons/material-check.svg", "image/svg+xml"],
  "/assets/promo/icons/material-plus.svg": ["promo/icons/material-plus.svg", "image/svg+xml"],
  "/assets/promo/icons/material-menu.svg": ["promo/icons/material-menu.svg", "image/svg+xml"],
  "/assets/promo/icons/material-gear.svg": ["promo/icons/material-gear.svg", "image/svg+xml"],
  "/assets/promo/icons/material-tune.svg": ["promo/icons/material-tune.svg", "image/svg+xml"],
  "/assets/promo/icons/material-chat.svg": ["promo/icons/material-chat.svg", "image/svg+xml"],
  "/assets/promo/icons/material-folder.svg": ["promo/icons/material-folder.svg", "image/svg+xml"],
  "/assets/promo/icons/material-search.svg": ["promo/icons/material-search.svg", "image/svg+xml"],
  "/assets/promo/icons/material-more.svg": ["promo/icons/material-more.svg", "image/svg+xml"],
  "/assets/promo/icons/material-warning.svg": ["promo/icons/material-warning.svg", "image/svg+xml"],
  "/assets/promo/icons/material-chevron-right.svg": ["promo/icons/material-chevron-right.svg", "image/svg+xml"],
  "/assets/promo/icons/material-palette.svg": ["promo/icons/material-palette.svg", "image/svg+xml"],
  "/assets/promo/icons/material-download.svg": ["promo/icons/material-download.svg", "image/svg+xml"],
  "/assets/promo/icons/material-desktop.svg": ["promo/icons/material-desktop.svg", "image/svg+xml"],
  "/assets/promo/icons/wechat.svg": ["promo/icons/wechat.svg", "image/svg+xml"],
  "/assets/promo/icons/arrow-up-left.svg": ["promo/icons/arrow-up-left.svg", "image/svg+xml"],
  "/assets/promo/icons/bubble-alert.svg": ["promo/icons/bubble-alert.svg", "image/svg+xml"],
  "/assets/promo/icons/clipboard.svg": ["promo/icons/clipboard.svg", "image/svg+xml"],
  "/assets/promo/icons/doc-down.svg": ["promo/icons/doc-down.svg", "image/svg+xml"],
  "/assets/promo/icons/filter.svg": ["promo/icons/filter.svg", "image/svg+xml"],
  "/assets/promo/icons/link.svg": ["promo/icons/link.svg", "image/svg+xml"],
  "/assets/promo/icons/power.svg": ["promo/icons/power.svg", "image/svg+xml"],
  "/assets/promo/icons/server.svg": ["promo/icons/server.svg", "image/svg+xml"],
  "/assets/promo/icons/shield.svg": ["promo/icons/shield.svg", "image/svg+xml"],
  "/assets/promo/agents/codex.svg": ["promo/agents/codex.svg", "image/svg+xml"],
  "/assets/promo/orbis-mark-ios.png": ["promo/orbis-mark-ios.png", "image/png"],
  "/assets/promo/agents/NOTICES.txt": ["promo/agents/NOTICES.txt", "text/plain; charset=utf-8"],
  "/assets/promo/agents/deepseek.svg": ["promo/agents/deepseek.svg", "image/svg+xml"],
  "/assets/promo/agents/lobe-claudecode-color.svg": ["promo/agents/lobe-claudecode-color.svg", "image/svg+xml"],
  "/assets/promo/agents/lobe-codex-color.svg": ["promo/agents/lobe-codex-color.svg", "image/svg+xml"],
  "/assets/promo/agents/lobe-hermesagent.svg": ["promo/agents/lobe-hermesagent.svg", "image/svg+xml"],
  "/assets/promo/agents/kimi-code.svg": ["promo/agents/kimi-code.svg", "image/svg+xml"],
  "/assets/promo/agents/antigravity.svg": ["promo/agents/antigravity.svg", "image/svg+xml"],
  "/assets/promo/agents/lobe-openclaw-color.svg": ["promo/agents/lobe-openclaw-color.svg", "image/svg+xml"],
  "/assets/promo/agents/opencode-light.svg": ["promo/agents/opencode-light.svg", "image/svg+xml"],
  "/assets/promo/agents/opencode-dark.svg": ["promo/agents/opencode-dark.svg", "image/svg+xml"],
  "/assets/promo/agents/omp-icon.svg": ["promo/agents/omp-icon.svg", "image/svg+xml"],
  "/assets/promo/agents/pi.svg": ["promo/agents/pi.svg", "image/svg+xml"],
  "/assets/promo/agents/si-github.svg": ["promo/agents/si-github.svg", "image/svg+xml"],
  "/assets/promo/icons/arrow-down.svg": ["promo/icons/arrow-down.svg", "image/svg+xml"],
  "/assets/promo/icons/arrow-left.svg": ["promo/icons/arrow-left.svg", "image/svg+xml"],
  "/assets/promo/icons/arrow-up.svg": ["promo/icons/arrow-up.svg", "image/svg+xml"],
  "/assets/promo/icons/branch.svg": ["promo/icons/branch.svg", "image/svg+xml"],
  "/assets/promo/icons/check.svg": ["promo/icons/check.svg", "image/svg+xml"],
  "/assets/promo/icons/chevron-down.svg": ["promo/icons/chevron-down.svg", "image/svg+xml"],
  "/assets/promo/icons/chevron-left.svg": ["promo/icons/chevron-left.svg", "image/svg+xml"],
  "/assets/promo/icons/chevron-right.svg": ["promo/icons/chevron-right.svg", "image/svg+xml"],
  "/assets/promo/icons/desktop.svg": ["promo/icons/desktop.svg", "image/svg+xml"],
  "/assets/promo/icons/doc.svg": ["promo/icons/doc.svg", "image/svg+xml"],
  "/assets/promo/icons/download.svg": ["promo/icons/download.svg", "image/svg+xml"],
  "/assets/promo/icons/folder.svg": ["promo/icons/folder.svg", "image/svg+xml"],
  "/assets/promo/icons/gear.svg": ["promo/icons/gear.svg", "image/svg+xml"],
  "/assets/promo/icons/history.svg": ["promo/icons/history.svg", "image/svg+xml"],
  "/assets/promo/icons/iphone.svg": ["promo/icons/iphone.svg", "image/svg+xml"],
  "/assets/promo/icons/menu.svg": ["promo/icons/menu.svg", "image/svg+xml"],
  "/assets/promo/icons/paperclip.svg": ["promo/icons/paperclip.svg", "image/svg+xml"],
  "/assets/promo/icons/plus.svg": ["promo/icons/plus.svg", "image/svg+xml"],
  "/assets/promo/icons/qrscan.svg": ["promo/icons/qrscan.svg", "image/svg+xml"],
  "/assets/promo/icons/refresh.svg": ["promo/icons/refresh.svg", "image/svg+xml"],
  "/assets/promo/icons/search.svg": ["promo/icons/search.svg", "image/svg+xml"],
  "/assets/promo/icons/wrench.svg": ["promo/icons/wrench.svg", "image/svg+xml"],
  "/assets/promo/icons/xmark.svg": ["promo/icons/xmark.svg", "image/svg+xml"],
  "/assets/promo/orbis-block.png": ["promo/orbis-block.png", "image/png"],
  "/assets/promo/orbis-ring.png": ["promo/orbis-ring.png", "image/png"],
  "/assets/promo/orbis-symbol-2048.png": ["promo/orbis-symbol-2048.png", "image/png"],
  "/assets/promo/qr-orbising.svg": ["promo/qr-orbising.svg", "image/svg+xml"],
  "/assets/promo/bots/bot-icon.png": ["promo/bots/bot-icon.png", "image/png"],
  "/assets/promo/bots/mochi.png": ["promo/bots/mochi.png", "image/png"],
  "/assets/promo/bots/pixel.png": ["promo/bots/pixel.png", "image/png"],
  "/assets/promo/bots/rocket.png": ["promo/bots/rocket.png", "image/png"],
  "/assets/promo/bots/loupe.png": ["promo/bots/loupe.png", "image/png"],
  "/assets/promo/bots/boba.png": ["promo/bots/boba.png", "image/png"],
  "/assets/promo/bots/cloud.png": ["promo/bots/cloud.png", "image/png"],
  "/assets/promo/bots/pebble.png": ["promo/bots/pebble.png", "image/png"],
  "/assets/promo/bots/sprout.png": ["promo/bots/sprout.png", "image/png"],
  [bundledWechatGroupQrPath]: ["promo/weixinqrcode.png", "image/png"],
} as const;
export const downloadNames = [
  "OrbisHost-0.1.36-windows-x64-setup.exe", "OrbisHost-0.1.36-windows-x64.zip",
  "OrbisHost-0.1.36-macos-arm64.dmg", "OrbisHost-0.1.36-macos-x64.dmg",
  "OrbisHost-0.1.35-windows-x64-setup.exe", "OrbisHost-0.1.35-windows-x64.zip",
  "OrbisHost-0.1.35-macos-arm64.dmg", "OrbisHost-0.1.35-macos-x64.dmg",
  "OrbisHost-0.1.34-windows-x64-setup.exe", "OrbisHost-0.1.34-windows-x64.zip",
  "OrbisHost-0.1.34-macos-arm64.dmg", "OrbisHost-0.1.34-macos-x64.dmg",
  "OrbisHost-0.1.33-windows-x64-setup.exe", "OrbisHost-0.1.33-windows-x64.zip",
  "OrbisHost-0.1.33-macos-arm64.dmg", "OrbisHost-0.1.33-macos-x64.dmg",
  "OrbisHost-0.1.32-windows-x64-setup.exe", "OrbisHost-0.1.32-windows-x64.zip",
  "OrbisHost-0.1.32-macos-arm64.dmg", "OrbisHost-0.1.32-macos-x64.dmg",
  "OrbisHost-0.1.31-windows-x64-setup.exe", "OrbisHost-0.1.31-windows-x64.zip",
  "OrbisHost-0.1.31-macos-arm64.dmg", "OrbisHost-0.1.31-macos-x64.dmg",
  "OrbisHost-0.1.30-windows-x64-setup.exe", "OrbisHost-0.1.30-windows-x64.zip",
  "OrbisHost-0.1.30-macos-arm64.dmg", "OrbisHost-0.1.30-macos-x64.dmg",
  "OrbisHost-0.1.29-windows-x64-setup.exe", "OrbisHost-0.1.29-windows-x64.zip",
  "OrbisHost-0.1.29-macos-arm64.dmg", "OrbisHost-0.1.29-macos-x64.dmg",
  "OrbisHost-0.1.28-windows-x64-setup.exe", "OrbisHost-0.1.28-windows-x64.zip",
  "OrbisHost-0.1.28-macos-arm64.dmg", "OrbisHost-0.1.28-macos-x64.dmg",
  "OrbisHost-0.1.27-windows-x64-setup.exe", "OrbisHost-0.1.27-windows-x64.zip",
  "OrbisHost-0.1.27-macos-arm64.dmg", "OrbisHost-0.1.27-macos-x64.dmg",
  "OrbisHost-0.1.26-windows-x64-setup.exe", "OrbisHost-0.1.26-windows-x64.zip",
  "OrbisHost-0.1.26-macos-arm64.dmg", "OrbisHost-0.1.26-macos-x64.dmg",
  "OrbisHost-0.1.25-windows-x64-setup.exe", "OrbisHost-0.1.25-windows-x64.zip",
  "OrbisHost-0.1.25-macos-arm64.dmg", "OrbisHost-0.1.25-macos-x64.dmg",
  "OrbisHost-0.1.24-windows-x64-setup.exe", "OrbisHost-0.1.24-windows-x64.zip",
  "OrbisHost-0.1.24-macos-arm64.dmg", "OrbisHost-0.1.24-macos-x64.dmg",
  "OrbisHost-0.1.23-windows-x64-setup.exe", "OrbisHost-0.1.23-windows-x64.zip",
  "OrbisHost-0.1.23-macos-arm64.dmg", "OrbisHost-0.1.23-macos-x64.dmg",
  "OrbisHost-0.1.22-windows-x64-setup.exe", "OrbisHost-0.1.22-windows-x64.zip",
  "OrbisHost-0.1.22-macos-arm64.dmg", "OrbisHost-0.1.22-macos-x64.dmg",
  "OrbisHost-0.1.21-windows-x64-setup.exe", "OrbisHost-0.1.21-windows-x64.zip",
  "OrbisHost-0.1.20-windows-x64-setup.exe", "OrbisHost-0.1.20-windows-x64.zip",
  "OrbisHost-0.1.20-macos-arm64.dmg", "OrbisHost-0.1.20-macos-x64.dmg",
  "OrbisHost-0.1.19-macos-arm64.dmg", "OrbisHost-0.1.19-macos-x64.dmg",
  "OrbisHost-0.1.17-windows-x64-setup.exe", "OrbisHost-0.1.17-windows-x64.zip",
  "OrbisHost-0.1.17-macos-arm64.dmg", "OrbisHost-0.1.17-macos-x64.dmg",
  "OrbisHost-0.1.18-windows-x64-setup.exe", "OrbisHost-0.1.18-windows-x64.zip",
  "OrbisHost-0.1.18-macos-arm64.dmg", "OrbisHost-0.1.18-macos-x64.dmg",
  "OrbisHost-0.1.16-windows-x64-setup.exe", "OrbisHost-0.1.16-windows-x64.zip",
  "OrbisHost-0.1.16-macos-arm64.dmg", "OrbisHost-0.1.16-macos-x64.dmg",
  "OrbisHost-0.1.14-windows-x64-setup.exe", "OrbisHost-0.1.14-windows-x64.zip",
  "OrbisHost-0.1.14-macos-arm64.dmg", "OrbisHost-0.1.14-macos-x64.dmg",
  "OrbisHost-0.1.15-windows-x64-setup.exe", "OrbisHost-0.1.15-windows-x64.zip",
  "OrbisHost-0.1.15-macos-arm64.dmg", "OrbisHost-0.1.15-macos-x64.dmg",
  "OrbisHost-0.1.13-windows-x64-setup.exe", "OrbisHost-0.1.13-windows-x64.zip",
  "OrbisHost-0.1.13-macos-arm64.dmg", "OrbisHost-0.1.13-macos-x64.dmg",
  "OrbisHost-0.1.12-windows-x64-setup.exe", "OrbisHost-0.1.12-windows-x64.zip",
  "OrbisHost-0.1.12-macos-arm64.dmg",
  "OrbisHost-0.1.12-macos-x64.dmg",
  "OrbisHost-0.1.11-windows-x64-setup.exe", "OrbisHost-0.1.11-windows-x64.zip",
  "OrbisHost-0.1.11-macos-arm64.dmg",
  "OrbisHost-0.1.11-macos-x64.dmg",
  "OrbisHost-0.1.10-windows-x64-setup.exe", "OrbisHost-0.1.10-windows-x64.zip",
  "OrbisHost-0.1.9-windows-x64-setup.exe", "OrbisHost-0.1.9-windows-x64.zip",
  "OrbisHost-0.1.8-windows-x64-setup.exe", "OrbisHost-0.1.8-windows-x64.zip",
  "OrbisHost-0.1.7-windows-x64-setup.exe", "OrbisHost-0.1.7-windows-x64.zip",
  "OrbisHost-0.1.6-windows-x64-setup.exe", "OrbisHost-0.1.6-windows-x64.zip",
  "OrbisHost-0.1.5-windows-x64-setup.exe", "OrbisHost-0.1.5-windows-x64.zip",
  "OrbisHost-0.1.4-windows-x64-setup.exe", "OrbisHost-0.1.4-windows-x64.zip",
  "OrbisHost-0.1.3-windows-x64-setup.exe", "OrbisHost-0.1.3-windows-x64.zip",
  "OrbisHost-0.1.2-windows-x64-setup.exe", "OrbisHost-0.1.2-windows-x64.zip",
  "OrbisHost-0.1.0-windows-x64-setup.exe", "OrbisHost-0.1.0-windows-x64.zip",
] as const;

const AndroidReleaseMetadataSchema = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  versionCode: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  universalSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

const IosReleaseMetadataSchema = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  build: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).transform(value => String(value)).optional(),
  url: z.string().url().refine(value => value.startsWith("https://")).optional(),
});

// Linux assets are installed by the checked release staging path. Do not expose arbitrary files.
const linuxHostName = /^OrbisHost-\d+\.\d+\.\d+-linux-(?:x64|arm64)-cli\.tar\.gz$/u;

async function readAndroidReleaseMetadata(directory?: string): Promise<z.infer<typeof AndroidReleaseMetadataSchema> | undefined> {
  if (!directory) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(join(directory, "orbis.apk.version.json"), "utf8"));
    const result = AndroidReleaseMetadataSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

async function readIosReleaseMetadata(directory?: string): Promise<z.infer<typeof IosReleaseMetadataSchema> | undefined> {
  if (!directory) return undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(join(directory, "orbis-ios.version.json"), "utf8"));
    const result = IosReleaseMetadataSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** Only explicitly listed web assets and release artifacts can be served. */
export async function createWebHandler(downloadsDir?: string, androidDir?: string): Promise<(request: IncomingMessage, response: ServerResponse, path: string) => Promise<boolean>> {
  const contents = new Map(await Promise.all(Object.entries(assets).map(async ([path, [file, type]]) => [path, { data: await readFile(new URL(`./web/${file}`, import.meta.url)), type }] as const)));
  const downloads: Array<{ name: string; bytes: number; sha256: string; url: string; checksumUrl: string }> = [];
  if (downloadsDir) {
    const entries = await readdir(downloadsDir).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    });
    const linuxNames = entries.filter(name => linuxHostName.test(name));
    for (const name of [...downloadNames, ...linuxNames]) {
      try {
        const info = await lstat(join(downloadsDir, name));
        const sum = join(downloadsDir, `${name}.sha256`);
        if (!info.isFile() || !(await lstat(sum)).isFile()) throw new Error(`Invalid release artifact: ${name}`);
        const [sha256, checksumName, ...extra] = (await readFile(sum, "utf8")).trim().split(/\s+/);
        if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256) || checksumName !== name || extra.length) throw new Error(`Invalid release checksum: ${name}`);
        const url = `${linuxHostName.test(name) ? "./" : ""}downloads/${name}`;
        downloads.push({ name, bytes: info.size, sha256, url, checksumUrl: `${url}.sha256` });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
  }
  return async (request, response, path) => {
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    if (path === "/admin") { response.writeHead(308, { location: "admin/", "cache-control": "no-store" }).end(); return true; }
    if (path === "/v1/site") {
      // 电脑端下载来自 CI 归档，Android/iOS 的版本元数据由 nginx 从公开下载目录服务。
      const releaseMetaDir = androidDir ?? downloadsDir;
      const [androidRelease, iosRelease] = await Promise.all([
        readAndroidReleaseMetadata(releaseMetaDir),
        readIosReleaseMetadata(releaseMetaDir),
      ]);
      const windows = downloads.filter(file => /-windows-/u.test(file.name));
      const macos = downloads.filter(file => /-macos-/u.test(file.name));
      const linux = downloads.filter(file => linuxHostName.test(file.name));
      jsonResponse(response, 200, {
        // 保留 Windows Host 更新检查使用的版本字段，Mac 发布不应覆盖它。
        version: windows[0]?.name.match(/OrbisHost-(\d+\.\d+\.\d+)/)?.[1] ?? "0.1.12",
        windows,
        macos,
        linux,
        android: "https://orbising.com/downloads/orbis.apk",
        androidUniversal: androidRelease?.universalSha256 ? "https://orbising.com/downloads/orbis-universal.apk" : null,
        ios: iosRelease?.url ?? "https://testflight.apple.com/join/9zGP1NZX",
        iosVersion: iosRelease?.version ?? null,
        iosBuild: iosRelease?.build ?? null,
        androidVersion: androidRelease?.version ?? null,
        androidVersionCode: androidRelease?.versionCode ?? null,
        androidSha256: androidRelease?.sha256 ?? null,
        androidUniversalSha256: androidRelease?.universalSha256 ?? null,
      });
      return true;
    }
    // The public proxy serves the published QR first; direct Relay requests use the bundled image.
    const wechatGroupQr = path === wechatGroupQrPath;
    if (!wechatGroupQr && path.startsWith("/downloads/")) {
      const name = path.slice("/downloads/".length);
      const release = downloads.find(file => name === file.name || name === `${file.name}.sha256`);
      if (!release || !downloadsDir) { jsonResponse(response, 404, { error: "download_unavailable" }); return true; }
      const checksum = name.endsWith(".sha256");
      response.setHeader("content-type", checksum ? "text/plain; charset=utf-8" : "application/octet-stream");
      response.setHeader("content-disposition", `attachment; filename="${name}"`);
      response.setHeader("cache-control", "no-cache");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("x-checksum-sha256", release.sha256);
      if (checksum) { response.end(request.method === "HEAD" ? undefined : `${release.sha256}  ${release.name}\n`); return true; }
      response.setHeader("content-length", release.bytes);
      if (request.method === "HEAD") response.end();
      else await pipeline(createReadStream(join(downloadsDir, name)), response).catch(() => response.destroy());
      return true;
    }
    const asset = contents.get(wechatGroupQr ? bundledWechatGroupQrPath : path);
    if (!asset) return false;
    response.writeHead(200, {
      "content-type": asset.type,
      "content-length": asset.data.length,
      "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      ...(path === "/admin/" ? { "x-robots-tag": "noindex, nofollow" } : {}),
    });
    response.end(request.method === "HEAD" ? undefined : asset.data);
    return true;
  };
}
