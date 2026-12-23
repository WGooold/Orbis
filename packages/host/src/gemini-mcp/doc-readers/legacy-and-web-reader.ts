import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, join, sep } from "node:path";
import {
  HARD_MAX_VISUAL_IMAGES,
  MAX_DOC_SOURCE_BYTES,
  MAX_DOC_TOTAL_IMAGE_BYTES,
  decodeUtf16Buffer,
  formatToMimeType,
  parsePageSelector,
  type DocumentOutlineItem,
  type DocumentSheetSummary,
  type ExtractedVisualImage,
  type NormalizedReadDocumentOptions,
  type ParsedDocumentOutput,
} from "./types.js";
import { ZipArchiveReader } from "./zip-reader.js";
import { assertSafeXmlDoctype, decodeXmlEntities, formatMarkdownTable, htmlToMarkdown } from "./xml-utils.js";

export type PdfBufferDelegate = (
  options: NormalizedReadDocumentOptions,
  pdfBuffer?: Buffer,
) => Promise<ParsedDocumentOutput>;

const ENCRYPTED_MESSAGE =
  "Document is password-protected / encrypted; please provide an unprotected copy.";

function encryptedError(): Error {
  return new Error(ENCRYPTED_MESSAGE);
}

function addWarning(list: string[], message: string): void {
  if (!list.includes(message)) list.push(message);
}

