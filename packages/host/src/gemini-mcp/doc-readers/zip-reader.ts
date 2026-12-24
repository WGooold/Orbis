import { open, type FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  MAX_ZIP_ENTRIES,
  MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
  MAX_ZIP_INFLATION_RATIO,
  MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
} from "./types.js";

export interface ZipEntryMeta {
  readonly name: string;
  readonly compressionMethod: number;
  readonly flags: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CEN_SIGNATURE = 0x02014b50;
const LOC_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 65557;

function normalizeSafeZipEntryName(rawName: string): string {
  const unified = rawName.replace(/\\/g, "/");
  if (unified.includes("\0")) {
    throw new Error("Malformed ZIP entry containing NUL byte");
  }
  if (unified.startsWith("/") || /^[A-Za-z]:\//.test(unified)) {
    throw new Error(`Unsafe absolute path in ZIP archive: ${rawName}`);
  }
  const segments = unified.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`Unsafe path traversal entry in ZIP archive: ${rawName}`);
    }
  }
  const normalized = posix.normalize(unified);
  if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new Error(`Unsafe normalized path in ZIP archive: ${rawName}`);
  }
  return unified.endsWith("/") && !normalized.endsWith("/") ? `${normalized}/` : normalized;
}

interface ByteSource {
  readonly size: number;
  readSlice(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

class BufferByteSource implements ByteSource {
  readonly size: number;
  readonly #buf: Buffer;
  constructor(buf: Buffer) {
    this.#buf = buf;
    this.size = buf.length;
  }
  async readSlice(offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || length < 0 || offset + length > this.#buf.length) {
      throw new Error("Corrupt ZIP archive: slice out of bounds");
    }
    return this.#buf.subarray(offset, offset + length);
  }
  async close(): Promise<void> {}
}

class FileHandleByteSource implements ByteSource {
  readonly size: number;
  readonly #fh: FileHandle;
  constructor(fh: FileHandle, size: number) {
    this.#fh = fh;
    this.size = size;
  }
  async readSlice(offset: number, length: number): Promise<Buffer> {
    if (offset < 0 || length < 0 || offset + length > this.size) {
      throw new Error("Corrupt ZIP archive: file slice out of bounds");
    }
    if (length === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(length);
    let readTotal = 0;
    while (readTotal < length) {
      const { bytesRead } = await this.#fh.read(out, readTotal, length - readTotal, offset + readTotal);
      if (bytesRead === 0) throw new Error("Unexpected EOF while reading ZIP archive");
      readTotal += bytesRead;
    }
    return out;
  }
  async close(): Promise<void> {
    await this.#fh.close();
  }
}

/**
 * Random-access Central Directory ZIP reader with strict ZIP-bomb, encryption,
 * symlink, and path-traversal defenses (`DOC-MCP-07`).
 */
export class ZipArchiveReader {
  readonly #source: ByteSource;
  readonly #entries = new Map<string, ZipEntryMeta>();
  readonly #orderedEntries: ZipEntryMeta[] = [];
  readonly #signal: AbortSignal | undefined;
  #totalExtractedBytes = 0;

  private constructor(source: ByteSource, signal?: AbortSignal) {
    this.#source = source;
    this.#signal = signal;
  }

