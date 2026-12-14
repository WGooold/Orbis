import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import {
  CHAT_THUMBNAIL_DEFAULT_PX,
  CHAT_THUMBNAIL_MAX_BYTES,
  CHAT_THUMBNAIL_MAX_PX,
  CHAT_THUMBNAIL_MIN_PX,
  isChatImageThumbnailName,
  type ThumbnailMimeType,
} from "@orbis/protocol";

const execFileAsync = promisify(execFile);

/** Hard source ceiling so oversized raw images never tie up Host memory or CPU. */
export const CHAT_THUMBNAIL_MAX_SOURCE_BYTES = 16 * 1024 * 1024;
/** Small already-bounded raster files skip spawning an OS resizer. */
const DIRECT_PASSTHROUGH_MAX_BYTES = 24 * 1024;
const MAX_CACHED_ENTRIES = 64;
const MAX_CACHED_BYTES = 3 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = 2;
const RESIZE_TIMEOUT_MS = 5_000;

export type ImageThumbnailFailureReason = "unavailable" | "too_large" | "unsupported" | "busy";

export type ImageThumbnailResult =
  | {
    ok: true;
    mimeType: ThumbnailMimeType;
    width: number;
    height: number;
    originalSizeBytes: number;
    sizeBytes: number;
    sha256: string;
    data: string;
  }
  | {
    ok: false;
    reason: ImageThumbnailFailureReason;
    originalSizeBytes?: number;
  };

type CachedEntry = {
  mimeType: ThumbnailMimeType;
  width: number;
  height: number;
  originalSizeBytes: number;
  sizeBytes: number;
  sha256: string;
  data: string;
};

type Dimensions = { width: number; height: number; mimeType: ThumbnailMimeType; rotated?: boolean };

export type ThumbnailResizeFn = (
  sourcePath: string,
  targetPath: string,
  maxPx: number,
  quality: number,
) => Promise<void>;

export type ImageThumbnailServiceOptions = {
  platform?: NodeJS.Platform;
  resize?: ThumbnailResizeFn;
};

const WINDOWS_RESIZE_SCRIPT = `
Add-Type -AssemblyName System.Drawing
$src = $env:ORBIS_THUMB_SRC
$dst = $env:ORBIS_THUMB_DST
$maxPx = [int]$env:ORBIS_THUMB_MAX_PX
$quality = [long]$env:ORBIS_THUMB_QUALITY
$img = [System.Drawing.Image]::FromFile($src)
try {
  if ($img.PropertyIdList -contains 0x0112) {
    $prop = $img.GetPropertyItem(0x0112)
    if ($prop.Value.Length -ge 2) {
      $orient = [BitConverter]::ToUInt16($prop.Value, 0)
      switch ($orient) {
        2 { $img.RotateFlip([System.Drawing.RotateFlipType]::RotateNoneFlipX) }
        3 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipNone) }
        4 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate180FlipX) }
        5 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipX) }
        6 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate90FlipNone) }
        7 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipX) }
        8 { $img.RotateFlip([System.Drawing.RotateFlipType]::Rotate270FlipNone) }
      }
    }
  }
  $scale = [Math]::Min(1.0, $maxPx / [double][Math]::Max($img.Width, $img.Height))
  $w = [Math]::Max(1, [int][Math]::Round($img.Width * $scale))
  $h = [Math]::Max(1, [int][Math]::Round($img.Height * $scale))
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.Clear([System.Drawing.Color]::White)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.DrawImage($img, 0, 0, $w, $h)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $quality)
    $bmp.Save($dst, $codec, $encParams)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`.trim();

/** Inspect raster image header bytes without decoding pixels. */
export function probeImageHeader(bytes: Uint8Array): Dimensions | undefined {
  if (bytes.byteLength < 12) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 8-byte signature + IHDR chunk.
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a &&
    bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height, mimeType: "image/png" };
    return undefined;
  }

  // GIF: GIF87a / GIF89a.
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width > 0 && height > 0) return { width, height, mimeType: "image/gif" };
    return undefined;
  }

  // WebP: RIFF....WEBP.
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    const tag = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (tag === "VP8X") {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
    } else if (tag === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
    } else if (tag === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height, mimeType: "image/webp" };
    }
    return undefined;
  }

  // JPEG: SOI (0xFFD8) followed by segments until SOF.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    let rotated = false;
    while (offset + 4 <= bytes.byteLength) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
      if (offset + 2 > bytes.byteLength) break;
      const length = view.getUint16(offset, false);
      if (length < 2 || offset + length > bytes.byteLength) break;
      // APP1 Exif: check if an Orientation tag != 1 exists; if so, prefer OS resizer to bake orientation.
      if (marker === 0xe1 && length >= 16) {
        if (hasNonIdentityExifOrientation(bytes.subarray(offset + 2, offset + length))) rotated = true;
      }
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (length >= 7) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          if (width > 0 && height > 0) return { width, height, mimeType: "image/jpeg", rotated };
        }
        break;
      }
      offset += length;
    }
  }

  return undefined;
}