async function readSourceFile(path: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const st = await stat(path);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${path}`);
  }
  if (st.size > MAX_DOC_SOURCE_BYTES) {
    throw new Error(
      `Document source (${st.size} bytes) exceeds the ${MAX_DOC_SOURCE_BYTES} byte safety limit`,
    );
  }
  const buf = await readFile(path, signal ? { signal } : undefined);
  signal?.throwIfAborted();
  return buf;
}

function normalizePlainText(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function runTextutil(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/textutil",
      ["-convert", "txt", "-stdout", path],
      { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", ...(signal ? { signal } : {}) },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

const CHARSET_LABEL_MAP: Readonly<Record<string, string>> = {
  utf8: "utf-8",
  "utf-8": "utf-8",
  "us-ascii": "utf-8",
  ascii: "utf-8",
  gb2312: "gb18030",
  gbk: "gb18030",
  "x-gbk": "gb18030",
  gb18030: "gb18030",
  big5: "big5",
  "big5-hkscs": "big5",
  "shift-jis": "shift_jis",
  shift_jis: "shift_jis",
  sjis: "shift_jis",
  "euc-kr": "euc-kr",
  ks_c_5601_1987: "euc-kr",
  "iso-8859-1": "windows-1252",
  latin1: "windows-1252",
  "latin-1": "windows-1252",
};

function normalizeCharsetLabel(raw: string | undefined): string {
  if (!raw) return "utf-8";
  const cleaned = raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .split("*")[0]
    ?.trim()
    .toLowerCase();
  if (!cleaned) return "utf-8";
  return CHARSET_LABEL_MAP[cleaned] ?? cleaned;
}

function decodeBytesWithCharset(bytes: Uint8Array, charsetRaw: string | undefined): string {
  const label = normalizeCharsetLabel(charsetRaw);
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    try {
      return new TextDecoder("utf-8").decode(bytes);
    } catch {
      return Buffer.from(bytes).toString("latin1");
    }
  }
}

function sniffMetaCharset(sample: string): string | undefined {
  const m1 = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i.exec(sample);
  if (m1?.[1]) return m1[1].toLowerCase();
  const m2 =
    /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)/i.exec(sample);
  if (m2?.[1]) return m2[1].toLowerCase();
  const m3 = /<\?xml[^>]+encoding\s*=\s*["']([A-Za-z0-9._-]+)/i.exec(sample);
  return m3?.[1]?.toLowerCase();
}

function decodeHtmlBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return decodeUtf16Buffer(buf, "utf-16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return decodeUtf16Buffer(buf, "utf-16be");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(buf);
  }
  const sample = buf.subarray(0, Math.min(buf.length, 8192)).toString("latin1");
  const sniffed = sniffMetaCharset(sample);
  if (sniffed && normalizeCharsetLabel(sniffed) !== "utf-8") {
    return decodeBytesWithCharset(buf, sniffed);
  }
  return new TextDecoder("utf-8").decode(buf);
}

function renderHtmlContent(
  html: string,
  onImageSrc?: (src: string, alt: string) => string | undefined,
): { title: string; markdown: string } {
  assertSafeXmlDoctype(html);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const extractedTitle = titleMatch?.[1]
    ? decodeXmlEntities(titleMatch[1].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim()
    : "";
  let content = html;
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  if (bodyMatch?.[1] !== undefined) {
    content = bodyMatch[1];
  } else {
    content = html.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i, "");
    content = content.replace(/<\/?(?:html|body)\b[^>]*>/gi, "");
  }
  const rendered = htmlToMarkdown(content, {
    ...(onImageSrc ? { onImageSrc } : {}),
  });
  return {
    title: rendered.title || extractedTitle,
    markdown: rendered.markdown,
  };
}

function extractOutlineFromMarkdown(markdown: string): DocumentOutlineItem[] {
  const outline: DocumentOutlineItem[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(rawLine);
    if (!m) continue;
    const level = m[1]!.length;
    const title = m[2]!
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .trim();
    if (title) outline.push({ title, level });
  }
  return outline;
}

function decodeDataUriImage(
  src: string,
): { mimeType: string; data: Buffer } | undefined {
  const m = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([\s\S]+)$/i.exec(
    src.trim(),
  );
  if (!m) return undefined;
  let mimeType = m[1]!.toLowerCase();
  if (mimeType === "image/jpg") mimeType = "image/jpeg";
  const base64 = m[2]!.replace(/\s+/g, "");
  if (!base64) return undefined;
  const data = Buffer.from(base64, "base64");
  if (data.length === 0) return undefined;
  return { mimeType, data };
}

/* -------------------------------------------------------------------------- */
/* OLE2 Compound File Binary reader                                           */
/* -------------------------------------------------------------------------- */

const OLE_ENDOFCHAIN = 0xfffffffe;
const OLE_FREESECT = 0xffffffff;

interface OleDirEntry {
  readonly name: string;
  readonly objectType: number;
  readonly startSector: number;
  readonly streamSize: number;
}

function isOleSpecialSector(sid: number): boolean {
  return sid >= 0xfffffffc;
}

class Ole2CompoundFile {
  readonly #buf: Buffer;
  readonly #majorVersion: number;
  readonly #sectorSize: number;
  readonly #miniSectorSize: number;
  readonly #miniCutoff: number;
  readonly #fat: Uint32Array;
  readonly #miniFat: Uint32Array;
  readonly #entries = new Map<string, OleDirEntry>();
  readonly #streamNames: string[] = [];
  #rootEntry: OleDirEntry | undefined;
  #rootStreamCache: Buffer | undefined;

  constructor(buf: Buffer) {
    if (buf.length < 512) {
      throw new Error("Invalid OLE2 compound file: header truncated");
    }
    if (
      buf[0] !== 0xd0 ||
      buf[1] !== 0xcf ||
      buf[2] !== 0x11 ||
      buf[3] !== 0xe0 ||
      buf[4] !== 0xa1 ||
      buf[5] !== 0xb1 ||
      buf[6] !== 0x1a ||
      buf[7] !== 0xe1
    ) {
      throw new Error("Invalid OLE2 compound file signature");
    }
    const major = buf.readUInt16LE(26);
    const sectorShift = buf.readUInt16LE(30);
    const miniShift = buf.readUInt16LE(32);
    if (
      (major !== 3 && major !== 4) ||
      (sectorShift !== 9 && sectorShift !== 12) ||
      miniShift !== 6
    ) {
      throw new Error("Unsupported OLE2 compound file sector geometry");
    }
    this.#buf = buf;
    this.#majorVersion = major;
    this.#sectorSize = 1 << sectorShift;
    this.#miniSectorSize = 1 << miniShift;
    if (buf.length < 2 * this.#sectorSize) {
      throw new Error("Invalid OLE2 compound file: file too small for header and sectors");
    }
    const cutoff = buf.readUInt32LE(56);
    this.#miniCutoff = cutoff > 0 && cutoff <= 0x100000 ? cutoff : 4096;
    this.#fat = this.#buildFat();
    this.#miniFat = this.#buildMiniFat();
    this.#parseDirectory();
    if (this.#entries.has("encryptedpackage") || this.#entries.has("encryptioninfo")) {
      throw encryptedError();
    }
  }

  #maxSectorCount(): number {
    return Math.floor(this.#buf.length / this.#sectorSize) - 1;
  }

  #readSector(sid: number): Buffer {
    if (isOleSpecialSector(sid)) {
      throw new Error("Corrupt OLE2 compound file: special sector referenced as data");
    }
    const offset = (sid + 1) * this.#sectorSize;
    if (offset < 0 || offset + this.#sectorSize > this.#buf.length) {
      throw new Error("Corrupt OLE2 compound file: sector index out of bounds");
    }
    return this.#buf.subarray(offset, offset + this.#sectorSize);
  }

  #buildFat(): Uint32Array {
    const fatSectorIds: number[] = [];
    for (let i = 0; i < 109; i++) {
      const sid = this.#buf.readUInt32LE(76 + i * 4);
      if (!isOleSpecialSector(sid)) fatSectorIds.push(sid);
    }
    const numFatSectors = this.#buf.readUInt32LE(44);
    const numDifatSectors = this.#buf.readUInt32LE(72);
    const firstDifat = this.#buf.readUInt32LE(68);
    const maxSectorCount = Math.max(0, this.#maxSectorCount());
    const maxDifat = Math.min(numDifatSectors, maxSectorCount);
    const visitedDifat = new Set<number>();
    let difatSid = firstDifat;
    let difatCount = 0;
    while (
      !isOleSpecialSector(difatSid) &&
      difatCount < maxDifat &&
      difatCount < maxSectorCount
    ) {
      if (visitedDifat.has(difatSid)) {
        throw new Error("Corrupt OLE2 compound file: cyclic DIFAT sector chain");
      }
      visitedDifat.add(difatSid);
      const sec = this.#readSector(difatSid);
      const entries = this.#sectorSize / 4 - 1;
      for (let i = 0; i < entries; i++) {
        const sid = sec.readUInt32LE(i * 4);
        if (!isOleSpecialSector(sid)) fatSectorIds.push(sid);
      }
      difatSid = sec.readUInt32LE(this.#sectorSize - 4);
      difatCount++;
    }
    if (fatSectorIds.length === 0) {
      throw new Error("Corrupt OLE2 compound file: no FAT sectors");
    }
    const requestedFatCount =
      numFatSectors > 0 ? Math.min(numFatSectors, fatSectorIds.length) : fatSectorIds.length;
    const fatSectorCount = Math.min(requestedFatCount, maxSectorCount);
    if (fatSectorCount <= 0) {
      throw new Error("Corrupt OLE2 compound file: no readable FAT sectors");
    }
    const entriesPerSector = this.#sectorSize / 4;
    const fat = new Uint32Array(fatSectorCount * entriesPerSector);
    for (let i = 0; i < fatSectorCount; i++) {
      const sid = fatSectorIds[i]!;
      const sec = this.#readSector(sid);
      const base = i * entriesPerSector;
      for (let j = 0; j < entriesPerSector; j++) {
        fat[base + j] = sec.readUInt32LE(j * 4);
      }
    }
    return fat;
  }

  #buildMiniFat(): Uint32Array {
    const firstMini = this.#buf.readUInt32LE(60);
    const numMini = this.#buf.readUInt32LE(64);
    if (isOleSpecialSector(firstMini) || numMini === 0) {
      return new Uint32Array(0);
    }
    const chain = this.#followFatChain(firstMini, Math.min(numMini + 1, this.#maxSectorCount()));
    const entriesPerSector = this.#sectorSize / 4;
    const sectorCount = Math.min(chain.length, numMini > 0 ? numMini : chain.length);
    const miniFat = new Uint32Array(sectorCount * entriesPerSector);
    for (let i = 0; i < sectorCount; i++) {
      const sec = this.#readSector(chain[i]!);
      const base = i * entriesPerSector;
      for (let j = 0; j < entriesPerSector; j++) {
        miniFat[base + j] = sec.readUInt32LE(j * 4);
      }
    }
    return miniFat;
  }

  #followFatChain(startSid: number, maxSectors: number): number[] {
    const chain: number[] = [];
    const visited = new Set<number>();
    let sid = startSid;
    while (sid !== OLE_ENDOFCHAIN && sid !== OLE_FREESECT) {
      if (isOleSpecialSector(sid)) {
        throw new Error("Corrupt OLE2 compound file: unexpected special sector in FAT chain");
      }
      if (sid >= this.#fat.length) {
        throw new Error("Corrupt OLE2 compound file: FAT chain points outside FAT");
      }
      if (visited.has(sid)) {
        throw new Error("Corrupt OLE2 compound file: cyclic FAT sector chain detected");
      }
      visited.add(sid);
      chain.push(sid);
      if (chain.length > maxSectors) {
        throw new Error("Corrupt OLE2 compound file: FAT chain exceeds file sector count");
      }
      const next = this.#fat[sid];
      if (next === undefined) {
        throw new Error("Corrupt OLE2 compound file: missing FAT entry");
      }
      sid = next;
    }
    return chain;
  }

  #readFullChain(startSid: number): Buffer {
    if (startSid === OLE_ENDOFCHAIN || startSid === OLE_FREESECT) {
      return Buffer.alloc(0);
    }
    const chain = this.#followFatChain(startSid, Math.max(0, this.#maxSectorCount()));
    const parts: Buffer[] = [];
    for (const sid of chain) parts.push(this.#readSector(sid));
    return Buffer.concat(parts);
  }

  #readRegularChain(startSid: number, expectedLength: number): Buffer {
    if (expectedLength <= 0) return Buffer.alloc(0);
    const chain = this.#followFatChain(startSid, Math.max(0, this.#maxSectorCount()));
    const parts: Buffer[] = [];
    let total = 0;
    for (const sid of chain) {
      const sec = this.#readSector(sid);
      parts.push(sec);
      total += sec.length;
      if (total >= expectedLength) break;
    }
    if (total < expectedLength) {
      throw new Error("Corrupt OLE2 compound file: stream shorter than declared size");
    }
    return Buffer.concat(parts, total).subarray(0, expectedLength);
  }

  #parseDirectory(): void {
    const firstDir = this.#buf.readUInt32LE(48);
    if (isOleSpecialSector(firstDir)) {
      throw new Error("Corrupt OLE2 compound file: missing directory sector chain");
    }
    const dirBuf = this.#readFullChain(firstDir);
    if (dirBuf.length < 128) {
      throw new Error("Corrupt OLE2 compound file: empty directory stream");
    }
    const entryCount = Math.floor(dirBuf.length / 128);
    for (let idx = 0; idx < entryCount; idx++) {
      const off = idx * 128;
      const nameLen = dirBuf.readUInt16LE(off + 64);
      const objType = dirBuf[off + 66]!;
      if (objType === 0) continue;
      let name = "";
      if (nameLen >= 2 && nameLen <= 64) {
        const nameBytes = dirBuf.subarray(off, off + nameLen - 2);
        name = nameBytes.toString("utf16le").replaceAll("\0", "");
      }
      if (!name) continue;
      const startSector = dirBuf.readUInt32LE(off + 116);
      let streamSize: number;
      if (this.#majorVersion === 4) {
        const big = dirBuf.readBigUInt64LE(off + 120);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("Corrupt OLE2 compound file: stream size exceeds safe integer range");
        }
        streamSize = Number(big);
      } else {
        streamSize = dirBuf.readUInt32LE(off + 120);
      }
      if (streamSize > MAX_DOC_SOURCE_BYTES) {
        throw new Error("Corrupt OLE2 compound file: stream size exceeds document safety limit");
      }
      const entry: OleDirEntry = { name, objectType: objType, startSector, streamSize };
      if (objType === 5 && !this.#rootEntry) {
        this.#rootEntry = entry;
      }
      if (objType === 2 && name) {
        const lower = name.toLowerCase();
        this.#streamNames.push(name);
        if (!this.#entries.has(lower)) this.#entries.set(lower, entry);
      }
    }
  }

  #getRootStream(): Buffer {
    if (this.#rootStreamCache) return this.#rootStreamCache;
    const root = this.#rootEntry;
    if (!root || root.streamSize === 0) {
      this.#rootStreamCache = Buffer.alloc(0);
      return this.#rootStreamCache;
    }
    const stream = this.#readRegularChain(root.startSector, root.streamSize);
    this.#rootStreamCache = stream;
    return stream;
  }

  #readMiniStream(entry: OleDirEntry): Buffer {
    const rootStream = this.#getRootStream();
    let sid = entry.startSector;
    const visited = new Set<number>();
    const parts: Buffer[] = [];
    let total = 0;
    while (sid !== OLE_ENDOFCHAIN && sid !== OLE_FREESECT && total < entry.streamSize) {
      if (isOleSpecialSector(sid)) {
        throw new Error("Corrupt OLE2 compound file: special mini sector in chain");
      }
      if (visited.has(sid)) {
        throw new Error("Corrupt OLE2 compound file: cyclic mini FAT chain detected");
      }
      visited.add(sid);
      if (sid >= this.#miniFat.length) {
        throw new Error("Corrupt OLE2 compound file: mini sector index out of range");
      }
      const offset = sid * this.#miniSectorSize;
      if (offset >= rootStream.length) {
        throw new Error("Corrupt OLE2 compound file: mini sector outside root mini stream");
      }
      const end = Math.min(offset + this.#miniSectorSize, rootStream.length);
      const chunk = rootStream.subarray(offset, end);
      parts.push(chunk);
      total += chunk.length;
      const next = this.#miniFat[sid];
      if (next === undefined) {
        throw new Error("Corrupt OLE2 compound file: missing mini FAT entry");
      }
      sid = next;
    }
    if (total < entry.streamSize) {
      throw new Error("Corrupt OLE2 compound file: mini stream shorter than declared size");
    }
    return Buffer.concat(parts, total).subarray(0, entry.streamSize);
  }

  #readEntry(entry: OleDirEntry): Buffer {
    if (entry.streamSize === 0) return Buffer.alloc(0);
    if (entry.streamSize < this.#miniCutoff) {
      return this.#readMiniStream(entry);
    }
    return this.#readRegularChain(entry.startSector, entry.streamSize);
  }

  hasStream(name: string): boolean {
    return this.#entries.has(name.toLowerCase());
  }

  readStream(name: string): Buffer | undefined {
    const entry = this.#entries.get(name.toLowerCase());
    if (!entry) return undefined;
    return this.#readEntry(entry);
  }

  listStreamNames(): readonly string[] {
    return this.#streamNames;
  }
}

/* -------------------------------------------------------------------------- */
/* MS Word 97-2003 (.doc)                                                     */
/* -------------------------------------------------------------------------- */

function prepareWordRawText(raw: string): string {
  let out = "";
  const MAX_FIELD_STACK = 256;
  const fieldStack: Array<"instr" | "result"> = [];
  let instrDepth = 0;
  let overflowFieldDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);
    if (ch === "\x13") {
      if (fieldStack.length < MAX_FIELD_STACK) {
        fieldStack.push("instr");
        instrDepth += 1;
      } else {
        overflowFieldDepth += 1;
      }
      continue;
    }
    if (ch === "\x14") {
      if (overflowFieldDepth === 0 && fieldStack.length > 0 && fieldStack[fieldStack.length - 1] === "instr") {
        fieldStack[fieldStack.length - 1] = "result";
        instrDepth -= 1;
      }
      continue;
    }
    if (ch === "\x15") {
      if (overflowFieldDepth > 0) {
        overflowFieldDepth -= 1;
      } else if (fieldStack.length > 0) {
        const popped = fieldStack.pop();
        if (popped === "instr") instrDepth -= 1;
      }
      continue;
    }
    if (instrDepth > 0 || overflowFieldDepth > 0) continue;
    if (ch === "\x0b") {
      out += "\n";
      continue;
    }
    if (ch === "\x0c") {
      out += "\n\n";
      continue;
    }
    if (ch === "\x1e") {
      out += "-";
      continue;
    }
    if (code < 0x20 && ch !== "\r" && ch !== "\n" && ch !== "\t" && ch !== "\x07") {
      continue;
    }
    out += ch;
  }
  return out;
}

function cleanWordTextToMarkdown(raw: string): string {
  const s = prepareWordRawText(raw);
  const blocks: string[] = [];
  let normal = "";
  let tableRows: string[][] = [];
  let currentRow: string[] = [];
  let cell = "";
  let inTable = false;

  const flushNormal = (): void => {
    const cleaned = normal
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (cleaned) blocks.push(cleaned);
    normal = "";
  };

  const flushTable = (): void => {
    if (cell.length > 0 && currentRow.length === 0 && tableRows.length === 0) {
      normal += cell;
      cell = "";
      inTable = false;
      flushNormal();
      return;
    }
    if (cell.length > 0) {
      currentRow.push(cell);
      cell = "";
    }
    if (currentRow.length > 0) {
      tableRows.push(currentRow);
      currentRow = [];
    }
    const cleanedRows = tableRows
      .map((row) => row.map((c) => c.replace(/[ \t\r\n]+/g, " ").trim()))
      .filter((row) => row.some((c) => c.length > 0));
    if (cleanedRows.length > 0) {
      blocks.push(formatMarkdownTable(cleanedRows));
    }
    tableRows = [];
    currentRow = [];
    cell = "";
    inTable = false;
  };

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\x07") {
      inTable = true;
      if (cell.length > 0) {
        currentRow.push(cell);
        cell = "";
      } else if (currentRow.length > 0) {
        tableRows.push(currentRow);
        currentRow = [];
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (inTable) {
        if (cell.length > 0) {
          cell += " ";
        } else if (currentRow.length === 0 && tableRows.length > 0) {
          flushTable();
          if (ch === "\n") normal += "\n";
        }
      } else {
        normal += "\n";
        flushNormal();
      }
      continue;
    }
    if (inTable) cell += ch;
    else normal += ch;
  }

  if (inTable) flushTable();
  else flushNormal();
  return blocks.join("\n\n");
}

function parseDocFibAndClx(ole: Ole2CompoundFile): string {
  const wordDoc = ole.readStream("WordDocument");
  if (!wordDoc) {
    throw new Error("Invalid .doc document: WordDocument stream is missing");
  }
  if (wordDoc.length < 0x01aa) {
    throw new Error("Unsupported or truncated .doc FIB");
  }
  if (wordDoc.readUInt16LE(0) !== 0xa5ec) {
    throw new Error("Unsupported .doc file signature (expected Word 97-2003)");
  }
  const fibFlags = wordDoc.readUInt16LE(0x0a);
  if ((fibFlags & 0x0100) !== 0) {
    throw encryptedError();
  }
  const tableName = (fibFlags & 0x0200) !== 0 ? "1Table" : "0Table";
  const tableStream =
    ole.readStream(tableName) ??
    ole.readStream(tableName === "1Table" ? "0Table" : "1Table");
  if (!tableStream) {
    throw new Error(`Invalid .doc document: ${tableName} stream is missing`);
  }
  const fcClx = wordDoc.readUInt32LE(0x01a2);
  const lcbClx = wordDoc.readUInt32LE(0x01a6);
  if (lcbClx === 0 || fcClx + lcbClx > tableStream.length) {
    throw new Error("Invalid .doc CLX table bounds");
  }
  let pos = fcClx;
  const end = fcClx + lcbClx;
  interface DocPiece {
    readonly cpStart: number;
    readonly cpEnd: number;
    readonly fc: number;
    readonly compressed: boolean;
  }
  let pieces: DocPiece[] | undefined;

  while (pos < end) {
    const clxt = tableStream[pos]!;
    if (clxt === 0x01) {
      if (pos + 3 > end) throw new Error("Truncated .doc Prc record");
      const cb = tableStream.readUInt16LE(pos + 1);
      pos += 3 + cb;
      continue;
    }
    if (clxt !== 0x02) {
      throw new Error("Unknown .doc CLX record type");
    }
    if (pos + 5 > end) throw new Error("Truncated .doc Pcdt record");
    const lcb = tableStream.readUInt32LE(pos + 1);
    const pcdtStart = pos + 5;
    if (lcb < 16 || pcdtStart + lcb > end) {
      throw new Error("Truncated .doc piece table");
    }
    const pieceCount = Math.floor((lcb - 4) / 12);
    if (pieceCount <= 0 || 4 * (pieceCount + 1) + 8 * pieceCount > lcb) {
      throw new Error("Corrupt .doc piece table dimensions");
    }
    const cps: number[] = [];
    for (let i = 0; i <= pieceCount; i++) {
      cps.push(tableStream.readUInt32LE(pcdtStart + i * 4));
    }
    const pcdStart = pcdtStart + (pieceCount + 1) * 4;
    pieces = [];
    for (let i = 0; i < pieceCount; i++) {
      const pcdOff = pcdStart + i * 8;
      if (pcdOff + 8 > pcdtStart + lcb) {
        throw new Error("Truncated .doc PCD entry");
      }
      const fcRaw = tableStream.readUInt32LE(pcdOff + 2);
      const compressed = (fcRaw & 0x40000000) !== 0;
      const fc = compressed ? (fcRaw & 0x3fffffff) / 2 : fcRaw & 0x3fffffff;
      const cpStart = cps[i]!;
      const cpEnd = cps[i + 1]!;
      if (cpEnd < cpStart) {
        throw new Error("Invalid .doc piece CP range");
      }
      pieces.push({ cpStart, cpEnd, fc, compressed });
    }
    break;
  }

  if (!pieces || pieces.length === 0) {
    throw new Error("Invalid .doc document: piece table missing");
  }

  const parts: string[] = [];
  let cp1252: TextDecoder | undefined;
  for (const piece of pieces) {
    const charCount = piece.cpEnd - piece.cpStart;
    if (charCount <= 0) continue;
    if (piece.compressed) {
      const byteLen = charCount;
      if (piece.fc < 0 || piece.fc + byteLen > wordDoc.length) {
        throw new Error("Corrupt .doc piece offset out of bounds");
      }
      if (!cp1252) cp1252 = new TextDecoder("windows-1252");
      parts.push(cp1252.decode(wordDoc.subarray(piece.fc, piece.fc + byteLen)));
    } else {
      const byteLen = charCount * 2;
      if (piece.fc < 0 || piece.fc + byteLen > wordDoc.length) {
        throw new Error("Corrupt .doc piece offset out of bounds");
      }
      parts.push(wordDoc.subarray(piece.fc, piece.fc + byteLen).toString("utf16le"));
    }
  }
  return parts.join("");
}

async function readDocDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  let markdown = "";
  let lastError: unknown;
  try {
    const ole = new Ole2CompoundFile(buf);
    const raw = parseDocFibAndClx(ole);
    markdown = cleanWordTextToMarkdown(raw);
  } catch (err) {
    if (err instanceof Error && err.message === ENCRYPTED_MESSAGE) throw err;
    lastError = err;
  }
  if (!markdown.trim() && process.platform === "darwin") {
    try {
      const txt = await runTextutil(options.path, options.signal);
      markdown = normalizePlainText(txt);
    } catch (textErr) {
      options.signal?.throwIfAborted();
      if (!markdown.trim() && lastError) throw lastError;
      if (!markdown.trim()) throw textErr;
    }
  }
  if (!markdown.trim() && lastError) throw lastError;
  return {
    format: "doc",
    mimeType: formatToMimeType("doc"),
    markdown,
  };
}

/* -------------------------------------------------------------------------- */
/* MS Excel 97-2003 (.xls BIFF8)                                              */
/* -------------------------------------------------------------------------- */

interface BiffRecord {
  readonly id: number;
  readonly len: number;
  readonly data: Buffer;
  readonly offset: number;
}

class BiffCursor {
  readonly #buf: Buffer;
  #pos: number;

  constructor(buf: Buffer, start = 0) {
    this.#buf = buf;
    this.#pos = start;
  }

  peek(): { id: number; len: number; dataStart: number; offset: number } | undefined {
    const pos = this.#pos;
    if (pos < 0 || pos + 4 > this.#buf.length) return undefined;
    const id = this.#buf.readUInt16LE(pos);
    const len = this.#buf.readUInt16LE(pos + 2);
    if (pos + 4 + len > this.#buf.length) return undefined;
    return { id, len, dataStart: pos + 4, offset: pos };
  }

  next(): BiffRecord | undefined {
    const p = this.peek();
    if (!p) return undefined;
    const data = this.#buf.subarray(p.dataStart, p.dataStart + p.len);
    this.#pos = p.dataStart + p.len;
    return { id: p.id, len: p.len, data, offset: p.offset };
  }
}

function decodeXlUnicodeString(
  data: Buffer,
  offset: number,
  allowRichExt: boolean,
): { text: string; nextOffset: number } {
  if (offset < 0 || offset + 3 > data.length) {
    return { text: "", nextOffset: data.length };
  }
  const cch = data.readUInt16LE(offset);
  const flags = data[offset + 2]!;
  let pos = offset + 3;
  let cRun = 0;
  let cbExt = 0;
  if (allowRichExt) {
    if ((flags & 0x08) !== 0) {
      if (pos + 2 > data.length) return { text: "", nextOffset: data.length };
      cRun = data.readUInt16LE(pos);
      pos += 2;
    }
    if ((flags & 0x04) !== 0) {
      if (pos + 4 > data.length) return { text: "", nextOffset: data.length };
      cbExt = data.readUInt32LE(pos);
      pos += 4;
    }
  }
  const highByte = (flags & 0x01) !== 0;
  const charBytes = cch * (highByte ? 2 : 1);
  const available = Math.max(0, Math.min(charBytes, data.length - pos));
  const slice = data.subarray(pos, pos + available);
  let text: string;
  if (highByte) {
    text = slice.subarray(0, available - (available % 2)).toString("utf16le");
  } else {
    text = slice.toString("latin1");
  }
  pos += available;
  if (allowRichExt) {
    const skip = Math.min(data.length - pos, cRun * 4 + cbExt);
    pos += Math.max(0, skip);
  }
  return { text, nextOffset: pos };
}

class SstReader {
  readonly #chunks: Buffer[];
  #ci = 0;
  #pos = 8;

  constructor(chunks: Buffer[]) {
    this.#chunks = chunks;
  }

  #current(): Buffer {
    return this.#chunks[this.#ci]!;
  }

  #advance(): boolean {
    if (this.#ci + 1 >= this.#chunks.length) return false;
    this.#ci++;
    this.#pos = 0;
    return true;
  }

  readByte(): number {
    while (this.#ci < this.#chunks.length) {
      const cur = this.#chunks[this.#ci]!;
      if (this.#pos < cur.length) {
        const b = cur[this.#pos]!;
        this.#pos++;
        return b;
      }
      if (!this.#advance()) break;
    }
    return -1;
  }

  readU16(): number {
    const lo = this.readByte();
    const hi = this.readByte();
    if (lo < 0 || hi < 0) return -1;
    return lo | (hi << 8);
  }

  readU32(): number {
    const b0 = this.readByte();
    const b1 = this.readByte();
    const b2 = this.readByte();
    const b3 = this.readByte();
    if (b0 < 0 || b1 < 0 || b2 < 0 || b3 < 0) return -1;
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  skipBytes(count: number): void {
    let remaining = Math.max(0, count);
    while (remaining > 0 && this.#ci < this.#chunks.length) {
      const cur = this.#chunks[this.#ci]!;
      const avail = cur.length - this.#pos;
      if (avail <= 0) {
        if (!this.#advance()) break;
        continue;
      }
      const take = Math.min(avail, remaining);
      this.#pos += take;
      remaining -= take;
    }
  }

  readChars(count: number, highByte: boolean): string {
    let out = "";
    let remaining = count;
    let high = highByte;
    while (remaining > 0 && this.#ci < this.#chunks.length) {
      const cur = this.#chunks[this.#ci]!;
      if (this.#pos >= cur.length) {
        if (!this.#advance()) break;
        const flag = this.#current()[this.#pos];
        if (flag === undefined) break;
        this.#pos++;
        high = (flag & 0x01) !== 0;
        continue;
      }
      if (high) {
        if (this.#pos + 2 > cur.length) {
          const lo = cur[this.#pos]!;
          this.#pos++;
          if (!this.#advance()) {
            out += String.fromCharCode(lo);
            remaining--;
            break;
          }
          const nextChunk = this.#current();
          const flag = nextChunk[this.#pos];
          if (flag !== undefined) {
            this.#pos++;
            high = (flag & 0x01) !== 0;
          }
          if (!high) {
            out += String.fromCharCode(lo);
            remaining--;
            continue;
          }
          if (this.#pos >= nextChunk.length) {
            out += String.fromCharCode(lo);
            remaining--;
            continue;
          }
          const hi = nextChunk[this.#pos]!;
          this.#pos++;
          out += String.fromCharCode(lo | (hi << 8));
          remaining--;
          continue;
        }
        const code = cur.readUInt16LE(this.#pos);
        this.#pos += 2;
        out += String.fromCharCode(code);
        remaining--;
      } else {
        const b = cur[this.#pos]!;
        this.#pos++;
        out += String.fromCharCode(b);
        remaining--;
      }
    }
    return out;
  }
}

function parseSstChunks(chunks: Buffer[]): string[] {
  const strings: string[] = [];
  if (chunks.length === 0) return strings;
  const first = chunks[0]!;
  if (first.length < 8) return strings;
  const uniqueCount = first.readUInt32LE(4);
  if (uniqueCount === 0) return strings;
  if (uniqueCount > 5_000_000) {
    throw new Error("Excel shared string table contains too many entries");
  }
  const reader = new SstReader(chunks);
  for (let i = 0; i < uniqueCount; i++) {
    const cch = reader.readU16();
    if (cch < 0) break;
    const flags = reader.readByte();
    if (flags < 0) break;
    let cRun = 0;
    let cbExt = 0;
    if ((flags & 0x08) !== 0) {
      const v = reader.readU16();
      if (v < 0) break;
      cRun = v;
    }
    if ((flags & 0x04) !== 0) {
      const v = reader.readU32();
      if (v < 0) break;
      cbExt = v;
    }
    const text = reader.readChars(cch, (flags & 0x01) !== 0);
    strings.push(text);
    if (cRun > 0) reader.skipBytes(cRun * 4);
    if (cbExt > 0) reader.skipBytes(cbExt);
  }
  return strings;
}

function decodeRkValue(rk: number): number {
  const div100 = (rk & 0x01) !== 0;
  const isInt = (rk & 0x02) !== 0;
  let val: number;
  if (isInt) {
    val = rk >> 2;
  } else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(0, 0);
    buf.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    val = buf.readDoubleLE(0);
  }
  return div100 ? val / 100 : val;
}

const BUILTIN_DATE_FORMAT_IDS: ReadonlySet<number> = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50,
  51, 52, 53, 54, 55, 56, 57, 58,
]);

function isDateNumberFormat(numFmtId: number, formatCode: string | undefined): boolean {
  if (BUILTIN_DATE_FORMAT_IDS.has(numFmtId)) return true;
  if (!formatCode) return false;
  const cleaned = formatCode
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");
  if (!cleaned.trim()) return false;
  if (/[ydhs]/i.test(cleaned)) return true;
  return /m/i.test(cleaned) && !/[0#?%]/.test(cleaned);
}

function excelSerialToIso(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial)) return String(serial);
  let days = Math.floor(serial);
  let frac = serial - days;
  if (frac < 0) {
    frac += 1;
    days -= 1;
  }
  let baseMs: number;
  if (date1904) {
    baseMs = Date.UTC(1904, 0, 1) + days * 86400000;
  } else if (days >= 60) {
    baseMs = Date.UTC(1899, 11, 30) + days * 86400000;
  } else {
    baseMs = Date.UTC(1899, 11, 31) + days * 86400000;
  }
  const totalSeconds = Math.round(frac * 86400);
  const dt = new Date(baseMs + totalSeconds * 1000);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  if (totalSeconds === 0 || totalSeconds >= 86400) return `${y}-${mo}-${d}`;
  const hh = String(dt.getUTCHours()).padStart(2, "0");
  const mi = String(dt.getUTCMinutes()).padStart(2, "0");
  const ss = String(dt.getUTCSeconds()).padStart(2, "0");
  return `${y}-${mo}-${d}T${hh}:${mi}:${ss}`;
}

function formatExcelNumber(
  value: number,
  numFmtId: number,
  formatCode: string | undefined,
  date1904: boolean,
): string {
  if (!Number.isFinite(value)) return String(value);
  if (isDateNumberFormat(numFmtId, formatCode) && value >= 0 && value < 2958466) {
    return excelSerialToIso(value, date1904);
  }
  if (Number.isInteger(value)) return String(value);
  const rounded = Number(value.toPrecision(12));
  return String(rounded);
}

function columnIndexToLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const XLS_ERROR_STRINGS: Readonly<Record<number, string>> = {
  0x00: "#NULL!",
  0x07: "#DIV/0!",
  0x0f: "#VALUE!",
  0x17: "#REF!",
  0x1d: "#NAME?",
  0x24: "#NUM!",
  0x2a: "#N/A",
};

interface XlsSheetInfo {
  readonly index: number;
  readonly name: string;
  readonly hidden: boolean;
  readonly offset: number;
}

interface XlsWorkbookGlobals {
  readonly sheets: XlsSheetInfo[];
  readonly sst: string[];
  readonly xfNumFmts: number[];
  readonly customFormats: Map<number, string>;
  readonly date1904: boolean;
  readonly codepage: number;
}

function parseBoundSheet(data: Buffer): { offset: number; hidden: boolean; name: string } | undefined {
  if (data.length < 6) return undefined;
  const offset = data.readUInt32LE(0);
  const flags = data.readUInt16LE(4);
  const hidden = (flags & 0x0003) !== 0;
  let name = "";
  if (data.length >= 8) {
    const cch = data[6]!;
    const charFlags = data[7]!;
    if (charFlags === 0 || charFlags === 1) {
      const highByte = (charFlags & 0x01) !== 0;
      const byteLen = cch * (highByte ? 2 : 1);
      if (8 + byteLen <= data.length) {
        const slice = data.subarray(8, 8 + byteLen);
        name = highByte ? slice.toString("utf16le") : slice.toString("latin1");
      }
    }
  }
  if (!name && data.length > 7) {
    const cch = data[6]!;
    const slice = data.subarray(7, Math.min(data.length, 7 + cch));
    name = slice.toString("latin1");
  }
  return { offset, hidden, name: name || "Sheet" };
}

function parseXlsWorkbookGlobals(stream: Buffer): XlsWorkbookGlobals {
  const cursor = new BiffCursor(stream, 0);
  const sheets: XlsSheetInfo[] = [];
  let sst: string[] = [];
  const xfNumFmts: number[] = [];
  const customFormats = new Map<number, string>();
  let date1904 = false;
  let codepage = 1252;
  let sawBof = false;

  while (true) {
    const rec = cursor.next();
    if (!rec) break;
    if (rec.id === 0x002f) throw encryptedError();
    if (rec.id === 0x0809) {
      sawBof = true;
      continue;
    }
    if (rec.id === 0x000a) break;
    switch (rec.id) {
      case 0x0022: {
        if (rec.data.length >= 2) date1904 = rec.data.readUInt16LE(0) === 1;
        break;
      }
      case 0x0042: {
        if (rec.data.length >= 2) codepage = rec.data.readUInt16LE(0);
        break;
      }
      case 0x0085: {
        const parsed = parseBoundSheet(rec.data);
        if (parsed) {
          sheets.push({
            index: sheets.length + 1,
            name: parsed.name,
            hidden: parsed.hidden,
            offset: parsed.offset,
          });
        }
        break;
      }
      case 0x041e: {
        if (rec.data.length >= 5) {
          const ifmt = rec.data.readUInt16LE(0);
          const { text } = decodeXlUnicodeString(rec.data, 2, false);
          customFormats.set(ifmt, text);
        }
        break;
      }
      case 0x00e0: {
        if (rec.data.length >= 4) {
          xfNumFmts.push(rec.data.readUInt16LE(2));
        }
        break;
      }
      case 0x00fc: {
        const chunks: Buffer[] = [rec.data];
        while (true) {
          const peek = cursor.peek();
          if (!peek || peek.id !== 0x003c) break;
          const cont = cursor.next();
          if (!cont) break;
          chunks.push(cont.data);
        }
        sst = parseSstChunks(chunks);
        break;
      }
      default:
        break;
    }
  }
  if (!sawBof && sheets.length === 0) {
    throw new Error("Invalid .xls workbook: missing BIFF globals");
  }
  return { sheets, sst, xfNumFmts, customFormats, date1904, codepage };
}

interface XlsSheetCells {
  readonly rows: Map<number, Map<number, string>>;
}

function parseXlsSheet(
  stream: Buffer,
  sheet: XlsSheetInfo,
  globals: XlsWorkbookGlobals,
): XlsSheetCells {
  const rows = new Map<number, Map<number, string>>();
  if (sheet.offset < 0 || sheet.offset >= stream.length) {
    throw new Error(`Invalid .xls sheet offset for '${sheet.name}'`);
  }
  const put = (row: number, col: number, value: string): void => {
    if (row < 0 || col < 0) return;
    let rowMap = rows.get(row);
    if (!rowMap) {
      rowMap = new Map<number, string>();
      rows.set(row, rowMap);
    }
    rowMap.set(col, value);
  };
  const getNumFmtId = (xfIndex: number): number => globals.xfNumFmts[xfIndex] ?? 0;
  const formatNumeric = (value: number, xfIndex: number): string => {
    const numFmtId = getNumFmtId(xfIndex);
    return formatExcelNumber(value, numFmtId, globals.customFormats.get(numFmtId), globals.date1904);
  };

  const cursor = new BiffCursor(stream, sheet.offset);
  let pendingStringCell: { row: number; col: number } | undefined;
  while (true) {
    const rec = cursor.next();
    if (!rec) break;
    if (rec.id === 0x002f) throw encryptedError();
    if (rec.id === 0x000a) break;
    const data = rec.data;
    switch (rec.id) {
      case 0x00fd: {
        if (data.length >= 10) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const idx = data.readUInt32LE(6);
          put(row, col, globals.sst[idx] ?? "");
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x0204: {
        if (data.length >= 9) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const { text } = decodeXlUnicodeString(data, 6, false);
          put(row, col, text);
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x00d6: {
        if (data.length >= 9) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const { text } = decodeXlUnicodeString(data, 6, true);
          put(row, col, text);
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x0203: {
        if (data.length >= 14) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const xf = data.readUInt16LE(4);
          const num = data.readDoubleLE(6);
          put(row, col, formatNumeric(num, xf));
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x027e: {
        if (data.length >= 10) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const xf = data.readUInt16LE(4);
          const rk = data.readUInt32LE(6);
          put(row, col, formatNumeric(decodeRkValue(rk), xf));
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x00bd: {
        if (data.length >= 12) {
          const row = data.readUInt16LE(0);
          const firstCol = data.readUInt16LE(2);
          const lastCol = data.readUInt16LE(data.length - 2);
          const count = Math.min(
            lastCol - firstCol + 1,
            Math.floor((data.length - 6) / 6),
          );
          for (let i = 0; i < count; i++) {
            const off = 4 + i * 6;
            const xf = data.readUInt16LE(off);
            const rk = data.readUInt32LE(off + 2);
            put(row, firstCol + i, formatNumeric(decodeRkValue(rk), xf));
          }
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x0205: {
        if (data.length >= 8) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const value = data[6]!;
          const isError = data[7]!;
          if (isError !== 0) {
            put(row, col, XLS_ERROR_STRINGS[value] ?? `#ERROR_${value}`);
          } else {
            put(row, col, value !== 0 ? "TRUE" : "FALSE");
          }
          pendingStringCell = undefined;
        }
        break;
      }
      case 0x0006: {
        if (data.length >= 14) {
          const row = data.readUInt16LE(0);
          const col = data.readUInt16LE(2);
          const xf = data.readUInt16LE(4);
          if (data.readUInt16LE(12) === 0xffff) {
            const kind = data[6]!;
            if (kind === 0) {
              pendingStringCell = { row, col };
              put(row, col, "");
            } else if (kind === 1) {
              put(row, col, data[8]! !== 0 ? "TRUE" : "FALSE");
              pendingStringCell = undefined;
            } else if (kind === 2) {
              const code = data[8]!;
              put(row, col, XLS_ERROR_STRINGS[code] ?? `#ERROR_${code}`);
              pendingStringCell = undefined;
            } else {
              put(row, col, "");
              pendingStringCell = undefined;
            }
          } else {
            const num = data.readDoubleLE(6);
            put(row, col, formatNumeric(num, xf));
            pendingStringCell = undefined;
          }
        }
        break;
      }
      case 0x0207: {
        if (pendingStringCell) {
          const { text } = decodeXlUnicodeString(data, 0, false);
          put(pendingStringCell.row, pendingStringCell.col, text);
          pendingStringCell = undefined;
        }
        break;
      }
      default:
        break;
    }
  }
  return { rows };
}

