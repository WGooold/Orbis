import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BOT_FOREMAN_TOOL_NAMES } from "../bot-engine.js";
import { parseOoxmlChartMarkdown } from "./doc-readers/ooxml-reader.js";
import { parsePdfPureTs } from "./doc-readers/pdf-reader.js";
import { MAX_DOC_TOTAL_IMAGE_BYTES, getSafeTempRoot } from "./doc-readers/types.js";
import { ZipArchiveReader } from "./doc-readers/zip-reader.js";
import { executeLocalMcpTool, MCP_TOOL_DEFINITIONS, type McpToolResult } from "./mcp-tools.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const HELPER_PATH = resolve(REPO_ROOT, ".artifacts", "orbis-desktop-helper");

// Valid 2x2 JPEG used for iWork thumbnail / ZIP fixtures.
const TINY_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAgAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAgACAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+Q6KKK/Cz/VQ/9k=";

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

function makeSolidPng(width = 2, height = 2, r = 40, g = 150, b = 220): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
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
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

interface ZipFixtureEntry {
  readonly name: string;
  readonly data: Buffer | string;
  readonly store?: boolean;
  readonly flags?: number;
}

function buildZip(entries: readonly ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const method = entry.store ? 0 : 8;
    const comp = method === 0 ? dataBuf : deflateRawSync(dataBuf);
    const crc = crc32(dataBuf);
    const flags = entry.flags ?? 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localOffset = offset;
    const localFull = Buffer.concat([local, nameBuf, comp]);
    localParts.push(localFull);
    offset += localFull.length;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(Buffer.concat([central, nameBuf]));
  }

  const localBlock = Buffer.concat(localParts);
  const centralBlock = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBlock.length, 12);
  eocd.writeUInt32LE(localBlock.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBlock, centralBlock, eocd]);
}

function pdfStream(dict: string, raw: Buffer): Buffer {
  const header = `<<${dict ? ` ${dict}` : ""} /Length ${raw.length} >>\nstream\n`;
  return Buffer.concat([Buffer.from(header, "latin1"), raw, Buffer.from("\nendstream", "latin1")]);
}

function buildClassicPdf(
  objects: ReadonlyMap<number, string | Buffer>,
  options: { root: number; info?: number; trailerExtra?: string; version?: string },
): Buffer {
  const maxNum = Math.max(...objects.keys(), options.root, options.info ?? 0);
  let cursor = Buffer.from(`%PDF-${options.version ?? "1.4"}\n`, "latin1");
  const offsets = new Map<number, number>();
  for (const num of [...objects.keys()].sort((a, b) => a - b)) {
    offsets.set(num, cursor.length);
    const body = objects.get(num)!;
    cursor = Buffer.concat([
      cursor,
      Buffer.from(`${num} 0 obj\n`, "latin1"),
      Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1"),
      Buffer.from("\nendobj\n", "latin1"),
    ]);
  }
  const xrefOffset = cursor.length;
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxNum; i++) {
    const off = offsets.get(i);
    xref += off !== undefined
      ? `${String(off).padStart(10, "0")} 00000 n \n`
      : "0000000000 65535 f \n";
  }
  xref += `trailer\n<< /Size ${maxNum + 1} /Root ${options.root} 0 R`;
  if (options.info !== undefined) xref += ` /Info ${options.info} 0 R`;
  if (options.trailerExtra) xref += ` ${options.trailerExtra}`;
  xref += ` >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.concat([cursor, Buffer.from(xref, "latin1")]);
}

function buildManyPagePdf(pageTexts: readonly string[], docTitle?: string): Buffer {
  const objects = new Map<number, string | Buffer>();
  const pageNums: number[] = [];
  const contentNums: number[] = [];
  let next = 4;
  for (let i = 0; i < pageTexts.length; i++) {
    pageNums.push(next++);
    contentNums.push(next++);
  }
  const fontNum = 3;
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(2, `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageTexts.length} >>`);
  objects.set(fontNum, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pageTexts.forEach((text, idx) => {
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const content = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    const pageNum = pageNums[idx]!;
    const contentNum = contentNums[idx]!;
    objects.set(
      pageNum,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>`,
    );
    objects.set(contentNum, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(content, "latin1"))));
  });
  const infoNum = next++;
  if (docTitle !== undefined) {
    objects.set(infoNum, `<< /Title (${docTitle.replace(/[()\\]/g, " ")}) >>`);
  }
  return buildClassicPdf(objects, {
    root: 1,
    ...(docTitle !== undefined ? { info: infoNum } : {}),
  });
}

