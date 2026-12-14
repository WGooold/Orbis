import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CHAT_THUMBNAIL_MAX_BYTES } from "@orbis/protocol";
import { ImageThumbnailService, probeImageHeader } from "./image-thumbnail.js";

/** Build a valid PNG of arbitrary dimensions (solid colour, tiny compressed size or noisy large size). */
function makePng(width: number, height: number, noisy = false): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      if (noisy) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        raw[row + 1 + x * 3] = seed & 0xff;
        raw[row + 2 + x * 3] = (seed >>> 8) & 0xff;
        raw[row + 3 + x * 3] = (seed >>> 16) & 0xff;
      } else {
        raw[row + 1 + x * 3] = (x * 7) & 0xff;
        raw[row + 2 + x * 3] = (y * 11) & 0xff;
        raw[row + 3 + x * 3] = 0x64;
      }
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

describe("CHAT-IMAGE-THUMB-01 ImageThumbnailService", () => {
  it("probes PNG and GIF header dimensions accurately", () => {
    const png = makePng(120, 80);
    expect(probeImageHeader(png)).toEqual({ width: 120, height: 80, mimeType: "image/png" });
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, 0x00, 0x00]);
    expect(probeImageHeader(gif)).toEqual({ width: 320, height: 240, mimeType: "image/gif" });
  });

  it("passes through tiny already-bounded PNGs without invoking the platform resizer and caches hits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-thumb-small-"));
    try {
      const filePath = join(dir, "small.png");
      const png = makePng(120, 90);
      await writeFile(filePath, png);
      const resize = vi.fn(async () => { throw new Error("should not resize"); });
      const service = new ImageThumbnailService({ resize });

      const first = await service.generate(filePath, "small.png", 240);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.mimeType).toBe("image/png");
      expect(first.width).toBe(120);
      expect(first.height).toBe(90);
      expect(first.sizeBytes).toBe(png.byteLength);
      expect(first.originalSizeBytes).toBe(png.byteLength);
      expect(resize).not.toHaveBeenCalled();

      // Re-reading returns cached bytes.
      const second = await service.generate(filePath, "small.png", 240);
      expect(second).toEqual(first);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("downsamples large noisy images under the 48 KiB cap and invalidates cache when the file changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-thumb-large-"));
    try {
      const filePath = join(dir, "photo.png");
      const largePng = makePng(800, 600, true);
      expect(largePng.byteLength).toBeGreaterThan(CHAT_THUMBNAIL_MAX_BYTES);
      await writeFile(filePath, largePng);

      // On macOS, exercise the real `/usr/bin/sips` path; elsewhere use a synthetic resizer.
      const service = process.platform === "darwin"
        ? new ImageThumbnailService()
        : new ImageThumbnailService({
          resize: async (_src, dst, maxPx) => {
            await writeFile(dst, makePng(maxPx, Math.round(maxPx * 0.75)));
          },
        });

      const first = await service.generate(filePath, "photo.png", 240);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.sizeBytes).toBeLessThanOrEqual(CHAT_THUMBNAIL_MAX_BYTES);
      expect(Math.max(first.width, first.height)).toBeLessThanOrEqual(240);
      expect(first.originalSizeBytes).toBe(largePng.byteLength);

      // Overwrite with a different file; cache key includes mtime/size so the new digest is served.
      const replacement = makePng(100, 100);
      await writeFile(filePath, replacement);
      const next = await service.generate(filePath, "photo.png", 240);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      expect(next.sha256).not.toBe(first.sha256);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("steps down the quality/dimension ladder until the output fits under 48 KiB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-thumb-ladder-"));
    try {
      const filePath = join(dir, "huge.png");
      await writeFile(filePath, makePng(900, 900, false));
      const calls: Array<{ maxPx: number; quality: number }> = [];
      const service = new ImageThumbnailService({
        resize: async (_src, dst, maxPx, quality) => {
          calls.push({ maxPx, quality });
          // First quality tier intentionally exceeds the 48 KiB budget; second tier fits.
          if (calls.length === 1) {
            await writeFile(dst, makePng(280, 280, true));
          } else {
            await writeFile(dst, makePng(90, 90, false));
          }
        },
      });
      const result = await service.generate(filePath, "huge.png", 240);
      expect(result.ok).toBe(true);
      expect(calls.length).toBe(2);
      expect(calls[1]!.quality).toBeLessThan(calls[0]!.quality);
      if (result.ok) {
        expect(result.sizeBytes).toBeLessThanOrEqual(CHAT_THUMBNAIL_MAX_BYTES);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects mismatched identity and unsupported non-image files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-thumb-reject-"));
    try {
      const filePath = join(dir, "pic.png");
      await writeFile(filePath, makePng(80, 80));
      const info = await stat(filePath, { bigint: true });
      const service = new ImageThumbnailService();

      expect(await service.generate(filePath, "report.pdf", 240)).toEqual({ ok: false, reason: "unsupported" });
      expect(await service.generate(filePath, "pic.png", 240, `${info.dev}:${info.ino + 1n}:${info.birthtimeNs}`)).toEqual({
        ok: false, reason: "unavailable",
      });
      expect(await service.generate(join(dir, "missing.png"), "missing.png", 240)).toEqual({ ok: false, reason: "unavailable" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