function selectXlsSheets(
  all: readonly XlsSheetInfo[],
  requested: readonly string[] | undefined,
): XlsSheetInfo[] {
  if (!requested || requested.length === 0) return [...all];
  const selected: XlsSheetInfo[] = [];
  const seen = new Set<number>();
  const push = (sheet: XlsSheetInfo): void => {
    if (seen.has(sheet.index)) return;
    seen.add(sheet.index);
    selected.push(sheet);
  };
  for (const tokenRaw of requested) {
    const token = tokenRaw.trim();
    if (!token) continue;
    if (/^\d+$/.test(token)) {
      const idx = Number(token);
      const sheet = all[idx - 1];
      if (!sheet) {
        throw new Error(`Sheet number ${idx} is out of range (workbook has ${all.length} sheets)`);
      }
      push(sheet);
      continue;
    }
    const lower = token.toLowerCase();
    const exact = all.find((s) => s.name.toLowerCase() === lower);
    if (exact) {
      push(exact);
      continue;
    }
    const partial = all.find((s) => s.name.toLowerCase().includes(lower));
    if (partial) {
      push(partial);
      continue;
    }
    throw new Error(`Sheet '${token}' not found in workbook`);
  }
  return selected;
}

async function readXlsDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  const ole = new Ole2CompoundFile(buf);
  const stream = ole.readStream("Workbook") ?? ole.readStream("Book");
  if (!stream) {
    throw new Error("Invalid .xls workbook: Workbook stream is missing");
  }
  const globals = parseXlsWorkbookGlobals(stream);
  const selected = selectXlsSheets(globals.sheets, options.sheets);
  const rowOffset = Math.max(1, Math.floor(options.rowOffset));
  const maxRows = Math.max(1, Math.min(2000, Math.floor(options.maxRows)));
  const summaries: DocumentSheetSummary[] = [];
  const markdownParts: string[] = [];
  let hasMore = false;

  for (const sheet of selected) {
    let cells: XlsSheetCells;
    try {
      cells = parseXlsSheet(stream, sheet, globals);
    } catch (err) {
      if (err instanceof Error && err.message === ENCRYPTED_MESSAGE) throw err;
      throw err;
    }
    let totalRows = 0;
    let totalCols = 0;
    for (const [r, rowMap] of cells.rows) {
      for (const [c, val] of rowMap) {
        if (val.length > 0) {
          if (r + 1 > totalRows) totalRows = r + 1;
          if (c + 1 > totalCols) totalCols = c + 1;
        }
      }
    }
    const endRow = totalRows === 0 ? 0 : Math.min(totalRows, rowOffset + maxRows - 1);
    let returnedRowsText: string;
    const tableRows: string[][] = [];
    if (totalRows === 0 || rowOffset > totalRows) {
      returnedRowsText = `0 of ${totalRows}`;
    } else {
      returnedRowsText = `${rowOffset}-${endRow} of ${totalRows}`;
      if (endRow < totalRows) hasMore = true;
      const colsToRender = Math.min(Math.max(totalCols, 1), 64);
      for (let r = rowOffset - 1; r <= endRow - 1; r++) {
        const rowMap = cells.rows.get(r);
        const rowVals: string[] = [];
        for (let c = 0; c < colsToRender; c++) {
          rowVals.push(rowMap?.get(c) ?? "");
        }
        tableRows.push(rowVals);
      }
    }
    summaries.push({
      index: sheet.index,
      name: sheet.name,
      ...(sheet.hidden ? { hidden: true } : {}),
      totalRows,
      totalCols,
      returnedRows: returnedRowsText,
    });
    if (options.mode === "toc") continue;
    if (tableRows.length > 0 && tableRows.some((r) => r.some((c) => c.length > 0))) {
      const lastColLetter = columnIndexToLetters(Math.max(0, totalCols - 1));
      markdownParts.push(
        `## Sheet: ${sheet.name}\n\nRows ${rowOffset}-${endRow} of ${totalRows}, columns A..${lastColLetter} (${totalCols} cols)\n\n${formatMarkdownTable(tableRows)}`,
      );
    } else {
      markdownParts.push(
        `## Sheet: ${sheet.name}\n\n_(no data rows in selected range)_`,
      );
    }
  }

  let markdown: string;
  if (options.mode === "toc") {
    const lines = ["## Workbook Sheets", ""];
    if (summaries.length === 0) {
      lines.push("_(no sheets selected)_");
    } else {
      for (const s of summaries) {
        lines.push(
          `- Sheet ${s.index}: ${s.name}${s.hidden ? " (hidden)" : ""} — ${s.totalRows ?? 0} rows x ${s.totalCols ?? 0} cols`,
        );
      }
    }
    markdown = lines.join("\n");
  } else {
    markdown = markdownParts.join("\n\n");
  }

  return {
    format: "xls",
    mimeType: formatToMimeType("xls"),
    markdown,
    sheets: summaries,
    ...(hasMore ? { nextRowOffset: rowOffset + maxRows } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* MS PowerPoint 97-2003 (.ppt)                                               */
/* -------------------------------------------------------------------------- */

function stripTrailingNuls(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--;
  return end === text.length ? text : text.slice(0, end);
}

function decodePptTextAtom(recType: number, data: Buffer): string {
  if (recType === 0x0fa0) {
    const evenLen = data.length - (data.length % 2);
    return stripTrailingNuls(data.subarray(0, evenLen).toString("utf16le"));
  }
  try {
    return stripTrailingNuls(new TextDecoder("windows-1252").decode(data));
  } catch {
    return stripTrailingNuls(data.toString("latin1"));
  }
}

function extractPptSlideTexts(buf: Buffer): string[][] {
  const slideGroups: string[][] = [];
  const slideListGroups: string[][] = [];
  const orphanGroups: string[][] = [];
  let slideContainerDepth = 0;
  let slideListDepth = 0;
  let currentSlideGroup: string[] | undefined;
  let currentSlideListGroup: string[] | undefined;
  let orphanCurrent: string[] | undefined;
  const slideStack: (string[] | undefined)[] = [];
  const listStack: (string[] | undefined)[] = [];

  const pushText = (text: string): void => {
    if (!text) return;
    if (slideContainerDepth > 0 && currentSlideGroup) {
      currentSlideGroup.push(text);
    } else if (slideListDepth > 0 && currentSlideListGroup) {
      currentSlideListGroup.push(text);
    } else {
      if (!orphanCurrent) {
        orphanCurrent = [];
        orphanGroups.push(orphanCurrent);
      }
      orphanCurrent.push(text);
    }
  };

  const walk = (start: number, end: number, depth: number): void => {
    let pos = start;
    while (pos + 8 <= end) {
      const verInst = buf.readUInt16LE(pos);
      const recType = buf.readUInt16LE(pos + 2);
      const recLen = buf.readUInt32LE(pos + 4);
      const ver = verInst & 0x0f;
      const instance = verInst >>> 4;
      const dataStart = pos + 8;
      const dataEnd = dataStart + recLen;
      if (dataEnd < dataStart || dataEnd > end) break;
      const isContainer = ver === 0x0f;
      let enteredSlide = false;
      let enteredList = false;
      if (isContainer && recType === 0x03ee) {
        const group: string[] = [];
        slideGroups.push(group);
        slideStack.push(currentSlideGroup);
        currentSlideGroup = group;
        slideContainerDepth++;
        enteredSlide = true;
      }
      if (isContainer && recType === 0x0ff0 && instance === 0) {
        listStack.push(currentSlideListGroup);
        currentSlideListGroup = undefined;
        slideListDepth++;
        enteredList = true;
      }
      if (recType === 0x03f3 && slideListDepth > 0) {
        const group: string[] = [];
        slideListGroups.push(group);
        currentSlideListGroup = group;
      }
      if (recType === 0x0fa0 || recType === 0x0fa8) {
        pushText(decodePptTextAtom(recType, buf.subarray(dataStart, dataEnd)));
      }
      if (isContainer && depth < 64) {
        walk(dataStart, dataEnd, depth + 1);
      }
      if (enteredList) {
        slideListDepth--;
        currentSlideListGroup = listStack.pop();
      }
      if (enteredSlide) {
        slideContainerDepth--;
        currentSlideGroup = slideStack.pop();
      }
      pos = dataEnd;
    }
  };

  if (buf.length >= 8) walk(0, buf.length, 0);

  const cleanGroups = (groups: string[][]): string[][] =>
    groups.map((group) => group.filter((text) => text.trim().length > 0));
  if (slideListGroups.length > 0) {
    const cleaned = cleanGroups(slideListGroups);
    if (cleaned.some((g) => g.length > 0)) return cleaned;
  }
  if (slideGroups.length > 0) {
    const cleaned = cleanGroups(slideGroups);
    if (cleaned.some((g) => g.length > 0)) return cleaned;
  }
  const orphan = cleanGroups(orphanGroups);
  if (orphan.some((g) => g.length > 0)) return orphan;
  return [];
}

function stripSlideControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0b) {
      out += "\n";
    } else if ((code >= 0 && code <= 0x08) || (code >= 0x0c && code <= 0x1f)) {
      continue;
    } else {
      out += text[i]!;
    }
  }
  return out;
}