  static async fromFile(filePath: string, signal?: AbortSignal): Promise<ZipArchiveReader> {
    signal?.throwIfAborted();
    const fh = await open(filePath, "r");
    try {
      const info = await fh.stat();
      const reader = new ZipArchiveReader(new FileHandleByteSource(fh, info.size), signal);
      await reader.#parseCentralDirectory();
      return reader;
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
  }

  static async fromBuffer(buf: Buffer, signal?: AbortSignal): Promise<ZipArchiveReader> {
    signal?.throwIfAborted();
    const reader = new ZipArchiveReader(new BufferByteSource(buf), signal);
    await reader.#parseCentralDirectory();
    return reader;
  }

  listEntries(): readonly ZipEntryMeta[] {
    return this.#orderedEntries;
  }

  has(entryName: string): boolean {
    return this.#entries.has(entryName);
  }

  getMeta(entryName: string): ZipEntryMeta | undefined {
    return this.#entries.get(entryName);
  }

  async close(): Promise<void> {
    await this.#source.close();
  }

  throwIfAborted(): void {
    this.#signal?.throwIfAborted();
  }

  async readEntryBuffer(entryName: string, maxBytes = MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES): Promise<Buffer> {
    this.#signal?.throwIfAborted();
    const meta = this.#entries.get(entryName);
    if (!meta) throw new Error(`Missing ZIP entry: ${entryName}`);
    if (meta.isDirectory) throw new Error(`ZIP entry is a directory: ${entryName}`);
    if (meta.isSymlink) throw new Error(`Refusing symbolic-link ZIP entry: ${entryName}`);
    if ((meta.flags & 0x01) !== 0) {
      throw new Error("Document is password-protected / encrypted; please provide an unprotected copy.");
    }

    const effectiveCap = Math.min(maxBytes, MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES);
    if (meta.uncompressedSize > effectiveCap) {
      throw new Error(`ZIP entry '${entryName}' uncompressed size (${meta.uncompressedSize} bytes) exceeds ${effectiveCap} byte cap`);
    }
    if (meta.compressedSize > 0 && meta.uncompressedSize / meta.compressedSize > MAX_ZIP_INFLATION_RATIO && meta.uncompressedSize > 64 * 1024) {
      throw new Error(`ZIP bomb defense triggered on '${entryName}': compression ratio exceeds ${MAX_ZIP_INFLATION_RATIO}:1`);
    }

    const locHeader = await this.#source.readSlice(meta.localHeaderOffset, 30);
    if (locHeader.readUInt32LE(0) !== LOC_SIGNATURE) {
      throw new Error(`Corrupt ZIP local file header for '${entryName}'`);
    }
    const locFlags = locHeader.readUInt16LE(6);
    if ((locFlags & 0x01) !== 0) {
      throw new Error("Document is password-protected / encrypted; please provide an unprotected copy.");
    }
    const fileNameLen = locHeader.readUInt16LE(26);
    const extraLen = locHeader.readUInt16LE(28);
    const localNameBuf = await this.#source.readSlice(meta.localHeaderOffset + 30, fileNameLen);
    const localName = normalizeSafeZipEntryName(localNameBuf.toString("utf8"));
    if (localName !== meta.name) {
      throw new Error(
        `ZIP local file header name mismatch for '${entryName}' (local header: '${localName}')`,
      );
    }
    const dataOffset = meta.localHeaderOffset + 30 + fileNameLen + extraLen;
    const compressedBuf = await this.#source.readSlice(dataOffset, meta.compressedSize);

    const remainingTotalBudget = MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES - this.#totalExtractedBytes;
    if (remainingTotalBudget <= 0) {
      throw new Error(`Cumulative extracted document data exceeds ${MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES} byte safety budget`);
    }
    const dynamicMaxOutput = Math.min(
      effectiveCap,
      remainingTotalBudget,
      Math.max(64 * 1024, meta.compressedSize * MAX_ZIP_INFLATION_RATIO),
    );

    let out: Buffer;
    if (meta.compressionMethod === 0) {
      if (compressedBuf.length > dynamicMaxOutput) {
        throw new Error(`Stored ZIP entry '${entryName}' exceeds ${dynamicMaxOutput} byte safety cap`);
      }
      out = Buffer.from(compressedBuf);
    } else if (meta.compressionMethod === 8) {
      try {
        out = inflateRawSync(compressedBuf, { maxOutputLength: dynamicMaxOutput });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/maxOutputLength|Cannot create a Buffer|too large/i.test(msg)) {
          throw new Error(`ZIP bomb defense triggered while inflating '${entryName}' (exceeded ${dynamicMaxOutput} bytes)`);
        }
        throw new Error(`Failed to decompress ZIP entry '${entryName}': ${msg}`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method (${meta.compressionMethod}) on '${entryName}'`);
    }

    if (meta.uncompressedSize !== 0xffffffff && out.length !== meta.uncompressedSize) {
      throw new Error(
        `ZIP entry '${entryName}' size mismatch (declared ${meta.uncompressedSize} bytes, actual ${out.length} bytes)`,
      );
    }
    if (
      compressedBuf.length > 0 &&
      out.length > 64 * 1024 &&
      out.length / compressedBuf.length > MAX_ZIP_INFLATION_RATIO
    ) {
      throw new Error(
        `ZIP bomb defense triggered on '${entryName}': actual compression ratio exceeds ${MAX_ZIP_INFLATION_RATIO}:1`,
      );
    }

    this.#totalExtractedBytes += out.length;
    return out;
  }

  async readEntryText(entryName: string, encoding: "utf-8" | "latin1" = "utf-8"): Promise<string> {
    const buf = await this.readEntryBuffer(entryName);
    if (encoding === "latin1") return buf.toString("latin1");
    // Strip optional UTF-8 BOM
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return buf.subarray(3).toString("utf8");
    }
    return buf.toString("utf8");
  }

  async #parseCentralDirectory(): Promise<void> {
    const totalSize = this.#source.size;
    if (totalSize < 22) throw new Error("Corrupt or truncated ZIP container (<22 bytes)");

    const tailLen = Math.min(totalSize, MAX_EOCD_SEARCH);
    const tailOffset = totalSize - tailLen;
    const tail = await this.#source.readSlice(tailOffset, tailLen);

    let eocdPos = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIGNATURE) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tail.length) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error("Invalid ZIP/OOXML container: End of Central Directory signature not found");
    }

    let entryCount = tail.readUInt16LE(eocdPos + 10);
    let cdSize = tail.readUInt32LE(eocdPos + 12);
    let cdOffset = tail.readUInt32LE(eocdPos + 16);

    // Check ZIP64 EOCD Locator immediately preceding EOCD (20 bytes)
    if (eocdPos >= 20 && tail.readUInt32LE(eocdPos - 20) === ZIP64_EOCD_LOCATOR_SIG) {
      const zip64EocdOffsetBig = tail.readBigUInt64LE(eocdPos - 12);
      if (zip64EocdOffsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("ZIP64 archive offset exceeds safe bounds");
      }
      const zip64Header = await this.#source.readSlice(Number(zip64EocdOffsetBig), 56);
      if (zip64Header.readUInt32LE(0) === ZIP64_EOCD_SIG) {
        const count64 = Number(zip64Header.readBigUInt64LE(32));
        const size64 = Number(zip64Header.readBigUInt64LE(40));
        const off64 = Number(zip64Header.readBigUInt64LE(48));
        entryCount = count64;
        cdSize = size64;
        cdOffset = off64;
      }
    }

    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP archive contains ${entryCount} entries, exceeding ${MAX_ZIP_ENTRIES} entry safety limit`);
    }
    if (cdSize > 32 * 1024 * 1024 || cdOffset + cdSize > totalSize) {
      throw new Error("Corrupt ZIP Central Directory bounds");
    }

    const cdBuf = await this.#source.readSlice(cdOffset, cdSize);
    let ptr = 0;
    let parsedCount = 0;

    while (ptr + 46 <= cdBuf.length) {
      if (cdBuf.readUInt32LE(ptr) !== CEN_SIGNATURE) break;
      if (++parsedCount > MAX_ZIP_ENTRIES) {
        throw new Error(`ZIP Central Directory exceeds ${MAX_ZIP_ENTRIES} entry safety limit`);
      }
      const versionMadeBy = cdBuf.readUInt16LE(ptr + 4);
      const flags = cdBuf.readUInt16LE(ptr + 8);
      const compressionMethod = cdBuf.readUInt16LE(ptr + 10);
      let compressedSize = cdBuf.readUInt32LE(ptr + 20);
      let uncompressedSize = cdBuf.readUInt32LE(ptr + 24);
      const nameLen = cdBuf.readUInt16LE(ptr + 28);
      const extraLen = cdBuf.readUInt16LE(ptr + 30);
      const commentLen = cdBuf.readUInt16LE(ptr + 32);
      const externalAttrs = cdBuf.readUInt32LE(ptr + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);

      const headerEnd = ptr + 46 + nameLen + extraLen + commentLen;
      if (headerEnd > cdBuf.length) {
        throw new Error("Truncated Central Directory entry in ZIP archive");
      }

      const rawNameBuf = cdBuf.subarray(ptr + 46, ptr + 46 + nameLen);
      const rawName = rawNameBuf.toString("utf8");
      const safeName = normalizeSafeZipEntryName(rawName);

      // Parse ZIP64 extra field (0x0001) when 32-bit fields are 0xFFFFFFFF
      if (
        extraLen >= 4 &&
        (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff)
      ) {
        const extraBuf = cdBuf.subarray(ptr + 46 + nameLen, ptr + 46 + nameLen + extraLen);
        let ePtr = 0;
        while (ePtr + 4 <= extraBuf.length) {
          const tag = extraBuf.readUInt16LE(ePtr);
          const sz = extraBuf.readUInt16LE(ePtr + 2);
          if (ePtr + 4 + sz > extraBuf.length) break;
          if (tag === 0x0001) {
            let fPtr = ePtr + 4;
            if (uncompressedSize === 0xffffffff && fPtr + 8 <= ePtr + 4 + sz) {
              uncompressedSize = Number(extraBuf.readBigUInt64LE(fPtr));
              fPtr += 8;
            }
            if (compressedSize === 0xffffffff && fPtr + 8 <= ePtr + 4 + sz) {
              compressedSize = Number(extraBuf.readBigUInt64LE(fPtr));
              fPtr += 8;
            }
            if (localHeaderOffset === 0xffffffff && fPtr + 8 <= ePtr + 4 + sz) {
              localHeaderOffset = Number(extraBuf.readBigUInt64LE(fPtr));
            }
            break;
          }
          ePtr += 4 + sz;
        }
      }

      const hostOs = (versionMadeBy >> 8) & 0xff;
      const unixMode = (externalAttrs >>> 16) & 0xffff;
      const isSymlink = hostOs === 3 && (unixMode & 0xf000) === 0xa000;
      const isDirectory = safeName.endsWith("/") || (hostOs === 3 && (unixMode & 0xf000) === 0x4000);

      // Encrypted office documents often contain non-encrypted metadata entries alongside encrypted streams,
      // or set bit 0 on content entries. Keep metadata readable until readEntryBuffer, OR flag immediately if desired.
      const meta: ZipEntryMeta = {
        name: safeName,
        compressionMethod,
        flags,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDirectory,
        isSymlink,
      };
      this.#orderedEntries.push(meta);
      this.#entries.set(safeName, meta);
      ptr = headerEnd;
    }
    if (parsedCount !== entryCount) {
      throw new Error(
        `Truncated or inconsistent ZIP Central Directory (expected ${entryCount} entries, parsed ${parsedCount})`,
      );
    }
  }
}