function hasNonIdentityExifOrientation(app1: Uint8Array): boolean {
  if (
    app1.byteLength < 14 ||
    app1[0] !== 0x45 || app1[1] !== 0x78 || app1[2] !== 0x69 || app1[3] !== 0x66 ||
    app1[4] !== 0x00 || app1[5] !== 0x00
  ) {
    return false;
  }
  const tiff = app1.subarray(6);
  if (tiff.byteLength < 8) return false;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!little && !big) return false;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return false;
  const ifd0 = view.getUint32(4, little);
  if (ifd0 + 2 > tiff.byteLength) return false;
  const count = view.getUint16(ifd0, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > tiff.byteLength) break;
    if (view.getUint16(entry, little) === 0x0112) {
      const orient = view.getUint16(entry + 8, little);
      return orient > 1 && orient <= 8;
    }
  }
  return false;
}

async function readHead(filePath: string, maxBytes = 64 * 1024): Promise<Uint8Array> {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function resizeOnPlatform(
  platform: NodeJS.Platform,
  sourcePath: string,
  targetPath: string,
  maxPx: number,
  quality: number,
): Promise<void> {
  if (platform === "darwin") {
    await execFileAsync(
      "/usr/bin/sips",
      ["-Z", String(maxPx), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), sourcePath, "--out", targetPath],
      { timeout: RESIZE_TIMEOUT_MS },
    );
    return;
  }
  if (platform === "win32") {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_RESIZE_SCRIPT],
      {
        timeout: RESIZE_TIMEOUT_MS,
        env: {
          ...process.env,
          ORBIS_THUMB_SRC: sourcePath,
          ORBIS_THUMB_DST: targetPath,
          ORBIS_THUMB_MAX_PX: String(maxPx),
          ORBIS_THUMB_QUALITY: String(quality),
        },
      },
    );
    return;
  }
  // Linux/Unix: try ImageMagick (`magick`, then `convert`), then `ffmpeg`.
  const attempts: Array<[string, string[]]> = [
    ["magick", [sourcePath, "-auto-orient", "-thumbnail", `${maxPx}x${maxPx}>`, "-strip", "-quality", String(quality), `jpeg:${targetPath}`]],
    ["convert", [sourcePath, "-auto-orient", "-thumbnail", `${maxPx}x${maxPx}>`, "-strip", "-quality", String(quality), `jpeg:${targetPath}`]],
    ["ffmpeg", ["-y", "-v", "error", "-i", sourcePath, "-frames:v", "1", "-vf", `scale='min(${maxPx},iw)':'min(${maxPx},ih)':force_original_aspect_ratio=decrease`, "-q:v", String(Math.max(2, Math.min(28, Math.round((100 - quality) / 3)))), targetPath]],
  ];
  let lastError: unknown;
  for (const [cmd, args] of attempts) {
    try {
      await execFileAsync(cmd, args, { timeout: RESIZE_TIMEOUT_MS });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no_platform_resizer");
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class ImageThumbnailService {
  readonly #platform: NodeJS.Platform;
  readonly #resize: ThumbnailResizeFn;
  readonly #cache = new Map<string, CachedEntry>();
  #cachedBytes = 0;
  #activeJobs = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(options?: ImageThumbnailServiceOptions) {
    this.#platform = options?.platform ?? process.platform;
    this.#resize = options?.resize ?? ((src, dst, maxPx, quality) => resizeOnPlatform(this.#platform, src, dst, maxPx, quality));
  }

  async #withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.#activeJobs >= MAX_CONCURRENT_JOBS) {
      await new Promise<void>(resolve => {
        this.#waiters.push(resolve);
      });
    }
    this.#activeJobs += 1;
    try {
      return await work();
    } finally {
      this.#activeJobs -= 1;
      this.#waiters.shift()?.();
    }
  }

  #remember(key: string, entry: CachedEntry): void {
    const existing = this.#cache.get(key);
    if (existing) {
      this.#cachedBytes -= existing.sizeBytes;
      this.#cache.delete(key);
    }
    this.#cache.set(key, entry);
    this.#cachedBytes += entry.sizeBytes;
    while (this.#cache.size > MAX_CACHED_ENTRIES || this.#cachedBytes > MAX_CACHED_BYTES) {
      const oldest = this.#cache.entries().next();
      if (oldest.done) break;
      this.#cache.delete(oldest.value[0]);
      this.#cachedBytes -= oldest.value[1].sizeBytes;
    }
  }

  async generate(
    filePath: string,
    fileName: string,
    requestedMaxPx: number = CHAT_THUMBNAIL_DEFAULT_PX,
    expectedIdentity?: string,
  ): Promise<ImageThumbnailResult> {
    if (!isChatImageThumbnailName(fileName)) {
      return { ok: false, reason: "unsupported" };
    }
    const targetPx = Math.max(CHAT_THUMBNAIL_MIN_PX, Math.min(CHAT_THUMBNAIL_MAX_PX, Math.round(requestedMaxPx)));

    let info;
    try {
      info = await stat(filePath, { bigint: true });
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (!info.isFile()) return { ok: false, reason: "unavailable" };
    const actualIdentity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
    if (expectedIdentity !== undefined && expectedIdentity !== actualIdentity) {
      return { ok: false, reason: "unavailable" };
    }
    const originalSizeBytes = Number(info.size);
    if (originalSizeBytes <= 0) return { ok: false, reason: "unsupported" };
    if (originalSizeBytes > CHAT_THUMBNAIL_MAX_SOURCE_BYTES) {
      return { ok: false, reason: "too_large", originalSizeBytes };
    }

    const cacheKey = `${filePath}\0${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}\0${targetPx}`;
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined) {
      this.#remember(cacheKey, cached);
      return { ok: true, ...cached };
    }

    const ext = extname(fileName).toLowerCase();
    // Direct zero-subprocess passthrough when the original is already tiny, unrotated, and within pixel bounds.
    if (originalSizeBytes <= DIRECT_PASSTHROUGH_MAX_BYTES && ext !== ".heic" && ext !== ".heif" && ext !== ".bmp") {
      try {
        const raw = await readFile(filePath);
        const header = probeImageHeader(raw);
        if (header && !header.rotated && header.width <= targetPx && header.height <= targetPx && raw.byteLength <= CHAT_THUMBNAIL_MAX_BYTES) {
          const entry: CachedEntry = {
            mimeType: header.mimeType,
            width: header.width,
            height: header.height,
            originalSizeBytes,
            sizeBytes: raw.byteLength,
            sha256: sha256Hex(raw),
            data: raw.toString("base64"),
          };
          this.#remember(cacheKey, entry);
          return { ok: true, ...entry };
        }
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    }

    // Progressive quality/dimension ladder to strictly stay under CHAT_THUMBNAIL_MAX_BYTES (48 KiB).
    const ladder: Array<{ maxPx: number; quality: number }> = [
      { maxPx: targetPx, quality: 68 },
      { maxPx: targetPx, quality: 48 },
      { maxPx: Math.max(CHAT_THUMBNAIL_MIN_PX, Math.round(targetPx * 0.7)), quality: 40 },
      { maxPx: Math.max(CHAT_THUMBNAIL_MIN_PX, Math.round(targetPx * 0.5)), quality: 34 },
    ];

    try {
      const generated = await this.#withSlot(async () => {
        for (const step of ladder) {
          const tmpOut = join(tmpdir(), `orbis-chat-thumb-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.jpg`);
          try {
            await this.#resize(filePath, tmpOut, step.maxPx, step.quality);
            const bytes = await readFile(tmpOut);
            if (bytes.byteLength === 0) continue;
            if (bytes.byteLength > CHAT_THUMBNAIL_MAX_BYTES) continue;
            const dims = probeImageHeader(bytes);
            if (!dims) continue;
            return { bytes, width: dims.width, height: dims.height, mimeType: dims.mimeType };
          } finally {
            await rm(tmpOut, { force: true }).catch(() => undefined);
          }
        }
        return undefined;
      });

      if (generated !== undefined) {
        const after = await stat(filePath, { bigint: true }).catch(() => undefined);
        if (!after || !after.isFile() || after.size !== info.size || after.mtimeNs !== info.mtimeNs) {
          return { ok: false, reason: "unavailable" };
        }
        const entry: CachedEntry = {
          mimeType: generated.mimeType,
          width: generated.width,
          height: generated.height,
          originalSizeBytes,
          sizeBytes: generated.bytes.byteLength,
          sha256: sha256Hex(generated.bytes),
          data: generated.bytes.toString("base64"),
        };
        this.#remember(cacheKey, entry);
        return { ok: true, ...entry };
      }
    } catch {
      // Fall through to strict bounded passthrough if the platform lacks a resizer.
    }

    // Safe bounded fallback when no resizer is available: never exceed CHAT_THUMBNAIL_MAX_BYTES.
    if (originalSizeBytes <= CHAT_THUMBNAIL_MAX_BYTES && ext !== ".heic" && ext !== ".heif" && ext !== ".bmp") {
      try {
        const head = await readHead(filePath, Math.min(originalSizeBytes, 64 * 1024));
        const header = probeImageHeader(head);
        if (header && header.width <= 2048 && header.height <= 2048) {
          const raw = await readFile(filePath);
          if (raw.byteLength > 0 && raw.byteLength <= CHAT_THUMBNAIL_MAX_BYTES) {
            const entry: CachedEntry = {
              mimeType: header.mimeType,
              width: header.width,
              height: header.height,
              originalSizeBytes,
              sizeBytes: raw.byteLength,
              sha256: sha256Hex(raw),
              data: raw.toString("base64"),
            };
            this.#remember(cacheKey, entry);
            return { ok: true, ...entry };
          }
        }
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    }

    return { ok: false, reason: "too_large", originalSizeBytes };
  }
}