function formatPptSlideText(atoms: readonly string[]): string {
  const combined = atoms.join("\n\n");
  return stripSlideControlChars(combined.replace(/\r\n?/g, "\n"))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function readPptDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  const ole = new Ole2CompoundFile(buf);
  if (ole.listStreamNames().some((n) => n.toLowerCase() === "encryptedsummary")) {
    throw encryptedError();
  }
  const stream = ole.readStream("PowerPoint Document");
  if (!stream) {
    throw new Error("Invalid .ppt presentation: PowerPoint Document stream is missing");
  }
  const marker = Buffer.from("CryptSession10Container", "latin1");
  if (stream.indexOf(marker) !== -1 || buf.indexOf(marker) !== -1) {
    throw encryptedError();
  }
  const cleaned = extractPptSlideTexts(stream).map(formatPptSlideText);
  const totalPages = cleaned.length;
  const selected = parsePageSelector(options.pagesRaw, totalPages);
  const pages = selected
    ? selected.filter((p) => p >= 1 && p <= totalPages)
    : Array.from({ length: totalPages }, (_, i) => i + 1);
  const outline: DocumentOutlineItem[] = cleaned.map((text, idx) => {
    const firstLine = text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
    const title =
      firstLine.length > 120
        ? `${firstLine.slice(0, 117)}...`
        : firstLine || `Slide ${idx + 1}`;
    return { title, page: idx + 1, level: 1 };
  });

  if (options.mode === "toc") {
    const lines = ["## Presentation Outline", `Total slides: ${totalPages}`, ""];
    for (const item of outline) {
      lines.push(`- Slide ${item.page ?? 0}: ${item.title}`);
    }
    return {
      format: "ppt",
      mimeType: formatToMimeType("ppt"),
      markdown: lines.join("\n"),
      totalPages,
      ...(outline.length > 0 ? { outline } : {}),
    };
  }

  const parts = pages.map((p) => {
    const text = cleaned[p - 1] ?? "";
    return `<!-- Slide ${p} / ${totalPages} -->\n\n## Slide ${p}\n\n${text || "_(no extractable text)_"}`;
  });
  const markdown = parts.length > 0 ? parts.join("\n\n---\n\n") : "_(no slides found)_";
  return {
    format: "ppt",
    mimeType: formatToMimeType("ppt"),
    markdown,
    totalPages,
    returnedPages: pages,
    ...(outline.length > 0 ? { outline } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* RTF (.rtf)                                                                 */
/* -------------------------------------------------------------------------- */

function mapRtfCodepage(cp: number | undefined): string | undefined {
  if (cp === undefined) return undefined;
  switch (cp) {
    case 936:
      return "gb18030";
    case 950:
      return "big5";
    case 932:
      return "shift_jis";
    case 949:
      return "euc-kr";
    case 1251:
      return "windows-1251";
    case 1250:
      return "windows-1250";
    case 1252:
      return "windows-1252";
    case 1253:
      return "windows-1253";
    case 1254:
      return "windows-1254";
    case 1255:
      return "windows-1255";
    case 1256:
      return "windows-1256";
    case 1257:
      return "windows-1257";
    case 1258:
      return "windows-1258";
    case 874:
      return "windows-874";
    case 65001:
      return "utf-8";
    default:
      return undefined;
  }
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function renderRtfBlocks(raw: string): string {
  const blocks: string[] = [];
  let normal = "";
  let tableRows: string[][] = [];
  let currentRow: string[] = [];
  let cell = "";
  let inTable = false;

  const flushNormal = (): void => {
    const cleaned = normal
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
    if (cleaned) blocks.push(cleaned);
    normal = "";
  };
  const flushTable = (): void => {
    if (cell.length > 0) {
      currentRow.push(cell);
      cell = "";
    }
    if (currentRow.length > 0) {
      tableRows.push(currentRow);
      currentRow = [];
    }
    const cleanedRows = tableRows
      .map((row) => row.map((c) => c.replace(/[ \t\r\n]+/g, " ").trim()))
      .filter((row) => row.some((c) => c.length > 0));
    if (cleanedRows.length > 0) blocks.push(formatMarkdownTable(cleanedRows));
    tableRows = [];
    currentRow = [];
    cell = "";
    inTable = false;
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\x07") {
      if (!inTable) {
        const lastNl = normal.lastIndexOf("\n");
        const prefix = lastNl === -1 ? "" : normal.slice(0, lastNl + 1);
        const firstCell = lastNl === -1 ? normal : normal.slice(lastNl + 1);
        if (prefix.trim()) {
          normal = prefix;
          flushNormal();
        } else {
          normal = "";
        }
        cell = firstCell;
        inTable = true;
      }
      currentRow.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\x08") {
      inTable = true;
      if (cell.length > 0) {
        currentRow.push(cell);
        cell = "";
      }
      if (currentRow.length > 0) {
        tableRows.push(currentRow);
        currentRow = [];
      }
      continue;
    }
    if (ch === "\n") {
      if (inTable) {
        if (cell.length > 0) {
          if (currentRow.length === 0 && tableRows.length > 0) {
            const trailing = cell;
            cell = "";
            flushTable();
            normal += `${trailing}\n`;
            flushNormal();
          } else {
            cell += "\n";
          }
        } else if (currentRow.length === 0 && tableRows.length > 0) {
          flushTable();
          normal += "\n";
        }
      } else {
        normal += "\n";
        flushNormal();
      }
      continue;
    }
    if (ch === "\r") continue;
    if (inTable) cell += ch;
    else normal += ch;
  }
  if (inTable) {
    if (tableRows.length === 0 && currentRow.length === 0 && cell.trim().length > 0) {
      normal += cell;
      cell = "";
      inTable = false;
      flushNormal();
    } else {
      flushTable();
    }
  } else {
    flushNormal();
  }
  return blocks.join("\n\n");
}

function parseRtfToRawOutput(rawInput: string): string {
  let raw = rawInput;
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  interface RtfState {
    uc: number;
    charset: string;
    ignorable: boolean;
  }
  const stack: RtfState[] = [{ uc: 1, charset: "windows-1252", ignorable: false }];
  const currentState = (): RtfState => stack[stack.length - 1]!;
  const decoders = new Map<string, TextDecoder>();
  const getDecoder = (label: string): TextDecoder => {
    let d = decoders.get(label);
    if (!d) {
      try {
        d = new TextDecoder(label);
      } catch {
        d = new TextDecoder("windows-1252");
      }
      decoders.set(label, d);
    }
    return d;
  };

  const ignorableDestinations: ReadonlySet<string> = new Set([
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "pict",
    "object",
    "objdata",
    "themedata",
    "datastore",
    "xmlopen",
    "fldinst",
    "filetbl",
    "revtbl",
    "rsidtbl",
    "generator",
    "listtable",
    "listoverridetable",
    "listtext",
    "mmathPr",
  ]);

  let out = "";
  let pendingBytes: number[] = [];
  let skipFallback = 0;
  let pendingHigh: number | undefined;

  const flushPendingHigh = (): void => {
    if (pendingHigh !== undefined) {
      out += String.fromCharCode(pendingHigh);
      pendingHigh = undefined;
    }
  };
  const flushBytes = (): void => {
    if (pendingBytes.length === 0) return;
    const bytes = Uint8Array.from(pendingBytes);
    pendingBytes = [];
    out += getDecoder(currentState().charset).decode(bytes);
  };
  const flushAll = (): void => {
    flushBytes();
    flushPendingHigh();
  };
  const emitCodeUnit = (unit: number): void => {
    flushBytes();
    if (pendingHigh !== undefined) {
      if (unit >= 0xdc00 && unit <= 0xdfff) {
        const cp = 0x10000 + ((pendingHigh - 0xd800) << 10) + (unit - 0xdc00);
        out += String.fromCodePoint(cp);
        pendingHigh = undefined;
        return;
      }
      flushPendingHigh();
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      pendingHigh = unit;
      return;
    }
    out += String.fromCharCode(unit);
  };

  let i = 0;
  const len = raw.length;
  const handleControlWord = (word: string, param: number | undefined): void => {
    if (word === "bin") {
      if (param !== undefined && param > 0) {
        i = Math.min(len, i + param);
      }
      return;
    }
    const st = currentState();
    if (st.ignorable) return;
    if (ignorableDestinations.has(word)) {
      flushAll();
      st.ignorable = true;
      return;
    }
    if (word === "uc") {
      if (param !== undefined) st.uc = Math.max(0, Math.min(16, param));
      return;
    }
    if (word === "ansicpg") {
      flushAll();
      const cs = mapRtfCodepage(param);
      if (cs) st.charset = cs;
      return;
    }
    if (word === "u") {
      if (param === undefined) return;
      flushBytes();
      let code = param < 0 ? param + 65536 : param;
      code = ((code % 65536) + 65536) % 65536;
      emitCodeUnit(code);
      skipFallback = st.uc;
      return;
    }
    const append = (text: string): void => {
      flushAll();
      out += text;
    };
    switch (word) {
      case "par":
      case "line":
        append("\n");
        break;
      case "sect":
      case "page":
        append("\n\n");
        break;
      case "tab":
        append("\t");
        break;
      case "bullet":
        append("•");
        break;
      case "endash":
        append("–");
        break;
      case "emdash":
        append("—");
        break;
      case "lquote":
        append("‘");
        break;
      case "rquote":
        append("’");
        break;
      case "ldblquote":
        append("“");
        break;
      case "rdblquote":
        append("”");
        break;
      case "cell":
      case "nestcell":
        append("\x07");
        break;
      case "row":
      case "nestrow":
        append("\x08");
        break;
      case "enspace":
      case "emspace":
      case "qmspace":
        append(" ");
        break;
      default:
        break;
    }
  };

  while (i < len) {
    const ch = raw[i]!;
    if (ch === "{") {
      flushAll();
      const parent = currentState();
      stack.push({ uc: parent.uc, charset: parent.charset, ignorable: parent.ignorable });
      i++;
      continue;
    }
    if (ch === "}") {
      flushAll();
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      if (i >= len) break;
      const next = raw[i]!;
      if (next === "'") {
        if (i + 2 < len) {
          const h1 = hexVal(raw.charCodeAt(i + 1));
          const h2 = hexVal(raw.charCodeAt(i + 2));
          if (h1 >= 0 && h2 >= 0) {
            i += 3;
            if (!currentState().ignorable) {
              if (skipFallback > 0) {
                skipFallback--;
              } else {
                if (pendingHigh !== undefined) flushPendingHigh();
                pendingBytes.push((h1 << 4) | h2);
              }
            }
            continue;
          }
        }
        i++;
        continue;
      }
      if (next === "*") {
        currentState().ignorable = true;
        i++;
        continue;
      }
      if (next === "\\" || next === "{" || next === "}") {
        if (!currentState().ignorable) {
          if (skipFallback > 0) {
            skipFallback--;
          } else {
            if (pendingHigh !== undefined) flushPendingHigh();
            pendingBytes.push(next.charCodeAt(0));
          }
        }
        i++;
        continue;
      }
      if (next === "~") {
        if (!currentState().ignorable) {
          if (skipFallback > 0) {
            skipFallback--;
          } else {
            flushAll();
            out += "\u00a0";
          }
        }
        i++;
        continue;
      }
      if (next === "-") {
        if (!currentState().ignorable && skipFallback > 0) {
          skipFallback--;
        }
        i++;
        continue;
      }
      if (next === "_") {
        if (!currentState().ignorable) {
          if (skipFallback > 0) {
            skipFallback--;
          } else {
            flushAll();
            out += "-";
          }
        }
        i++;
        continue;
      }
      if (!/[a-zA-Z]/.test(next)) {
        i++;
        continue;
      }
      let j = i;
      while (j < len && /[a-zA-Z]/.test(raw[j]!)) j++;
      const word = raw.slice(i, j);
      let k = j;
      if (k < len) {
        const c = raw[k]!;
        if (c === "-" || (c >= "0" && c <= "9")) {
          k++;
          while (k < len && raw[k]! >= "0" && raw[k]! <= "9") k++;
        }
      }
      let param: number | undefined;
      if (k > j) {
        const parsed = Number.parseInt(raw.slice(j, k), 10);
        if (Number.isFinite(parsed)) param = parsed;
      }
      if (k < len && raw[k] === " ") k++;
      i = k;
      handleControlWord(word, param);
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (!currentState().ignorable) {
      if (skipFallback > 0) {
        skipFallback--;
      } else {
        if (pendingHigh !== undefined) flushPendingHigh();
        pendingBytes.push(ch.charCodeAt(0) & 0xff);
      }
    }
    i++;
  }
  flushBytes();
  flushPendingHigh();
  return out;
}

async function readRtfDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  let raw: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    raw = decodeUtf16Buffer(buf, "utf-16le");
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    raw = decodeUtf16Buffer(buf, "utf-16be");
  } else {
    let start = 0;
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      start = 3;
    }
    raw = buf.subarray(start).toString("latin1");
  }
  const markdown = renderRtfBlocks(parseRtfToRawOutput(raw));
  return {
    format: "rtf",
    mimeType: formatToMimeType("rtf"),
    markdown,
  };
}

/* -------------------------------------------------------------------------- */
/* Apple iWork (.pages / .numbers / .key)                                     */
/* -------------------------------------------------------------------------- */

function pickEntryName(
  names: readonly string[],
  preferredLower: readonly string[],
  suffixesLower: readonly string[],
): string | undefined {
  for (const preferred of preferredLower) {
    const found = names.find((name) => name.toLowerCase() === preferred);
    if (found) return found;
  }
  for (const suffix of suffixesLower) {
    const found = names.find((name) => name.toLowerCase().endsWith(suffix));
    if (found) return found;
  }
  return undefined;
}

function imageMimeFromName(name: string): string {
  const ext = extname(name).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

const IWORK_PREVIEW_PREFERRED = ["quicklook/preview.pdf"];
const IWORK_PREVIEW_SUFFIXES = ["preview.pdf"];
const IWORK_THUMB_PREFERRED = [
  "quicklook/thumbnail.jpg",
  "quicklook/thumbnail.jpeg",
  "quicklook/preview.jpg",
  "quicklook/preview.jpeg",
  "thumbnail.jpg",
  "preview.jpg",
];
const IWORK_THUMB_SUFFIXES = [
  "/thumbnail.jpg",
  "/thumbnail.jpeg",
  "/preview.jpg",
  "/preview.jpeg",
  "/thumbnail.png",
  "/preview.png",
  "thumbnail.jpg",
  "preview.jpg",
];

async function listDirectoryFiles(root: string, maxEntries = 500, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const rootReal = await realpath(root);
  const rejectIfExternalSymlink = async (fullPath: string, relPath: string): Promise<void> => {
    let targetReal: string;
    try {
      targetReal = await realpath(fullPath);
    } catch {
      return;
    }
    if (!targetReal.startsWith(rootReal + sep)) {
      throw new Error(
        `Refusing to read iWork bundle symlink outside bundle root: ${relPath}`,
      );
    }
  };
  const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    if (depth > 4 || out.length >= maxEntries) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      signal?.throwIfAborted();
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (out.length >= maxEntries) break;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const fullPath = join(dir, entry.name);
      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        signal?.throwIfAborted();
        continue;
      }
      if (entry.isSymbolicLink() || info.isSymbolicLink()) {
        await rejectIfExternalSymlink(fullPath, relPath);
        continue;
      }
      if (info.isDirectory()) {
        await visit(fullPath, relPath, depth + 1);
      } else if (info.isFile()) {
        out.push(relPath);
      }
    }
  };
  await visit(root, "", 0);
  return out;
}

