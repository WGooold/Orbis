import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LocalGeminiMcpServer } from "./http-handler.js";
import { executeLocalMcpTool, formatImageTranscodeError, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

const execFileAsync = promisify(execFile);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, r = 60, g = 140, b = 220): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      raw[rowStart + 1 + x * 3] = r;
      raw[rowStart + 2 + x * 3] = g;
      raw[rowStart + 3 + x * 3] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

describe("Gemini MCP read_image", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.().catch(() => {});
    }
  });

  it("registers read_image in MCP_TOOL_DEFINITIONS with readOnlyHint", () => {
    const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === "read_image");
    expect(def).toBeDefined();
    expect(def?.annotations.readOnlyHint).toBe(true);
    expect(def?.inputSchema.required).toEqual(["path"]);
    expect(Object.keys(def?.inputSchema.properties ?? {})).toEqual([
      "path",
      "max_dimension",
      "quality",
      "include_base64",
    ]);
    expect(def?.description).toContain("PNG, JPEG, WebP, GIF, HEIC/HEIF");
    expect(def?.description).toContain("1568");
    expect(def?.description).toContain("2.5 MiB");
    expect(def?.description).toContain("System.Drawing");
    expect(def?.description).toContain("macOS");
    expect(def?.description).toContain("Linux");
    expect(def?.description).toContain("run_command");
  });

  it("formats actionable transcode errors for Windows, Linux, and macOS", () => {
    const winHeic = formatImageTranscodeError({
      osPlatform: "win32",
      mimeType: "image/heic",
      target: "C:\\photos\\shot.heic",
      maxDimension: 1568,
      cause: new Error("Out of memory."),
    });
    expect(winHeic).toContain("System.Drawing cannot decode HEIC/HEIF or WebP");
    expect(winHeic).toContain("run_command");
    expect(winHeic).toContain("Python Pillow, ffmpeg, or ImageMagick");
    expect(winHeic).toContain("read_image again");
    expect(winHeic).toContain("Out of memory.");

    const winWebp = formatImageTranscodeError({
      osPlatform: "win32",
      mimeType: "image/webp",
      target: "C:\\photos\\banner.webp",
      maxDimension: 1568,
      cause: Object.assign(new Error("Command failed"), { stderr: "Exception calling FromFile" }),
    });
    expect(winWebp).toContain("System.Drawing cannot decode HEIC/HEIF or WebP");
    expect(winWebp).toContain("run_command");
    expect(winWebp).toContain("Exception calling FromFile");

    const winPng = formatImageTranscodeError({
      osPlatform: "win32",
      mimeType: "image/png",
      target: "C:\\photos\\broken.png",
      maxDimension: 1568,
      cause: new Error("Parameter is not valid."),
    });
    expect(winPng).toContain("System.Drawing");
    expect(winPng).toContain("run_command");

    const linuxHeic = formatImageTranscodeError({
      osPlatform: "linux",
      mimeType: "image/heif",
      target: "/tmp/photo.heif",
      maxDimension: 1568,
    });
    expect(linuxHeic).toContain("HEIC/HEIF conversion is not supported on linux");
    expect(linuxHeic).toContain("heif-convert");
    expect(linuxHeic).toContain("run_command");

    const linuxLarge = formatImageTranscodeError({
      osPlatform: "linux",
      mimeType: "image/webp",
      target: "/tmp/large.webp",
      maxDimension: 1568,
      bytes: 3 * 1024 * 1024,
    });
    expect(linuxLarge).toContain("no built-in image converter is available");
    expect(linuxLarge).toContain("max_dimension 1568");
    expect(linuxLarge).toContain("<=2.5 MiB");
    expect(linuxLarge).toContain("run_command");
  });

  it("returns actionable isError guidance on Windows and Linux unsupported transcode paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-plat-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const heicPath = join(dir, "sample.heic");
    await writeFile(heicPath, Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from("ftypheic"), 0, 0, 0, 0]));

    const webpPath = join(dir, "wide.webp");
    const webpBuf = Buffer.alloc(32);
    webpBuf.write("RIFF", 0, "ascii");
    webpBuf.writeUInt32LE(24, 4);
    webpBuf.write("WEBP", 8, "ascii");
    webpBuf.write("VP8X", 12, "ascii");
    // 2000x1000 canvas (stored as value - 1 in 24-bit LE)
    webpBuf[24] = (1999) & 0xff;
    webpBuf[25] = (1999 >> 8) & 0xff;
    webpBuf[26] = (1999 >> 16) & 0xff;
    webpBuf[27] = (999) & 0xff;
    webpBuf[28] = (999 >> 8) & 0xff;
    webpBuf[29] = (999 >> 16) & 0xff;
    await writeFile(webpPath, webpBuf);

    const oversizedPngPath = join(dir, "huge.png");
    const smallPng = makeSolidPng(16, 16);
    const paddedPng = Buffer.concat([smallPng, Buffer.alloc(3 * 1024 * 1024)]);
    await writeFile(oversizedPngPath, paddedPng);

    const origDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const setPlatform = (value: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { ...origDescriptor, value });
    };
    cleanups.push(async () => {
      Object.defineProperty(process, "platform", origDescriptor);
    });

    setPlatform("win32");
    const winHeicRes = await executeLocalMcpTool("read_image", { path: heicPath });
    expect(winHeicRes.isError).toBe(true);
    const winHeicText = winHeicRes.content[0]?.type === "text" ? winHeicRes.content[0].text : "";
    expect(winHeicText).toContain("System.Drawing cannot decode HEIC/HEIF or WebP");
    expect(winHeicText).toContain("run_command");

    const winWebpRes = await executeLocalMcpTool("read_image", { path: webpPath, max_dimension: 1000 });
    expect(winWebpRes.isError).toBe(true);
    const winWebpText = winWebpRes.content[0]?.type === "text" ? winWebpRes.content[0].text : "";
    expect(winWebpText).toContain("System.Drawing cannot decode HEIC/HEIF or WebP");
    expect(winWebpText).toContain("run_command");

    setPlatform("linux");
    const linuxHeicRes = await executeLocalMcpTool("read_image", { path: heicPath });
    expect(linuxHeicRes.isError).toBe(true);
    const linuxHeicText = linuxHeicRes.content[0]?.type === "text" ? linuxHeicRes.content[0].text : "";
    expect(linuxHeicText).toContain("HEIC/HEIF conversion is not supported on linux");
    expect(linuxHeicText).toContain("run_command");

    const linuxLargeRes = await executeLocalMcpTool("read_image", { path: oversizedPngPath });
    expect(linuxLargeRes.isError).toBe(true);
    const linuxLargeText = linuxLargeRes.content[0]?.type === "text" ? linuxLargeRes.content[0].text : "";
    expect(linuxLargeText).toContain("no built-in image converter is available");
    expect(linuxLargeText).toContain("run_command");
  });

  it("returns small PNG verbatim as MCP image content block plus metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pngPath = join(dir, "tiny.png");
    const pngBuf = makeSolidPng(16, 12);
    await writeFile(pngPath, pngBuf);

    const result = await executeLocalMcpTool("read_image", { path: pngPath });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);

    const img = result.content[0];
    const txt = result.content[1];
    expect(img).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: pngBuf.toString("base64"),
    });
    expect(txt?.type).toBe("text");
    const meta = JSON.parse(txt?.type === "text" ? txt.text : "{}");
    expect(meta).toMatchObject({
      path: pngPath,
      sha256: createHash("sha256").update(pngBuf).digest("hex"),
      original_mime_type: "image/png",
      original_bytes: pngBuf.length,
      original_width: 16,
      original_height: 12,
      mime_type: "image/png",
      bytes: pngBuf.length,
      width: 16,
      height: 12,
      resized: false,
      reencoded: false,
    });
  });

  it.skipIf(process.platform !== "darwin")("resizes oversized PNG proportionally and compresses to JPEG via sips", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-resize-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pngPath = join(dir, "large.png");
    await writeFile(pngPath, makeSolidPng(800, 400));

    const result = await executeLocalMcpTool("read_image", { path: pngPath, max_dimension: 200, quality: 75 });
    expect(result.isError).toBeFalsy();
    const img = result.content[0];
    const txt = result.content[1];
    expect(img?.type).toBe("image");
    expect(img?.type === "image" ? img.mimeType : "").toBe("image/jpeg");
    const meta = JSON.parse(txt?.type === "text" ? txt.text : "{}");
    expect(meta).toMatchObject({
      original_width: 800,
      original_height: 400,
      mime_type: "image/jpeg",
      width: 200,
      height: 100,
      resized: true,
      reencoded: true,
    });
  });

  it.skipIf(process.platform !== "darwin")("converts HEIC to JPEG for Gemini compatibility", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-heic-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pngPath = join(dir, "src.png");
    const heicPath = join(dir, "photo.heic");
    await writeFile(pngPath, makeSolidPng(64, 48));
    await execFileAsync("/usr/bin/sips", ["-s", "format", "heic", pngPath, "--out", heicPath]);

    const result = await executeLocalMcpTool("read_image", { path: heicPath });
    expect(result.isError).toBeFalsy();
    const img = result.content[0];
    const txt = result.content[1];
    expect(img?.type).toBe("image");
    expect(img?.type === "image" ? img.mimeType : "").toBe("image/jpeg");
    const meta = JSON.parse(txt?.type === "text" ? txt.text : "{}");
    expect(meta.original_mime_type).toBe("image/heic");
    expect(meta.reencoded).toBe(true);
    expect(meta.width).toBe(64);
    expect(meta.height).toBe(48);
  });

  it("rejects unsupported format, empty files, and directories with isError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-err-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const txtPath = join(dir, "notes.txt");
    const emptyPath = join(dir, "empty.png");
    await writeFile(txtPath, "hello");
    await writeFile(emptyPath, Buffer.alloc(0));

    const badFmt = await executeLocalMcpTool("read_image", { path: txtPath });
    expect(badFmt.isError).toBe(true);
    expect(badFmt.content[0]?.type === "text" ? badFmt.content[0].text : "").toMatch(/Unsupported image format/);

    const empty = await executeLocalMcpTool("read_image", { path: emptyPath });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]?.type === "text" ? empty.content[0].text : "").toMatch(/empty/i);

    const isDir = await executeLocalMcpTool("read_image", { path: dir });
    expect(isDir.isError).toBe(true);
    expect(isDir.content[0]?.type === "text" ? isDir.content[0].text : "").toMatch(/not a regular file/i);
  });

  it("passes image content block verbatim through LocalGeminiMcpServer JSON-RPC tools/call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-read-img-rpc-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pngPath = join(dir, "rpc.png");
    const pngBuf = makeSolidPng(8, 8, 12, 34, 56);
    await writeFile(pngPath, pngBuf);

    let origin = "";
    const mcp = new LocalGeminiMcpServer({
      getOrigin: () => origin,
      stateFile: join(dir, "grants.json"),
    });
    const token = await mcp.issueGrant();
    const server = createServer((req, res) => {
      void mcp.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "read_image", arguments: { path: pngPath } },
      }),
    });
    expect(res.status).toBe(200);
    const payload = await res.json() as {
      result: { content: Array<{ type: string; mimeType?: string; data?: string; text?: string }>; isError?: boolean };
    };
    expect(payload.result.isError).toBeFalsy();
    expect(payload.result.content[0]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBuf.toString("base64"),
    });
    expect(payload.result.content[1]?.type).toBe("text");
    const meta = JSON.parse(payload.result.content[1]?.text ?? "{}") as {
      image_download_url?: string;
      image_url_expires_in_seconds?: number;
      visual_inspection_hint?: string;
    };
    expect(meta.image_download_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp-media\/[A-Za-z0-9_-]{32,64}\.png$/);
    expect(meta.image_url_expires_in_seconds).toBe(300);
    expect(meta.visual_inspection_hint).toContain("view_file");

    // GET & HEAD on ephemeral /mcp-media/<token>.png return exact bytes without Bearer header or CORS ACAO exposure
    const headRes = await fetch(meta.image_download_url!, {
      method: "HEAD",
      headers: { Origin: "https://gemini.google.com" },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/png");
    expect(headRes.headers.get("cache-control")).toContain("no-store");
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(headRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(headRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(headRes.headers.get("access-control-allow-origin")).toBeNull();

    const mediaRes = await fetch(meta.image_download_url!);
    expect(mediaRes.status).toBe(200);
    expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(pngBuf);

    // Non-GET/HEAD methods are rejected with 405, unknown tokens return 404
    const postRes = await fetch(meta.image_download_url!, { method: "POST" });
    expect(postRes.status).toBe(405);
    const missingRes = await fetch(`${origin}/mcp-media/0123456789abcdef0123456789abcdef0123456789.png`);
    expect(missingRes.status).toBe(404);

    // Revoking grants immediately invalidates previously issued ephemeral media URLs
    await mcp.revokeAllGrants();
    const afterRevoke = await fetch(meta.image_download_url!);
    expect(afterRevoke.status).toBe(404);
  });

  it("bridges multi-image Markdown (read_document) and pure-image responses without leaking URLs to onToolCallEvent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-mcp-media-multi-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const img1 = makeSolidPng(4, 4, 200, 30, 30);
    const img2 = makeSolidPng(6, 6, 30, 200, 60);

    const observedTexts: string[] = [];
    let origin = "";
    let mode: "doc" | "pure_image" | "slow_search" = "doc";
    let sawAbortedSignal = false;
    let notifySlowStarted: (() => void) | undefined;
    const slowStarted = new Promise<void>((resolve) => {
      notifySlowStarted = resolve;
    });

    const mcp = new LocalGeminiMcpServer({
      getOrigin: () => origin,
      stateFile: join(dir, "grants.json"),
      onToolCallEvent: (ev) => {
        if (ev.phase === "finish" && ev.fullText) observedTexts.push(ev.fullText);
      },
      toolSession: () => ({
        elevated: false,
        execute: async (_name, _args, signal) => {
          if (mode === "doc") {
            return {
              content: [
                {
                  type: "text",
                  text: '[Document Summary] file="slides.pdf" | format=pdf | mode=visual\nattached_images (2): #1 Page 1, #2 Page 2\n\n## Slide 1 Body',
                },
                { type: "image", data: img1.toString("base64"), mimeType: "image/png" },
                { type: "image", data: img2.toString("base64"), mimeType: "image/png" },
              ],
            };
          }
          if (mode === "pure_image") {
            return {
              content: [{ type: "image", data: img1.toString("base64"), mimeType: "image/png" }],
            };
          }
          notifySlowStarted?.();
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => {
              sawAbortedSignal = true;
              resolve();
            }, { once: true });
          });
          return { content: [{ type: "text", text: "aborted" }], isError: true };
        },
      }),
    });
    const token = await mcp.issueGrant();
    const server = createServer((req, res) => {
      void mcp.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

    // 1. Multi-image Document Summary injects URLs right below header and keeps observer clean
    const docRpc = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "read_document", arguments: { path: "/tmp/slides.pdf", mode: "visual" } },
      }),
    });
    const docJson = (await docRpc.json()) as {
      result: { content: Array<{ type: string; text?: string; data?: string }> };
    };
    const docText = docJson.result.content[0]?.text ?? "";
    const urlMatches = [...docText.matchAll(/http:\/\/127\.0\.0\.1:\d+\/mcp-media\/[A-Za-z0-9_-]+\.png/g)].map(
      (m) => m[0],
    );
    expect(urlMatches).toHaveLength(2);
    expect(docText.indexOf(urlMatches[0]!)).toBeLessThan(docText.indexOf("## Slide 1 Body"));
    expect(observedTexts.join("\n")).not.toContain("/mcp-media/");
    expect(Buffer.from(await (await fetch(urlMatches[0]!)).arrayBuffer())).toEqual(img1);
    expect(Buffer.from(await (await fetch(urlMatches[1]!)).arrayBuffer())).toEqual(img2);

    // 2. Pure-image tool result synthesizes JSON text fallback so Gemini Web never receives empty output
    mode = "pure_image";
    const pureRpc = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "desktop_screenshot", arguments: {} },
      }),
    });
    const pureJson = (await pureRpc.json()) as {
      result: { content: Array<{ type: string; text?: string }> };
    };
    expect(pureJson.result.content).toHaveLength(2);
    const pureMeta = JSON.parse(pureJson.result.content[1]?.text ?? "{}") as { image_download_url?: string };
    expect(pureMeta.image_download_url).toMatch(/\/mcp-media\/[A-Za-z0-9_-]+\.png$/);

    // 3. Base tools/call propagates HTTP client disconnect via reqAbort.signal
    mode = "slow_search";
    const rawReq = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    rawReq.on("error", () => {});
    rawReq.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "search_files", arguments: { query: "needle" } },
      }),
    );
    await slowStarted;
    rawReq.destroy();
    const deadline = Date.now() + 2_000;
    while (!sawAbortedSignal && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sawAbortedSignal).toBe(true);
  });

  it("supports include_base64 fallback, search_files .artifacts/binary skipping, and list_directory pagination", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-mcp-tools-guard-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pngPath = join(dir, "icon.png");
    const pngBuf = makeSolidPng(10, 10);
    await writeFile(pngPath, pngBuf);

    // include_base64=true embeds base64 for small offline images
    const b64Res = await executeLocalMcpTool("read_image", { path: pngPath, include_base64: true });
    expect(b64Res.isError).toBeFalsy();
    const b64Meta = JSON.parse(b64Res.content[1]?.type === "text" ? b64Res.content[1].text : "{}") as {
      image_base64?: string;
    };
    expect(b64Meta.image_base64).toBe(pngBuf.toString("base64"));

    // search_files skips .artifacts and binary extensions on content grep, but matches binary filenames on query
    await mkdir(join(dir, ".artifacts"), { recursive: true });
    await writeFile(join(dir, ".artifacts", "leak.ts"), "FIND_ME_TOKEN\n");
    await writeFile(join(dir, "fake-asset.png"), "FIND_ME_TOKEN\n");
    await writeFile(join(dir, "real.ts"), "export const x = 'FIND_ME_TOKEN';\n");

    const grepRes = await executeLocalMcpTool("search_files", {
      path: dir,
      content_pattern: "FIND_ME_TOKEN",
    });
    const grepParsed = JSON.parse(grepRes.content[0]?.type === "text" ? grepRes.content[0].text : "{}") as {
      matches: string[];
    };
    expect(grepParsed.matches).toEqual([join(dir, "real.ts")]);

    const nameRes = await executeLocalMcpTool("search_files", {
      path: dir,
      query: "fake-asset.png",
    });
    const nameParsed = JSON.parse(nameRes.content[0]?.type === "text" ? nameRes.content[0].text : "{}") as {
      matches: string[];
    };
    expect(nameParsed.matches).toEqual([join(dir, "fake-asset.png")]);

    // list_directory offset + limit pagination
    const page1 = await executeLocalMcpTool("list_directory", { path: dir, offset: 0, limit: 2 });
    const page1Parsed = JSON.parse(page1.content[0]?.type === "text" ? page1.content[0].text : "{}") as {
      entries: Array<{ name: string }>;
      total_entries?: number;
      truncated?: boolean;
      next_offset?: number;
    };
    expect(page1Parsed.entries).toHaveLength(2);
    expect(page1Parsed.total_entries).toBe(4);
    expect(page1Parsed.truncated).toBe(true);
    expect(page1Parsed.next_offset).toBe(2);
  });
});