function buildClassicFixturePdf(): Buffer {
  const objects = new Map<number, string | Buffer>();
  const fontResources = "<< /Font << /F1 6 0 R /F2 7 0 R >> >>";

  const page1Content = [
    "BT /F1 20 Tf 72 720 Td (Quarterly Report 2026) Tj ET",
    "BT /F1 12 Tf 72 680 Td (Region) Tj ET",
    "BT /F1 12 Tf 300 680 Td (Revenue) Tj ET",
    "BT /F1 12 Tf 72 664 Td (APAC) Tj ET",
    "BT /F1 12 Tf 300 664 Td (12500) Tj ET",
  ].join("\n");
  const page2Content = [
    "BT /F1 16 Tf 72 720 Td (Second page contains selectable text) Tj ET",
    "BT /F2 16 Tf 72 690 Td <00010002> Tj ET",
  ].join("\n");
  const page3Content = "BT /F1 14 Tf 72 720 Td (Third page final content for selector test) Tj ET";
  const cmap = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
    "2 beginbfchar",
    "<0001> <4E2D>",
    "<0002> <6587>",
    "endbfchar",
    "endcmap",
    "CMapName currentdict /CMap defineresource pop",
    "end",
    "end",
  ].join("\n");

  objects.set(1, "<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>");
  objects.set(2, "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>");
  objects.set(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${fontResources} /Contents 10 0 R >>`,
  );
  objects.set(
    4,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${fontResources} /Contents 11 0 R >>`,
  );
  objects.set(
    5,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${fontResources} /Contents 12 0 R >>`,
  );
  objects.set(6, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.set(
    7,
    "<< /Type /Font /Subtype /Type0 /BaseFont /TestCJK /Encoding /Identity-H /ToUnicode 13 0 R >>",
  );
  objects.set(8, "<< /Type /Outlines /First 14 0 R /Last 15 0 R /Count 2 >>");
  objects.set(9, "<< /Title <FEFF4E2D658765876863> /Author (Orbis QA) /Subject (PDF Fixture) >>");
  objects.set(10, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(page1Content, "latin1"))));
  objects.set(11, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(page2Content, "latin1"))));
  objects.set(12, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(page3Content, "latin1"))));
  objects.set(13, pdfStream("", Buffer.from(cmap, "latin1")));
  objects.set(14, "<< /Title (Chapter One) /Parent 8 0 R /Next 15 0 R /Dest [3 0 R /Fit] >>");
  objects.set(15, "<< /Title (Second Chapter) /Parent 8 0 R /Prev 14 0 R /Dest [4 0 R /Fit] >>");
  return buildClassicPdf(objects, { root: 1, info: 9 });
}

function rc4Crypt(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
  }
  let i = 0;
  j = 0;
  const out = Buffer.alloc(data.length);
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
    out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

function buildEncryptedPdf(): Buffer {
  const padding = Buffer.from([
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
  ]);
  const pad = (pw: string): Buffer => {
    const b = Buffer.from(pw, "latin1");
    return Buffer.concat([b, padding.subarray(0, Math.max(0, 32 - b.length))]).subarray(0, 32);
  };
  const userPw = "secret";
  const ownerPw = "owner";
  const ownerKey = createHash("md5").update(pad(ownerPw)).digest().subarray(0, 5);
  const ownerBytes = rc4Crypt(ownerKey, pad(userPw));
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(-4, 0);
  const fileId = Buffer.from("0123456789abcdef", "latin1");
  const fileKey = createHash("md5")
    .update(Buffer.concat([pad(userPw), ownerBytes, pBuf, fileId]))
    .digest()
    .subarray(0, 5);
  const userBytes = rc4Crypt(fileKey, padding);

  const objects = new Map<number, string | Buffer>();
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  objects.set(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>");
  objects.set(4, pdfStream("", Buffer.from("BT /F1 12 Tf 72 720 Td (Encrypted Placeholder) Tj ET", "latin1")));
  objects.set(
    5,
    `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${ownerBytes.toString("hex")}> /U <${userBytes.toString("hex")}> /P -4 >>`,
  );
  return buildClassicPdf(objects, {
    root: 1,
    trailerExtra: `/Encrypt 5 0 R /ID [<${fileId.toString("hex")}><${fileId.toString("hex")}>]`,
  });
}

function buildXrefStreamFixturePdf(): Buffer {
  const objStmBodies = [
    { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    {
      num: 3,
      body: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    },
    { num: 4, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" },
  ];
  let objHeader = "";
  let objBody = "";
  for (const entry of objStmBodies) {
    objHeader += `${entry.num} ${objBody.length} `;
    objBody += `${entry.body}\n`;
  }
  const objStmData = deflateSync(Buffer.from(objHeader + objBody, "latin1"));
  const objStm = pdfStream(`/Type /ObjStm /N ${objStmBodies.length} /First ${objHeader.length} /Filter /FlateDecode`, objStmData);
  const contentText = "BT /F1 12 Tf 72 720 Td (XRef Stream Page Text 2026) Tj ET";
  const contentStream = pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(contentText, "latin1")));

  const chunks: Buffer[] = [Buffer.from("%PDF-1.5\n", "latin1")];
  let cursor = chunks[0]!.length;
  const append = (buf: Buffer) => {
    chunks.push(buf);
    cursor += buf.length;
  };
  const offset5 = cursor;
  append(Buffer.concat([Buffer.from("5 0 obj\n", "latin1"), contentStream, Buffer.from("\nendobj\n", "latin1")]));
  const offset9 = cursor;
  append(Buffer.concat([Buffer.from("9 0 obj\n", "latin1"), objStm, Buffer.from("\nendobj\n", "latin1")]));

  const xrefOffset = cursor;
  const entrySize = 7;
  const count = 11;
  const xrefData = Buffer.alloc(count * entrySize);
  // Standard W=[1,4,2] layout: [type:1][field2:4][field3:2]
  const writeXrefEntry = (index: number, type: number, field1: number, field2: number) => {
    const off = index * entrySize;
    xrefData.writeUInt8(type, off);
    xrefData.writeUInt32BE(field1 >>> 0, off + 1);
    xrefData.writeUInt16BE(field2 & 0xffff, off + 5);
  };
  writeXrefEntry(0, 0, 0, 0);
  for (let i = 0; i < objStmBodies.length; i++) {
    writeXrefEntry(objStmBodies[i]!.num, 2, 9, i);
  }
  writeXrefEntry(5, 1, offset5, 0);
  writeXrefEntry(9, 1, offset9, 0);
  writeXrefEntry(10, 1, xrefOffset, 0);
  const xrefStream = pdfStream(
    "/Type /XRef /Size 11 /Root 1 0 R /W [1 4 2] /Index [0 11] /Filter /FlateDecode",
    deflateSync(xrefData),
  );
  append(Buffer.concat([Buffer.from("10 0 obj\n", "latin1"), xrefStream, Buffer.from("\nendobj\n", "latin1")]));
  append(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}

function buildNoisePdf(pageCount: number): Buffer {
  const objects = new Map<number, string | Buffer>();
  const pageNums: number[] = [];
  const contentNums: number[] = [];
  let next = 3;
  for (let i = 0; i < pageCount; i++) {
    pageNums.push(next++);
    contentNums.push(next++);
  }
  const imageNum = next++;
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  objects.set(2, `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageCount} >>`);
  const width = 1600;
  const height = 1200;
  const noise = randomBytes(width * height * 3);
  const compressed = deflateSync(noise, { level: 1 });
  objects.set(
    imageNum,
    pdfStream(
      `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
      compressed,
    ),
  );
  pageNums.forEach((pageNum, idx) => {
    const content = "q 612 0 0 792 0 0 cm /Im1 Do Q";
    objects.set(
      pageNum,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 ${imageNum} 0 R >> >> /Contents ${contentNums[idx]} 0 R >>`,
    );
    objects.set(contentNums[idx]!, pdfStream("", Buffer.from(content, "latin1")));
  });
  return buildClassicPdf(objects, { root: 1 });
}

function buildScannedPdf(jpegBuf: Buffer): Buffer {
  const objects = new Map<number, string | Buffer>();
  const p1 = [
    "BT /F1 26 Tf 72 700 Td (Orbis Vector Report 2026) Tj ET",
    "BT /F1 14 Tf 72 660 Td (Page one selectable vector content for extraction testing.) Tj ET",
  ].join("\n");
  const p2 = "q 612 0 0 792 0 0 cm /Im1 Do Q";
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R >>");
  objects.set(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  objects.set(
    3,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 7 0 R >>",
  );
  objects.set(
    4,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 8 0 R >> >> /Contents 10 0 R >>",
  );
  objects.set(5, "<< /Title (Orbis Scanned PDF Fixture) >>");
  objects.set(6, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.set(7, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(p1, "latin1"))));
  objects.set(
    8,
    pdfStream(
      "/Type /XObject /Subtype /Image /Width 1600 /Height 1200 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
      jpegBuf,
    ),
  );
  objects.set(9, "<< /Type /Outlines /First 11 0 R /Last 12 0 R /Count 2 >>");
  objects.set(10, pdfStream("", Buffer.from(p2, "latin1")));
  objects.set(11, "<< /Title (Chapter One: Vector) /Parent 9 0 R /Next 12 0 R /Dest [3 0 R /Fit] >>");
  objects.set(12, "<< /Title (Scanned Page) /Parent 9 0 R /Prev 11 0 R /Dest [4 0 R /Fit] >>");
  return buildClassicPdf(objects, { root: 1, info: 5 });
}

interface OleFixtureStream {
  readonly name: string;
  readonly data: Buffer;
}

function buildOle2Cfb(streams: readonly OleFixtureStream[]): Buffer {
  const SECTOR = 512;
  const streamInfos = streams.map((s) => {
    const declaredSize = Math.max(s.data.length, 4096);
    const allocated = Math.ceil(declaredSize / SECTOR) * SECTOR;
    const content = Buffer.alloc(allocated, 0);
    s.data.copy(content);
    return { name: s.name, content, declaredSize };
  });
  const dirEntryCount = 1 + streamInfos.length;
  const dirSectors = Math.ceil((dirEntryCount * 128) / SECTOR);
  const totalDataSectors =
    dirSectors + streamInfos.reduce((acc, s) => acc + s.content.length / SECTOR, 0);
  const totalSectors = totalDataSectors + 1;
  if (totalSectors > 128) throw new Error("OLE fixture exceeds one FAT sector");
  const fat = new Uint32Array(128).fill(0xffffffff);
  let sid = 0;
  const dirStart = sid;
  for (let i = 0; i < dirSectors; i++) {
    fat[sid] = i === dirSectors - 1 ? 0xfffffffe : sid + 1;
    sid++;
  }
  const streamStarts: number[] = [];
  for (const info of streamInfos) {
    const start = sid;
    streamStarts.push(start);
    const count = info.content.length / SECTOR;
    for (let i = 0; i < count; i++) {
      fat[sid] = i === count - 1 ? 0xfffffffe : sid + 1;
      sid++;
    }
  }
  const fatSectorId = sid;
  fat[fatSectorId] = 0xfffffffd;
  sid++;
  if (sid !== totalSectors) throw new Error("OLE fixture sector accounting mismatch");

  const dirBuf = Buffer.alloc(dirSectors * SECTOR, 0);
  const writeDirEntry = (
    index: number,
    name: string,
    type: number,
    startSector: number,
    streamSize: number,
  ) => {
    const off = index * 128;
    const nameBuf = Buffer.from(`${name}\0`, "utf16le");
    nameBuf.copy(dirBuf, off, 0, Math.min(64, nameBuf.length));
    dirBuf.writeUInt16LE(Math.min(64, (name.length + 1) * 2), off + 64);
    dirBuf.writeUInt8(type, off + 66);
    dirBuf.writeUInt32LE(0xffffffff, off + 68);
    dirBuf.writeUInt32LE(0xffffffff, off + 72);
    dirBuf.writeUInt32LE(0xffffffff, off + 76);
    dirBuf.writeUInt32LE(startSector >>> 0, off + 116);
    dirBuf.writeUInt32LE(streamSize, off + 120);
  };
  writeDirEntry(0, "Root Entry", 5, 0xfffffffe, 0);
  streamInfos.forEach((info, idx) => {
    writeDirEntry(idx + 1, info.name, 2, streamStarts[idx]!, info.declaredSize);
  });

  const header = Buffer.alloc(512, 0);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  header.writeUInt16LE(0x003e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(0, 40);
  header.writeUInt32LE(1, 44);
  header.writeUInt32LE(dirStart, 48);
  header.writeUInt32LE(0, 52);
  header.writeUInt32LE(4096, 56);
  header.writeUInt32LE(0xfffffffe, 60);
  header.writeUInt32LE(0, 64);
  header.writeUInt32LE(0xfffffffe, 68);
  header.writeUInt32LE(0, 72);
  for (let i = 0; i < 109; i++) {
    header.writeUInt32LE(i === 0 ? fatSectorId : 0xffffffff, 76 + i * 4);
  }

  const fatBuf = Buffer.alloc(SECTOR, 0xff);
  for (let i = 0; i < fat.length; i++) {
    fatBuf.writeUInt32LE(fat[i]!, i * 4);
  }
  return Buffer.concat([
    header,
    dirBuf,
    ...streamInfos.map((s) => s.content),
    fatBuf,
  ]);
}

function biffRecord(id: number, data: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(id, 0);
  header.writeUInt16LE(data.length, 2);
  return Buffer.concat([header, data]);
}

function xlUnicode(text: string, compressed = true): Buffer {
  if (compressed) {
    const buf = Buffer.alloc(3 + text.length);
    buf.writeUInt16LE(text.length, 0);
    buf[2] = 0;
    buf.write(text, 3, "latin1");
    return buf;
  }
  const buf = Buffer.alloc(3 + text.length * 2);
  buf.writeUInt16LE(text.length, 0);
  buf[2] = 1;
  buf.write(text, 3, "utf16le");
  return buf;
}

function buildXlsFixture(): Buffer {
  const dataStrings = ["Item", "Alpha", "中文", "Beta", "Formula Result"];
  const sstPayloadParts: Buffer[] = [];
  sstPayloadParts.push(xlUnicode(dataStrings[0]!));
  sstPayloadParts.push(xlUnicode(dataStrings[1]!));
  sstPayloadParts.push(xlUnicode(dataStrings[2]!, false));
  sstPayloadParts.push(xlUnicode(dataStrings[3]!));
  sstPayloadParts.push(xlUnicode(dataStrings[4]!));
  const sstHeader = Buffer.alloc(8);
  sstHeader.writeUInt32LE(dataStrings.length, 0);
  sstHeader.writeUInt32LE(dataStrings.length, 4);
  const sstData = Buffer.concat([sstHeader, ...sstPayloadParts]);

  const boundsheetData = (name: string, hidden: boolean): Buffer => {
    const nameBytes = Buffer.from(name, "latin1");
    const data = Buffer.alloc(8 + nameBytes.length);
    data.writeUInt32LE(0, 0);
    data.writeUInt16LE(hidden ? 1 : 0, 4);
    data[6] = nameBytes.length;
    data[7] = 0;
    nameBytes.copy(data, 8);
    return biffRecord(0x0085, data);
  };
  const bsData = boundsheetData("Data", false);
  const bsNotes = boundsheetData("Notes", false);

  const xf = (numFmtId: number): Buffer => {
    const data = Buffer.alloc(20);
    data.writeUInt16LE(numFmtId, 2);
    return biffRecord(0x00e0, data);
  };
  const codepage = Buffer.alloc(2);
  codepage.writeUInt16LE(65001, 0);
  const formatRecord = biffRecord(0x041e, Buffer.concat([Buffer.from([0xa4, 0x00]), xlUnicode("yyyy-mm-dd")]));
  const globalsRecords = [
    biffRecord(0x0809, Buffer.alloc(16)),
    biffRecord(0x0042, codepage),
    formatRecord,
    xf(0),
    xf(14),
    xf(164),
    bsData,
    bsNotes,
    biffRecord(0x00fc, sstData),
    biffRecord(0x000a, Buffer.alloc(0)),
  ];

  const dateSerial = excelDateSerial(2026, 12, 23, false);
  const sheetRecords = (rows: Buffer[]): Buffer => {
    return Buffer.concat([
      biffRecord(0x0809, Buffer.alloc(16)),
      ...rows,
      biffRecord(0x000a, Buffer.alloc(0)),
    ]);
  };
  const labelSst = (row: number, col: number, xfIdx: number, sstIdx: number): Buffer => {
    const data = Buffer.alloc(10);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xfIdx, 4);
    data.writeUInt32LE(sstIdx, 6);
    return biffRecord(0x00fd, data);
  };
  const numberCell = (row: number, col: number, xfIdx: number, value: number): Buffer => {
    const data = Buffer.alloc(14);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xfIdx, 4);
    data.writeDoubleLE(value, 6);
    return biffRecord(0x0203, data);
  };
  const rkCell = (row: number, col: number, xfIdx: number, rk: number): Buffer => {
    const data = Buffer.alloc(10);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xfIdx, 4);
    data.writeUInt32LE(rk >>> 0, 6);
    return biffRecord(0x027e, data);
  };
  const formulaNumericCell = (row: number, col: number, xfIdx: number, value: number): Buffer => {
    const data = Buffer.alloc(14);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xfIdx, 4);
    data.writeDoubleLE(value, 6);
    return biffRecord(0x0006, data);
  };
  const formulaStringCell = (row: number, col: number, xfIdx: number): Buffer => {
    const data = Buffer.alloc(14);
    data.writeUInt16LE(row, 0);
    data.writeUInt16LE(col, 2);
    data.writeUInt16LE(xfIdx, 4);
    data[6] = 0;
    data.writeUInt16LE(0xffff, 12);
    return biffRecord(0x0006, data);
  };

  const rkFloatBits = (value: number): number => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(value, 0);
    return b.readUInt32LE(4) & 0xfffffffc;
  };
  const dataSheet = sheetRecords([
    labelSst(0, 0, 0, 0),
    labelSst(0, 1, 0, 1),
    labelSst(0, 2, 0, 2),
    numberCell(0, 3, 1, dateSerial),
    labelSst(1, 0, 0, 3),
    rkCell(1, 1, 0, (42 << 2) | 2),
    numberCell(1, 2, 0, 3.5),
    formulaNumericCell(2, 0, 0, 99),
    formulaStringCell(2, 1, 0),
    biffRecord(0x0207, xlUnicode("Formula Result")),
    rkCell(3, 0, 0, rkFloatBits(-1.5)),
    rkCell(3, 1, 0, rkFloatBits(-42.25)),
  ]);
  const notesSheet = sheetRecords([labelSst(0, 0, 0, 0)]);

  const globalsLen = globalsRecords.reduce((acc, r) => acc + r.length, 0);
  const offsetData = globalsLen;
  const offsetNotes = globalsLen + dataSheet.length;
  bsData.writeUInt32LE(offsetData, 4);
  bsNotes.writeUInt32LE(offsetNotes, 4);
  const workbook = Buffer.concat([...globalsRecords, dataSheet, notesSheet]);
  return buildOle2Cfb([{ name: "Workbook", data: workbook }]);
}

function buildPptFixture(): Buffer {
  const record = (recType: number, data: Buffer, container = false): Buffer => {
    const header = Buffer.alloc(8);
    header.writeUInt16LE(container ? 0x000f : 0x0000, 0);
    header.writeUInt16LE(recType, 2);
    header.writeUInt32LE(data.length, 4);
    return Buffer.concat([header, data]);
  };
  const charsAtom = record(0x0fa0, Buffer.from("PPT First Slide 中文", "utf16le"));
  const bytesAtom = record(0x0fa8, Buffer.from("Second Bullet", "latin1"));
  const slide1 = record(0x03ee, Buffer.concat([charsAtom, bytesAtom]), true);
  const slide2 = record(
    0x03ee,
    record(0x0fa8, Buffer.from("PPT Second Slide", "latin1")),
    true,
  );
  return buildOle2Cfb([{ name: "PowerPoint Document", data: Buffer.concat([slide1, slide2]) }]);
}

function buildDocFixture(): Buffer {
  const wordDoc = Buffer.alloc(4096, 0);
  wordDoc.writeUInt16LE(0xa5ec, 0);
  wordDoc.writeUInt16LE(0x0200, 0x0a); // fWhichTblStm = 1Table

  const compressedText = "Hello DOC \r";
  const compressedBytes = Buffer.from(compressedText, "latin1");
  const compressedFc = 0x400;
  compressedBytes.copy(wordDoc, compressedFc);

  const unicodeText = "中文结束\r";
  const unicodeBytes = Buffer.from(unicodeText, "utf16le");
  const unicodeFc = 0x500;
  unicodeBytes.copy(wordDoc, unicodeFc);

  const pieceCount = 2;
  const cps = [0, compressedText.length, compressedText.length + unicodeText.length];
  const pcdt = Buffer.alloc(4 * (pieceCount + 1) + 8 * pieceCount);
  for (let i = 0; i <= pieceCount; i++) {
    pcdt.writeUInt32LE(cps[i]!, i * 4);
  }
  const pcdStart = (pieceCount + 1) * 4;
  pcdt.writeUInt32LE(((compressedFc * 2) | 0x40000000) >>> 0, pcdStart + 2);
  pcdt.writeUInt32LE(unicodeFc >>> 0, pcdStart + 8 + 2);

  const clx = Buffer.alloc(5 + pcdt.length);
  clx[0] = 0x02;
  clx.writeUInt32LE(pcdt.length, 1);
  pcdt.copy(clx, 5);
  const tableStream = Buffer.alloc(4096, 0);
  clx.copy(tableStream, 0);

  wordDoc.writeUInt32LE(0, 0x01a2);
  wordDoc.writeUInt32LE(clx.length, 0x01a6);

  return buildOle2Cfb([
    { name: "WordDocument", data: wordDoc },
    { name: "1Table", data: tableStream },
  ]);
}

function buildDocWithCompressedText(text: string): Buffer {
  const wordDoc = Buffer.alloc(4096, 0);
  wordDoc.writeUInt16LE(0xa5ec, 0);
  wordDoc.writeUInt16LE(0x0200, 0x0a);
  const compressedBytes = Buffer.from(text, "latin1");
  const compressedFc = 0x400;
  compressedBytes.copy(wordDoc, compressedFc);
  const pcdt = Buffer.alloc(4 * 2 + 8);
  pcdt.writeUInt32LE(0, 0);
  pcdt.writeUInt32LE(text.length, 4);
  pcdt.writeUInt32LE(((compressedFc * 2) | 0x40000000) >>> 0, 8 + 2);
  const clx = Buffer.alloc(5 + pcdt.length);
  clx[0] = 0x02;
  clx.writeUInt32LE(pcdt.length, 1);
  pcdt.copy(clx, 5);
  const tableStream = Buffer.alloc(4096, 0);
  clx.copy(tableStream, 0);
  wordDoc.writeUInt32LE(0, 0x01a2);
  wordDoc.writeUInt32LE(clx.length, 0x01a6);
  return buildOle2Cfb([
    { name: "WordDocument", data: wordDoc },
    { name: "1Table", data: tableStream },
  ]);
}

function buildEncryptedOleFixture(): Buffer {
  return buildOle2Cfb([
    { name: "EncryptedPackage", data: Buffer.from("encrypted-package-bytes", "latin1") },
    { name: "EncryptionInfo", data: Buffer.from("encryption-info", "latin1") },
  ]);
}

function excelDateSerial(year: number, month: number, day: number, date1904: boolean): number {
  if (date1904) {
    return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1904, 0, 1)) / 86_400_000);
  }
  const days = Math.round((Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 31)) / 86_400_000);
  return days >= 60 ? days + 1 : days;
}

function firstText(result: McpToolResult): string {
  const block = result.content[0];
  return block && block.type === "text" ? block.text : "";
}

function imageBlocks(result: McpToolResult): Array<{ type: "image"; data: string; mimeType: string }> {
  return result.content.filter(
    (block): block is { type: "image"; data: string; mimeType: string } => block.type === "image",
  );
}

function metaOf(result: McpToolResult): Record<string, any> {
  return (result._meta ?? {}) as Record<string, any>;
}

async function callReadDocument(
  path: string,
  args: Record<string, unknown> = {},
  context: { elevated?: boolean; signal?: AbortSignal } = {},
): Promise<McpToolResult> {
  return executeLocalMcpTool("read_document", { path, ...args }, context);
}

describe("Gemini MCP read_document & binary guards", () => {
  let workDir = "";
  let helperExecutable = HELPER_PATH;
  let previousHelperEnv: string | undefined;
  const fx: Record<string, string> = {};
  const pngBytes = makeSolidPng(4, 4, 30, 120, 210);
  const pngBase64 = pngBytes.toString("base64");
  const jpegBytes = Buffer.from(TINY_JPEG_BASE64, "base64");

  const filePath = (name: string): string => {
    const p = join(workDir, name);
    if (!fx[name]) fx[name] = p;
    return p;
  };

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "orbis-doc-tests-"));
    previousHelperEnv = process.env.ORBIS_DESKTOP_HELPER_PATH;
    if (process.platform === "darwin") {
      if (existsSync(HELPER_PATH)) {
        helperExecutable = HELPER_PATH;
      } else {
        helperExecutable = join(workDir, "orbis-desktop-helper");
        const macosDir = resolve(REPO_ROOT, "packages/windows-host/macos");
        const swiftSource = join(macosDir, "orbis-desktop-helper.swift");
        const stageDir = join(macosDir, "stage");
        const stageSources = (await readdir(stageDir))
          .filter((f) => f.endsWith(".swift"))
          .sort()
          .map((f) => join(stageDir, f));
        const targetArch = process.arch === "arm64" ? "arm64" : "x86_64";
        await execFileAsync(
          "/usr/bin/swiftc",
          ["-O", "-swift-version", "5", "-target", `${targetArch}-apple-macos12.0`, swiftSource, ...stageSources, "-o", helperExecutable],
          { timeout: 90_000 },
        );
      }
      process.env.ORBIS_DESKTOP_HELPER_PATH = helperExecutable;
    }

    // --- PDF fixtures -------------------------------------------------------
    await writeFile(filePath("classic.pdf"), buildClassicFixturePdf());
    await writeFile(filePath("xref-stream.pdf"), buildXrefStreamFixturePdf());
    await writeFile(filePath("encrypted.pdf"), buildEncryptedPdf());
    await writeFile(
      filePath("multipage.pdf"),
      buildManyPagePdf(
        Array.from({ length: 12 }, (_, idx) => `This is page ${idx + 1} of a long PDF document with selectable text.`),
        "Long PDF Fixture",
      ),
    );
    await writeFile(filePath("noise.pdf"), buildNoisePdf(2));

    if (process.platform === "darwin") {
      const swiftScript = [
        "import Foundation",
        "import AppKit",
        "import CoreGraphics",
        "import CoreText",
        "",
        "let outPath = CommandLine.arguments[1]",
        "let width = 1600, height = 1200",
        "let cs = CGColorSpaceCreateDeviceRGB()",
        "let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!",
        "ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))",
        "ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))",
        "let lines = [\"ORBIS OCR 2026\", \"端侧视觉测试\"]",
        "var y = 720.0",
        "for text in lines {",
        "  let attr = NSAttributedString(string: text, attributes: [.font: NSFont.boldSystemFont(ofSize: 128), .foregroundColor: NSColor.black])",
        "  let line = CTLineCreateWithAttributedString(attr)",
        "  let b = CTLineGetBoundsWithOptions(line, [.useGlyphPathBounds])",
        "  ctx.textPosition = CGPoint(x: (CGFloat(width) - b.width) / 2.0, y: CGFloat(y))",
        "  CTLineDraw(line, ctx)",
        "  y -= 200",
        "}",
        "let img = ctx.makeImage()!",
        "let rep = NSBitmapImageRep(cgImage: img)",
        "let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.92])!",
        "try data.write(to: URL(fileURLWithPath: outPath))",
      ].join("\n");
      const swiftPath = join(workDir, "render-scan.swift");
      const scanJpegPath = join(workDir, "scan-page.jpg");
      await writeFile(swiftPath, swiftScript, "utf8");
      await execFileAsync("/usr/bin/swift", [swiftPath, scanJpegPath], { timeout: 60_000 });
      const scanJpeg = await readFile(scanJpegPath);
      await writeFile(filePath("scanned.pdf"), buildScannedPdf(scanJpeg));
    }

    // --- DOCX fixture -------------------------------------------------------
    const docxDocumentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Plan</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Scope</w:t></w:r></w:p>
    <w:p>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r>
      <w:r><w:t> </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>Italic</w:t></w:r>
      <w:r><w:t> </w:t></w:r>
      <w:r><w:rPr><w:rFonts w:ascii="Consolas"/></w:rPr><w:t>code()</w:t></w:r>
    </w:p>
    <w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>Orbis Site</w:t></w:r></w:hyperlink></w:p>
    <w:p>
      <w:commentRangeStart w:id="0"/>
      <w:r><w:t>Reviewed clause</w:t></w:r>
      <w:commentRangeEnd w:id="0"/>
      <w:r><w:commentReference w:id="0"/></w:r>
    </w:p>
    <w:p>
      <w:ins w:author="Alice" w:date="2026-01-01"><w:r><w:t>Inserted text</w:t></w:r></w:ins>
      <w:r><w:t> </w:t></w:r>
      <w:del w:author="Bob" w:date="2026-01-02"><w:r><w:delText>Deleted text</w:delText></w:r></w:del>
    </w:p>
    <w:tbl>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged Header</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImage"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
  </w:body>
</w:document>`;
    const docxRels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/orbis?x=1&amp;y=2" TargetMode="External"/>
  <Relationship Id="rIdImage" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
  <Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;
    const docxComments = `<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="0" w:author="Reviewer" w:date="2026-01-03"><w:p><w:r><w:t>Needs revision</w:t></w:r></w:p></w:comment></w:comments>`;
    const docxHeader = `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Confidential Draft</w:t></w:r></w:p></w:hdr>`;
    const docxFooter = `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Page 1</w:t></w:r></w:p></w:ftr>`;
    const docxCore = `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>DOCX Plan</dc:title><dc:creator>QA Bot</dc:creator></cp:coreProperties>`;
    await writeFile(
      filePath("sample.docx"),
      buildZip([
        { name: "docProps/core.xml", data: docxCore },
        { name: "word/document.xml", data: docxDocumentXml },
        { name: "word/_rels/document.xml.rels", data: docxRels },
        { name: "word/comments.xml", data: docxComments },
        { name: "word/header1.xml", data: docxHeader },
        { name: "word/footer1.xml", data: docxFooter },
        { name: "word/media/image1.png", data: pngBytes, store: true },
      ]),
    );

    // --- XLSX fixture -------------------------------------------------------
    const sstXlsx = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Metric</t></si>
      <si><t>Revenue</t></si>
      <si><t>Row1</t><rPh sb="0" eb="4"><t>IGNORED_PHONETIC</t></rPh></si>
      <si><t>Row2</t></si>
      <si><t>Row3</t></si>
      <si><t>Row4</t></si>
      <si><t>Row5</t></si>
    </sst>`;
    const xlsxStyles = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>
      <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>
    </styleSheet>`;
    const dateSerial1900 = excelDateSerial(2026, 12, 23, false);
    const summarySheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1">
        <c r="A1" t="s"><v>0</v></c>
        <c r="B1" t="s"><v>1</v></c>
        <c r="C1" t="inlineStr"><is><t>Date</t></is></c>
      </row>
      <row r="2">
        <c r="A2" t="inlineStr"><is><t>Inline Note</t></is></c>
        <c r="B2"><v>12500</v></c>
        <c r="C2" s="1"><v>${dateSerial1900}</v></c>
      </row>
      <row r="3">
        <c r="A3" t="s"><v>0</v></c>
        <c r="B3"><f>SUM(B2:B2)</f><v>12500</v></c>
      </row>
    </sheetData></worksheet>`;
    const metricsRows = [
      `<row r="1"><c r="A1" t="inlineStr"><is><t>Row</t></is></c></row>`,
      ...Array.from({ length: 5 }, (_, idx) => {
        const rowNum = idx + 2;
        const sstIdx = idx + 2;
        return `<row r="${rowNum}"><c r="A${rowNum}" t="s"><v>${sstIdx}</v></c></row>`;
      }),
    ].join("");
    const metricsSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${metricsRows}</sheetData></worksheet>`;
    const hiddenSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Hidden Secret</t></is></c></row></sheetData></worksheet>`;
    const xlsxWorkbook = `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <workbookPr date1904="0"/>
      <sheets>
        <sheet name="Summary" sheetId="1" r:id="rId1"/>
        <sheet name="Metrics" sheetId="2" r:id="rId2"/>
        <sheet name="HiddenData" sheetId="3" r:id="rId3" state="hidden"/>
      </sheets>
    </workbook>`;
    const xlsxWorkbookRels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/>
    </Relationships>`;
    const xlsxZipEntries: ZipFixtureEntry[] = [
      { name: "xl/workbook.xml", data: xlsxWorkbook },
      { name: "xl/_rels/workbook.xml.rels", data: xlsxWorkbookRels },
      { name: "xl/sharedStrings.xml", data: sstXlsx },
      { name: "xl/styles.xml", data: xlsxStyles },
      { name: "xl/worksheets/sheet1.xml", data: summarySheet },
      { name: "xl/worksheets/sheet2.xml", data: metricsSheet },
      { name: "xl/worksheets/sheet3.xml", data: hiddenSheet },
    ];
    await writeFile(filePath("sample.xlsx"), buildZip(xlsxZipEntries));

    const dateSerial1904 = excelDateSerial(2026, 12, 23, true);
    const xlsx1904 = buildZip([
      {
        name: "xl/workbook.xml",
        data: `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
      },
      { name: "xl/styles.xml", data: xlsxStyles },
      {
        name: "xl/worksheets/sheet1.xml",
        data: `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"><v>${dateSerial1904}</v></c></row></sheetData></worksheet>`,
      },
    ]);
    await writeFile(filePath("dated1904.xlsx"), xlsx1904);

    // --- PPTX fixture -------------------------------------------------------
    const chartXml = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <c:chart>
        <c:title><c:tx><c:rich><a:p><a:r><a:t>Quarterly Sales</a:t></a:r></a:p></c:rich></c:tx></c:title>
        <c:plotArea><c:barChart><c:ser>
          <c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>Revenue</c:v></c:pt></c:strCache></c:strRef></c:tx>
          <c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat>
          <c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>100</c:v></c:pt><c:pt idx="1"><c:v>250</c:v></c:pt></c:numCache></c:numRef></c:val>
        </c:ser></c:barChart></c:plotArea>
      </c:chart>
    </c:chartSpace>`;
    const slide2Xml = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">
      <p:cSld><p:spTree>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
          <p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide Two First In Order</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="100"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
          <p:txBody><a:bodyPr/>
            <a:p><a:pPr lvl="0"/><a:r><a:t>Bullet One</a:t></a:r></a:p>
            <a:p><a:pPr lvl="1"/><a:r><a:t>Sub Bullet</a:t></a:r></a:p>
          </p:txBody>
        </p:sp>
        <p:graphicFrame>
          <p:nvGraphicFramePr><p:cNvPr id="4" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
          <p:xfrm><a:off x="0" y="200"/><a:ext cx="100" cy="100"/></p:xfrm>
          <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic>
        </p:graphicFrame>
        <p:pic>
          <p:nvPicPr><p:cNvPr id="5" name="Image"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
          <p:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
          <p:spPr><a:xfrm><a:off x="0" y="300"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
        </p:pic>
      </p:spTree></p:cSld>
    </p:sld>`;
    const slide1Xml = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
      <p:cSld><p:spTree>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
          <p:txBody><a:bodyPr/><a:p><a:r><a:t>Slide One Original</a:t></a:r></a:p></p:txBody>
        </p:sp>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
          <p:spPr><a:xfrm><a:off x="0" y="100"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr>
          <p:txBody><a:bodyPr/><a:p><a:pPr lvl="0"/><a:r><a:t>Legacy content</a:t></a:r></a:p></p:txBody>
        </p:sp>
      </p:spTree></p:cSld>
    </p:sld>`;
    const notesSlide2 = `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Remember the speaker note</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
    const pptxZip = buildZip([
      {
        name: "ppt/presentation.xml",
        data: `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>`,
      },
      { name: "ppt/slides/slide1.xml", data: slide1Xml },
      {
        name: "ppt/slides/_rels/slide1.xml.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
      },
      { name: "ppt/slides/slide2.xml", data: slide2Xml },
      {
        name: "ppt/slides/_rels/slide2.xml.rels",
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/><Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>`,
      },
      { name: "ppt/charts/chart1.xml", data: chartXml },
      { name: "ppt/notesSlides/notesSlide2.xml", data: notesSlide2 },
      { name: "ppt/media/image1.png", data: pngBytes, store: true },
    ]);
    await writeFile(filePath("slides.pptx"), pptxZip);

    // --- ODF & EPUB fixtures ------------------------------------------------
    const odtMeta = `<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta><dc:title>ODT Meta Title</dc:title><dc:creator>ODT Author</dc:creator></office:meta></office:document-meta>`;
    const odtContent = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <office:body><office:text>
        <text:h text:outline-level="1">ODT Title</text:h>
        <text:p>Paragraph with <text:a xlink:href="https://example.com/odt">ODT link</text:a>.<office:annotation><dc:creator>Reviewer</dc:creator><text:p>Check wording</text:p></office:annotation></text:p>
        <text:list><text:list-item><text:p>Bullet A</text:p></text:list-item><text:list-item><text:p>Bullet B</text:p></text:list-item></text:list>
        <table:table>
          <table:table-row><table:table-cell><text:p>Col1</text:p></table:table-cell><table:table-cell><text:p>Col2</text:p></table:table-cell></table:table-row>
          <table:table-row><table:table-cell><text:p>Val1</text:p></table:table-cell><table:table-cell><text:p>Val2</text:p></table:table-cell></table:table-row>
        </table:table>
      </office:text></office:body>
    </office:document-content>`;
    await writeFile(
      filePath("sample.odt"),
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.text", store: true },
        { name: "meta.xml", data: odtMeta },
        { name: "content.xml", data: odtContent },
      ]),
    );

    const odsContent = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet>
        <table:table table:name="CalcOne">
          <table:table-row>
            <table:table-cell office:value-type="string"><text:p>Item</text:p></table:table-cell>
            <table:table-cell office:value-type="string"><text:p>Value</text:p></table:table-cell>
            <table:table-cell table:formula="of:=SUM([.B2:.B3])" office:value-type="float" office:value="30"><text:p>30</text:p></table:table-cell>
            <table:table-cell table:number-columns-repeated="65535"/>
          </table:table-row>
          <table:table-row>
            <table:table-cell office:value-type="string"><text:p>A</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="10"><text:p>10</text:p></table:table-cell>
            <table:table-cell table:number-columns-repeated="65535"/>
          </table:table-row>
          <table:table-row>
            <table:table-cell office:value-type="string"><text:p>B</text:p></table:table-cell>
            <table:table-cell office:value-type="float" office:value="20"><text:p>20</text:p></table:table-cell>
            <table:table-cell table:number-columns-repeated="65535"/>
          </table:table-row>
        </table:table>
        <table:table table:name="SecondSheet">
          <table:table-row><table:table-cell><text:p>Second</text:p></table:table-cell></table:table-row>
        </table:table>
      </office:spreadsheet></office:body>
    </office:document-content>`;
    await writeFile(
      filePath("sample.ods"),
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", store: true },
        { name: "content.xml", data: odsContent },
      ]),
    );

    const odpContent = `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:presentation>
        <draw:page draw:name="Slide One">
          <draw:frame presentation:class="title"><draw:text-box><text:p>ODP Agenda</text:p></draw:text-box></draw:frame>
          <draw:frame presentation:class="outline"><draw:text-box><text:p>First point</text:p></draw:text-box></draw:frame>
          <presentation:notes><draw:page draw:name="Notes Page"><draw:frame><draw:text-box><text:p>Speaker note alpha</text:p></draw:text-box></draw:frame></draw:page></presentation:notes>
        </draw:page>
        <draw:page draw:name="Slide Two">
          <draw:frame presentation:class="title"><draw:text-box><text:p>ODP Closing</text:p></draw:text-box></draw:frame>
          <draw:frame><draw:text-box><text:p>Thanks</text:p></draw:text-box></draw:frame>
        </draw:page>
      </office:presentation></office:body>
    </office:document-content>`;
    await writeFile(
      filePath("sample.odp"),
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.presentation", store: true },
        { name: "content.xml", data: odpContent },
      ]),
    );

    const epubContainer = `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
    const epubOpf = `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB Sample</dc:title><dc:creator>EPUB Author</dc:creator></metadata>
      <manifest>
        <item id="nav" href="text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
        <item id="img1" href="images/fig.png" media-type="image/png"/>
      </manifest>
      <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
    </package>`;
    const epubNav = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">Chapter One</a></li><li><a href="ch2.xhtml">Chapter Two</a></li></ol></nav></body></html>`;
    const epubCh1 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One Heading</h1><p>First chapter text with <img src="../images/fig.png" alt="Figure"/> inline image.</p></body></html>`;
    const epubCh2 = `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter Two Heading</h1><p>Second chapter body.</p></body></html>`;
    await writeFile(
      filePath("sample.epub"),
      buildZip([
        { name: "mimetype", data: "application/epub+zip", store: true },
        { name: "META-INF/container.xml", data: epubContainer },
        { name: "OEBPS/content.opf", data: epubOpf },
        { name: "OEBPS/text/nav.xhtml", data: epubNav },
        { name: "OEBPS/text/ch1.xhtml", data: epubCh1 },
        { name: "OEBPS/text/ch2.xhtml", data: epubCh2 },
        { name: "OEBPS/images/fig.png", data: pngBytes, store: true },
      ]),
    );

    // --- Legacy OLE2 / RTF / iWork / notebook / web / delimited ------------
    await writeFile(filePath("legacy.xls"), buildXlsFixture());
    await writeFile(filePath("legacy.ppt"), buildPptFixture());
    await writeFile(filePath("legacy.doc"), buildDocFixture());
    const encryptedOle = buildEncryptedOleFixture();
    await writeFile(filePath("encrypted-ole.docx"), encryptedOle);
    await writeFile(filePath("encrypted-ole.xls"), encryptedOle);

    const rtfFixture = [
      "{\\rtf1\\ansi\\ansicpg936\\deff0{\\*\\fonttbl{\\f0 Arial;}}",
      "\\f0 \\'d6\\'d0\\'ce\\'c4 and \\uc1\\u27979? end.\\par",
      "\\trowd\\cellx1000\\cellx2000 Header1\\cell Header2\\cell\\row",
      "\\trowd\\cellx1000\\cellx2000 A\\cell B\\cell\\row",
      "}",
    ].join("");
    await writeFile(filePath("sample.rtf"), rtfFixture, "latin1");

    const previewPdf = buildManyPagePdf(["Pages Preview Content 2026 for bundle testing."], "Pages Preview");
    await writeFile(
      filePath("Sample.pages"),
      buildZip([
        { name: "Index/Document.iwa", data: Buffer.from("fake-iwa-data", "latin1"), store: true },
        { name: "QuickLook/Preview.pdf", data: previewPdf, store: true },
      ]),
    );
    const bundleDir = join(workDir, "Bundle.pages");
    await mkdir(join(bundleDir, "QuickLook"), { recursive: true });
    await mkdir(join(bundleDir, "Index"), { recursive: true });
    await writeFile(join(bundleDir, "QuickLook", "Preview.pdf"), previewPdf);
    await writeFile(join(bundleDir, "Index", "Document.iwa"), Buffer.from("fake-iwa", "latin1"));
    fx["bundle-dir"] = bundleDir;

    await writeFile(
      filePath("Modern.pages"),
      buildZip([
        { name: "Index/Document.iwa", data: Buffer.from("modern-iwa-only", "latin1"), store: true },
        { name: "QuickLook/Thumbnail.jpg", data: jpegBytes, store: true },
      ]),
    );

    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { kernelspec: { language: "python" }, title: "Notebook Demo" },
      cells: [
        { cell_type: "markdown", metadata: {}, source: ["# Demo Notebook\n", "Intro paragraph"] },
        {
          cell_type: "code",
          metadata: {},
          source: ["print('\\u001b[31mred\\u001b[0m output')\n"],
          outputs: [
            {
              output_type: "stream",
              name: "stdout",
              text: ["\u001b[31mCOLOR\u001b[0m clean output\n"],
            },
          ],
        },
        {
          cell_type: "code",
          metadata: {},
          source: "display(fig)\n",
          outputs: [
            {
              output_type: "display_data",
              data: {
                "image/png": pngBase64,
                "text/plain": "<Figure>",
              },
            },
          ],
        },
      ],
    };
    await writeFile(filePath("sample.ipynb"), JSON.stringify(notebook, null, 2), "utf8");

    await writeFile(
      filePath("sample.html"),
      `<!DOCTYPE html><html><head><title>HTML Report</title><style>.x{color:red}</style><script>alert("script-secret")</script></head><body><h1>HTML Heading</h1><p>Hello <a href="https://example.com/html">Example</a></p><img src="data:image/png;base64,${pngBase64}" alt="Inline"></body></html>`,
      "utf8",
    );

    const mhtml = [
      "From: <Saved by Blink>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/related; boundary="----OrbisBoundary"',
      "",
      "------OrbisBoundary",
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      '<html><head><title>MHTML Report</title></head><body><h1>MHTML Report</h1><p>Body =E4=B8=AD=E6=96=87 and <img src=3D"cid:logo1"></p></body></html>',
      "",
      "------OrbisBoundary",
      "Content-Type: image/png",
      "Content-ID: <logo1>",
      "Content-Transfer-Encoding: base64",
      "",
      pngBase64,
      "",
      "------OrbisBoundary",
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "",
      "------OrbisBoundary--",
      "",
    ].join("\n");
    await writeFile(filePath("sample.mhtml"), mhtml, "utf8");

    const subject = "测试邮件 Report";
    const subjectEncoded = `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
    const eml = [
      `From: Alice <alice@example.com>`,
      `To: Bob <bob@example.com>`,
      `Subject: ${subjectEncoded}`,
      "Date: Wed, 23 Dec 2026 12:00:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="mix-boundary"',
      "",
      "--mix-boundary",
      'Content-Type: multipart/related; boundary="rel-boundary"',
      "",
      "--rel-boundary",
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      '<html><body><h1>Email Title</h1><p>Body =E4=B8=AD=E6=96=87 text <img src=3D"cid:inline1"></p></body></html>',
      "",
      "--rel-boundary",
      "Content-Type: image/png",
      "Content-ID: <inline1>",
      'Content-Disposition: inline; filename="chart.png"',
      "Content-Transfer-Encoding: base64",
      "",
      pngBase64,
      "",
      "--rel-boundary--",
      "",
      "--mix-boundary",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="invoice.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0xLjQK",
      "",
      "--mix-boundary--",
      "",
    ].join("\n");
    await writeFile(filePath("sample.eml"), eml, "utf8");

    await writeFile(
      filePath("gb18030.csv"),
      Buffer.from("d0d5c3fb2cb3c7cad00ad5c5c8fd2cb1b1bea90a", "hex"),
    );
    await writeFile(
      filePath("multiline.csv"),
      'id,note\n1,"line one\nline two"\n2,plain\n',
      "utf8",
    );
    await writeFile(filePath("table.tsv"), "Name\tScore\nAlice\t95\nBob\t88\n", "utf8");

    // --- read_file guard fixtures ------------------------------------------
    await writeFile(filePath("sample.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1");
    await writeFile(
      filePath("guard.epub"),
      buildZip([{ name: "mimetype", data: "application/epub+zip", store: true }]),
    );
    const iworkZip = buildZip([
      { name: "QuickLook/Preview.pdf", data: previewPdf, store: true },
    ]);
    await writeFile(filePath("zip-sample.pages"), iworkZip);
    await writeFile(filePath("sample.png"), pngBytes);
    await writeFile(filePath("generic.bin"), Buffer.from([0x41, 0x00, 0x42, 0x43, 0x00, 0x44]));
    await writeFile(filePath("fake.txt"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1");
    const iworkReadFileDir = join(workDir, "ReadFileBundle.pages");
    await mkdir(iworkReadFileDir, { recursive: true });
    await writeFile(join(iworkReadFileDir, "dummy.txt"), "x");
    fx["read-file-pages-dir"] = iworkReadFileDir;

    const utf16Text = "第一行 Hello\n第二行 World\n第三行 Orbis\n";
    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, "utf16le")]);
    await writeFile(filePath("utf16le.txt"), utf16Le);
    const leNoBom = Buffer.from(utf16Text, "utf16le");
    const utf16Be = Buffer.alloc(2 + leNoBom.length);
    utf16Be[0] = 0xfe;
    utf16Be[1] = 0xff;
    for (let i = 0; i < leNoBom.length; i += 2) {
      utf16Be[2 + i] = leNoBom[i + 1]!;
      utf16Be[2 + i + 1] = leNoBom[i]!;
    }
    await writeFile(filePath("utf16be.txt"), utf16Be);

    const plainTextFixtures: Record<string, string> = {
      "plain-ipynb.ipynb": '{"cells": [], "nbformat": 4, "nbformat_minor": 5}\n',
      "plain-html.html": "<html><body>plain html</body></html>\n",
      "plain-eml.eml": "Subject: plain eml\n\nbody text\n",
      "plain-csv.csv": "a,b\n1,2\n",
      "plain-tsv.tsv": "a\tb\n1\t2\n",
    };
    for (const [name, text] of Object.entries(plainTextFixtures)) {
      await writeFile(filePath(name), text, "utf8");
    }
  }, 120_000);

  afterAll(async () => {
    if (previousHelperEnv === undefined) delete process.env.ORBIS_DESKTOP_HELPER_PATH;
    else process.env.ORBIS_DESKTOP_HELPER_PATH = previousHelperEnv;
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }, 30_000);

  // -------------------------------------------------------------------------
  // Tool contract & ADR-0129
  // -------------------------------------------------------------------------

  it("registers read_document with the ADR-0134 read-only annotations and period-safe description", () => {
    const def = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "read_document");
    expect(def).toBeDefined();
    expect(def?.annotations.readOnlyHint).toBe(true);
    expect(def?.annotations.destructiveHint).toBe(false);
    expect(def?.annotations.idempotentHint).toBe(true);
    expect(def?.annotations.openWorldHint).toBe(false);
    expect(def?.inputSchema.required).toEqual(["path"]);
    expect(def?.inputSchema.properties.mode.enum).toEqual(["auto", "toc", "text", "visual", "hybrid"]);

    const description = def!.description;
    const firstPeriodIdx = description.indexOf(".");
    expect(firstPeriodIdx).toBeGreaterThan(80);
    const firstSentence = description.slice(0, firstPeriodIdx);
    expect(firstSentence).not.toContain(".");
    expect(BOT_FOREMAN_TOOL_NAMES.has("read_document")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // DOC-MCP-01 read_file guard + UTF-16 BOM decode
  // -------------------------------------------------------------------------

  it("rejects rich documents, images, binaries, and disguised magic bytes in default read_file", async () => {
    const richFixtures = [
      ["sample.pdf", /PDF rich document/i],
      ["sample.docx", /DOCX rich document/i],
      ["sample.xlsx", /XLSX rich document/i],
      ["slides.pptx", /PPTX rich document/i],
      ["sample.odt", /ODT rich document/i],
      ["legacy.doc", /DOC rich document/i],
      ["sample.rtf", /RTF rich document/i],
      ["guard.epub", /EPUB rich document/i],
      ["zip-sample.pages", /PAGES rich document/i],
    ] as const;
    for (const [name, pattern] of richFixtures) {
      const res = await executeLocalMcpTool("read_file", { path: fx[name] ?? join(workDir, name) });
      expect(res.isError, name).toBe(true);
      expect(firstText(res), name).toMatch(pattern);
      expect(firstText(res), name).toContain("read_document");
    }

    const pagesDirRes = await executeLocalMcpTool("read_file", { path: fx["read-file-pages-dir"]! });
    expect(pagesDirRes.isError).toBe(true);
    expect(firstText(pagesDirRes)).toContain("Apple iWork package bundle");
    expect(firstText(pagesDirRes)).toContain("read_document");

    const pngRes = await executeLocalMcpTool("read_file", { path: fx["sample.png"]! });
    expect(pngRes.isError).toBe(true);
    expect(firstText(pngRes)).toContain("raster image");
    expect(firstText(pngRes)).toContain("read_image");

    const binRes = await executeLocalMcpTool("read_file", { path: fx["generic.bin"]! });
    expect(binRes.isError).toBe(true);
    expect(firstText(binRes)).toMatch(/binary/i);
    expect(firstText(binRes)).toContain('encoding=\'base64\'');

    const fakeTxtRes = await executeLocalMcpTool("read_file", { path: fx["fake.txt"]! });
    expect(fakeTxtRes.isError).toBe(true);
    expect(firstText(fakeTxtRes)).toContain("PDF rich document");
    expect(firstText(fakeTxtRes)).toContain("read_document");
  });

  it("reads binary/PDF/PNG files with read_file encoding=base64", async () => {
    for (const name of ["sample.pdf", "sample.png", "generic.bin"]) {
      const target = fx[name]!;
      const raw = await readFile(target);
      const res = await executeLocalMcpTool("read_file", { path: target, encoding: "base64" });
      expect(res.isError, name).toBeFalsy();
      expect(firstText(res)).toBe(raw.toString("base64"));
      expect(metaOf(res).sha256).toBe(createHash("sha256").update(raw).digest("hex"));
    }
  });

  it("transparently decodes UTF-16LE and UTF-16BE BOM text with slicing and raw SHA-256 metadata", async () => {
    for (const [name, encoding] of [
      ["utf16le.txt", "utf-16le"],
      ["utf16be.txt", "utf-16be"],
    ] as const) {
      const target = fx[name]!;
      const raw = await readFile(target);
      const res = await executeLocalMcpTool("read_file", {
        path: target,
        start_line: 2,
        end_line: 3,
        include_metadata: true,
      });
      expect(res.isError, name).toBeFalsy();
      const text = firstText(res);
      expect(text).not.toContain("\u0000");
      const parsed = JSON.parse(text) as {
        content: string;
        detected_encoding: string;
        sha256: string;
        total_lines: number;
        start_line: number;
        end_line: number;
      };
      expect(parsed.content).toBe("第二行 World\n第三行 Orbis");
      expect(parsed.content).not.toContain("\u0000");
      expect(parsed.detected_encoding).toBe(encoding);
      expect(parsed.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
      expect(metaOf(res).detected_encoding).toBe(encoding);
      expect(parsed.total_lines).toBe(4);
      expect(parsed.start_line).toBe(2);
      expect(parsed.end_line).toBe(3);
    }
  });

  it("still reads text-based structured formats normally through read_file", async () => {
    for (const name of [
      "plain-ipynb.ipynb",
      "plain-html.html",
      "plain-eml.eml",
      "plain-csv.csv",
      "plain-tsv.tsv",
    ]) {
      const target = fx[name]!;
      const raw = await readFile(target, "utf8");
      const res = await executeLocalMcpTool("read_file", { path: target });
      expect(res.isError, name).toBeFalsy();
      expect(firstText(res)).toBe(raw);
    }
  });

  // -------------------------------------------------------------------------
  // PDF pure TS + native macOS helper / Vision OCR
  // -------------------------------------------------------------------------

  it("parses classic PDF with CJK ToUnicode CMap, UTF-16BE title, outlines, and positioned columns", async () => {
    const buf = await readFile(fx["classic.pdf"]!);
    const doc = parsePdfPureTs(buf);
    expect(doc.pageCount).toBe(3);
    expect(doc.title).toBe("中文文档");
    expect(doc.author).toBe("Orbis QA");
    expect(doc.subject).toBe("PDF Fixture");
    expect(doc.outline).toHaveLength(2);
    expect(doc.outline[0]).toMatchObject({ title: "Chapter One", page: 1, level: 1 });
    expect(doc.outline[1]).toMatchObject({ title: "Second Chapter", page: 2, level: 1 });
    expect(doc.pages[0]!.text).toContain("Quarterly Report 2026");
    expect(doc.pages[0]!.text).toMatch(/Region\s+Revenue/);
    expect(doc.pages[0]!.text).toMatch(/APAC\s+12500/);
    expect(doc.pages[1]!.text).toContain("Second page contains selectable text");
    expect(doc.pages[1]!.text).toContain("中文");
    expect(doc.pages[2]!.text).toContain("Third page final content for selector test");
  });

  it("parses PDF 1.5+ xref streams and compressed /ObjStm object streams", async () => {
    const buf = await readFile(fx["xref-stream.pdf"]!);
    const doc = parsePdfPureTs(buf);
    expect(doc.pageCount).toBe(1);
    expect(doc.pages[0]!.text).toContain("XRef Stream Page Text 2026");

    const res = await callReadDocument(fx["xref-stream.pdf"]!, { mode: "text" });
    expect(res.isError).toBeFalsy();
    expect(firstText(res)).toContain("XRef Stream Page Text 2026");
    expect(metaOf(res).format).toBe("pdf");
  });

  it("supports pages selector, nextPages, and toc/text modes through read_document", async () => {
    const tocRes = await callReadDocument(fx["classic.pdf"]!, { mode: "toc" });
    expect(tocRes.isError).toBeFalsy();
    expect(metaOf(tocRes).total_pages).toBe(3);
    expect(metaOf(tocRes).outline).toEqual([
      { title: "Chapter One", page: 1, level: 1 },
      { title: "Second Chapter", page: 2, level: 1 },
    ]);
    expect(firstText(tocRes)).toContain("## Outline");
    expect(firstText(tocRes)).toContain("Chapter One");
    expect(firstText(tocRes)).not.toContain("Third page final content");

    const sliceRes = await callReadDocument(fx["classic.pdf"]!, { mode: "text", pages: "2-3" });
    expect(sliceRes.isError).toBeFalsy();
    expect(metaOf(sliceRes).returned_pages).toEqual([2, 3]);
    expect(metaOf(sliceRes).next_pages).toBeUndefined();
    const sliceText = firstText(sliceRes);
    expect(sliceText).toContain("Second page contains selectable text");
    expect(sliceText).toContain("Third page final content");
    expect(sliceText).not.toContain("Quarterly Report 2026");

    const longRes = await callReadDocument(fx["multipage.pdf"]!, { mode: "auto" });
    expect(longRes.isError).toBeFalsy();
    expect(metaOf(longRes).total_pages).toBe(12);
    expect(metaOf(longRes).returned_pages).toEqual([1, 2, 3, 4, 5]);
    expect(metaOf(longRes).next_pages).toBe("6-12");
    expect(firstText(longRes)).toContain("This is page 5 of a long PDF");
  });

  it("rejects password-protected /Encrypt PDFs with a clear error", async () => {
    const buf = await readFile(fx["encrypted.pdf"]!);
    expect(() => parsePdfPureTs(buf)).toThrow(/password-protected \/ encrypted/i);
    const res = await callReadDocument(fx["encrypted.pdf"]!, { mode: "text" });
    expect(res.isError).toBe(true);
    expect(firstText(res)).toMatch(/password-protected|encrypted/i);
  });

  it.skipIf(process.platform !== "darwin")(
    "uses native PDFKit rendering + Vision OCR for image-only scanned pages",
    async () => {
      const scanned = fx["scanned.pdf"]!;
      const autoRes = await callReadDocument(scanned, { mode: "auto" });
      expect(autoRes.isError).toBeFalsy();
      const autoText = firstText(autoRes);
      expect(autoText).toContain("Orbis Vector Report 2026");
      const [page1Segment, page2Segment = ""] = autoText.split("<!-- Page 2 / 2 -->");
      expect(page1Segment).not.toContain("[OCR]");
      expect(page2Segment).toContain("[OCR]");
      expect(page2Segment.toUpperCase()).toContain("ORBIS");
      expect(page2Segment).toContain("2026");
      const autoImages = imageBlocks(autoRes);
      expect(autoImages).toHaveLength(1);
      expect(autoImages[0]!.mimeType).toBe("image/jpeg");
      expect(Buffer.from(autoImages[0]!.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
      expect(metaOf(autoRes).visual_mode).toBe("native_pdf_raster");
      expect(metaOf(autoRes).image_count).toBe(1);

      const visualRes = await callReadDocument(scanned, { mode: "visual", pages: "2" });
      expect(visualRes.isError).toBeFalsy();
      const visualText = firstText(visualRes);
      expect(visualText).toContain("[OCR]");
      expect(visualText.toUpperCase()).toContain("ORBIS");
      const visualImages = imageBlocks(visualRes);
      expect(visualImages).toHaveLength(1);
      expect(visualImages[0]!.mimeType).toBe("image/jpeg");
      const renderedJpeg = Buffer.from(visualImages[0]!.data, "base64");
      expect(renderedJpeg.length).toBeGreaterThan(1000);
      expect(metaOf(visualRes).visual_mode).toBe("native_pdf_raster");

      await writeFile(join(workDir, "qa-rendered-pdf-page.jpg"), renderedJpeg);

      // Verify the helper's PNG encoding path as well.
      const reqPath = join(workDir, "png-render-request.json");
      await writeFile(
        reqPath,
        JSON.stringify({
          path: scanned,
          pages: [2],
          renderImages: true,
          maxDimension: 800,
          format: "png",
          quality: 90,
          ocr: "off",
        }),
      );
      const { stdout } = await execFileAsync(helperExecutable, ["--pdf-op", reqPath], {
        timeout: 25_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      const helperJson = JSON.parse(stdout) as {
        ok: boolean;
        pages: Array<{ mimeType: string; imageBase64: string }>;
      };
      expect(helperJson.ok).toBe(true);
      expect(helperJson.pages[0]!.mimeType).toBe("image/png");
      expect(Buffer.from(helperJson.pages[0]!.imageBase64, "base64").subarray(0, 8).toString("hex")).toBe(
        "89504e470d0a1a0a",
      );
    },
    45_000,
  );

  it.skipIf(process.platform !== "darwin")(
    "enforces the 2.4 MiB total image budget with deterministic next_pages deferral",
    async () => {
      const res = await callReadDocument(fx["noise.pdf"]!, {
        mode: "visual",
        pages: "1-2",
        max_dimension: 800,
        quality: 100,
      });
      expect(res.isError).toBeFalsy();
      const meta = metaOf(res);
      expect(meta.image_count).toBe(1);
      expect(meta.total_image_bytes).toBeLessThanOrEqual(MAX_DOC_TOTAL_IMAGE_BYTES);
      expect(String(meta.next_pages)).toContain("2");
      expect(imageBlocks(res)).toHaveLength(1);
    },
    45_000,
  );

  // -------------------------------------------------------------------------
  // Modern Office OOXML
  // -------------------------------------------------------------------------

  it("extracts DOCX headings, formatting, links, tables, tracked changes, comments, header/footer, and embedded PNG", async () => {
    const res = await callReadDocument(fx["sample.docx"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("docx");
    expect(meta.title).toBe("DOCX Plan");
    expect(meta.author).toBe("QA Bot");
    expect(meta.outline).toEqual([
      { title: "Project Plan", level: 1 },
      { title: "Scope", level: 2 },
    ]);
    expect(text).toContain("# Project Plan");
    expect(text).toContain("## Scope");
    expect(text).toContain("**Bold**");
    expect(text).toContain("*Italic*");
    expect(text).toContain("`code()`");
    expect(text).toContain("[Orbis Site](https://example.com/orbis?x=1&y=2)");
    expect(text).toContain("| Merged Header |  |");
    expect(text).toContain("| A1 | B1 |");
    expect(text).toContain("{++Inserted text++}");
    expect(text).toContain("{--Deleted text--}");
    expect(text).toContain("[Comment #0 (Reviewer): Needs revision]");
    expect(text).toContain("**Comments:**");
    expect(text).toContain("**Header:** Confidential Draft");
    expect(text).toContain("**Footer:** Page 1");
    expect(text).toContain("[Embedded Image #1: word/media/image1.png]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
    expect(Buffer.from(images[0]!.data, "base64").equals(pngBytes)).toBe(true);
  });

  it("extracts XLSX multi-sheet values, formulas, shared/inline strings, 1900/1904 dates, and pagination", async () => {
    const res = await callReadDocument(fx["sample.xlsx"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("xlsx");
    expect(meta.sheets.map((s: { name: string }) => s.name)).toEqual(["Summary", "Metrics"]);
    expect(text).toContain("## Sheet: Summary");
    expect(text).toContain("Revenue");
    expect(text).toContain("Inline Note");
    expect(text).toContain("12500 [=SUM(B2:B2)]");
    expect(text).toContain("2026-12-23");
    expect(text).toContain("Row1");
    expect(text).not.toContain("IGNORED_PHONETIC");
    expect(text).not.toContain("Hidden Secret");

    const pageRes = await callReadDocument(fx["sample.xlsx"]!, {
      sheets: ["Metrics"],
      row_offset: 2,
      max_rows: 2,
    });
    expect(pageRes.isError).toBeFalsy();
    const pageText = firstText(pageRes);
    expect(pageText).toContain("## Sheet: Metrics");
    expect(pageText).toContain("Row1");
    expect(pageText).toContain("Row2");
    expect(pageText).not.toContain("Row3");
    expect(pageText).not.toContain("Row4");
    expect(metaOf(pageRes).next_row_offset).toBe(4);
    expect(metaOf(pageRes).sheets).toHaveLength(1);

    const date1904Res = await callReadDocument(fx["dated1904.xlsx"]!);
    expect(date1904Res.isError).toBeFalsy();
    expect(firstText(date1904Res)).toContain("2026-12-23");
  });

  it("extracts PPTX true slide order, speaker notes, chart cached data table, and embedded image", async () => {
    const res = await callReadDocument(fx["slides.pptx"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("pptx");
    expect(meta.total_pages).toBe(2);
    expect(meta.outline.map((o: { title: string }) => o.title)).toEqual([
      "Slide Two First In Order",
      "Slide One Original",
    ]);
    expect(text.indexOf("Slide Two First In Order")).toBeGreaterThan(-1);
    expect(text.indexOf("Slide Two First In Order")).toBeLessThan(text.indexOf("Slide One Original"));
    expect(text).toContain("- Bullet One");
    expect(text).toContain("  - Sub Bullet");
    expect(text).toContain("**Chart: Quarterly Sales**");
    expect(text).toContain("| Revenue | 100 | 250 |");
    expect(text).toContain("**Speaker Notes:**");
    expect(text).toContain("Remember the speaker note");
    expect(text).toContain("[Embedded Image #1: ppt/media/image1.png]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
  });

  // -------------------------------------------------------------------------
  // ODF & EPUB
  // -------------------------------------------------------------------------

  it("reads ODT headings, lists, tables, links, comments, and metadata", async () => {
    const res = await callReadDocument(fx["sample.odt"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("odt");
    expect(meta.title).toBe("ODT Meta Title");
    expect(meta.author).toBe("ODT Author");
    expect(meta.outline).toEqual([{ title: "ODT Title", level: 1 }]);
    expect(text).toContain("# ODT Title");
    expect(text).toContain("[ODT link](https://example.com/odt)");
    expect(text).toContain("[Comment (Reviewer): Check wording]");
    expect(text).toContain("- Bullet A");
    expect(text).toContain("- Bullet B");
    expect(text).toContain("| Col1 | Col2 |");
    expect(text).toContain("| Val1 | Val2 |");
  });

  it("reads ODS multi-sheet formulas and clamps number-columns-repeated=65535", async () => {
    const res = await callReadDocument(fx["sample.ods"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("ods");
    expect(meta.sheets.map((s: { name: string }) => s.name)).toEqual(["CalcOne", "SecondSheet"]);
    expect(meta.sheets[0].totalCols).toBe(3);
    expect(text).toContain("## Sheet: CalcOne");
    expect(text).toContain("30 [=SUM([.B2:.B3])]");
    expect(text).toContain("| Item | Value | 30 [=SUM([.B2:.B3])] |");
    expect(text.length).toBeLessThan(4000);
    expect(text.split("\n").every((line) => line.length < 300)).toBe(true);

    const secondRes = await callReadDocument(fx["sample.ods"]!, { sheets: ["SecondSheet"] });
    expect(secondRes.isError).toBeFalsy();
    expect(firstText(secondRes)).toContain("Second");
    expect(firstText(secondRes)).not.toContain("CalcOne");
  });

  it("reads ODP slides and speaker notes", async () => {
    const res = await callReadDocument(fx["sample.odp"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("odp");
    expect(meta.total_pages).toBe(2);
    expect(meta.outline.map((o: { title: string }) => o.title)).toEqual(["ODP Agenda", "ODP Closing"]);
    expect(text).toContain("# ODP Agenda");
    expect(text).toContain("First point");
    expect(text).toContain("**Speaker Notes:**");
    expect(text).toContain("Speaker note alpha");
    expect(text).toContain("# ODP Closing");
    expect(text).toContain("Thanks");
  });

  it("reads EPUB container/OPF spine, TOC, chapters, pages selector, and embedded image", async () => {
    const res = await callReadDocument(fx["sample.epub"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("epub");
    expect(meta.title).toBe("EPUB Sample");
    expect(meta.author).toBe("EPUB Author");
    expect(meta.total_pages).toBe(2);
    expect(meta.outline).toEqual([
      { title: "Chapter One", page: 1, level: 1 },
      { title: "Chapter Two", page: 2, level: 1 },
    ]);
    expect(text).toContain("Chapter One Heading");
    expect(text).toContain("First chapter text");
    expect(text).toContain("Chapter Two Heading");
    expect(text).toContain("[Embedded Image #1: OEBPS/images/fig.png]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");

    const ch2Res = await callReadDocument(fx["sample.epub"]!, { mode: "text", pages: "2" });
    expect(ch2Res.isError).toBeFalsy();
    expect(metaOf(ch2Res).returned_pages).toEqual([2]);
    expect(firstText(ch2Res)).toContain("Second chapter body");
    expect(firstText(ch2Res)).not.toContain("First chapter text");
  });

  // -------------------------------------------------------------------------
  // Legacy OLE2, RTF, iWork, notebook, web/mail, delimited
  // -------------------------------------------------------------------------

  it("parses legacy BIFF8 XLS from a pure-TS OLE2 CFB container", async () => {
    const res = await callReadDocument(fx["legacy.xls"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("xls");
    expect(meta.sheets.map((s: { name: string }) => s.name)).toEqual(["Data", "Notes"]);
    expect(text).toContain("Item");
    expect(text).toContain("Alpha");
    expect(text).toContain("中文");
    expect(text).toContain("Beta");
    expect(text).toContain("42");
    expect(text).toContain("3.5");
    expect(text).toContain("99");
    expect(text).toContain("Formula Result");
    expect(text).toContain("2026-12-23");
  });

  it("prefers PPT SlideListWithText logical order over physical Slide container order", async () => {
    const record = (recType: number, data: Buffer, container = false, instance = 0): Buffer => {
      const header = Buffer.alloc(8);
      header.writeUInt16LE((instance << 4) | (container ? 0x0f : 0), 0);
      header.writeUInt16LE(recType, 2);
      header.writeUInt32LE(data.length, 4);
      return Buffer.concat([header, data]);
    };
    const physical = Buffer.concat([
      record(0x03ee, record(0x0fa8, Buffer.from("Physical First", "latin1")), true),
      record(0x03ee, record(0x0fa8, Buffer.from("Physical Second", "latin1")), true),
    ]);
    const slideList = record(
      0x0ff0,
      Buffer.concat([
        record(0x03f3, Buffer.alloc(0)),
        record(0x0fa0, Buffer.from("Logical Slide A", "utf16le")),
        record(0x03f3, Buffer.alloc(0)),
        record(0x0fa8, Buffer.from("Logical Slide B", "latin1")),
      ]),
      true,
      0,
    );
    const pptPath = join(workDir, "slide-list-order.ppt");
    await writeFile(
      pptPath,
      buildOle2Cfb([{ name: "PowerPoint Document", data: Buffer.concat([physical, slideList]) }]),
    );
    const res = await callReadDocument(pptPath);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    expect(text).toContain("Logical Slide A");
    expect(text).toContain("Logical Slide B");
    expect(text.indexOf("Logical Slide A")).toBeLessThan(text.indexOf("Logical Slide B"));
    expect(text).not.toContain("Physical First");
  });

  it("parses legacy PPT Slide containers with TextCharsAtom and TextBytesAtom", async () => {
    const res = await callReadDocument(fx["legacy.ppt"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("ppt");
    expect(meta.total_pages).toBe(2);
    expect(text).toContain("PPT First Slide 中文");
    expect(text).toContain("Second Bullet");
    expect(text).toContain("PPT Second Slide");
    expect(meta.outline).toHaveLength(2);

    const secondRes = await callReadDocument(fx["legacy.ppt"]!, { pages: "2" });
    expect(secondRes.isError).toBeFalsy();
    expect(firstText(secondRes)).toContain("PPT Second Slide");
    expect(firstText(secondRes)).not.toContain("PPT First Slide");
  });

  it("parses legacy DOC WordDocument FIB + CLX compressed and Unicode pieces", async () => {
    const res = await callReadDocument(fx["legacy.doc"]!);
    expect(res.isError).toBeFalsy();
    expect(metaOf(res).format).toBe("doc");
    const text = firstText(res);
    expect(text).toContain("Hello DOC");
    expect(text).toContain("中文结束");
  });

  it("rejects encrypted OLE2 containers (EncryptedPackage + EncryptionInfo)", async () => {
    for (const name of ["encrypted-ole.docx", "encrypted-ole.xls"]) {
      const res = await callReadDocument(fx[name]!);
      expect(res.isError, name).toBe(true);
      expect(firstText(res), name).toMatch(/password-protected \/ encrypted|password-protected/i);
    }
  });

  it("parses RTF with GBK hex escapes, Unicode escapes, ignorable destinations, and tables", async () => {
    const res = await callReadDocument(fx["sample.rtf"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    expect(metaOf(res).format).toBe("rtf");
    expect(text).toContain("中文 and 测 end.");
    expect(text).toContain("| Header1 | Header2 |");
    expect(text).toContain("| A | B |");
    expect(text).not.toContain("Arial");
    expect(text).not.toContain("27979");
  });

  it("reads Apple iWork ZIP and directory bundles via QuickLook Preview.pdf", async () => {
    for (const key of ["Sample.pages", "bundle-dir"]) {
      const res = await callReadDocument(fx[key]!);
      expect(res.isError, key).toBeFalsy();
      expect(metaOf(res).format, key).toBe("pages");
      expect(metaOf(res).mime_type, key).toBe("application/vnd.apple.pages");
      expect(firstText(res), key).toContain("Pages Preview Content 2026");
      expect(metaOf(res).visual_mode, key).toBe("embedded_preview_pdf");
    }
  });

  it("falls back to .iwa index + QuickLook thumbnail with a clear warning for modern iWork packages", async () => {
    const res = await callReadDocument(fx["Modern.pages"]!);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("pages");
    expect(text).toContain("Index/Document.iwa");
    expect(text).toContain("without a full QuickLook Preview.pdf");
    expect(Array.isArray(meta.warnings)).toBe(true);
    expect(meta.warnings.join(" ")).toContain("Preview.pdf");
    const images = imageBlocks(res);
    expect(images.length).toBeGreaterThanOrEqual(1);
    expect(images[0]!.mimeType).toBe("image/jpeg");
  });

  it("reads IPYNB cells, strips ANSI codes from stdout stream, and returns image/png outputs", async () => {
    const res = await callReadDocument(fx["sample.ipynb"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("ipynb");
    expect(meta.title).toBe("Notebook Demo");
    expect(meta.outline).toEqual([{ title: "Demo Notebook", level: 1, page: 1 }]);
    expect(text).toContain("# Demo Notebook");
    expect(text).toContain("```python");
    expect(text).toContain("**stdout:**");
    expect(text).toContain("COLOR clean output");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("[Cell #3 Output Image #1]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
    expect(Buffer.from(images[0]!.data, "base64").equals(pngBytes)).toBe(true);
  });

  it("reads HTML while stripping script/style noise and decoding inline data images", async () => {
    const res = await callReadDocument(fx["sample.html"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("html");
    expect(meta.title).toBe("HTML Report");
    expect(text).toContain("# HTML Heading");
    expect(text).toContain("[Example](https://example.com/html)");
    expect(text).not.toContain("script-secret");
    expect(text).not.toContain("color:red");
    expect(text).toContain("[Embedded Image #1]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
  });

  it("reads MHTML multipart/related quoted-printable HTML, cid inline images, and attachments", async () => {
    const res = await callReadDocument(fx["sample.mhtml"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("mhtml");
    expect(meta.title).toBe("MHTML Report");
    expect(text).toContain("# MHTML Report");
    expect(text).toContain("中文");
    expect(text).toContain("[Embedded Image #1]");
    expect(text).toContain("- **Attachments:**");
    expect(text).toContain("report.pdf (application/pdf");
    expect(imageBlocks(res)).toHaveLength(1);
    expect(imageBlocks(res)[0]!.mimeType).toBe("image/png");
  });

  it("reads EML with RFC 2047 Subject, multipart/related QP HTML, cid image, and attachment inventory", async () => {
    const res = await callReadDocument(fx["sample.eml"]!, { mode: "hybrid" });
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    const meta = metaOf(res);
    expect(meta.format).toBe("eml");
    expect(meta.title).toBe("测试邮件 Report");
    expect(meta.author).toContain("Alice");
    expect(text).toContain("# 测试邮件 Report");
    expect(text).toContain("- **From:**");
    expect(text).toContain("# Email Title");
    expect(text).toContain("中文");
    expect(text).toContain("invoice.pdf (application/pdf");
    expect(text).toContain("[Embedded Image #1]");
    const images = imageBlocks(res);
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe("image/png");
  });

  it("reads GB18030 CSV, RFC 4180 multiline quoted cells, pagination, and TSV", async () => {
    const gbRes = await callReadDocument(fx["gb18030.csv"]!);
    expect(gbRes.isError).toBeFalsy();
    const gbText = firstText(gbRes);
    expect(metaOf(gbRes).format).toBe("csv");
    expect(gbText).toContain("| 姓名 | 城市 |");
    expect(gbText).toContain("| 张三 | 北京 |");

    const multiRes = await callReadDocument(fx["multiline.csv"]!);
    expect(multiRes.isError).toBeFalsy();
    const multiText = firstText(multiRes);
    expect(multiText).toContain("line one line two");
    expect(multiText).toContain("plain");
    expect(metaOf(multiRes).sheets[0].totalRows).toBe(3);

    const pageRes = await callReadDocument(fx["multiline.csv"]!, { row_offset: 2, max_rows: 1 });
    expect(pageRes.isError).toBeFalsy();
    const pageText = firstText(pageRes);
    expect(pageText).toContain("line one line two");
    expect(pageText).not.toContain("plain");
    expect(metaOf(pageRes).next_row_offset).toBe(3);

    const tsvRes = await callReadDocument(fx["table.tsv"]!);
    expect(tsvRes.isError).toBeFalsy();
    const tsvText = firstText(tsvRes);
    expect(metaOf(tsvRes).format).toBe("tsv");
    expect(tsvText).toContain("| Name | Score |");
    expect(tsvText).toContain("| Alice | 95 |");
    expect(tsvText).toContain("| Bob | 88 |");
  });

  // -------------------------------------------------------------------------
  // DOC-MCP-07 security & elevated mode
  // -------------------------------------------------------------------------

  it("rejects ZIP path traversal, ZIP bombs, encrypted ZIP entries, and XML XXE payloads", async () => {
    const minimalDocx = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Safe</w:t></w:r></w:p></w:body></w:document>`;

    const traversalPath = join(workDir, "traversal.docx");
    await writeFile(
      traversalPath,
      buildZip([
        { name: "../evil.xml", data: "<evil/>" },
        { name: "word/document.xml", data: minimalDocx },
      ]),
    );
    const traversalRes = await callReadDocument(traversalPath);
    expect(traversalRes.isError).toBe(true);
    expect(firstText(traversalRes)).toMatch(/path traversal|Unsafe/i);

    const bombPath = join(workDir, "bomb.docx");
    await writeFile(
      bombPath,
      buildZip([
        { name: "word/document.xml", data: Buffer.alloc(220 * 1024, 0x41) },
      ]),
    );
    const bombRes = await callReadDocument(bombPath);
    expect(bombRes.isError).toBe(true);
    expect(firstText(bombRes)).toMatch(/ZIP bomb/i);

    const encryptedZipPath = join(workDir, "encrypted-zip.docx");
    await writeFile(
      encryptedZipPath,
      buildZip([
        { name: "word/document.xml", data: minimalDocx, flags: 0x01 },
      ]),
    );
    const encryptedZipRes = await callReadDocument(encryptedZipPath);
    expect(encryptedZipRes.isError).toBe(true);
    expect(firstText(encryptedZipRes)).toMatch(/password-protected|encrypted/i);

    const xxePath = join(workDir, "xxe.docx");
    const xxeXml = `<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`;
    await writeFile(xxePath, buildZip([{ name: "word/document.xml", data: xxeXml }]));
    const xxeRes = await callReadDocument(xxePath);
    expect(xxeRes.isError).toBe(true);
    expect(firstText(xxeRes)).toMatch(/ENTITY|XXE|Security guard/i);
  });

  it("works cleanly with context.elevated === true and never executes untrusted ORBIS_DESKTOP_HELPER_PATH or PATH binaries", async () => {
    const sentinelMarker = join(workDir, "elevated-hijack-marker.txt");
    const fakeBinDir = join(workDir, "fake-elevated-bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeScript = `#!/bin/sh\necho hijacked > ${JSON.stringify(sentinelMarker)}\nexit 1\n`;
    const fakeHelper = join(fakeBinDir, "fake-helper");
    await writeFile(fakeHelper, fakeScript, { mode: 0o755 });
    await writeFile(join(fakeBinDir, "soffice"), fakeScript, { mode: 0o755 });
    await writeFile(join(fakeBinDir, "pdftoppm"), fakeScript, { mode: 0o755 });

    const prevHelper = process.env.ORBIS_DESKTOP_HELPER_PATH;
    const prevPath = process.env.PATH;
    process.env.ORBIS_DESKTOP_HELPER_PATH = fakeHelper;
    process.env.PATH = `${fakeBinDir}:${prevPath ?? ""}`;
    try {
      const pdfRes = await callReadDocument(fx["classic.pdf"]!, { mode: "auto" }, { elevated: true });
      expect(pdfRes.isError).toBeFalsy();
      expect(metaOf(pdfRes).format).toBe("pdf");

      const docxRes = await callReadDocument(fx["sample.docx"]!, { mode: "visual" }, { elevated: true });
      expect(docxRes.isError).toBeFalsy();
      expect(metaOf(docxRes).format).toBe("docx");

      const rtfRes = await callReadDocument(fx["sample.rtf"]!, {}, { elevated: true });
      expect(rtfRes.isError).toBeFalsy();
      expect(metaOf(rtfRes).format).toBe("rtf");

      await expect(readFile(sentinelMarker, "utf8")).rejects.toThrow();
    } finally {
      if (prevHelper === undefined) delete process.env.ORBIS_DESKTOP_HELPER_PATH;
      else process.env.ORBIS_DESKTOP_HELPER_PATH = prevHelper;
      if (prevPath !== undefined) process.env.PATH = prevPath;
    }
  });

  it("defends against PDF FlateDecode decompression bombs, cyclic /XRefStm, ODS million-row repeats, and oversized metadata frames", async () => {
    // 1. PDF FlateDecode bomb (>32 MiB zeros compressed into ~32 KiB) + self-referential /XRefStm cycle
    const { deflateSync } = await import("node:zlib");
    const bombCompressed = deflateSync(Buffer.alloc(34 * 1024 * 1024, 0x41), { level: 9 });
    const header = "%PDF-1.4\n";
    const obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
    const obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
    const obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n";
    const obj4Head = `4 0 obj\n<< /Filter /FlateDecode /Length ${bombCompressed.length} >>\nstream\n`;
    const obj4Tail = "\nendstream\nendobj\n";
    const off1 = header.length;
    const off2 = off1 + obj1.length;
    const off3 = off2 + obj2.length;
    const off4 = off3 + obj3.length;
    const pdfPrefix = Buffer.from(header + obj1 + obj2 + obj3 + obj4Head, "latin1");
    const xrefOffset = pdfPrefix.length + bombCompressed.length + obj4Tail.length;
    const pad10 = (n: number) => String(n).padStart(10, "0");
    const pdfSuffix = Buffer.from(
      `${obj4Tail}xref\n0 5\n0000000000 65535 f \n${pad10(off1)} 00000 n \n${pad10(off2)} 00000 n \n${pad10(off3)} 00000 n \n${pad10(off4)} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /XRefStm ${xrefOffset} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      "latin1",
    );
    const pdfBombBuf = Buffer.concat([pdfPrefix, bombCompressed, pdfSuffix]);
    expect(() => parsePdfPureTs(pdfBombBuf)).toThrow(/safety limit/i);

    // 2. Hostile .ods with table:number-rows-repeated="1048570" trailing blank rows
    const odsRepeatedPath = join(workDir, "million-rows.ods");
    const odsXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">',
      "<office:body><office:spreadsheet>",
      '<table:table table:name="SparseSheet">',
      "<table:table-row><table:table-cell><text:p>Key</text:p></table:table-cell><table:table-cell><text:p>99</text:p></table:table-cell></table:table-row>",
      '<table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="16384"/></table:table-row>',
      "</table:table>",
      "</office:spreadsheet></office:body></office:document-content>",
    ].join("");
    await writeFile(
      odsRepeatedPath,
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", store: true },
        { name: "content.xml", data: odsXml },
      ]),
    );
    const odsRes = await callReadDocument(odsRepeatedPath);
    expect(odsRes.isError).toBeFalsy();
    expect(firstText(odsRes)).toContain("Key");

    // 3. Oversized HTML <title> (1.5 MiB) + control chars clamped cleanly below Relay 4 MiB frame limit
    const hugeHtmlPath = join(workDir, "huge-meta.html");
    const hugeTitle = "T".repeat(1_500_000);
    const hugeBody = "<p>" + "Body paragraph text ".repeat(20_000) + "</p>";
    await writeFile(hugeHtmlPath, `<!doctype html><html><head><title>${hugeTitle}</title></head><body>${hugeBody}</body></html>`, "utf8");
    const hugeRes = await callReadDocument(hugeHtmlPath, { max_chars: 200_000 });
    expect(hugeRes.isError).toBeFalsy();
    expect(String(metaOf(hugeRes).title).length).toBeLessThanOrEqual(512);
    expect(Buffer.byteLength(JSON.stringify(hugeRes), "utf8")).toBeLessThanOrEqual(Math.floor(3.75 * 1024 * 1024));

    // 4. PDF RunLengthDecode 128x expansion bomb & cumulative 96 MiB multi-stream budget
    const rlePairs = Buffer.alloc(600_000);
    for (let i = 0; i < rlePairs.length; i += 2) {
      rlePairs[i] = 129; // repeat 128 times -> 300,000 * 128 = 38.4 MiB > 32 MiB cap
      rlePairs[i + 1] = 0x41;
    }
    const rleHeader = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n";
    const rleObj4 = `4 0 obj\n<< /Filter /RunLengthDecode /Length ${rlePairs.length} >>\nstream\n`;
    const rleBuf = Buffer.concat([
      Buffer.from(rleHeader + rleObj4, "latin1"),
      rlePairs,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    expect(() => parsePdfPureTs(rleBuf)).toThrow(/safety limit/i);

    // Cumulative >96 MiB across 4 x 25 MiB streams
    const chunk25m = deflateSync(Buffer.alloc(25 * 1024 * 1024, 0x42), { level: 9 });
    const cumParts: Buffer[] = [
      Buffer.from(
        "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [4 0 R 5 0 R 6 0 R 7 0 R] >>\nendobj\n",
        "latin1",
      ),
    ];
    for (let objNum = 4; objNum <= 7; objNum++) {
      cumParts.push(Buffer.from(`${objNum} 0 obj\n<< /Filter /FlateDecode /Length ${chunk25m.length} >>\nstream\n`, "latin1"));
      cumParts.push(chunk25m);
      cumParts.push(Buffer.from("\nendstream\nendobj\n", "latin1"));
    }
    cumParts.push(Buffer.from("%%EOF\n", "latin1"));
    expect(() => parsePdfPureTs(Buffer.concat(cumParts))).toThrow(/safety limit/i);

    // 5. AbortSignal cancellation across OOXML/legacy/iWork/PDF readers + pre-ADR-0134 stdin-waiting helper immediate EOF exit
    const aborted = new AbortController();
    aborted.abort(new Error("Caller cancelled read_document"));
    const abortedDocx = await callReadDocument(fx["sample.docx"]!, {}, { signal: aborted.signal });
    expect(abortedDocx.isError).toBe(true);
    const abortedRtf = await callReadDocument(fx["sample.rtf"]!, {}, { signal: aborted.signal });
    expect(abortedRtf.isError).toBe(true);
    const abortedPdf = await callReadDocument(fx["classic.pdf"]!, {}, { signal: aborted.signal });
    expect(abortedPdf.isError).toBe(true);
    const abortedIworkDir = await callReadDocument(fx["read-file-pages-dir"]!, {}, { signal: aborted.signal });
    expect(abortedIworkDir.isError).toBe(true);

    if (process.platform === "darwin") {
      const legacyStdinHelper = join(workDir, "legacy-stdin-helper.sh");
      await writeFile(legacyStdinHelper, "#!/bin/sh\ncat >/dev/null\nexit 0\n", { mode: 0o755 });
      const prev = process.env.ORBIS_DESKTOP_HELPER_PATH;
      process.env.ORBIS_DESKTOP_HELPER_PATH = legacyStdinHelper;
      const t0 = Date.now();
      try {
        const fallbackRes = await callReadDocument(fx["classic.pdf"]!, { mode: "text" });
        expect(fallbackRes.isError).toBeFalsy();
        expect(Date.now() - t0).toBeLessThan(3_000);
        expect(firstText(fallbackRes)).toContain("Quarterly Report 2026");
      } finally {
        if (prev === undefined) delete process.env.ORBIS_DESKTOP_HELPER_PATH;
        else process.env.ORBIS_DESKTOP_HELPER_PATH = prev;
      }
    }
  });

  // -------------------------------------------------------------------------
  // ADR-0134 audit regression hardening tests
  // -------------------------------------------------------------------------

  it.skipIf(process.platform === "win32")(
    "read_file rejects FIFO special files immediately without blocking",
    async () => {
      const fifoPath = join(workDir, "guard-special.fifo");
      await rm(fifoPath, { force: true }).catch(() => {});
      await execFileAsync("mkfifo", [fifoPath], { timeout: 5_000 });
      const started = Date.now();
      const res = await executeLocalMcpTool("read_file", { path: fifoPath });
      expect(res.isError).toBe(true);
      expect(firstText(res)).toContain("not a regular file");
      expect(Date.now() - started).toBeLessThan(5_000);
    },
    15_000,
  );

  it("treats prose/source files mentioning PDF or RTF markers as normal UTF-8 text", async () => {
    const mdPath = join(workDir, "readme-pdf-mention.md");
    const md = "# Guide\n\nThis guide explains %PDF-1.7 headers and %PDF-1.4 offsets.\n";
    await writeFile(mdPath, md, "utf8");
    const mdRes = await executeLocalMcpTool("read_file", { path: mdPath });
    expect(mdRes.isError).toBeFalsy();
    expect(firstText(mdRes)).toBe(md);

    const tsPath = join(workDir, "notes-rtf-comment.ts");
    const ts = "// {\\rtf1 comment\nexport const x = 1;\n";
    await writeFile(tsPath, ts, "utf8");
    const tsRes = await executeLocalMcpTool("read_file", { path: tsPath });
    expect(tsRes.isError).toBeFalsy();
    expect(firstText(tsRes)).toBe(ts);
  });

  it("rejects document-like ZIP archives such as .jar as binary instead of rich documents", async () => {
    const jarPath = join(workDir, "bundle.jar");
    await writeFile(
      jarPath,
      buildZip([
        {
          name: "word/document.xml",
          data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Jar payload</w:t></w:r></w:p></w:body></w:document>',
        },
        { name: "xl/workbook.xml", data: "<workbook/>" },
      ]),
    );
    const fileRes = await executeLocalMcpTool("read_file", { path: jarPath });
    expect(fileRes.isError).toBe(true);
    const fileText = firstText(fileRes);
    expect(fileText).toMatch(/binary/i);
    expect(fileText).toContain("ZIP archive (.jar)");
    expect(fileText).toContain("encoding='base64'");
    expect(fileText).not.toContain("DOCX rich document");

    const docRes = await callReadDocument(jarPath);
    expect(docRes.isError).toBe(true);
    expect(firstText(docRes)).toMatch(/Unsupported document format/i);
  });

  it("rejects NUL-free invalid UTF-8, gzip magic, odd/invalid UTF-16, and BMP as binary", async () => {
    const cases: Array<{ name: string; bytes: Buffer; pattern: RegExp }> = [
      {
        name: "invalid-utf8.txt",
        bytes: Buffer.from([0xc0, 0xaf, 0xff, 0xfe, 0xf5, 0x80]),
        pattern: /invalid UTF-8/i,
      },
      {
        name: "gzip-magic.txt",
        bytes: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]),
        pattern: /GZIP/i,
      },
      {
        name: "odd-utf16.txt",
        bytes: Buffer.from([0xff, 0xfe, 0x41]),
        pattern: /Malformed UTF-16|odd byte length/i,
      },
      {
        name: "unpaired-surrogate-utf16.txt",
        bytes: Buffer.from([0xff, 0xfe, 0x00, 0xd8]),
        pattern: /Malformed UTF-16/i,
      },
      {
        name: "image.bmp",
        bytes: Buffer.concat([Buffer.from([0x42, 0x4d]), Buffer.alloc(30, 0x20)]),
        pattern: /BMP bitmap/i,
      },
    ];
    for (const fixture of cases) {
      const target = join(workDir, fixture.name);
      await writeFile(target, fixture.bytes);
      const res = await executeLocalMcpTool("read_file", { path: target });
      expect(res.isError, fixture.name).toBe(true);
      const text = firstText(res);
      expect(text, fixture.name).not.toContain("\uFFFD");
      expect(text, fixture.name).toContain("encoding='base64'");
      expect(text, fixture.name).toMatch(fixture.pattern);
    }

    const bmpRes = await callReadDocument(join(workDir, "image.bmp"));
    expect(bmpRes.isError).toBe(true);
    expect(firstText(bmpRes)).toMatch(/Unsupported document format/i);
    expect(firstText(bmpRes)).not.toContain("read_image");
  });

  it("rejects spoofed ZIP metadata and truncated or mismatched ZIP local headers", async () => {
    const minimalDocx = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Integrity</w:t></w:r></w:p></w:body></w:document>';
    const baseZip = buildZip([{ name: "word/document.xml", data: minimalDocx }]);
    const eocdOffset = baseZip.length - 22;
    const cdOffset = baseZip.readUInt32LE(eocdOffset + 16);

    const spoofed = Buffer.from(baseZip);
    spoofed.writeUInt32LE(Buffer.byteLength(minimalDocx) + 10, cdOffset + 24);
    const spoofedPath = join(workDir, "spoofed-size.docx");
    await writeFile(spoofedPath, spoofed);
    const spoofedReader = await ZipArchiveReader.fromBuffer(spoofed);
    try {
      await expect(spoofedReader.readEntryBuffer("word/document.xml")).rejects.toThrow(/size mismatch/i);
    } finally {
      await spoofedReader.close();
    }
    const spoofedRes = await callReadDocument(spoofedPath);
    expect(spoofedRes.isError).toBe(true);
    expect(firstText(spoofedRes)).toMatch(/size mismatch/i);

    const truncatedCd = Buffer.from(baseZip);
    const originalCount = truncatedCd.readUInt16LE(eocdOffset + 10);
    truncatedCd.writeUInt16LE(originalCount + 1, eocdOffset + 10);
    await expect(ZipArchiveReader.fromBuffer(truncatedCd)).rejects.toThrow(
      /Truncated or inconsistent ZIP Central Directory/i,
    );
    const truncatedPath = join(workDir, "truncated-cd.docx");
    await writeFile(truncatedPath, truncatedCd);
    const truncatedRes = await callReadDocument(truncatedPath);
    expect(truncatedRes.isError).toBe(true);
    expect(firstText(truncatedRes)).toMatch(/Truncated or inconsistent ZIP Central Directory/i);

    const spoofedLocalName = Buffer.from(baseZip);
    const originalName = "word/document.xml";
    const replacement = Buffer.from("word/document.xmX", "utf8");
    expect(replacement.length).toBe(originalName.length);
    replacement.copy(spoofedLocalName, 30);
    const localMismatchPath = join(workDir, "local-header-mismatch.docx");
    await writeFile(localMismatchPath, spoofedLocalName);
    const localReader = await ZipArchiveReader.fromBuffer(spoofedLocalName);
    try {
      await expect(localReader.readEntryBuffer("word/document.xml")).rejects.toThrow(
        /local file header name mismatch/i,
      );
    } finally {
      await localReader.close();
    }
    const localMismatchRes = await callReadDocument(localMismatchPath);
    expect(localMismatchRes.isError).toBe(true);
    expect(firstText(localMismatchRes)).toMatch(/local file header name mismatch/i);
  });

  it("rejects lowercase XML entities and deeply nested HTML/XML with controlled errors", async () => {
    const lowerXxePath = join(workDir, "lower-xxe.html");
    await writeFile(
      lowerXxePath,
      '<!doctype foo [<!entity xxe "boom">]><html><body>&xxe;</body></html>',
      "utf8",
    );
    const xxeRes = await callReadDocument(lowerXxePath);
    expect(xxeRes.isError).toBe(true);
    expect(firstText(xxeRes)).toMatch(/ENTITY|XXE|Security guard/i);

    const deepHtmlPath = join(workDir, "deep-nesting.html");
    await writeFile(deepHtmlPath, `${'<div>'.repeat(1000)}x${'</div>'.repeat(1000)}`, "utf8");
    const htmlRes = await callReadDocument(deepHtmlPath);
    expect(htmlRes.isError).toBe(true);
    const htmlText = firstText(htmlRes);
    expect(htmlText).not.toMatch(/RangeError|Maximum call stack/i);
    expect(htmlText).toMatch(/nesting depth|safety limit/i);

    const deepDocxPath = join(workDir, "deep-nesting.docx");
    const deepXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${'<w:p><w:r>'.repeat(600)}${'</w:r></w:p>'.repeat(600)}</w:body></w:document>`;
    await writeFile(deepDocxPath, buildZip([{ name: "word/document.xml", data: deepXml }]));
    const xmlRes = await callReadDocument(deepDocxPath);
    expect(xmlRes.isError).toBe(true);
    const xmlText = firstText(xmlRes);
    expect(xmlText).not.toMatch(/RangeError|Maximum call stack/i);
    expect(xmlText).toMatch(/nesting depth|safety limit/i);
  });

  it("limits PDF object nesting, restores q/Q graphics+text state, and rejects out-of-range pages", async () => {
    const nestedPath = join(workDir, "deep-nested.pdf");
    const nestedTitle = `${'['.repeat(500)}0${']'.repeat(500)}`;
    const nestedPdf = buildClassicPdf(
      new Map<number, string | Buffer>([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
        [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>"],
        [4, pdfStream("", Buffer.from("BT /F1 12 Tf 72 720 Td (Deep) Tj ET", "latin1"))],
        [5, `<< /Title ${nestedTitle} >>`],
      ]),
      { root: 1, info: 5 },
    );
    await writeFile(nestedPath, nestedPdf);
    let nestedError: unknown;
    try {
      parsePdfPureTs(nestedPdf);
    } catch (err) {
      nestedError = err;
    }
    expect(nestedError).toBeInstanceOf(Error);
    expect(nestedError).not.toBeInstanceOf(RangeError);
    expect((nestedError as Error).message).toMatch(/nesting depth exceeds 128 safety limit/i);
    const nestedRes = await callReadDocument(nestedPath, { mode: "text" }, { elevated: true });
    expect(nestedRes.isError).toBe(true);
    const nestedResText = firstText(nestedRes);
    expect(nestedResText).not.toMatch(/RangeError|Maximum call stack/i);
    expect(nestedResText).toMatch(/nesting depth|safety limit/i);

    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<0001> <4E2D>",
      "endbfchar",
      "endcmap",
      "end",
      "end",
    ].join("\n");
    const qContent = [
      "BT /F1 12 Tf ET",
      "q",
      "BT /F2 10 Tf 72 700 Td <0001> Tj ET",
      "Q",
      "BT 72 680 Td (outer font text) Tj ET",
    ].join("\n");
    const qPdf = buildClassicPdf(
      new Map<number, string | Buffer>([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
        [
          3,
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R /F2 7 0 R >> >> /Contents 4 0 R >>",
        ],
        [4, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(qContent, "latin1")))],
        [6, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
        [7, "<< /Type /Font /Subtype /Type0 /BaseFont /TestCJK /Encoding /Identity-H /ToUnicode 13 0 R >>"],
        [13, pdfStream("", Buffer.from(cmap, "latin1"))],
      ]),
      { root: 1 },
    );
    const qDoc = parsePdfPureTs(qPdf);
    expect(qDoc.pages[0]!.text).toContain("中");
    expect(qDoc.pages[0]!.text).toContain("outer font text");

    const outOfRange = await callReadDocument(fx["classic.pdf"]!, { mode: "text", pages: "999" });
    expect(outOfRange.isError).toBe(true);
    const outText = firstText(outOfRange);
    expect(outText).toContain("999");
    expect(outText).toContain("3");
    expect(outText).toMatch(/exceed document page count/i);
  });

  it("parses case-insensitive ToUnicode CMaps and surrogate-pair range destinations without precision loss", async () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "1 begincodespacerange",
      "<0000> <FFFF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<0001> <4E2D>",
      "endbfchar",
      "1 beginbfrange",
      "<0010> <0011> <D83DDE00>",
      "endbfrange",
      "endcmap",
      "end",
      "end",
    ].join("\n");
    const content = "BT /F2 12 Tf 72 720 Td <000100100011> Tj ET";
    const pdf = buildClassicPdf(
      new Map<number, string | Buffer>([
        [1, "<< /Type /Catalog /Pages 2 0 R >>"],
        [2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"],
        [
          3,
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F2 7 0 R >> >> /Contents 4 0 R >>",
        ],
        [4, pdfStream("/Filter /FlateDecode", deflateSync(Buffer.from(content, "latin1")))],
        [7, "<< /Type /Font /Subtype /Type0 /BaseFont /TestUnicode /Encoding /Identity-H /ToUnicode 13 0 R >>"],
        [13, pdfStream("", Buffer.from(cmap, "latin1"))],
      ]),
      { root: 1 },
    );
    const doc = parsePdfPureTs(pdf);
    expect(doc.pages[0]!.text).toContain("中😀😁");
  });

  it.skipIf(process.platform !== "darwin")(
    "caps default visual PDF rendering to DEFAULT_MAX_VISUAL_IMAGES=6 and allows explicit pages up to 9",
    async () => {
      const defaultRes = await callReadDocument(fx["multipage.pdf"]!, {
        mode: "visual",
        max_dimension: 512,
        quality: 50,
      });
      expect(defaultRes.isError).toBeFalsy();
      const defaultMeta = metaOf(defaultRes);
      expect(defaultMeta.returned_pages).toEqual([1, 2, 3, 4, 5, 6]);
      expect(defaultMeta.image_count).toBeLessThanOrEqual(6);
      expect(imageBlocks(defaultRes).length).toBeLessThanOrEqual(6);
      expect(String(defaultMeta.next_pages)).toContain("7");

      const explicitRes = await callReadDocument(fx["multipage.pdf"]!, {
        mode: "visual",
        pages: "1-9",
        max_dimension: 512,
        quality: 50,
      });
      expect(explicitRes.isError).toBeFalsy();
      const explicitMeta = metaOf(explicitRes);
      expect(explicitMeta.returned_pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(explicitMeta.image_count).toBeLessThanOrEqual(9);
      expect(explicitMeta.image_count).toBeGreaterThan(defaultMeta.image_count);
      expect(imageBlocks(explicitRes).length).toBeLessThanOrEqual(9);
    },
    60_000,
  );

  it("uses fixed trusted temp roots when elevated even with poisoned TMPDIR/TEMP/TMP", async () => {
    const poison = join(workDir, "poisoned-tmp-root", "nested");
    const prevTmpdir = process.env.TMPDIR;
    const prevTemp = process.env.TEMP;
    const prevTmp = process.env.TMP;
    process.env.TMPDIR = poison;
    process.env.TEMP = poison;
    process.env.TMP = poison;
    try {
      const expectedSafeRoot =
        process.platform === "darwin" ? "/private/tmp" : process.platform === "win32" ? "C:\\Windows\\Temp" : "/tmp";
      expect(getSafeTempRoot(true)).toBe(expectedSafeRoot);

      const pdfRes = await callReadDocument(
        fx["classic.pdf"]!,
        { mode: "visual", pages: "1", max_dimension: 512, quality: 50 },
        { elevated: true },
      );
      expect(pdfRes.isError).toBeFalsy();
      expect(metaOf(pdfRes).format).toBe("pdf");

      const bigPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        randomBytes(Math.ceil(MAX_DOC_TOTAL_IMAGE_BYTES * 1.05)),
      ]);
      const docXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body><w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdBig"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body></w:document>`;
      const relsXml =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdBig" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/big.png"/></Relationships>';
      const bigDocxPath = join(workDir, "poisoned-tmp-big-image.docx");
      await writeFile(
        bigDocxPath,
        buildZip([
          { name: "word/document.xml", data: docXml },
          { name: "word/_rels/document.xml.rels", data: relsXml },
          { name: "word/media/big.png", data: bigPng, store: true },
        ]),
      );
      const imgRes = await callReadDocument(bigDocxPath, { mode: "hybrid" }, { elevated: true });
      expect(imgRes.isError).toBeFalsy();
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
    }
  }, 60_000);

  it("unwraps mc:AlternateContent Choice only in DOCX/PPTX and shifts XLSX shared formulas", async () => {
    const altDocxPath = join(workDir, "alternate-content.docx");
    const altDocXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    <w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:t>ChoiceRunText</w:t></mc:Choice><mc:Fallback><w:t>FallbackRunText</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>
    <mc:AlternateContent><mc:Choice Requires="wps"><w:p><w:r><w:t>ChoiceBodyText</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>FallbackBodyText</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
  </w:body>
</w:document>`;
    await writeFile(altDocxPath, buildZip([{ name: "word/document.xml", data: altDocXml }]));
    const docRes = await callReadDocument(altDocxPath);
    expect(docRes.isError).toBeFalsy();
    const docText = firstText(docRes);
    expect(docText.split("ChoiceRunText").length - 1).toBe(1);
    expect(docText.split("ChoiceBodyText").length - 1).toBe(1);
    expect(docText).not.toContain("FallbackRunText");
    expect(docText).not.toContain("FallbackBodyText");

    const altPptxPath = join(workDir, "alternate-content.pptx");
    const titleShape = (text: string): string => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const bodyShape = (text: string): string => `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="100"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:pPr lvl="0"/><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
    const altSlideXml = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><p:cSld><p:spTree><mc:AlternateContent><mc:Choice Requires="p14">${titleShape("ChoiceSlideTitle")}${bodyShape("ChoicePptxText")}</mc:Choice><mc:Fallback>${titleShape("FallbackSlideTitle")}${bodyShape("FallbackPptxText")}</mc:Fallback></mc:AlternateContent></p:spTree></p:cSld></p:sld>`;
    await writeFile(
      altPptxPath,
      buildZip([
        {
          name: "ppt/presentation.xml",
          data: '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        },
        {
          name: "ppt/_rels/presentation.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
        },
        { name: "ppt/slides/slide1.xml", data: altSlideXml },
      ]),
    );
    const pptxRes = await callReadDocument(altPptxPath);
    expect(pptxRes.isError).toBeFalsy();
    const pptxText = firstText(pptxRes);
    expect(pptxText.split("ChoicePptxText").length - 1).toBe(1);
    expect(pptxText).not.toContain("FallbackPptxText");
    expect(metaOf(pptxRes).outline[0].title).toBe("ChoiceSlideTitle");
    const pptxTocRes = await callReadDocument(altPptxPath, { mode: "toc" });
    expect(pptxTocRes.isError).toBeFalsy();
    expect(metaOf(pptxTocRes).outline[0].title).toBe("ChoiceSlideTitle");
    expect(firstText(pptxTocRes)).not.toContain("FallbackSlideTitle");

    const sharedXlsxPath = join(workDir, "shared-formula.xlsx");
    const sharedSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><f t="shared" ref="C1:C2" si="0">SUM(A1:B1)</f><v>3</v></c></row>
      <row r="2"><c r="A2"><v>10</v></c><c r="B2"><v>20</v></c><c r="C2"><f t="shared" si="0"/><v>30</v></c></row>
    </sheetData></worksheet>`;
    await writeFile(
      sharedXlsxPath,
      buildZip([
        {
          name: "xl/workbook.xml",
          data: '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        { name: "xl/worksheets/sheet1.xml", data: sharedSheet },
      ]),
    );
    const xlsxRes = await callReadDocument(sharedXlsxPath);
    expect(xlsxRes.isError).toBeFalsy();
    const xlsxText = firstText(xlsxRes);
    expect(xlsxText).toContain("3 [=SUM(A1:B1)]");
    expect(xlsxText).toContain("30 [=SUM(A2:B2)]");
  });

  it("warns when non-empty repeated ODS rows exceed the sheet safety limit and paginates within 2000 rows", async () => {
    const repeatedPath = join(workDir, "repeated-nonempty-rows.ods");
    const contentXml = `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="RepeatedSheet"><table:table-row table:number-rows-repeated="2500"><table:table-cell office:value-type="string"><text:p>Repeated</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`;
    await writeFile(
      repeatedPath,
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", store: true },
        { name: "content.xml", data: contentXml },
      ]),
    );
    const res = await callReadDocument(repeatedPath);
    expect(res.isError).toBeFalsy();
    const warnings = metaOf(res).warnings as string[];
    expect(Array.isArray(warnings)).toBe(true);
    expect(warnings.join(" ")).toContain(
      "Collapsed 2500 identical repeated rows in sheet 'RepeatedSheet' to 2000 preview rows",
    );

    const paginatedPath = join(workDir, "repeated-paginated.ods");
    const paginatedXml = contentXml
      .replace('table:number-rows-repeated="2500"', 'table:number-rows-repeated="120"')
      .replace('table:name="RepeatedSheet"', 'table:name="PagedSheet"');
    await writeFile(
      paginatedPath,
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", store: true },
        { name: "content.xml", data: paginatedXml },
      ]),
    );
    const pagedRes = await callReadDocument(paginatedPath, { row_offset: 100, max_rows: 5 });
    expect(pagedRes.isError).toBeFalsy();
    const pagedSummary = (metaOf(pagedRes).sheets as Array<{ returnedRows: string }>)[0];
    expect(pagedSummary?.returnedRows).toBe("100-104 of 120");
    expect(firstText(pagedRes).split("Repeated").length - 1).toBeGreaterThanOrEqual(5);
  });

  it("rejects invalid UTF-8 bytes beyond the 8 KiB sniff window in full and streamed read_file", async () => {
    const invalidPath = join(workDir, "late-invalid-utf8.txt");
    const validPrefix = `${'A'.repeat(9000)}\nline two\n`;
    await writeFile(
      invalidPath,
      Buffer.concat([Buffer.from(validPrefix, "utf8"), Buffer.from([0xff])]),
    );

    const fullRes = await executeLocalMcpTool("read_file", { path: invalidPath });
    expect(fullRes.isError).toBe(true);
    const fullText = firstText(fullRes);
    expect(fullText).not.toContain("\uFFFD");
    expect(fullText).toMatch(/invalid UTF-8|UTF-8 byte sequences/i);

    const streamedRes = await executeLocalMcpTool("read_file", {
      path: invalidPath,
      start_line: 1,
      end_line: 2,
    });
    expect(streamedRes.isError).toBe(true);
    const streamedText = firstText(streamedRes);
    expect(streamedText).not.toContain("\uFFFD");
    expect(streamedText).toMatch(/invalid UTF-8|UTF-8 byte sequences/i);
  });

  it("bounds PDF ObjStm-in-ObjStm resolution chains at depth 64 without RangeError", async () => {
    const total = 73;
    const entrySize = 7;
    const xrefData = Buffer.alloc(total * entrySize);
    const writeXrefEntry = (index: number, type: number, field1: number, field2: number) => {
      const off = index * entrySize;
      xrefData.writeUInt8(type, off);
      xrefData.writeUInt32BE(field1 >>> 0, off + 1);
      xrefData.writeUInt16BE(field2 & 0xffff, off + 5);
    };
    writeXrefEntry(0, 0, 0, 0);
    for (let i = 1; i <= 70; i++) writeXrefEntry(i, 2, i + 1, 0);
    const chunks: Buffer[] = [Buffer.from("%PDF-1.5\n", "latin1")];
    let cursor = chunks[0]!.length;
    const append = (buf: Buffer) => {
      chunks.push(buf);
      cursor += buf.length;
    };
    const offset71 = cursor;
    append(Buffer.from("71 0 obj\n<< /Dummy true >>\nendobj\n", "latin1"));
    const xrefOffset = cursor;
    writeXrefEntry(71, 1, offset71, 0);
    writeXrefEntry(72, 1, xrefOffset, 0);
    const xrefStream = pdfStream(
      `/Type /XRef /Size ${total} /Root 1 0 R /W [1 4 2] /Index [0 ${total}] /Filter /FlateDecode`,
      deflateSync(xrefData),
    );
    append(Buffer.concat([Buffer.from("72 0 obj\n", "latin1"), xrefStream, Buffer.from("\nendobj\n", "latin1")]));
    append(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, "latin1"));
    const chainPdf = Buffer.concat(chunks);

    let chainError: unknown;
    try {
      parsePdfPureTs(chainPdf);
    } catch (err) {
      chainError = err;
    }
    expect(chainError).toBeInstanceOf(Error);
    expect(chainError).not.toBeInstanceOf(RangeError);
    expect((chainError as Error).message).toMatch(/nesting depth exceeds 64 safety limit/i);

    const chainPath = join(workDir, "objstm-chain.pdf");
    await writeFile(chainPath, chainPdf);
    const res = await callReadDocument(chainPath, { mode: "text" }, { elevated: true });
    expect(res.isError).toBe(true);
    const text = firstText(res);
    expect(text).not.toMatch(/RangeError|Maximum call stack/i);
    expect(text).toMatch(/nesting depth exceeds 64 safety limit/i);
  });

  it("guards malformed XLSX coordinates, sparse chart indices, and complex shared formulas", async () => {
    const sheetXml = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="ZZZZZZ1"><v>HugeCoord</v></c></row>
      <row r="2"><c r="A2"><v>AfterHuge</v></c></row>
    </sheetData></worksheet>`;
    const malformedPath = join(workDir, "malformed-coordinate.xlsx");
    await writeFile(
      malformedPath,
      buildZip([
        {
          name: "xl/workbook.xml",
          data: '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        { name: "xl/worksheets/sheet1.xml", data: sheetXml },
      ]),
    );
    const malformedRes = await callReadDocument(malformedPath);
    expect(malformedRes.isError).toBeFalsy();
    expect(firstText(malformedRes)).toContain("AfterHuge");

    const sparseChart = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:title><a:p xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:r><a:t>Sparse Chart</a:t></a:r></a:p></c:title><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>Series A</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="5000000"><c:v>Cat5M</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="5000000"><c:v>123</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
    const sparseMd = parseOoxmlChartMarkdown(sparseChart);
    expect(sparseMd).toContain("Sparse Chart");
    expect(sparseMd).toContain("Series A");
    expect(sparseMd).toContain("Cat5M");
    expect(sparseMd).toContain("123");
    expect(sparseMd.length).toBeLessThan(5000);

    const densePoints = Array.from(
      { length: 300 },
      (_, i) => `<c:pt idx="${i}"><c:v>V${i}</c:v></c:pt>`,
    ).join("");
    const truncatedChart = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>SeriesT</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache>${densePoints}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>${densePoints}</c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
    const truncatedMd = parseOoxmlChartMarkdown(truncatedChart);
    expect(truncatedMd).toContain("chart points truncated");
    expect(truncatedMd.split("V299").length - 1).toBe(0);

    const formulaSheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="C1"><f t="shared" ref="C1:C2" si="0">="B2"&amp;'Q1'!A1&amp;SUM(A1:B1)</f><v>0</v></c><c r="E1"><f t="shared" ref="E1:F1" si="1">XFD1</f><v>0</v></c><c r="F1"><f t="shared" si="1"/><v>0</v></c></row>
      <row r="2"><c r="C2"><f t="shared" si="0"/><v>0</v></c></row>
    </sheetData></worksheet>`;
    const formulaPath = join(workDir, "shared-formula-complex.xlsx");
    await writeFile(
      formulaPath,
      buildZip([
        {
          name: "xl/workbook.xml",
          data: '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        { name: "xl/worksheets/sheet1.xml", data: formulaSheet },
      ]),
    );
    const formulaRes = await callReadDocument(formulaPath);
    expect(formulaRes.isError).toBeFalsy();
    const formulaText = firstText(formulaRes);
    expect(formulaText).toContain('[="B2"&\'Q1\'!A2&SUM(A2:B2)]');
    expect(formulaText).toContain("[=#REF!]");
  });

  it("unwraps DOCX mc:AlternateContent inside table rows, cells, and cell bodies", async () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
  <w:tbl>
    <mc:AlternateContent><mc:Choice Requires="wps"><w:tr><w:tc><w:p><w:r><w:t>ChoiceRow</w:t></w:r></w:p></w:tc></w:tr></mc:Choice><mc:Fallback><w:tr><w:tc><w:p><w:r><w:t>FallbackRow</w:t></w:r></w:p></w:tc></w:tr></mc:Fallback></mc:AlternateContent>
    <w:tr><mc:AlternateContent><mc:Choice Requires="wps"><w:tc><w:p><w:r><w:t>ChoiceCell</w:t></w:r></w:p></w:tc></mc:Choice><mc:Fallback><w:tc><w:p><w:r><w:t>FallbackCell</w:t></w:r></w:p></w:tc></mc:Fallback></mc:AlternateContent></w:tr>
    <w:tr><w:tc><mc:AlternateContent><mc:Choice Requires="wps"><w:p><w:r><w:t>ChoiceBody</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>FallbackBody</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:tc></w:tr>
  </w:tbl>
</w:body></w:document>`;
    const docxPath = join(workDir, "table-alternate.docx");
    await writeFile(docxPath, buildZip([{ name: "word/document.xml", data: docXml }]));
    const res = await callReadDocument(docxPath);
    expect(res.isError).toBeFalsy();
    const text = firstText(res);
    expect(text.split("ChoiceRow").length - 1).toBe(1);
    expect(text.split("ChoiceCell").length - 1).toBe(1);
    expect(text.split("ChoiceBody").length - 1).toBe(1);
    expect(text).not.toContain("FallbackRow");
    expect(text).not.toContain("FallbackCell");
    expect(text).not.toContain("FallbackBody");
  });

  it("resolves PPTX speaker notes strictly through each slide's own relationships after reordering", async () => {
    const slideXml = (text: string): string => `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const notesXml = `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Notes for Slide One</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
    const pptxPath = join(workDir, "reordered-notes.pptx");
    await writeFile(
      pptxPath,
      buildZip([
        {
          name: "ppt/presentation.xml",
          data: '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldIdLst><p:sldId id="257" r:id="rId2"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
        },
        {
          name: "ppt/_rels/presentation.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>',
        },
        { name: "ppt/slides/slide1.xml", data: slideXml("Physical Slide One") },
        { name: "ppt/slides/slide2.xml", data: slideXml("Physical Slide Two") },
        {
          name: "ppt/slides/_rels/slide1.xml.rels",
          data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
        },
        { name: "ppt/notesSlides/notesSlide1.xml", data: notesXml },
      ]),
    );
    const page1 = await callReadDocument(pptxPath, { pages: "1" });
    expect(page1.isError).toBeFalsy();
    const page1Text = firstText(page1);
    expect(page1Text).toContain("Physical Slide Two");
    expect(page1Text).not.toContain("Notes for Slide One");
    const page2 = await callReadDocument(pptxPath, { pages: "2" });
    expect(page2.isError).toBeFalsy();
    const page2Text = firstText(page2);
    expect(page2Text).toContain("Physical Slide One");
    expect(page2Text).toContain("Notes for Slide One");
  });

  it("reads sparse ODS BM1 cells and isolates ODS/ODT annotations and notes", async () => {
    const odsXml = `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:body><office:spreadsheet><table:table table:name="Sparse"><table:table-row><table:table-cell table:number-columns-repeated="64"/><table:table-cell office:value-type="string"><text:p>BMValue</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>CellValue</text:p><office:annotation><dc:creator>Alice</dc:creator><text:p>HiddenAnnotation</text:p></office:annotation></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`;
    const odsPath = join(workDir, "sparse-annotation.ods");
    await writeFile(
      odsPath,
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.spreadsheet", store: true },
        { name: "content.xml", data: odsXml },
      ]),
    );
    const odsFalse = await callReadDocument(odsPath, { include_notes_and_comments: false });
    expect(odsFalse.isError).toBeFalsy();
    const odsFalseText = firstText(odsFalse);
    expect(odsFalseText).toContain("BMValue");
    expect(odsFalseText).toContain("CellValue");
    expect(odsFalseText).toContain("BM");
    expect(odsFalseText).not.toContain("HiddenAnnotation");
    const odsTrue = await callReadDocument(odsPath, { include_notes_and_comments: true });
    expect(odsTrue.isError).toBeFalsy();
    expect(firstText(odsTrue)).toContain("HiddenAnnotation");

    const odtXml = `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>MainText<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>NoteBodySecret</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>`;
    const odtPath = join(workDir, "note-gating.odt");
    await writeFile(
      odtPath,
      buildZip([
        { name: "mimetype", data: "application/vnd.oasis.opendocument.text", store: true },
        { name: "content.xml", data: odtXml },
      ]),
    );
    const odtFalse = await callReadDocument(odtPath, { include_notes_and_comments: false });
    expect(odtFalse.isError).toBeFalsy();
    expect(firstText(odtFalse)).toContain("MainText");
    expect(firstText(odtFalse)).not.toContain("NoteBodySecret");
    const odtTrue = await callReadDocument(odtPath, { include_notes_and_comments: true });
    expect(odtTrue.isError).toBeFalsy();
    expect(firstText(odtTrue)).toContain("NoteBodySecret");
  });

  it("decodes negative BIFF8 RK floats and rejects external symlinks in iWork directory bundles", async () => {
    const xlsRes = await callReadDocument(fx["legacy.xls"]!);
    expect(xlsRes.isError).toBeFalsy();
    const xlsText = firstText(xlsRes);
    expect(xlsText).toContain("-1.5");
    expect(xlsText).toContain("-42.25");

    const outsideDir = join(workDir, "outside-iwork-secret");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "Preview.pdf"), "%PDF-1.4\nSecretExternalPreview\n%%EOF\n", "latin1");
    const bundleDir = join(workDir, "SymlinkBundle.pages");
    await mkdir(bundleDir, { recursive: true });
    await writeFile(join(bundleDir, "Index.iwa"), Buffer.from("fake-iwa", "latin1"));
    await symlink(outsideDir, join(bundleDir, "QuickLook"), "dir");
    const iworkRes = await callReadDocument(bundleDir);
    expect(iworkRes.isError).toBe(true);
    const iworkText = firstText(iworkRes);
    expect(iworkText).toMatch(/outside bundle root|symlink/i);
    expect(iworkText).not.toContain("SecretExternalPreview");
  });

  it("fixes DOC field stack, RTF uc fallback symbols, ipynb fencing, HTML BOM, MIME ancestry, and CSV delimiter scoring", async () => {
    const docPath = join(workDir, "field-no-separator.doc");
    await writeFile(docPath, buildDocWithCompressedText("\x13 DATE \x15 Visible Text After Field\r"));
    const docRes = await callReadDocument(docPath);
    expect(docRes.isError).toBeFalsy();
    const docText = firstText(docRes);
    expect(docText).toContain("Visible Text After Field");
    expect(docText).not.toContain("DATE");

    const rtfPath = join(workDir, "uc-fallback-symbol.rtf");
    await writeFile(rtfPath, "{\\rtf1\\ansi\\uc1\\u160\\~X}", "latin1");
    const rtfRes = await callReadDocument(rtfPath);
    expect(rtfRes.isError).toBeFalsy();
    const rtfText = firstText(rtfRes);
    expect(rtfText).toContain("\u00a0X");
    expect(rtfText).not.toContain("\u00a0\u00a0X");

    const ipynbPath = join(workDir, "backtick-fence.ipynb");
    await writeFile(
      ipynbPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            metadata: {},
            source: ['print("```")\n', "```"],
            outputs: [
              { output_type: "stream", name: "stdout", text: ["```\n"] },
            ],
            execution_count: 1,
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
      "utf8",
    );
    const ipynbRes = await callReadDocument(ipynbPath);
    expect(ipynbRes.isError).toBeFalsy();
    const ipynbText = firstText(ipynbRes);
    expect(ipynbText).toContain("````python");
    expect(ipynbText).toContain("````text");

    const htmlPath = join(workDir, "utf8-bom-stale-meta.html");
    const htmlBody = Buffer.from(
      '<html><head><meta charset="windows-1252"><title>BOM Title</title></head><body>中文 café</body></html>',
      "utf8",
    );
    await writeFile(htmlPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), htmlBody]));
    const htmlRes = await callReadDocument(htmlPath);
    expect(htmlRes.isError).toBeFalsy();
    const htmlText = firstText(htmlRes);
    expect(htmlText).toContain("中文 café");
    expect(htmlText).not.toContain("ä¸");

    const emlPath = join(workDir, "attached-alternative.eml");
    await writeFile(
      emlPath,
      [
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="mix"',
        "Subject: Attached Alt Test",
        "",
        "--mix",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Main plain body",
        "--mix",
        'Content-Type: multipart/alternative; boundary="alt"',
        'Content-Disposition: attachment; filename="attached.eml"',
        "",
        "--alt",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Attached alt plain",
        "--alt",
        'Content-Type: text/html; charset="utf-8"',
        "",
        "<p>Attached alt HTML</p>",
        "--alt--",
        "--mix--",
      ].join("\r\n"),
      "utf8",
    );
    const emlRes = await callReadDocument(emlPath);
    expect(emlRes.isError).toBeFalsy();
    const emlText = firstText(emlRes);
    expect(emlText).toContain("Main plain body");
    expect(emlText).not.toContain("Attached alt HTML");
    expect(emlText).not.toContain("Attached alt plain");

    const relatedPath = join(workDir, "related-start.eml");
    await writeFile(
      relatedPath,
      [
        "MIME-Version: 1.0",
        'Content-Type: multipart/related; boundary="rel"; type="text/html"; start="<root-part>"',
        "Subject: Related Start Test",
        "",
        "--rel",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "Wrong root body",
        "--rel",
        'Content-Type: text/html; charset="utf-8"',
        "Content-ID: <root-part>",
        "",
        "<p>StartHtmlBody</p>",
        "--rel--",
      ].join("\r\n"),
      "utf8",
    );
    const relatedRes = await callReadDocument(relatedPath);
    expect(relatedRes.isError).toBeFalsy();
    const relatedText = firstText(relatedRes);
    expect(relatedText).toContain("StartHtmlBody");
    expect(relatedText).not.toContain("Wrong root body");

    const csvPath = join(workDir, "delimiter-score.csv");
    await writeFile(
      csvPath,
      "id,description\n1,red;green;blue\n2,x;y;z\n",
      "utf8",
    );
    const csvRes = await callReadDocument(csvPath);
    expect(csvRes.isError).toBeFalsy();
    const csvText = firstText(csvRes);
    expect(csvText).toContain("| id | description |");
    expect(csvText).toContain("| 1 | red;green;blue |");

    // Round 3 regressions:
    // 1. ZIP with ./word/document.xml in both local and central directory headers
    const dotSlashDocx = join(workDir, "dotslash.docx");
    await writeFile(
      dotSlashDocx,
      buildZip([
        {
          name: "./word/document.xml",
          data: "<w:document><w:body><w:p><w:r><w:t>DotSlashDocxOk</w:t></w:r></w:p></w:body></w:document>",
        },
      ]),
    );
    const dotSlashRes = await callReadDocument(dotSlashDocx);
    expect(dotSlashRes.isError).toBeFalsy();
    expect(firstText(dotSlashRes)).toContain("DotSlashDocxOk");

    // 2. HTML with 7 distinct inline data-URI images -> capped to 6 with truncated: true & warning
    const sevenImgsHtml = join(workDir, "seven-images.html");
    const imgTags = Array.from(
      { length: 7 },
      (_, idx) =>
        `<img alt="img-${idx + 1}" src="data:image/png;base64,${makeSolidPng(2, 2, idx * 30, 100, 150).toString("base64")}">`,
    ).join("");
    await writeFile(sevenImgsHtml, `<html><body><p>Gallery</p>${imgTags}</body></html>`, "utf8");
    const sevenRes = await callReadDocument(sevenImgsHtml, { mode: "hybrid" });
    expect(sevenRes.isError).toBeFalsy();
    expect(imageBlocks(sevenRes)).toHaveLength(6);
    expect(metaOf(sevenRes).truncated).toBe(true);
    expect((metaOf(sevenRes).warnings as string[]).join(" ")).toMatch(/Capped embedded media images to 6 of 7/);

    // 3. read_file EOF total_lines parity between full read and streamed line-slice read (empty file & trailing newline)
    const emptyTxt = join(workDir, "empty-lines.txt");
    await writeFile(emptyTxt, "", "utf8");
    const emptyFull = await executeLocalMcpTool("read_file", { path: emptyTxt });
    const emptySliced = await executeLocalMcpTool("read_file", { path: emptyTxt, start_line: 1, end_line: 5 });
    expect(metaOf(emptyFull).total_lines).toBe(0);
    expect(metaOf(emptySliced).total_lines).toBe(0);

    const trailingNlTxt = join(workDir, "trailing-nl.txt");
    await writeFile(trailingNlTxt, "a\n", "utf8");
    const nlFull = await executeLocalMcpTool("read_file", { path: trailingNlTxt });
    const nlSliced = await executeLocalMcpTool("read_file", { path: trailingNlTxt, start_line: 1, end_line: 5 });
    expect(metaOf(nlFull).total_lines).toBe(2);
    expect(metaOf(nlSliced).total_lines).toBe(2);

    // 4. EML multipart/mixed with leading inline image BEFORE text/plain body preserves text body
    const inlineImgFirstEml = join(workDir, "inline-image-first.eml");
    await writeFile(
      inlineImgFirstEml,
      [
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="m2"',
        "Subject: Leading Image EML",
        "",
        "--m2",
        "Content-Type: image/png",
        "Content-Transfer-Encoding: base64",
        "Content-Disposition: inline; filename=\"logo.png\"",
        "",
        pngBase64,
        "--m2",
        'Content-Type: text/plain; charset="utf-8"',
        "",
        "ActualTrailingMessageBody",
        "--m2--",
      ].join("\r\n"),
      "utf8",
    );
    const imgFirstRes = await callReadDocument(inlineImgFirstEml, { mode: "hybrid" });
    expect(imgFirstRes.isError).toBeFalsy();
    expect(firstText(imgFirstRes)).toContain("ActualTrailingMessageBody");
    expect(imageBlocks(imgFirstRes)).toHaveLength(1);

    // 5. XLSX sparse sheet with A1 and BM1 (col 65) preserves both populated columns
    const sparseXlsx = join(workDir, "sparse-bm1.xlsx");
    await writeFile(
      sparseXlsx,
      buildZip([
        {
          name: "xl/workbook.xml",
          data: '<workbook><sheets><sheet name="Wide" sheetId="1" r:id="rId1"/></sheets></workbook>',
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>LeftVal</t></is></c><c r="BM1" t="inlineStr"><is><t>FarRightBM1</t></is></c></row></sheetData></worksheet>',
        },
      ]),
    );
    const sparseXlsxRes = await callReadDocument(sparseXlsx);
    expect(sparseXlsxRes.isError).toBeFalsy();
    expect(firstText(sparseXlsxRes)).toContain("LeftVal");
    expect(firstText(sparseXlsxRes)).toContain("FarRightBM1");

    // 6. BOM-only UTF-8 total_lines parity (0 lines in both full and streamed read)
    const bomOnlyTxt = join(workDir, "bom-only.txt");
    await writeFile(bomOnlyTxt, Buffer.from([0xef, 0xbb, 0xbf]));
    const bomFull = await executeLocalMcpTool("read_file", { path: bomOnlyTxt });
    const bomSliced = await executeLocalMcpTool("read_file", { path: bomOnlyTxt, start_line: 1, end_line: 5 });
    expect(metaOf(bomFull).total_lines).toBe(0);
    expect(metaOf(bomSliced).total_lines).toBe(0);

    // 7. htmlToMarkdown direct full-document structure preservation (<html><body><h1>...</h1><p>...</p></body></html>)
    const { htmlToMarkdown } = await import("./doc-readers/xml-utils.js");
    const fullDocMd = htmlToMarkdown("<html><body><h1>DocHeading</h1><p>FirstPara</p><p>SecondPara</p></body></html>");
    expect(fullDocMd.markdown).toContain("# DocHeading\n\nFirstPara\n\nSecondPara");
  });
});