function buildIworkFallbackOutput(
  format: "pages" | "numbers" | "key",
  options: NormalizedReadDocumentOptions,
  iwaFiles: readonly string[],
  thumb: { readonly name: string; readonly data: Buffer } | undefined,
  previewFound: boolean,
): ParsedDocumentOutput {
  const warnings: string[] = [];
  if (previewFound) {
    warnings.push(
      "QuickLook/Preview.pdf was found, but no PDF reader delegate was provided to parse it; showing preview thumbnail / archive index instead.",
    );
  } else if (thumb) {
    warnings.push(
      "This iWork file was saved without a full QuickLook Preview.pdf; showing the QuickLook preview thumbnail and .iwa archive structure instead.",
    );
  } else {
    warnings.push(
      "This iWork file does not contain a QuickLook Preview.pdf or preview thumbnail; only the .iwa archive structure can be listed.",
    );
  }
  const lines: string[] = [`# ${format.toUpperCase()} iWork Document`, ""];
  lines.push(`File: ${basename(options.path)}`);
  if (previewFound) {
    lines.push(
      "",
      "A `QuickLook/Preview.pdf` entry is present, but no PDF reading delegate was provided.",
    );
  } else if (!thumb) {
    lines.push("", "No `QuickLook/Preview.pdf` or preview thumbnail is embedded in this package.");
  }
  if (thumb) {
    lines.push("", `Preview thumbnail: \`${thumb.name}\` (${thumb.data.length} bytes)`);
  }
  lines.push("", `## iWork Archive Structure (${iwaFiles.length} .iwa file(s))`, "");
  if (iwaFiles.length === 0) {
    lines.push("_(no .iwa archive files found)_");
  } else {
    for (const file of iwaFiles.slice(0, 100)) lines.push(`- \`${file}\``);
    if (iwaFiles.length > 100) lines.push(`- ... (${iwaFiles.length - 100} more)`);
  }
  lines.push(
    "",
    "iWork stores document content in compressed `.iwa` (iWork Archive) protobuf snapshots; full fidelity reading requires a `QuickLook/Preview.pdf` embedded by macOS.",
    "",
    "Tip: open and re-export this document from Pages/Numbers/Keynote on macOS to generate a QuickLook preview, or export it to PDF/DOCX/XLSX/PPTX.",
  );
  const visualImages: ExtractedVisualImage[] = [];
  if (thumb) {
    visualImages.push({
      label: `${format} QuickLook preview thumbnail`,
      sourceEntry: thumb.name,
      mimeType: imageMimeFromName(thumb.name),
      data: thumb.data,
    });
  }
  return {
    format,
    mimeType: formatToMimeType(format),
    markdown: lines.join("\n"),
    ...(visualImages.length > 0
      ? { visualImages, visualMode: "quicklook_thumbnail" as const }
      : { visualMode: "unavailable" as const }),
    warnings,
  };
}

