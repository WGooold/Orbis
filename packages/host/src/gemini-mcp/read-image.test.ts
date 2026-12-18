import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LocalGeminiMcpServer } from "./http-handler.js";
import { executeLocalMcpTool, MCP_TOOL_DEFINITIONS } from "./mcp-tools.js";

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
    expect(Object.keys(def?.inputSchema.properties ?? {})).toEqual(["path", "max_dimension", "quality"]);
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
  });
});