async function readIworkDirectory(
  format: "pages" | "numbers" | "key",
  options: NormalizedReadDocumentOptions,
  delegatePdf: PdfBufferDelegate | undefined,
): Promise<ParsedDocumentOutput> {
  options.signal?.throwIfAborted();
  const files = await listDirectoryFiles(options.path, 500, options.signal);
  options.signal?.throwIfAborted();
  const rootReal = await realpath(options.path);
  const resolveContainedBundleEntry = async (relPath: string): Promise<string> => {
    const candidatePath = join(options.path, relPath);
    const targetReal = await realpath(candidatePath);
    if (!targetReal.startsWith(rootReal + sep)) {
      throw new Error(
        `Refusing to read iWork bundle entry outside bundle root: ${relPath}`,
      );
    }
    return targetReal;
  };
  const iwaFiles = files.filter((f) => f.toLowerCase().endsWith(".iwa"));
  const previewRel = pickEntryName(files, IWORK_PREVIEW_PREFERRED, IWORK_PREVIEW_SUFFIXES);
  if (previewRel && delegatePdf) {
    const pdfPath = await resolveContainedBundleEntry(previewRel);
    const delegated = await delegatePdf({ ...options, path: pdfPath });
    return {
      ...delegated,
      format,
      mimeType: formatToMimeType(format),
      visualMode: "embedded_preview_pdf",
    };
  }
  const thumbRel = pickEntryName(files, IWORK_THUMB_PREFERRED, IWORK_THUMB_SUFFIXES);
  let thumb: { name: string; data: Buffer } | undefined;
  if (thumbRel) {
    const thumbPath = await resolveContainedBundleEntry(thumbRel);
    const data = await readSourceFile(thumbPath, options.signal);
    thumb = { name: thumbRel, data };
  }
  return buildIworkFallbackOutput(format, options, iwaFiles, thumb, previewRel !== undefined);
}

async function readIworkZip(
  format: "pages" | "numbers" | "key",
  options: NormalizedReadDocumentOptions,
  delegatePdf: PdfBufferDelegate | undefined,
): Promise<ParsedDocumentOutput> {
  const reader = await ZipArchiveReader.fromFile(options.path, options.signal);
  try {
    const files = reader
      .listEntries()
      .filter((entry) => !entry.isDirectory)
      .map((entry) => entry.name);
    const iwaFiles = files.filter((name) => name.toLowerCase().endsWith(".iwa"));
    const previewName = pickEntryName(files, IWORK_PREVIEW_PREFERRED, IWORK_PREVIEW_SUFFIXES);
    if (previewName && delegatePdf) {
      const pdfBuf = await reader.readEntryBuffer(previewName);
      const delegated = await delegatePdf(options, pdfBuf);
      return {
        ...delegated,
        format,
        mimeType: formatToMimeType(format),
        visualMode: "embedded_preview_pdf",
      };
    }
    const thumbName = pickEntryName(files, IWORK_THUMB_PREFERRED, IWORK_THUMB_SUFFIXES);
    let thumb: { name: string; data: Buffer } | undefined;
    if (thumbName) {
      const data = await reader.readEntryBuffer(thumbName);
      thumb = { name: thumbName, data };
    }
    return buildIworkFallbackOutput(format, options, iwaFiles, thumb, previewName !== undefined);
  } finally {
    await reader.close();
  }
}

async function readIworkDocument(
  format: "pages" | "numbers" | "key",
  options: NormalizedReadDocumentOptions,
  delegatePdf: PdfBufferDelegate | undefined,
): Promise<ParsedDocumentOutput> {
  const st = await stat(options.path);
  if (st.isDirectory()) {
    return readIworkDirectory(format, options, delegatePdf);
  }
  return readIworkZip(format, options, delegatePdf);
}

/* -------------------------------------------------------------------------- */
/* Jupyter Notebook (.ipynb)                                                  */
/* -------------------------------------------------------------------------- */

function joinTextValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item : String(item ?? ""))).join("");
  }
  if (value === undefined || value === null) return "";
  return String(value);
}

function longestBacktickRun(text: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function markdownFenceFor(content: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
}

function stripAnsiSequences(text: string): string {
  if (!text.includes("\x1b")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      // CSI: ESC [ ... [@-~]
      if (next === 0x5b) {
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) {
            j++;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
      // OSC: ESC ] ... (BEL or ESC \)
      if (next === 0x5d) {
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c === 0x07) {
            j++;
            break;
          }
          if (c === 0x1b && j + 1 < text.length && text.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    out += text[i]!;
    i++;
  }
  return out;
}

function sanitizeFenceLanguage(language: string): string {
  return language.replace(/[^A-Za-z0-9_+-]/g, "") || "text";
}

async function readIpynbDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  const rawText = buf.toString("utf8").replace(/^\uFEFF/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid Jupyter notebook JSON: ${msg}`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid Jupyter notebook: root JSON value must be an object");
  }
  const nb = parsed as Record<string, unknown>;
  const cellsRaw = nb["cells"];
  if (!Array.isArray(cellsRaw)) {
    throw new Error("Invalid Jupyter notebook: 'cells' array is missing");
  }
  const cells = cellsRaw as unknown[];
  const metadataRaw = nb["metadata"];
  const metadata =
    metadataRaw && typeof metadataRaw === "object"
      ? (metadataRaw as Record<string, unknown>)
      : {};
  let language = "python";
  const kernelspec = metadata["kernelspec"];
  if (kernelspec && typeof kernelspec === "object") {
    const langVal = (kernelspec as Record<string, unknown>)["language"];
    if (typeof langVal === "string" && langVal.trim()) language = langVal.trim();
  }
  if (language === "python") {
    const langInfo = metadata["language_info"];
    if (langInfo && typeof langInfo === "object") {
      const nameVal = (langInfo as Record<string, unknown>)["name"];
      if (typeof nameVal === "string" && nameVal.trim()) language = nameVal.trim();
    }
  }
  const metaTitle = typeof metadata["title"] === "string" ? metadata["title"].trim() : "";

  const outline: DocumentOutlineItem[] = [];
  let markdownCellCount = 0;
  let codeCellCount = 0;
  for (let idx = 0; idx < cells.length; idx++) {
    const cell =
      cells[idx] && typeof cells[idx] === "object"
        ? (cells[idx] as Record<string, unknown>)
        : {};
    const cellType = typeof cell["cell_type"] === "string" ? cell["cell_type"] : "";
    const source = joinTextValue(cell["source"]);
    if (cellType === "markdown") {
      markdownCellCount++;
      for (const line of source.split(/\r?\n/)) {
        const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (!m) continue;
        const level = m[1]!.length;
        const title = m[2]!.trim();
        if (title) outline.push({ title, level, page: idx + 1 });
      }
    } else if (cellType === "code") {
      codeCellCount++;
    }
  }
  const fallbackTitle = outline[0]?.title;
  const title = metaTitle || fallbackTitle;

  if (options.mode === "toc") {
    const lines = [
      "## Notebook Outline",
      "",
      `- Language: ${language}`,
      `- Total cells: ${cells.length} (${markdownCellCount} markdown, ${codeCellCount} code)`,
      "",
    ];
    if (outline.length > 0) {
      lines.push("### Markdown Headings", "");
      for (const item of outline) {
        const indent = "  ".repeat(Math.max(0, item.level - 1));
        lines.push(`${indent}- ${item.title}${item.page ? ` (cell #${item.page})` : ""}`);
      }
    } else {
      lines.push("_(no Markdown headings found)_");
    }
    return {
      format: "ipynb",
      mimeType: formatToMimeType("ipynb"),
      markdown: lines.join("\n"),
      ...(title ? { title } : {}),
      ...(outline.length > 0 ? { outline } : {}),
      totalPages: cells.length,
    };
  }

  const selectedPages = parsePageSelector(options.pagesRaw, cells.length);
  const cellIndices = selectedPages
    ? selectedPages.filter((p) => p >= 1 && p <= cells.length)
    : cells.map((_, i) => i + 1);
  const wantsImages =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const images: ExtractedVisualImage[] = [];
  const warnings: string[] = [];
  let totalImageBytes = 0;
  const markdownParts: string[] = [];

  for (const cellNum of cellIndices) {
    const cellRaw = cells[cellNum - 1];
    const cell =
      cellRaw && typeof cellRaw === "object" ? (cellRaw as Record<string, unknown>) : {};
    const cellType = typeof cell["cell_type"] === "string" ? cell["cell_type"] : "";
    const source = joinTextValue(cell["source"]);
    const parts: string[] = [];
    if (cellType === "markdown") {
      if (source.trim()) parts.push(source.trim());
    } else if (cellType === "code") {
      const normalizedSource = source.replace(/\r\n?/g, "\n").trimEnd();
      const fence = markdownFenceFor(normalizedSource);
      parts.push(`${fence}${sanitizeFenceLanguage(language)}\n${normalizedSource}\n${fence}`);
      const outputs = Array.isArray(cell["outputs"]) ? cell["outputs"] : [];
      let outputImageIdx = 0;
      for (const outRaw of outputs) {
        const out =
          outRaw && typeof outRaw === "object" ? (outRaw as Record<string, unknown>) : {};
        const outType = typeof out["output_type"] === "string" ? out["output_type"] : "";
        if (outType === "stream") {
          const streamName = typeof out["name"] === "string" ? out["name"] : "stdout";
          const text = stripAnsiSequences(
            joinTextValue(out["text"]).replace(/\r\n?/g, "\n"),
          ).trimEnd();
          if (text) {
            const fence = markdownFenceFor(text);
            parts.push(`**${streamName}:**\n\n${fence}text\n${text}\n${fence}`);
          }
        } else if (outType === "execute_result" || outType === "display_data") {
          const dataRaw = out["data"];
          if (dataRaw && typeof dataRaw === "object") {
            const data = dataRaw as Record<string, unknown>;
            const plain = joinTextValue(data["text/plain"]);
            const html = joinTextValue(data["text/html"]);
            if (plain.trim()) {
              parts.push(plain.trimEnd());
            } else if (html.trim()) {
              const rendered = renderHtmlContent(html).markdown;
              if (rendered) parts.push(rendered);
            }
            if (wantsImages) {
              for (const mime of ["image/png", "image/jpeg"] as const) {
                const rawImg = data[mime];
                if (rawImg === undefined) continue;
                const base64 = joinTextValue(rawImg).replace(/\s+/g, "");
                if (!base64) continue;
                const imgBuf = Buffer.from(base64, "base64");
                if (imgBuf.length === 0) continue;
                if (images.length >= HARD_MAX_VISUAL_IMAGES) {
                  addWarning(
                    warnings,
                    `Notebook embedded images truncated at ${HARD_MAX_VISUAL_IMAGES} images.`,
                  );
                  break;
                }
                if (totalImageBytes + imgBuf.length > MAX_DOC_TOTAL_IMAGE_BYTES) {
                  addWarning(
                    warnings,
                    "Notebook embedded images truncated to stay within total image byte budget.",
                  );
                  break;
                }
                outputImageIdx++;
                const marker = `[Cell #${cellNum} Output Image #${outputImageIdx}]`;
                images.push({
                  label: marker,
                  mimeType: mime,
                  data: imgBuf,
                  sourceEntry: `cell-${cellNum}-output-${outputImageIdx}`,
                });
                totalImageBytes += imgBuf.length;
                parts.push(marker);
              }
            }
          }
        } else if (outType === "error") {
          const traceback = Array.isArray(out["traceback"])
            ? out["traceback"]
                .map((item) => (typeof item === "string" ? item : String(item ?? "")))
                .join("\n")
            : "";
          const stripped = stripAnsiSequences(traceback).trim();
          if (stripped) {
            const fence = markdownFenceFor(stripped);
            parts.push(`**Error:**\n\n${fence}text\n${stripped}\n${fence}`);
          } else {
            const ename = typeof out["ename"] === "string" ? out["ename"] : "";
            const evalue = typeof out["evalue"] === "string" ? out["evalue"] : "";
            if (ename || evalue) {
              parts.push(`**Error:** ${ename}${ename && evalue ? ": " : ""}${evalue}`);
            }
          }
        }
      }
    } else if (source.trim()) {
      parts.push(source.trim());
    }
    if (parts.length > 0) {
      markdownParts.push(
        `<!-- Cell ${cellNum} (${cellType || "cell"}) -->\n\n${parts.join("\n\n")}`,
      );
    }
  }

  const markdown =
    markdownParts.length > 0
      ? markdownParts.join("\n\n---\n\n")
      : "_(no cells selected)_";
  return {
    format: "ipynb",
    mimeType: formatToMimeType("ipynb"),
    markdown,
    ...(title ? { title } : {}),
    totalPages: cells.length,
    returnedPages: cellIndices,
    ...(outline.length > 0 ? { outline } : {}),
    ...(images.length > 0 ? { visualImages: images, visualMode: "embedded_media" as const } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* HTML (.html / .htm / .xhtml)                                               */
/* -------------------------------------------------------------------------- */

async function readHtmlDocument(
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  const htmlText = decodeHtmlBuffer(buf);
  const wantsImages =
    options.includeEmbeddedImages || options.mode === "hybrid" || options.mode === "visual";
  const images: ExtractedVisualImage[] = [];
  const warnings: string[] = [];
  const dataUriMarkers = new Map<string, string>();
  let totalImageBytes = 0;

  const onImageSrc = (src: string, alt: string): string | undefined => {
      if (!wantsImages) return undefined;
      const trimmed = src.trim();
      if (!/^data:image\//i.test(trimmed)) return undefined;
      const existing = dataUriMarkers.get(trimmed);
      if (existing) return existing;
      const decoded = decodeDataUriImage(trimmed);
      if (!decoded) return undefined;
      if (images.length >= HARD_MAX_VISUAL_IMAGES) {
        addWarning(warnings, `Embedded images truncated at ${HARD_MAX_VISUAL_IMAGES} images.`);
        return undefined;
      }
      if (totalImageBytes + decoded.data.length > MAX_DOC_TOTAL_IMAGE_BYTES) {
        addWarning(warnings, "Embedded images truncated to stay within total image byte budget.");
        return undefined;
      }
      const idx = images.length + 1;
      const marker = `[Embedded Image #${idx}]`;
      images.push({
        label: `Embedded Image #${idx}${alt ? ` (${alt})` : ""}`,
        mimeType: decoded.mimeType,
        data: decoded.data,
        sourceEntry: "inline-data-uri",
      });
      totalImageBytes += decoded.data.length;
      dataUriMarkers.set(trimmed, marker);
      return marker;
  };
  const rendered = renderHtmlContent(htmlText, onImageSrc);
  const outline = extractOutlineFromMarkdown(rendered.markdown);
  const title = rendered.title || outline[0]?.title;
  return {
    format: "html",
    mimeType: formatToMimeType("html"),
    markdown: rendered.markdown,
    ...(title ? { title } : {}),
    ...(outline.length > 0 ? { outline } : {}),
    ...(images.length > 0
      ? { visualImages: images, visualMode: "embedded_media" as const }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* MIME helpers (MHTML / EML)                                                 */
/* -------------------------------------------------------------------------- */

interface ParsedMimePart {
  readonly headers: Map<string, string>;
  readonly contentType: string;
  readonly params: Record<string, string>;
  readonly body: string;
  readonly children: ParsedMimePart[];
}

function splitHeadersAndBody(raw: string): { headers: Map<string, string>; body: string } {
  let idx = raw.indexOf("\r\n\r\n");
  let sepLen = 4;
  const idx2 = raw.indexOf("\n\n");
  if (idx === -1 || (idx2 !== -1 && idx2 < idx)) {
    idx = idx2;
    sepLen = 2;
  }
  let headerBlock: string;
  let body: string;
  if (idx === -1) {
    headerBlock = raw;
    body = "";
  } else {
    headerBlock = raw.slice(0, idx);
    body = raw.slice(idx + sepLen);
  }
  const headers = new Map<string, string>();
  const trimmedHeader = headerBlock.trimStart();
  if (!trimmedHeader) return { headers, body };
  const firstLine = trimmedHeader.split(/\r?\n/, 1)[0] ?? "";
  const headerLike =
    /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(firstLine) || /^[ \t]/.test(firstLine);
  if (!headerLike) return { headers, body: raw };

  let currentName: string | undefined;
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && currentName) {
      const prev = headers.get(currentName) ?? "";
      headers.set(currentName, `${prev} ${line.trim()}`.trim());
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      currentName = undefined;
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) {
      currentName = undefined;
      continue;
    }
    const value = line.slice(colon + 1).trim();
    const prev = headers.get(name);
    headers.set(name, prev ? `${prev}, ${value}` : value);
    currentName = name;
  }
  return { headers, body };
}

function parseHeaderParams(value: string): Record<string, string> {
  const params: Record<string, string> = {};
  const semi = value.indexOf(";");
  if (semi === -1) return params;
  let i = semi + 1;
  const len = value.length;
  while (i < len) {
    while (i < len && (value[i] === ";" || /\s/.test(value[i]!))) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && value[i] !== "=" && value[i] !== ";") i++;
    const name = value.slice(nameStart, i).trim().toLowerCase();
    if (i >= len || value[i] !== "=") {
      if (value[i] === ";") i++;
      continue;
    }
    i++;
    while (i < len && (value[i] === " " || value[i] === "\t")) i++;
    let val = "";
    if (value[i] === '"') {
      i++;
      while (i < len) {
        const c = value[i]!;
        if (c === "\\" && i + 1 < len) {
          val += value[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        val += c;
        i++;
      }
      while (i < len && value[i] !== ";") i++;
    } else {
      const valStart = i;
      while (i < len && value[i] !== ";") i++;
      val = value.slice(valStart, i).trim();
    }
    if (name) params[name] = val;
  }
  return params;
}

function decodeRfc2231(value: string): string {
  const parts = value.split("'");
  if (parts.length >= 3) {
    const charset = parts[0] || "utf-8";
    const encoded = parts.slice(2).join("'");
    const bytes: number[] = [];
    for (let i = 0; i < encoded.length; i++) {
      const c = encoded[i]!;
      if (c === "%" && i + 2 < encoded.length) {
        const h1 = hexVal(encoded.charCodeAt(i + 1));
        const h2 = hexVal(encoded.charCodeAt(i + 2));
        if (h1 >= 0 && h2 >= 0) {
          bytes.push((h1 << 4) | h2);
          i += 2;
          continue;
        }
      }
      bytes.push(encoded.charCodeAt(i) & 0xff);
    }
    return decodeBytesWithCharset(Buffer.from(bytes), charset);
  }
  return value;
}

function decodeRfc2047(text: string): string {
  if (!text.includes("=?")) return text;
  const collapsed = text.replace(/\?=[ \t\r\n]+=\?/g, "?==?");
  return collapsed.replace(
    /=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_full, charsetRaw: string, encRaw: string, dataRaw: string) => {
      const enc = encRaw.toUpperCase();
      let bytes: Buffer;
      if (enc === "B") {
        bytes = Buffer.from(dataRaw, "base64");
      } else {
        const q = dataRaw.replace(/_/g, " ");
        const arr: number[] = [];
        for (let i = 0; i < q.length; i++) {
          const c = q[i]!;
          if (c === "=" && i + 2 < q.length) {
            const h1 = hexVal(q.charCodeAt(i + 1));
            const h2 = hexVal(q.charCodeAt(i + 2));
            if (h1 >= 0 && h2 >= 0) {
              arr.push((h1 << 4) | h2);
              i += 2;
              continue;
            }
          }
          arr.push(q.charCodeAt(i) & 0xff);
        }
        bytes = Buffer.from(arr);
      }
      return decodeBytesWithCharset(bytes, charsetRaw);
    },
  );
}

function decodeQuotedPrintable(input: string): Buffer {
  const out: number[] = [];
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const c = input.charCodeAt(i);
    if (c === 0x3d) {
      if (i + 2 < len && input.charCodeAt(i + 1) === 0x0d && input.charCodeAt(i + 2) === 0x0a) {
        i += 2;
        continue;
      }
      if (i + 1 < len && input.charCodeAt(i + 1) === 0x0a) {
        i += 1;
        continue;
      }
      if (i + 2 < len) {
        const h1 = hexVal(input.charCodeAt(i + 1));
        const h2 = hexVal(input.charCodeAt(i + 2));
        if (h1 >= 0 && h2 >= 0) {
          out.push((h1 << 4) | h2);
          i += 2;
          continue;
        }
      }
      out.push(0x3d);
    } else {
      out.push(c & 0xff);
    }
  }
  return Buffer.from(out);
}

function decodeTransferBody(body: string, encodingRaw: string | undefined): Buffer {
  const enc = (encodingRaw ?? "").trim().toLowerCase();
  if (enc === "base64") {
    const cleaned = body.replace(/[^A-Za-z0-9+/=]/g, "");
    return Buffer.from(cleaned, "base64");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return Buffer.from(body, "latin1");
}

function splitMultipart(body: string, boundary: string): string[] {
  const delim = `--${boundary}`;
  const lines = body.split(/\r?\n/);
  const parts: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    const trimmedEnd = line.replace(/[ \t\r]+$/, "");
    if (trimmedEnd === delim || trimmedEnd === `${delim}--`) {
      if (current !== null) parts.push(current.join("\n"));
      if (trimmedEnd === `${delim}--`) {
        current = null;
        break;
      }
      current = [];
      continue;
    }
    if (current !== null) current.push(line);
  }
  if (current !== null) parts.push(current.join("\n"));
  return parts;
}

function parseMimePart(raw: string, defaultType: string, depth = 0): ParsedMimePart {
  const { headers, body } = splitHeadersAndBody(raw);
  const ctHeader = headers.get("content-type") ?? defaultType;
  const semi = ctHeader.indexOf(";");
  const ctMain = ((semi === -1 ? ctHeader : ctHeader.slice(0, semi)).trim().toLowerCase()) || defaultType;
  const params = parseHeaderParams(ctHeader);
  const part: ParsedMimePart = {
    headers,
    contentType: ctMain,
    params,
    body,
    children: [],
  };
  if (ctMain.startsWith("multipart/") && depth < 20) {
    const boundary = params["boundary"];
    if (boundary) {
      for (const chunk of splitMultipart(body, boundary)) {
        part.children.push(parseMimePart(chunk, "text/plain", depth + 1));
      }
    }
  }
  return part;
}

function collectMimeLeaves(part: ParsedMimePart, out: ParsedMimePart[]): void {
  if (part.children.length > 0) {
    for (const child of part.children) collectMimeLeaves(child, out);
  } else {
    out.push(part);
  }
}

function getContentId(headers: Map<string, string>): string {
  const raw = headers.get("content-id");
  if (!raw) return "";
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

function normalizeCid(raw: string): string {
  let value = raw.trim();
  if (/^cid:/i.test(value)) value = value.slice(4);
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep original value when percent-decoding fails.
  }
  return value.trim();
}

function parseDispositionAndFilename(headers: Map<string, string>): {
  disposition: string;
  filename: string;
} {
  let disposition = "";
  let filename = "";
  const dispRaw = headers.get("content-disposition");
  if (dispRaw) {
    const semi = dispRaw.indexOf(";");
    disposition = (semi === -1 ? dispRaw : dispRaw.slice(0, semi)).trim().toLowerCase();
    const params = parseHeaderParams(dispRaw);
    const star = params["filename*"];
    const plain = params["filename"];
    if (star) filename = decodeRfc2231(star);
    else if (plain) filename = decodeRfc2047(plain);
  }
  if (!filename) {
    const ct = headers.get("content-type");
    if (ct) {
      const p = parseHeaderParams(ct);
      const n = p["name"];
      if (n) filename = decodeRfc2047(n);
    }
  }
  return { disposition, filename };
}

function cleanHeaderLine(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/\s+/g, " ").trim();
}

function decodeHtmlBytesWithCharset(bytes: Buffer, charsetRaw: string | undefined): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeUtf16Buffer(bytes, "utf-16le");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16Buffer(bytes, "utf-16be");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes);
  }
  const rawLower = (charsetRaw ?? "").trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (rawLower && rawLower !== "us-ascii" && rawLower !== "ascii") {
    return decodeBytesWithCharset(bytes, charsetRaw);
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192)).toString("latin1");
  const sniffed = sniffMetaCharset(sample);
  if (sniffed) return decodeBytesWithCharset(bytes, sniffed);
  return decodeBytesWithCharset(bytes, "utf-8");
}

function estimateDecodedSize(body: string, encodingRaw: string | undefined): number {
  const enc = (encodingRaw ?? "").trim().toLowerCase();
  if (enc === "base64") {
    const cleaned = body.replace(/[^A-Za-z0-9+/=]/g, "").replace(/=+$/, "");
    return Math.floor((cleaned.length * 3) / 4);
  }
  if (enc === "quoted-printable") {
    const stripped = body.replace(/=\r?\n/g, "");
    let escaped = 0;
    for (let i = 0; i + 2 < stripped.length; i++) {
      if (
        stripped[i] === "=" &&
        hexVal(stripped.charCodeAt(i + 1)) >= 0 &&
        hexVal(stripped.charCodeAt(i + 2)) >= 0
      ) {
        escaped++;
        i += 2;
      }
    }
    return Math.max(0, stripped.length - escaped * 2);
  }
  return body.length;
}

/* -------------------------------------------------------------------------- */
/* MHTML / EML document reader                                                */
/* -------------------------------------------------------------------------- */

async function readMimeDocument(
  format: "mhtml" | "eml",
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  let raw = buf.toString("latin1");
  if (raw.charCodeAt(0) === 0xef && raw.charCodeAt(1) === 0xbb && raw.charCodeAt(2) === 0xbf) {
    raw = raw.slice(3);
  }
  if (raw.startsWith("From ")) {
    const nl = raw.indexOf("\n");
    if (nl !== -1) raw = raw.slice(nl + 1);
  }
  const root = parseMimePart(raw, "text/plain");
  const rootHeaders = root.headers;
  const subject = cleanHeaderLine(decodeRfc2047(rootHeaders.get("subject") ?? ""));
  const from = cleanHeaderLine(decodeRfc2047(rootHeaders.get("from") ?? ""));
  const to = cleanHeaderLine(decodeRfc2047(rootHeaders.get("to") ?? ""));
  const cc = cleanHeaderLine(decodeRfc2047(rootHeaders.get("cc") ?? ""));
  const date = cleanHeaderLine(rootHeaders.get("date") ?? "");

  const leaves: ParsedMimePart[] = [];
  collectMimeLeaves(root, leaves);
  const leafMeta = new Map<ParsedMimePart, { disposition: string; filename: string }>();
  const getLeafMeta = (part: ParsedMimePart): { disposition: string; filename: string } => {
    let meta = leafMeta.get(part);
    if (!meta) {
      meta = parseDispositionAndFilename(part.headers);
      leafMeta.set(part, meta);
    }
    return meta;
  };
  const isAttachment = (part: ParsedMimePart): boolean =>
    getLeafMeta(part).disposition === "attachment";

  const attachedLeaves = new Set<ParsedMimePart>();
  const collectDescendantLeaves = (part: ParsedMimePart, out: ParsedMimePart[]): void => {
    if (part.children.length === 0) {
      out.push(part);
      return;
    }
    for (const child of part.children) collectDescendantLeaves(child, out);
  };
  const markAttachmentSubtrees = (part: ParsedMimePart): void => {
    if (isAttachment(part)) {
      const attached: ParsedMimePart[] = [];
      collectDescendantLeaves(part, attached);
      for (const leaf of attached) attachedLeaves.add(leaf);
      return;
    }
    for (const child of part.children) markAttachmentSubtrees(child);
  };
  markAttachmentSubtrees(root);

  const cidMap = new Map<string, ParsedMimePart>();
  for (const leaf of leaves) {
    const cid = getContentId(leaf.headers);
    if (cid) cidMap.set(cid.toLowerCase(), leaf);
  }

  const mimeBodyRichness = (part: ParsedMimePart): number => {
    const ct = part.contentType;
    if (ct === "text/html" || ct === "application/xhtml+xml") return 3;
    if (ct === "text/plain" || ct === "") return 2;
    if (ct.startsWith("text/")) return 1;
    return 0;
  };
  const findPartByCid = (part: ParsedMimePart, cidLower: string): ParsedMimePart | undefined => {
    const own = getContentId(part.headers).toLowerCase();
    if (own && own === cidLower) return part;
    for (const child of part.children) {
      if (isAttachment(child)) continue;
      const found = findPartByCid(child, cidLower);
      if (found) return found;
    }
    return undefined;
  };
  const selectBodyPart = (
    part: ParsedMimePart,
    allowEmpty: boolean,
    allowFilenameInline = false,
  ): ParsedMimePart | undefined => {
    if (isAttachment(part)) return undefined;
    if (part.children.length === 0) {
      if (mimeBodyRichness(part) === 0) return undefined;
      if (!allowFilenameInline && part !== root && getLeafMeta(part).filename) return undefined;
      if (!allowEmpty && part.body.trim().length === 0) return undefined;
      return part;
    }
    const pickFirst = (): ParsedMimePart | undefined => {
      for (const child of part.children) {
        const selected = selectBodyPart(child, allowEmpty, allowFilenameInline);
        if (selected) return selected;
      }
      return undefined;
    };
    const pickRichest = (): ParsedMimePart | undefined => {
      let best: ParsedMimePart | undefined;
      let bestRank = -1;
      for (const child of part.children) {
        const selected = selectBodyPart(child, allowEmpty, allowFilenameInline);
        if (!selected) continue;
        const rank = mimeBodyRichness(selected);
        if (rank > bestRank) {
          bestRank = rank;
          best = selected;
        }
      }
      return best;
    };
    const ct = part.contentType;
    if (ct === "multipart/alternative") return pickRichest();
    if (ct === "multipart/related") {
      const startRaw = part.params["start"];
      if (startRaw) {
        const startCid = normalizeCid(startRaw).toLowerCase();
        if (startCid) {
          const startPart = findPartByCid(part, startCid);
          if (startPart && startPart !== part) {
            const selected = selectBodyPart(startPart, allowEmpty, allowFilenameInline);
            if (selected) return selected;
          }
        }
      }
      return pickRichest();
    }
    return pickFirst();
  };
  const bodyLeaf =
    selectBodyPart(root, false, false) ??
    selectBodyPart(root, false, true) ??
    selectBodyPart(root, true, false) ??
    selectBodyPart(root, true, true);

  const wantsImages =
    options.includeEmbeddedImages || options.mode === "hybrid" || options.mode === "visual";
  const images: ExtractedVisualImage[] = [];
  const warnings: string[] = [];
  const partMarkers = new Map<ParsedMimePart, string>();
  const dataUriMarkers = new Map<string, string>();
  let totalImageBytes = 0;

  const addImageBuffer = (
    mimeType: string,
    data: Buffer,
    label: string,
    sourceEntry: string,
  ): string | undefined => {
    if (images.length >= HARD_MAX_VISUAL_IMAGES) {
      addWarning(warnings, `Embedded images truncated at ${HARD_MAX_VISUAL_IMAGES} images.`);
      return undefined;
    }
    if (totalImageBytes + data.length > MAX_DOC_TOTAL_IMAGE_BYTES) {
      addWarning(warnings, "Embedded images truncated to stay within total image byte budget.");
      return undefined;
    }
    const idx = images.length + 1;
    const marker = `[Embedded Image #${idx}]`;
    const labelText = label ? `Embedded Image #${idx} (${label})` : `Embedded Image #${idx}`;
    images.push({ label: labelText, mimeType, data, sourceEntry });
    totalImageBytes += data.length;
    return marker;
  };

  const addPartImage = (part: ParsedMimePart, alt: string): string | undefined => {
    const existing = partMarkers.get(part);
    if (existing) return existing;
    if (!wantsImages) return undefined;
    const mime = part.contentType || "application/octet-stream";
    if (!mime.startsWith("image/") || mime === "image/svg+xml") return undefined;
    const meta = getLeafMeta(part);
    const bytes = decodeTransferBody(part.body, part.headers.get("content-transfer-encoding"));
    const cid = getContentId(part.headers);
    const sourceEntry = meta.filename || (cid ? `cid:${cid}` : mime);
    const marker = addImageBuffer(mime, bytes, meta.filename || alt, sourceEntry);
    if (marker) partMarkers.set(part, marker);
    return marker;
  };

  let bodyMarkdown = "";
  let htmlTitle = "";
  let bodyOutline: DocumentOutlineItem[] = [];
  if (bodyLeaf) {
    if (
      bodyLeaf.contentType === "text/html" ||
      bodyLeaf.contentType === "application/xhtml+xml"
    ) {
      const bytes = decodeTransferBody(
        bodyLeaf.body,
        bodyLeaf.headers.get("content-transfer-encoding"),
      );
      const htmlText = decodeHtmlBytesWithCharset(bytes, bodyLeaf.params["charset"]);
      const rendered = renderHtmlContent(htmlText, (src: string, alt: string): string | undefined => {
        const trimmed = src.trim();
        if (/^cid:/i.test(trimmed)) {
          const cid = normalizeCid(trimmed.slice(4));
          const part = cidMap.get(cid.toLowerCase());
          if (part) {
            if (!wantsImages) return alt ? `[Image: ${alt}]` : "[Embedded Image]";
            const marker = addPartImage(part, alt);
            if (marker) return marker;
          }
          return alt ? `[Image: ${alt}]` : "[Embedded Image]";
        }
        if (/^data:image\//i.test(trimmed)) {
          if (!wantsImages) return alt ? `[Image: ${alt}]` : "[Embedded Image]";
          const existing = dataUriMarkers.get(trimmed);
          if (existing) return existing;
          const decoded = decodeDataUriImage(trimmed);
          if (!decoded) return alt ? `[Image: ${alt}]` : "[Embedded Image]";
          const marker = addImageBuffer(decoded.mimeType, decoded.data, alt, "inline-data-uri");
          if (marker) {
            dataUriMarkers.set(trimmed, marker);
            return marker;
          }
          return alt ? `[Image: ${alt}]` : "[Embedded Image]";
        }
        return undefined;
      });
      bodyMarkdown = rendered.markdown;
      htmlTitle = rendered.title;
      bodyOutline = extractOutlineFromMarkdown(bodyMarkdown);
    } else if (
      bodyLeaf.contentType === "text/plain" ||
      bodyLeaf.contentType === "" ||
      bodyLeaf.contentType.startsWith("text/")
    ) {
      const bytes = decodeTransferBody(
        bodyLeaf.body,
        bodyLeaf.headers.get("content-transfer-encoding"),
      );
      let plainText: string;
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        plainText = decodeUtf16Buffer(bytes, "utf-16le");
      } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        plainText = decodeUtf16Buffer(bytes, "utf-16be");
      } else {
        plainText = decodeBytesWithCharset(bytes, bodyLeaf.params["charset"] ?? "utf-8");
      }
      bodyMarkdown = plainText.replace(/\r\n?/g, "\n").trim();
      bodyOutline = [];
    }
  }

  if (wantsImages) {
    for (const leaf of leaves) {
      if (partMarkers.has(leaf)) continue;
      if (leaf === bodyLeaf && !leaf.contentType.startsWith("image/")) continue;
      const mime = leaf.contentType || "application/octet-stream";
      if (!mime.startsWith("image/") || mime === "image/svg+xml") continue;
      const meta = getLeafMeta(leaf);
      const bytes = decodeTransferBody(leaf.body, leaf.headers.get("content-transfer-encoding"));
      const cid = getContentId(leaf.headers);
      const marker = addImageBuffer(
        mime,
        bytes,
        meta.filename,
        meta.filename || (cid ? `cid:${cid}` : "attachment"),
      );
      if (marker) partMarkers.set(leaf, marker);
    }
  }

  const attachmentEntries: string[] = [];
  for (const leaf of leaves) {
    if (leaf === bodyLeaf && !leaf.contentType.startsWith("image/")) continue;
    const meta = getLeafMeta(leaf);
    const isImage = leaf.contentType.startsWith("image/");
    const isAttach =
      attachedLeaves.has(leaf) ||
      meta.disposition === "attachment" ||
      meta.filename.length > 0 ||
      isImage;
    if (!isAttach) continue;
    const cid = getContentId(leaf.headers);
    const name = meta.filename || (cid ? `cid:${cid}` : leaf.contentType || "part");
    const size = estimateDecodedSize(leaf.body, leaf.headers.get("content-transfer-encoding"));
    attachmentEntries.push(
      `${name} (${leaf.contentType || "application/octet-stream"}, ${size} bytes)`,
    );
  }

  const sections: string[] = [];
  const effectiveTitle =
    subject || htmlTitle || (format === "eml" ? "Email Message" : "MHTML Document");
  if (effectiveTitle) sections.push(`# ${effectiveTitle}`);
  const headerLines: string[] = [];
  if (from) headerLines.push(`- **From:** ${from}`);
  if (to) headerLines.push(`- **To:** ${to}`);
  if (cc) headerLines.push(`- **Cc:** ${cc}`);
  if (date) headerLines.push(`- **Date:** ${date}`);
  if (attachmentEntries.length > 0) {
    headerLines.push("- **Attachments:**");
    for (const entry of attachmentEntries.slice(0, 50)) headerLines.push(`  - ${entry}`);
    if (attachmentEntries.length > 50) {
      headerLines.push(`  - ... (${attachmentEntries.length - 50} more)`);
    }
  }
  if (headerLines.length > 0) sections.push(headerLines.join("\n"));
  if (bodyMarkdown) sections.push(bodyMarkdown);
  const markdown = sections.join("\n\n");
  const title = subject || htmlTitle || undefined;
  const author = from || undefined;

  return {
    format,
    mimeType: formatToMimeType(format),
    markdown,
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(bodyOutline.length > 0 ? { outline: bodyOutline } : {}),
    ...(images.length > 0
      ? { visualImages: images, visualMode: "embedded_media" as const }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* CSV / TSV                                                                  */
/* -------------------------------------------------------------------------- */

function decodeCsvBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return decodeUtf16Buffer(buf, "utf-16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return decodeUtf16Buffer(buf, "utf-16be");
  }
  let bytes = buf;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    bytes = buf.subarray(3);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

function delimiterColumnCounts(
  text: string,
  delimiter: string,
  maxRecords = 25,
): number[] {
  const counts: number[] = [];
  let cols = 1;
  let inQuotes = false;
  let recordHasContent = false;
  const limit = Math.min(text.length, 65536);
  for (let i = 0; i < limit && counts.length < maxRecords; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      recordHasContent = true;
      continue;
    }
    if (ch === delimiter) {
      cols += 1;
      recordHasContent = true;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (recordHasContent || cols > 1) counts.push(cols);
      cols = 1;
      recordHasContent = false;
      continue;
    }
    if (ch !== " " && ch !== "\t") recordHasContent = true;
  }
  if (counts.length < maxRecords && (recordHasContent || cols > 1)) counts.push(cols);
  return counts;
}

function sniffCsvDelimiter(text: string, format: "csv" | "tsv"): string {
  if (format === "tsv") return "\t";
  const candidates = [",", "\t", ";", "|"];
  let best = ",";
  let bestScore = 0;
  for (const candidate of candidates) {
    const counts = delimiterColumnCounts(text, candidate);
    if (counts.length === 0) continue;
    let maxCount = 1;
    const freq = new Map<number, number>();
    for (const count of counts) {
      freq.set(count, (freq.get(count) ?? 0) + 1);
      if (count > maxCount) maxCount = count;
    }
    if (maxCount < 2) continue;
    let modeCount = 1;
    let modeFreq = 0;
    for (const [count, f] of freq) {
      if (count >= 2 && (f > modeFreq || (f === modeFreq && count > modeCount))) {
        modeFreq = f;
        modeCount = count;
      }
    }
    if (modeFreq === 0) continue;
    const header = counts[0] ?? 1;
    const headerMatches = header >= 2 ? (freq.get(header) ?? 0) : 0;
    const multiRows = counts.filter((count) => count >= 2).length;
    const ratio = modeFreq / counts.length;
    const score =
      (headerMatches >= 2 ? headerMatches * 10 : 0) + modeFreq * 5 + multiRows + ratio * 2;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function parseDelimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldWasQuoted = false;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      fieldWasQuoted = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldWasQuoted = false;
      continue;
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      fieldWasQuoted = false;
      rows.push(row);
      row = [];
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      field = "";
      fieldWasQuoted = false;
      rows.push(row);
      row = [];
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0 || fieldWasQuoted) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length > 0) {
    const last = rows[rows.length - 1]!;
    if (last.length === 0 || last.every((cell) => cell.length === 0)) rows.pop();
    else break;
  }
  return rows;
}

async function readCsvDocument(
  format: "csv" | "tsv",
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  const buf = await readSourceFile(options.path, options.signal);
  const text = decodeCsvBuffer(buf);
  const delimiter = sniffCsvDelimiter(text, format);
  const rows = parseDelimitedRows(text, delimiter);
  const totalRows = rows.length;
  let totalCols = 0;
  for (const row of rows) {
    if (row.length > totalCols) totalCols = row.length;
  }
  const rowOffset = Math.max(1, Math.floor(options.rowOffset) || 1);
  const maxRows = Math.max(1, Math.min(2000, Math.floor(options.maxRows) || 200));
  const startIdx = rowOffset - 1;
  const endExclusive = Math.min(totalRows, startIdx + maxRows);
  let slice: string[][];
  let returnedRowsText: string;
  if (totalRows === 0 || rowOffset > totalRows) {
    slice = [];
    returnedRowsText = `0 of ${totalRows}`;
  } else {
    slice = rows.slice(startIdx, endExclusive);
    returnedRowsText = `${rowOffset}-${endExclusive} of ${totalRows}`;
  }
  const hasMore = totalRows > 0 && endExclusive < totalRows;
  const markdown =
    slice.length === 0
      ? "_(no data rows in selected range)_"
      : formatMarkdownTable(slice);
  const summary: DocumentSheetSummary = {
    index: 1,
    name: basename(options.path),
    totalRows,
    totalCols,
    returnedRows: returnedRowsText,
  };
  return {
    format,
    mimeType: formatToMimeType(format),
    markdown,
    sheets: [summary],
    ...(hasMore ? { nextRowOffset: endExclusive + 1 } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Public dispatcher                                                          */
/* -------------------------------------------------------------------------- */

export async function readLegacyOrWebDocument(
  format:
    | "doc"
    | "xls"
    | "ppt"
    | "rtf"
    | "pages"
    | "numbers"
    | "key"
    | "ipynb"
    | "html"
    | "mhtml"
    | "eml"
    | "csv"
    | "tsv",
  options: NormalizedReadDocumentOptions,
  delegatePdf?: PdfBufferDelegate,
): Promise<ParsedDocumentOutput> {
  options.signal?.throwIfAborted();
  switch (format) {
    case "doc":
      return readDocDocument(options);
    case "xls":
      return readXlsDocument(options);
    case "ppt":
      return readPptDocument(options);
    case "rtf":
      return readRtfDocument(options);
    case "pages":
    case "numbers":
    case "key":
      return readIworkDocument(format, options, delegatePdf);
    case "ipynb":
      return readIpynbDocument(options);
    case "html":
      return readHtmlDocument(options);
    case "mhtml":
    case "eml":
      return readMimeDocument(format, options);
    case "csv":
    case "tsv":
      return readCsvDocument(format, options);
  }
}


