import { randomUUID } from "node:crypto";
import * as net from "node:net";
import * as tls from "node:tls";
import type {
  BotEmailMessageDetail,
  BotEmailMessageSummary,
} from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Charset & RFC 2047 / Modified UTF-7 / RFC 5322 MIME Codec
// ─────────────────────────────────────────────────────────────────────────────

const CHARSET_ALIASES: Readonly<Record<string, string>> = {
  utf8: "utf-8",
  "utf-8": "utf-8",
  ascii: "utf-8",
  "us-ascii": "utf-8",
  gb2312: "gbk",
  gbk: "gbk",
  cp936: "gbk",
  "ms936": "gbk",
  gb18030: "gb18030",
  big5: "big5",
  latin1: "iso-8859-1",
  "iso-8859-1": "iso-8859-1",
  "iso_8859-1": "iso-8859-1",
  cp1252: "windows-1252",
  "windows-1252": "windows-1252",
};

export function decodeCharsetBytes(bytes: Uint8Array, rawCharset = "utf-8"): string {
  if (bytes.byteLength === 0) return "";
  const cleaned = rawCharset.trim().replace(/^["']|["']$/g, "").toLowerCase();
  const normalized = CHARSET_ALIASES[cleaned] ?? (cleaned || "utf-8");
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function decodeQEncodedBytes(payload: string): Buffer {
  const out: number[] = [];
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload[i];
    if (ch === "_") {
      out.push(0x20);
    } else if (ch === "=" && i + 2 < payload.length) {
      const hex = payload.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
      } else {
        out.push(0x3d);
      }
    } else if (ch !== undefined) {
      out.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(out);
}

/**
 * Decodes RFC 2047 encoded-words (`=?charset?B?...?=` and `=?charset?Q?...?=`),
 * collapsing whitespace between adjacent encoded-words and coalescing adjacent
 * same-charset byte runs so split multi-byte UTF-8 / GBK / GB18030 sequences never corrupt.
 */
export function decodeRfc2047(input: string): string {
  if (!input || !input.includes("=?")) return input;

  const tokenRegex = /=\?([^?*\s]+)(?:\*[^?\s]+)?\?([bBqQ])\?([^?]*)\?=/g;
  const segments: Array<
    | { kind: "text"; value: string }
    | { kind: "encoded"; charset: string; bytes: Buffer }
  > = [];

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(input)) !== null) {
    if (match.index > lastIndex) {
      const between = input.slice(lastIndex, match.index);
      const prev = segments[segments.length - 1];
      // RFC 2047 §6.2: linear-white-space between two encoded-words is ignored.
      if (!(prev?.kind === "encoded" && /^[ \t\r\n]+$/.test(between))) {
        segments.push({ kind: "text", value: between });
      }
    }

    const rawCharset = (match[1] ?? "utf-8").toLowerCase();
    const encoding = (match[2] ?? "B").toUpperCase();
    const payload = match[3] ?? "";
    const bytes =
      encoding === "B"
        ? Buffer.from(payload.replace(/\s+/g, ""), "base64")
        : decodeQEncodedBytes(payload);

    const prev = segments[segments.length - 1];
    if (prev?.kind === "encoded" && prev.charset === rawCharset) {
      prev.bytes = Buffer.concat([prev.bytes, bytes]);
    } else {
      segments.push({ kind: "encoded", charset: rawCharset, bytes });
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    segments.push({ kind: "text", value: input.slice(lastIndex) });
  }

  return segments
    .map((seg) =>
      seg.kind === "text" ? seg.value : decodeCharsetBytes(seg.bytes, seg.charset),
    )
    .join("");
}

export function sanitizeHeaderText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Encodes non-ASCII header text into RFC 2047 UTF-8 Base64 encoded-words,
 * splitting cleanly on UTF-8 codepoint boundaries so every word stays <= 75 chars.
 */
export function encodeRfc2047Word(text: string): string {
  const clean = sanitizeHeaderText(text);
  if (clean.length === 0) return "";
  if (/^[\x20-\x7e]*$/.test(clean) && !clean.includes("=?")) {
    return clean;
  }

  const chunks: Buffer[] = [];
  let currentBytes: Buffer[] = [];
  let currentLen = 0;

  for (const codePoint of clean) {
    const cpBuf = Buffer.from(codePoint, "utf8");
    if (currentLen + cpBuf.byteLength > 42 && currentLen > 0) {
      chunks.push(Buffer.concat(currentBytes));
      currentBytes = [cpBuf];
      currentLen = cpBuf.byteLength;
    } else {
      currentBytes.push(cpBuf);
      currentLen += cpBuf.byteLength;
    }
  }
  if (currentBytes.length > 0) {
    chunks.push(Buffer.concat(currentBytes));
  }

  return chunks
    .map((chunk) => `=?UTF-8?B?${chunk.toString("base64")}?=`)
    .join("\r\n ");
}

/**
 * Decodes IMAP4rev1 Modified UTF-7 mailbox names (RFC 3501 §5.1.3),
 * e.g. `&g0l6P3ux-` -> `草稿箱`, while leaving already-UTF-8 strings intact.
 */
export function decodeImapUtf7(mailbox: string): string {
  if (!mailbox.includes("&")) return mailbox;
  return mailbox.replace(/&([A-Za-z0-9+,]*)-/g, (full, b64Part: string) => {
    if (b64Part === "") return "&";
    const standardB64 = b64Part.replace(/,/g, "/");
    const padded = standardB64 + "=".repeat((4 - (standardB64.length % 4)) % 4);
    const buf = Buffer.from(padded, "base64");
    if (buf.byteLength === 0 || buf.byteLength % 2 !== 0) {
      return full;
    }
    let out = "";
    for (let i = 0; i < buf.byteLength; i += 2) {
      out += String.fromCharCode(buf.readUInt16BE(i));
    }
    return out;
  });
}

export function encodeImapUtf7(mailbox: string): string {
  let out = "";
  let nonAscii = "";

  const flushNonAscii = (): void => {
    if (!nonAscii) return;
    const buf = Buffer.alloc(nonAscii.length * 2);
    for (let i = 0; i < nonAscii.length; i += 1) {
      buf.writeUInt16BE(nonAscii.charCodeAt(i), i * 2);
    }
    const b64 = buf.toString("base64").replace(/=+$/, "").replace(/\//g, ",");
    out += `&${b64}-`;
    nonAscii = "";
  };

  for (let i = 0; i < mailbox.length; i += 1) {
    const code = mailbox.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flushNonAscii();
      if (code === 0x26) {
        out += "&-";
      } else {
        out += mailbox[i];
      }
    } else {
      nonAscii += mailbox[i];
    }
  }
  flushNonAscii();
  return out;
}

export function decodeQuotedPrintable(input: Buffer | string): Buffer {
  const text = typeof input === "string" ? input : input.toString("latin1");
  const strippedSoftBreaks = text.replace(/=[ \t]*\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < strippedSoftBreaks.length; i += 1) {
    const ch = strippedSoftBreaks[i];
    if (ch === "=" && i + 2 < strippedSoftBreaks.length) {
      const hex = strippedSoftBreaks.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    if (ch !== undefined) {
      out.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(out);
}

export function stripHtmlToText(html: string): string {
  if (!html) return "";
  let text = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : "";
    });

  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractEmailAddress(raw: string): string {
  const cleaned = sanitizeHeaderText(decodeRfc2047(raw));
  const angleMatch = /<([^<>@\s]+@[^<>@\s]+)>/.exec(cleaned);
  if (angleMatch?.[1]) {
    return angleMatch[1].trim();
  }
  const plainMatch = /([^\s<>,"']+@[^\s<>,"']+)/.exec(cleaned);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim();
  }
  return cleaned;
}

export function parseAddressList(headerValue: string | undefined): string[] {
  if (!headerValue) return [];
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;

  for (let i = 0; i < headerValue.length; i += 1) {
    const ch = headerValue[i];
    if (ch === '"' && headerValue[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && ch === "<") {
      angleDepth += 1;
      current += ch;
    } else if (!inQuotes && ch === ">" && angleDepth > 0) {
      angleDepth -= 1;
      current += ch;
    } else if (!inQuotes && angleDepth === 0 && (ch === "," || ch === ";")) {
      const decoded = decodeRfc2047(current).trim();
      if (decoded.length > 0) parts.push(decoded);
      current = "";
    } else if (ch !== undefined) {
      current += ch;
    }
  }
  const tail = decodeRfc2047(current).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

export function formatMimeAddress(address: string, displayName?: string): string {
  const cleanAddr = sanitizeHeaderText(address);
  if (displayName && displayName.trim().length > 0) {
    const addrOnly = extractEmailAddress(cleanAddr);
    return `${encodeRfc2047Word(displayName.trim())} <${addrOnly}>`;
  }
  const match = /^(.*?)<([^<>]+)>$/.exec(cleanAddr);
  if (match) {
    const rawName = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    const addrOnly = (match[2] ?? "").trim();
    if (rawName.length > 0) {
      return `${encodeRfc2047Word(rawName)} <${addrOnly}>`;
    }
    return `<${addrOnly}>`;
  }
  return cleanAddr;
}

interface ParsedContentType {
  mimeType: string;
  params: Record<string, string>;
}

function parseContentType(raw: string | undefined): ParsedContentType {
  if (!raw) {
    return { mimeType: "text/plain", params: {} };
  }
  const segments = raw.split(";");
  const mimeType = (segments[0] ?? "text/plain").trim().toLowerCase() || "text/plain";
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    const eqIdx = seg.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    let val = seg.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    if (key.endsWith("*")) {
      const baseKey = key.slice(0, -1);
      const rfc2231 = /^([^']*)'[^']*'(.*)$/.exec(val);
      if (rfc2231) {
        try {
          params[baseKey] = decodeURIComponent(rfc2231[2] ?? "");
        } catch {
          params[baseKey] = rfc2231[2] ?? val;
        }
      } else {
        params[baseKey] = val;
      }
    } else {
      params[key] = val;
    }
  }
  return { mimeType, params };
}

function splitHeaderAndBodyBytes(raw: Buffer): { headerText: string; bodyBytes: Buffer } {
  for (let i = 0; i < raw.byteLength - 1; i += 1) {
    if (
      raw[i] === 0x0d &&
      raw[i + 1] === 0x0a &&
      raw[i + 2] === 0x0d &&
      raw[i + 3] === 0x0a
    ) {
      return {
        headerText: raw.subarray(0, i).toString("latin1"),
        bodyBytes: raw.subarray(i + 4),
      };
    }
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) {
      return {
        headerText: raw.subarray(0, i).toString("latin1"),
        bodyBytes: raw.subarray(i + 2),
      };
    }
  }
  return {
    headerText: raw.toString("latin1"),
    bodyBytes: Buffer.alloc(0),
  };
}

function parseHeadersBlock(headerText: string): Record<string, string> {
  const unfolded = headerText.replace(/\r?\n([ \t]+)/g, " ");
  const lines = unfolded.split(/\r?\n/);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = line.slice(colonIdx + 1).trim();
    // Convert raw latin1 header string bytes back to Buffer before RFC 2047 or raw UTF-8 decode
    const rawValBytes = Buffer.from(rawVal, "latin1");
    const utf8Val = rawValBytes.toString("utf8");
    const decoded = decodeRfc2047(utf8Val);
    const existing = headers[name];
    headers[name] = existing !== undefined ? `${existing}, ${decoded}` : decoded;
  }
  return headers;
}

function decodeSinglePartBytes(
  bodyBytes: Buffer,
  transferEncoding: string | undefined,
): Buffer {
  const enc = (transferEncoding ?? "7bit").trim().toLowerCase();
  if (enc === "base64") {
    const b64 = bodyBytes.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, "");
    return Buffer.from(b64, "base64");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(bodyBytes);
  }
  return bodyBytes;
}

function splitMultipartParts(bodyBytes: Buffer, boundary: string): Buffer[] {
  const rawLatin1 = bodyBytes.toString("latin1");
  const delimiter = `--${boundary}`;
  const closeDelimiter = `--${boundary}--`;
  const parts: Buffer[] = [];

  let searchFrom = 0;
  const firstIdx = rawLatin1.indexOf(delimiter, searchFrom);
  if (firstIdx < 0) return parts;

  searchFrom = firstIdx + delimiter.length;
  while (searchFrom < rawLatin1.length) {
    if (rawLatin1.startsWith("--", searchFrom)) {
      break;
    }
    if (rawLatin1.startsWith("\r\n", searchFrom)) {
      searchFrom += 2;
    } else if (rawLatin1.startsWith("\n", searchFrom)) {
      searchFrom += 1;
    }

    const nextIdx = rawLatin1.indexOf(`\n${delimiter}`, searchFrom);
    let partEnd: number;
    let nextStart: number;
    if (nextIdx >= 0) {
      partEnd = rawLatin1[nextIdx - 1] === "\r" ? nextIdx - 1 : nextIdx;
      nextStart = nextIdx + 1 + delimiter.length;
    } else {
      const endClose = rawLatin1.indexOf(closeDelimiter, searchFrom);
      if (endClose >= 0) {
        partEnd =
          rawLatin1[endClose - 2] === "\r" && rawLatin1[endClose - 1] === "\n"
            ? endClose - 2
            : rawLatin1[endClose - 1] === "\n"
              ? endClose - 1
              : endClose;
        parts.push(bodyBytes.subarray(searchFrom, partEnd));
        break;
      }
      parts.push(bodyBytes.subarray(searchFrom));
      break;
    }

    parts.push(bodyBytes.subarray(searchFrom, partEnd));
    searchFrom = nextStart;
  }

  return parts;
}

function extractBodyTextFromMimeEntity(
  headers: Record<string, string>,
  bodyBytes: Buffer,
): { plain?: string; html?: string } {
  const { mimeType, params } = parseContentType(headers["content-type"]);
  const disposition = (headers["content-disposition"] ?? "").toLowerCase();
  if (disposition.startsWith("attachment")) {
    return {};
  }

  if (mimeType.startsWith("multipart/")) {
    const boundary = params["boundary"];
    if (!boundary) {
      return {};
    }
    const subParts = splitMultipartParts(bodyBytes, boundary);
    const plains: string[] = [];
    const htmls: string[] = [];
    for (const partBuf of subParts) {
      const { headerText, bodyBytes: partBody } = splitHeaderAndBodyBytes(partBuf);
      const partHeaders = parseHeadersBlock(headerText);
      const extracted = extractBodyTextFromMimeEntity(partHeaders, partBody);
      if (extracted.plain !== undefined && extracted.plain.length > 0) {
        plains.push(extracted.plain);
      }
      if (extracted.html !== undefined && extracted.html.length > 0) {
        htmls.push(extracted.html);
      }
    }
    return {
      ...(plains.length > 0 ? { plain: plains.join("\n\n") } : {}),
      ...(htmls.length > 0 ? { html: htmls.join("\n\n") } : {}),
    };
  }

  const decodedBytes = decodeSinglePartBytes(
    bodyBytes,
    headers["content-transfer-encoding"],
  );
  const charset = params["charset"] ?? "utf-8";

  if (mimeType === "text/html") {
    const htmlRaw = decodeCharsetBytes(decodedBytes, charset);
    return { html: stripHtmlToText(htmlRaw) };
  }

  if (mimeType === "text/plain" || !headers["content-type"]) {
    const text = decodeCharsetBytes(decodedBytes, charset)
      .replace(/\r\n/g, "\n")
      .trim();
    return { plain: text };
  }

  return {};
}

export interface ParsedRfc5322Message {
  messageId?: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date?: string;
  textBody: string;
  snippet: string;
  rawHeaders: Record<string, string>;
}

export function parseRfc5322Message(raw: Buffer | string): ParsedRfc5322Message {
  const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  const { headerText, bodyBytes } = splitHeaderAndBodyBytes(buf);
  const rawHeaders = parseHeadersBlock(headerText);

  const from = (rawHeaders["from"] ?? "").trim();
  const to = parseAddressList(rawHeaders["to"]);
  const cc = parseAddressList(rawHeaders["cc"]);
  const subject = (rawHeaders["subject"] ?? "").trim();
  const date = rawHeaders["date"]?.trim();
  const messageId = rawHeaders["message-id"]?.trim();

  const extracted = extractBodyTextFromMimeEntity(rawHeaders, bodyBytes);
  const textBody = (extracted.plain ?? extracted.html ?? "").trim();
  const snippet = textBody.replace(/\s+/g, " ").trim().slice(0, 160);

  return {
    ...(messageId ? { messageId } : {}),
    from,
    to,
    cc,
    subject,
    ...(date ? { date } : {}),
    textBody,
    snippet,
    rawHeaders,
  };
}

export interface BuildRfc5322MimeInput {
  fromAddress: string;
  fromDisplayName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  includeBccHeader?: boolean;
  replyTo?: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
  date?: Date;
}

function wrapBase64Lines(b64: string, width = 76): string {
  if (b64.length === 0) return "";
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += width) {
    lines.push(b64.slice(i, i + width));
  }
  return lines.join("\r\n");
}

export function buildRfc5322MimeMessage(input: BuildRfc5322MimeInput): {
  messageId: string;
  rawMime: Buffer;
} {
  if (input.to.length === 0) {
    throw new Error("At least one 'To' recipient is required");
  }
  const senderAddrOnly = extractEmailAddress(input.fromAddress);
  const domainPart = senderAddrOnly.includes("@")
    ? (senderAddrOnly.split("@")[1] ?? "orbis.local")
    : "orbis.local";
  const messageId =
    input.messageId?.trim() || `<${randomUUID()}@${sanitizeHeaderText(domainPart)}>`;
  const dateHeader = (input.date ?? new Date()).toUTCString();

  const headers: string[] = [
    `Date: ${dateHeader}`,
    `From: ${formatMimeAddress(input.fromAddress, input.fromDisplayName)}`,
    `To: ${input.to.map((addr) => formatMimeAddress(addr)).join(", ")}`,
  ];

  if (input.cc && input.cc.length > 0) {
    headers.push(`Cc: ${input.cc.map((addr) => formatMimeAddress(addr)).join(", ")}`);
  }
  if (input.includeBccHeader && input.bcc && input.bcc.length > 0) {
    headers.push(`Bcc: ${input.bcc.map((addr) => formatMimeAddress(addr)).join(", ")}`);
  }
  if (input.replyTo && input.replyTo.trim().length > 0) {
    headers.push(`Reply-To: ${formatMimeAddress(input.replyTo.trim())}`);
  }

  headers.push(`Subject: ${encodeRfc2047Word(input.subject)}`);
  headers.push(`Message-ID: ${sanitizeHeaderText(messageId)}`);

  if (input.inReplyTo && input.inReplyTo.trim().length > 0) {
    headers.push(`In-Reply-To: ${sanitizeHeaderText(input.inReplyTo)}`);
  }
  if (input.references && input.references.length > 0) {
    const refs = input.references.map((r) => sanitizeHeaderText(r)).filter(Boolean);
    if (refs.length > 0) {
      headers.push(`References: ${refs.join(" ")}`);
    }
  }

  headers.push("MIME-Version: 1.0");
  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push("Content-Transfer-Encoding: base64");

  const normalizedBody = input.body.replace(/\r?\n/g, "\r\n");
  const encodedBody = wrapBase64Lines(
    Buffer.from(normalizedBody, "utf8").toString("base64"),
  );

  const mimeString = `${headers.join("\r\n")}\r\n\r\n${encodedBody}\r\n`;
  return {
    messageId,
    rawMime: Buffer.from(mimeString, "utf8"),
  };
}

/**
 * Applies RFC 5321 §4.5.2 transparency dot-stuffing (`^\.` -> `..`) and appends `\r\n.\r\n`.
 */
export function dotStuffSmtpData(rawMime: Buffer | string): Buffer {
  const text = (typeof rawMime === "string" ? rawMime : rawMime.toString("utf8"))
    .replace(/\r?\n/g, "\r\n");
  const stuffed = text.replace(/(^|\r\n)\./g, "$1..");
  const withTrailingCrlf = stuffed.endsWith("\r\n") ? stuffed : `${stuffed}\r\n`;
  return Buffer.from(`${withTrailingCrlf}.\r\n`, "utf8");
}

// ─────────────────────────────────────────────────────────────────────────────
// Byte-Exact Socket Stream Reader (IMAP Literals & SMTP Multi-Line Responses)
// ─────────────────────────────────────────────────────────────────────────────

class SocketByteReader {
  #socket: net.Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #ended = false;
  #error: Error | null = null;
  #waiters: Array<() => void> = [];

  readonly #onData = (chunk: Buffer): void => {
    this.#buffer =
      this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    this.#notify();
  };
  readonly #onEnd = (): void => {
    this.#ended = true;
    this.#notify();
  };
  readonly #onClose = (): void => {
    this.#ended = true;
    this.#notify();
  };
  readonly #onError = (err: Error): void => {
    this.#error = err;
    this.#notify();
  };

  constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.on("data", this.#onData);
    socket.on("end", this.#onEnd);
    socket.on("close", this.#onClose);
    socket.on("error", this.#onError);
  }

  detach(): Buffer {
    this.#socket.off("data", this.#onData);
    this.#socket.off("end", this.#onEnd);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    const remaining = this.#buffer;
    this.#buffer = Buffer.alloc(0);
    return remaining;
  }

  #notify(): void {
    const pending = this.#waiters.splice(0, this.#waiters.length);
    for (const wake of pending) {
      wake();
    }
  }

  async #waitForMoreData(signal?: AbortSignal, timeoutMs = 30_000): Promise<void> {
    if (signal?.aborted) {
      throw new Error("Socket operation aborted");
    }
    if (this.#error) {
      throw this.#error;
    }
    if (this.#ended) {
      throw new Error("Socket closed unexpectedly by remote server");
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new Error(`Socket read timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Socket operation aborted"));
      };

      const wake = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = this.#waiters.indexOf(wake);
        if (idx >= 0) this.#waiters.splice(idx, 1);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(wake);
    });
  }

  async readLineBuffer(signal?: AbortSignal, timeoutMs = 30_000): Promise<Buffer> {
    while (true) {
      const lfIdx = this.#buffer.indexOf(0x0a);
      if (lfIdx >= 0) {
        const lineEnd = lfIdx > 0 && this.#buffer[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx;
        const line = this.#buffer.subarray(0, lineEnd);
        this.#buffer = this.#buffer.subarray(lfIdx + 1);
        return line;
      }
      await this.#waitForMoreData(signal, timeoutMs);
    }
  }

  async readLineUtf8(signal?: AbortSignal, timeoutMs = 30_000): Promise<string> {
    const buf = await this.readLineBuffer(signal, timeoutMs);
    return buf.toString("utf8");
  }

  async readExactBytes(
    byteLength: number,
    signal?: AbortSignal,
    timeoutMs = 30_000,
  ): Promise<Buffer> {
    if (byteLength <= 0) return Buffer.alloc(0);
    while (this.#buffer.byteLength < byteLength) {
      await this.#waitForMoreData(signal, timeoutMs);
    }
    const exact = this.#buffer.subarray(0, byteLength);
    this.#buffer = this.#buffer.subarray(byteLength);
    return exact;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MinimalImapClient (IMAP4rev1 + NetEase ID + Literal Framing + IDLE + APPEND)
// ─────────────────────────────────────────────────────────────────────────────

export interface ImapLogicalRecord {
  line: string;
  literals: Buffer[];
}

export interface ImapMailboxInfo {
  wireName: string;
  displayName: string;
  delimiter: string;
  attributes: string[];
}

export interface ImapSelectResult {
  exists: number;
  uidNext?: number;
  uidValidity?: number;
}

export type ImapAuthInput =
  | { method?: "password"; username: string; password: string }
  | { method: "xoauth2"; username: string; accessToken: string };

export interface MinimalImapClientOptions {
  host: string;
  port: number;
  tls: boolean;
  requiresImapId?: boolean;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  tlsRejectUnauthorized?: boolean;
}

const MAX_IMAP_SERVER_LITERAL_BYTES = 32 * 1024 * 1024;

function escapeImapQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function hasImapLiteralControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00 || code === 0x0a || code === 0x0d) return true;
  }
  return false;
}

function needsImapLiteral(value: string): boolean {
  return hasImapLiteralControlChar(value) || Buffer.byteLength(value, "utf8") !== value.length;
}

/**
 * Validates and converts an IMAP mailbox name to its RFC 3501 wire representation:
 * - Rejects CR / LF / NUL control characters to prevent IMAP command injection.
 * - Converts non-ASCII characters (e.g. `"草稿箱"`) into IMAP Modified UTF-7 (`"&g0l6P3ux-"`),
 *   while preserving ASCII / already-encoded wire names from `LIST` without double-encoding `&`.
 */
export function toImapWireMailboxName(rawName: string, fallback = "INBOX"): string {
  const clean = rawName.trim() || fallback;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error("Invalid IMAP mailbox name: control characters are forbidden");
    }
  }
  let hasNonAscii = false;
  for (let i = 0; i < clean.length; i += 1) {
    if (clean.charCodeAt(i) > 0x7e) {
      hasNonAscii = true;
      break;
    }
  }
  return hasNonAscii ? encodeImapUtf7(clean) : clean;
}

export function detectDraftsMailbox(
  mailboxes: readonly ImapMailboxInfo[],
  fallback = "Drafts",
): string {
  // 1. Standard RFC 6154 `\Drafts` special-use attribute
  for (const box of mailboxes) {
    if (box.attributes.some((attr) => attr.toLowerCase() === "\\drafts")) {
      return box.wireName;
    }
  }
  // 2. Common localized & global Drafts folder names
  const candidates = new Set([
    "drafts",
    "草稿箱",
    "草稿",
    "[gmail]/drafts",
    "[gmail]/草稿",
    "inbox.drafts",
  ]);
  for (const box of mailboxes) {
    if (
      candidates.has(box.displayName.trim().toLowerCase()) ||
      candidates.has(box.wireName.trim().toLowerCase())
    ) {
      return box.wireName;
    }
  }
  return fallback;
}

export class MinimalImapClient {
  readonly #options: MinimalImapClientOptions;
  #socket: net.Socket | null = null;
  #reader: SocketByteReader | null = null;
  #tagCounter = 0;
  #capabilities = new Set<string>();
  #connected = false;

  constructor(options: MinimalImapClientOptions) {
    this.#options = options;
  }

  get capabilities(): ReadonlySet<string> {
    return this.#capabilities;
  }

  get isConnected(): boolean {
    return this.#connected && this.#socket !== null && !this.#socket.destroyed;
  }

  #nextTag(): string {
    this.#tagCounter += 1;
    return `A${String(this.#tagCounter).padStart(4, "0")}`;
  }

  #ingestCapabilitiesFromText(line: string): void {
    const capBlock = /\[\s*CAPABILITY\s+([^\]]+)\]/i.exec(line);
    const capLine = /^\*\s+CAPABILITY\s+(.+)$/i.exec(line);
    const raw = capBlock?.[1] ?? capLine?.[1];
    if (!raw) return;
    for (const token of raw.trim().split(/\s+/)) {
      if (token) this.#capabilities.add(token.toUpperCase());
    }
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("IMAP connect aborted");
    }
    const timeoutMs = this.#options.connectTimeoutMs ?? 15_000;

    const socket = await new Promise<net.Socket>((resolve, reject) => {
      let settled = false;
      const sock = this.#options.tls
        ? tls.connect({
            host: this.#options.host,
            port: this.#options.port,
            servername: this.#options.host,
            rejectUnauthorized: this.#options.tlsRejectUnauthorized ?? true,
          })
        : net.connect({
            host: this.#options.host,
            port: this.#options.port,
          });

      const readyEvent = this.#options.tls ? "secureConnect" : "connect";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(
          new Error(
            `IMAP connect timed out (${this.#options.host}:${this.#options.port})`,
          ),
        );
      }, timeoutMs);

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(new Error("IMAP connect aborted"));
      };

      const onReady = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.off("error", onErr);
        resolve(sock);
      };

      const onErr = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.destroy();
        reject(err);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      sock.once(readyEvent, onReady);
      sock.once("error", onErr);
    });

    socket.on("error", () => {});
    this.#socket = socket;
    this.#reader = new SocketByteReader(socket);
    this.#connected = true;

    const greeting = await this.#readLogicalRecord(signal);
    if (!/^\*\s+(OK|PREAUTH)\b/i.test(greeting.line)) {
      this.close();
      throw new Error(`IMAP server rejected greeting: ${greeting.line}`);
    }
    this.#ingestCapabilitiesFromText(greeting.line);
  }

  async #writeRaw(data: Buffer | string): Promise<void> {
    const sock = this.#socket;
    if (!sock || sock.destroyed) {
      throw new Error("IMAP socket is not connected");
    }
    await new Promise<void>((resolve, reject) => {
      sock.write(data, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async #readLogicalRecord(
    signal?: AbortSignal,
    timeoutMs = this.#options.commandTimeoutMs ?? 30_000,
  ): Promise<ImapLogicalRecord> {
    const reader = this.#reader;
    if (!reader) {
      throw new Error("IMAP reader is not initialized");
    }
    let line = await reader.readLineUtf8(signal, timeoutMs);
    const literals: Buffer[] = [];

    // Only untagged server records (`* ... {N}`) carry server->client IMAP literals
    if (line.startsWith("*")) {
      while (true) {
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (!litMatch?.[1]) break;
        const byteCount = Number.parseInt(litMatch[1], 10);
        if (!Number.isSafeInteger(byteCount) || byteCount < 0 || byteCount > MAX_IMAP_SERVER_LITERAL_BYTES) {
          this.close();
          throw new Error(`IMAP server literal size ${byteCount} exceeds 32MB safety cap`);
        }
        const literalBytes = await reader.readExactBytes(byteCount, signal, timeoutMs);
        literals.push(literalBytes);
        const tail = await reader.readLineUtf8(signal, timeoutMs);
        // Replace `{N}` marker with `{literal:idx}` so repeated `{N}` won't re-trigger
        line = `${line.slice(0, -litMatch[0].length)}{literal:${literals.length - 1}}${tail}`;
      }
    }

    this.#ingestCapabilitiesFromText(line);
    return { line, literals };
  }

  async #runTaggedCommand(
    commandLineWithoutCrlf: string,
    signal?: AbortSignal,
  ): Promise<{ taggedLine: string; records: ImapLogicalRecord[] }> {
    const tag = this.#nextTag();
    await this.#writeRaw(`${tag} ${commandLineWithoutCrlf}\r\n`);
    return this.#collectUntilTag(tag, commandLineWithoutCrlf.split(" ")[0] ?? "CMD", signal);
  }

  async #collectUntilTag(
    tag: string,
    commandLabel: string,
    signal?: AbortSignal,
  ): Promise<{ taggedLine: string; records: ImapLogicalRecord[] }> {
    const records: ImapLogicalRecord[] = [];
    while (true) {
      const rec = await this.#readLogicalRecord(signal);
      if (rec.line.startsWith(`${tag} `)) {
        const rest = rec.line.slice(tag.length + 1).trim();
        if (!/^OK\b/i.test(rest)) {
          throw new Error(`IMAP ${commandLabel} failed: ${rest}`);
        }
        return { taggedLine: rest, records };
      }
      records.push(rec);
    }
  }

  async authenticate(auth: ImapAuthInput, signal?: AbortSignal): Promise<void> {
    if (auth.method === "xoauth2") {
      const sasl = Buffer.from(
        `user=${auth.username}\x01auth=Bearer ${auth.accessToken}\x01\x01`,
        "utf8",
      ).toString("base64");
      const tag = this.#nextTag();
      await this.#writeRaw(`${tag} AUTHENTICATE XOAUTH2 ${sasl}\r\n`);
      while (true) {
        const rec = await this.#readLogicalRecord(signal);
        if (rec.line.startsWith("+")) {
          // RFC 7628 / XOAUTH2 error challenge: send empty response to finish receiving tagged NO
          await this.#writeRaw("\r\n");
          continue;
        }
        if (rec.line.startsWith(`${tag} `)) {
          const rest = rec.line.slice(tag.length + 1).trim();
          if (!/^OK\b/i.test(rest)) {
            throw new Error(`IMAP XOAUTH2 authentication failed: ${rest}`);
          }
          break;
        }
      }
    } else {
      if (needsImapLiteral(auth.username) || needsImapLiteral(auth.password)) {
        const tag = this.#nextTag();
        const userBuf = Buffer.from(auth.username, "utf8");
        const passBuf = Buffer.from(auth.password, "utf8");
        await this.#writeRaw(`${tag} LOGIN {${userBuf.byteLength}}\r\n`);
        await this.#waitForContinuation(tag, "LOGIN", signal);
        await this.#writeRaw(userBuf);
        await this.#writeRaw(` {${passBuf.byteLength}}\r\n`);
        await this.#waitForContinuation(tag, "LOGIN", signal);
        await this.#writeRaw(passBuf);
        await this.#writeRaw("\r\n");
        await this.#collectUntilTag(tag, "LOGIN", signal);
      } else {
        const quotedUser = `"${escapeImapQuoted(auth.username)}"`;
        const quotedPass = `"${escapeImapQuoted(auth.password)}"`;
        await this.#runTaggedCommand(`LOGIN ${quotedUser} ${quotedPass}`, signal);
      }
    }

    // Domestic NetEase 163 / 126 requirement: send RFC 2971 ID right after login
    // so SELECT INBOX never fails with `NO SELECT Unsafe Login`.
    if (this.#options.requiresImapId || this.#capabilities.has("ID")) {
      try {
        await this.#runTaggedCommand(
          'ID ("name" "Orbis" "version" "0.1" "vendor" "Orbis")',
          signal,
        );
      } catch (err) {
        if (this.#options.requiresImapId) {
          throw err;
        }
      }
    }
  }

  async #waitForContinuation(
    tag: string,
    commandLabel: string,
    signal?: AbortSignal,
  ): Promise<string> {
    while (true) {
      const rec = await this.#readLogicalRecord(signal);
      if (rec.line.startsWith("+")) {
        return rec.line;
      }
      if (rec.line.startsWith(`${tag} `)) {
        const rest = rec.line.slice(tag.length + 1).trim();
        throw new Error(`IMAP ${commandLabel} rejected before continuation: ${rest}`);
      }
    }
  }

  async selectMailbox(name = "INBOX", signal?: AbortSignal): Promise<ImapSelectResult> {
    const wireName = toImapWireMailboxName(name, "INBOX");
    const { records } = await this.#runTaggedCommand(
      `SELECT "${escapeImapQuoted(wireName)}"`,
      signal,
    );

    let exists = 0;
    let uidNext: number | undefined;
    let uidValidity: number | undefined;

    for (const rec of records) {
      const existsMatch = /^\*\s+(\d+)\s+EXISTS\b/i.exec(rec.line);
      if (existsMatch?.[1]) {
        exists = Number.parseInt(existsMatch[1], 10);
      }
      const uidNextMatch = /\[\s*UIDNEXT\s+(\d+)\s*\]/i.exec(rec.line);
      if (uidNextMatch?.[1]) {
        uidNext = Number.parseInt(uidNextMatch[1], 10);
      }
      const uidValMatch = /\[\s*UIDVALIDITY\s+(\d+)\s*\]/i.exec(rec.line);
      if (uidValMatch?.[1]) {
        uidValidity = Number.parseInt(uidValMatch[1], 10);
      }
    }

    return {
      exists,
      ...(uidNext !== undefined ? { uidNext } : {}),
      ...(uidValidity !== undefined ? { uidValidity } : {}),
    };
  }

  async listMailboxes(signal?: AbortSignal): Promise<ImapMailboxInfo[]> {
    const { records } = await this.#runTaggedCommand('LIST "" "*"', signal);
    const out: ImapMailboxInfo[] = [];

    for (const rec of records) {
      const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(NIL|"(?:\\.|[^"\\])*")\s+(.+)$/i.exec(
        rec.line.trim(),
      );
      if (!m) continue;
      const rawAttrs = (m[1] ?? "").trim();
      const attributes = rawAttrs ? rawAttrs.split(/\s+/).filter(Boolean) : [];
      const rawDelim = m[2] ?? "NIL";
      const delimiter =
        rawDelim.toUpperCase() === "NIL"
          ? ""
          : rawDelim.slice(1, -1).replace(/\\(.)/g, "$1");
      const rawNameToken = (m[3] ?? "").trim();

      let wireName: string;
      const litRef = /^\{literal:(\d+)\}$/.exec(rawNameToken);
      if (litRef?.[1]) {
        const idx = Number.parseInt(litRef[1], 10);
        wireName = (rec.literals[idx] ?? Buffer.alloc(0)).toString("utf8");
      } else if (rawNameToken.startsWith('"') && rawNameToken.endsWith('"')) {
        wireName = rawNameToken.slice(1, -1).replace(/\\(["\\])/g, "$1");
      } else {
        wireName = rawNameToken;
      }

      out.push({
        wireName,
        displayName: decodeImapUtf7(wireName),
        delimiter,
        attributes,
      });
    }

    return out;
  }

  async searchUids(
    criteria: "ALL" | "UNSEEN" | string,
    signal?: AbortSignal,
  ): Promise<number[]> {
    const { records } = await this.#runTaggedCommand(
      `UID SEARCH ${criteria}`,
      signal,
    );
    const uidSet = new Set<number>();
    for (const rec of records) {
      const m = /^\*\s+SEARCH(?:\s+(.*))?$/i.exec(rec.line.trim());
      if (!m) continue;
      const rest = (m[1] ?? "").trim();
      if (!rest) continue;
      for (const tok of rest.split(/\s+/)) {
        const n = Number.parseInt(tok, 10);
        if (Number.isInteger(n) && n > 0) {
          uidSet.add(n);
        }
      }
    }
    return [...uidSet].sort((a, b) => a - b);
  }

  async fetchSummaries(
    uids: readonly number[],
    signal?: AbortSignal,
  ): Promise<BotEmailMessageSummary[]> {
    if (uids.length === 0) return [];
    const uidList = uids.join(",");
    const { records } = await this.#runTaggedCommand(
      `UID FETCH ${uidList} (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)])`,
      signal,
    );

    const summaries: BotEmailMessageSummary[] = [];
    for (const rec of records) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(rec.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/i.exec(rec.line);
      const uid = uidMatch?.[1] ? Number.parseInt(uidMatch[1], 10) : undefined;
      if (uid === undefined || !Number.isFinite(uid)) continue;

      const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(rec.line);
      const flags = (flagsMatch?.[1] ?? "")
        .split(/\s+/)
        .map((f) => f.trim().toLowerCase())
        .filter(Boolean);
      const seen = flags.includes("\\seen");

      const headerBytes = rec.literals[0] ?? Buffer.alloc(0);
      const parsed = parseRfc5322Message(headerBytes);

      summaries.push({
        uid,
        ...(parsed.messageId !== undefined ? { messageId: parsed.messageId } : {}),
        from: parsed.from,
        to: parsed.to,
        subject: parsed.subject,
        ...(parsed.date !== undefined ? { date: parsed.date } : {}),
        seen,
      });
    }

    return summaries;
  }

  async fetchFullMessage(
    uid: number,
    signal?: AbortSignal,
  ): Promise<BotEmailMessageDetail | null> {
    const { records } = await this.#runTaggedCommand(
      `UID FETCH ${uid} (UID FLAGS BODY.PEEK[])`,
      signal,
    );

    for (const rec of records) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(rec.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/i.exec(rec.line);
      const fetchedUid = uidMatch?.[1] ? Number.parseInt(uidMatch[1], 10) : uid;
      if (fetchedUid !== uid) continue;

      const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(rec.line);
      const flags = (flagsMatch?.[1] ?? "")
        .split(/\s+/)
        .map((f) => f.trim().toLowerCase())
        .filter(Boolean);
      const seen = flags.includes("\\seen");

      const rawBytes = rec.literals[0];
      if (!rawBytes) return null;
      const parsed = parseRfc5322Message(rawBytes);

      return {
        uid: fetchedUid,
        ...(parsed.messageId !== undefined ? { messageId: parsed.messageId } : {}),
        from: parsed.from,
        to: parsed.to,
        cc: parsed.cc,
        subject: parsed.subject,
        ...(parsed.date !== undefined ? { date: parsed.date } : {}),
        seen,
        snippet: parsed.snippet,
        textBody: parsed.textBody,
        rawHeaders: parsed.rawHeaders,
      };
    }

    return null;
  }

  async appendDraft(
    mailbox: string,
    rawMimeBuffer: Buffer,
    signal?: AbortSignal,
  ): Promise<{ mailbox: string; uid?: number }> {
    const displayMailbox = mailbox.trim() || "Drafts";
    const wireMailbox = toImapWireMailboxName(displayMailbox, "Drafts");
    const tag = this.#nextTag();
    await this.#writeRaw(
      `${tag} APPEND "${escapeImapQuoted(wireMailbox)}" (\\Draft \\Seen) {${rawMimeBuffer.byteLength}}\r\n`,
    );
    await this.#waitForContinuation(tag, "APPEND", signal);
    await this.#writeRaw(rawMimeBuffer);
    await this.#writeRaw("\r\n");
    const { taggedLine } = await this.#collectUntilTag(tag, "APPEND", signal);

    const appendUidMatch = /\[\s*APPENDUID\s+\d+\s+(\d+)\s*\]/i.exec(taggedLine);
    const uid = appendUidMatch?.[1]
      ? Number.parseInt(appendUidMatch[1], 10)
      : undefined;

    return {
      mailbox: displayMailbox,
      ...(uid !== undefined ? { uid } : {}),
    };
  }

  async idle(
    onExists: (existsCount: number) => void,
    signal: AbortSignal,
    options?: { onReady?: () => void; keepaliveMs?: number },
  ): Promise<void> {
    if (signal.aborted) return;
    const tag = this.#nextTag();
    await this.#writeRaw(`${tag} IDLE\r\n`);
    await this.#waitForContinuation(tag, "IDLE", signal);
    options?.onReady?.();

    const keepaliveMs = options?.keepaliveMs ?? 25 * 60 * 1_000;
    const idleAbort = new AbortController();
    let keepaliveFired = false;

    const onParentAbort = (): void => {
      idleAbort.abort();
    };
    signal.addEventListener("abort", onParentAbort, { once: true });

    const keepaliveTimer = setTimeout(() => {
      keepaliveFired = true;
      idleAbort.abort();
    }, keepaliveMs);

    try {
      while (!idleAbort.signal.aborted) {
        let rec: ImapLogicalRecord;
        try {
          rec = await this.#readLogicalRecord(idleAbort.signal, keepaliveMs + 5_000);
        } catch (err) {
          if (idleAbort.signal.aborted || signal.aborted || keepaliveFired) {
            break;
          }
          throw err;
        }

        const existsMatch = /^\*\s+(\d+)\s+EXISTS\b/i.exec(rec.line);
        if (existsMatch?.[1]) {
          onExists(Number.parseInt(existsMatch[1], 10));
          break;
        }
        if (/^\*\s+BYE\b/i.test(rec.line)) {
          throw new Error(`IMAP server closed IDLE connection: ${rec.line}`);
        }
      }
    } finally {
      clearTimeout(keepaliveTimer);
      signal.removeEventListener("abort", onParentAbort);
    }

    if (!this.isConnected) return;

    try {
      await this.#writeRaw("DONE\r\n");
    } catch {
      this.close();
      return;
    }

    // Drain until `<tag> OK` so the connection remains cleanly synchronized.
    const drainTimeoutMs = signal.aborted ? 500 : 10_000;
    while (this.isConnected) {
      let rec: ImapLogicalRecord;
      try {
        rec = await this.#readLogicalRecord(undefined, drainTimeoutMs);
      } catch {
        if (signal.aborted) {
          this.close();
          return;
        }
        throw new Error("Timed out waiting for IMAP IDLE DONE completion");
      }
      const existsMatch = /^\*\s+(\d+)\s+EXISTS\b/i.exec(rec.line);
      if (existsMatch?.[1]) {
        onExists(Number.parseInt(existsMatch[1], 10));
        continue;
      }
      if (rec.line.startsWith(`${tag} `)) {
        return;
      }
    }
  }

  async logout(): Promise<void> {
    if (!this.isConnected) {
      this.close();
      return;
    }
    try {
      const tag = this.#nextTag();
      await this.#writeRaw(`${tag} LOGOUT\r\n`);
      await this.#readLogicalRecord(undefined, 1_500).catch(() => undefined);
    } catch {
      // Ignore logout write errors on closing sockets
    } finally {
      this.close();
    }
  }

  close(): void {
    this.#connected = false;
    if (this.#reader) {
      this.#reader.detach();
      this.#reader = null;
    }
    if (this.#socket) {
      this.#socket.destroy();
      this.#socket = null;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MinimalSmtpClient (Implicit TLS 465 / STARTTLS 587 / Local Plaintext Mock)
// ─────────────────────────────────────────────────────────────────────────────

export type SmtpAuthInput =
  | { method?: "password"; username: string; password: string }
  | { method: "xoauth2"; username: string; accessToken: string };

export interface MinimalSmtpClientOptions {
  host: string;
  port: number;
  tls: boolean;
  /**
   * When true, skips STARTTLS requirement (and does not force STARTTLS upgrade if testing raw TCP).
   */
  allowPlaintext?: boolean;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  tlsRejectUnauthorized?: boolean;
}

export interface SmtpResponse {
  code: number;
  lines: string[];
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1";
}

function sanitizeEnvelopeAddress(raw: string): string {
  const addr = extractEmailAddress(raw);
  if (!addr || /[\r\n<>]/.test(addr)) {
    throw new Error(`Invalid SMTP envelope address: ${raw}`);
  }
  return addr;
}

export class MinimalSmtpClient {
  readonly #options: MinimalSmtpClientOptions;
  #socket: net.Socket | null = null;
  #reader: SocketByteReader | null = null;
  #isEncrypted = false;
  #capabilities: string[] = [];

  constructor(options: MinimalSmtpClientOptions) {
    this.#options = options;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new Error("SMTP connect aborted");
    }
    const timeoutMs = this.#options.connectTimeoutMs ?? 15_000;

    const socket = await new Promise<net.Socket>((resolve, reject) => {
      let settled = false;
      const sock = this.#options.tls
        ? tls.connect({
            host: this.#options.host,
            port: this.#options.port,
            servername: this.#options.host,
            rejectUnauthorized: this.#options.tlsRejectUnauthorized ?? true,
          })
        : net.connect({
            host: this.#options.host,
            port: this.#options.port,
          });

      const readyEvent = this.#options.tls ? "secureConnect" : "connect";
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(
          new Error(
            `SMTP connect timed out (${this.#options.host}:${this.#options.port})`,
          ),
        );
      }, timeoutMs);

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(new Error("SMTP connect aborted"));
      };

      const onReady = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.off("error", onErr);
        resolve(sock);
      };

      const onErr = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.destroy();
        reject(err);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      sock.once(readyEvent, onReady);
      sock.once("error", onErr);
    });

    socket.on("error", () => {});
    this.#socket = socket;
    this.#reader = new SocketByteReader(socket);
    this.#isEncrypted = this.#options.tls;

    const greeting = await this.#readResponse(signal);
    if (greeting.code !== 220) {
      this.close();
      throw new Error(`SMTP greeting rejected (${greeting.code}): ${greeting.lines.join(" ")}`);
    }

    await this.#ehlo(signal);

    // Upgrade via STARTTLS when connected over net.Socket and server advertises STARTTLS
    if (!this.#isEncrypted) {
      const advertisesStartTls = this.#capabilities.some((cap) =>
        /^STARTTLS\b/i.test(cap),
      );
      if (advertisesStartTls && this.#options.allowPlaintext !== true) {
        await this.#upgradeStartTls(signal);
        await this.#ehlo(signal);
      } else if (
        !this.#options.allowPlaintext &&
        !isLoopbackHost(this.#options.host)
      ) {
        this.close();
        throw new Error(
          `SMTP server ${this.#options.host}:${this.#options.port} did not advertise STARTTLS; refusing plaintext authentication`,
        );
      }
    }
  }

  async #writeRaw(data: Buffer | string): Promise<void> {
    const sock = this.#socket;
    if (!sock || sock.destroyed) {
      throw new Error("SMTP socket is not connected");
    }
    await new Promise<void>((resolve, reject) => {
      sock.write(data, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async #readResponse(
    signal?: AbortSignal,
    timeoutMs = this.#options.commandTimeoutMs ?? 30_000,
  ): Promise<SmtpResponse> {
    const reader = this.#reader;
    if (!reader) {
      throw new Error("SMTP reader is not initialized");
    }
    const lines: string[] = [];
    let code = 0;

    while (true) {
      const line = await reader.readLineUtf8(signal, timeoutMs);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) {
        if (/^\d{3}$/.test(line.trim())) {
          code = Number.parseInt(line.trim(), 10);
          lines.push("");
          break;
        }
        throw new Error(`Malformed SMTP response line: ${line}`);
      }
      code = Number.parseInt(m[1] ?? "0", 10);
      lines.push((m[3] ?? "").trim());
      if (m[2] === " ") {
        break;
      }
    }

    return { code, lines };
  }

  async #sendCommand(
    cmd: string,
    expectedCodes: readonly number[],
    signal?: AbortSignal,
  ): Promise<SmtpResponse> {
    await this.#writeRaw(`${cmd}\r\n`);
    const resp = await this.#readResponse(signal);
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(
        `SMTP command '${cmd.split(" ")[0]}' failed (${resp.code}): ${resp.lines.join(" | ")}`,
      );
    }
    return resp;
  }

  async #ehlo(signal?: AbortSignal): Promise<void> {
    await this.#writeRaw("EHLO orbis.local\r\n");
    const resp = await this.#readResponse(signal);
    if (resp.code === 250) {
      this.#capabilities = resp.lines.slice(1).map((l) => l.trim());
      return;
    }
    if (resp.code === 500 || resp.code === 502) {
      await this.#sendCommand("HELO orbis.local", [250], signal);
      this.#capabilities = [];
      return;
    }
    throw new Error(`SMTP EHLO failed (${resp.code}): ${resp.lines.join(" ")}`);
  }

  async #upgradeStartTls(signal?: AbortSignal): Promise<void> {
    await this.#sendCommand("STARTTLS", [220], signal);
    const rawSocket = this.#socket;
    const oldReader = this.#reader;
    if (!rawSocket || !oldReader) {
      throw new Error("SMTP socket missing during STARTTLS");
    }
    oldReader.detach();

    const timeoutMs = this.#options.connectTimeoutMs ?? 15_000;
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const upgraded = tls.connect({
        socket: rawSocket,
        servername: this.#options.host,
        rejectUnauthorized: this.#options.tlsRejectUnauthorized ?? true,
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        upgraded.destroy();
        reject(new Error("SMTP STARTTLS handshake timed out"));
      }, timeoutMs);

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        upgraded.destroy();
        reject(new Error("SMTP STARTTLS aborted"));
      };

      const onSecure = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        upgraded.off("error", onErr);
        resolve(upgraded);
      };

      const onErr = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        upgraded.destroy();
        reject(err);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      upgraded.once("secureConnect", onSecure);
      upgraded.once("error", onErr);
    });

    tlsSocket.on("error", () => {});
    this.#socket = tlsSocket;
    this.#reader = new SocketByteReader(tlsSocket);
    this.#isEncrypted = true;
  }

  async authenticate(auth: SmtpAuthInput, signal?: AbortSignal): Promise<void> {
    if (auth.method === "xoauth2") {
      const token = Buffer.from(
        `user=${auth.username}\x01auth=Bearer ${auth.accessToken}\x01\x01`,
        "utf8",
      ).toString("base64");
      await this.#writeRaw(`AUTH XOAUTH2 ${token}\r\n`);
      let resp = await this.#readResponse(signal);
      if (resp.code === 334) {
        await this.#writeRaw("\r\n");
        resp = await this.#readResponse(signal);
      }
      if (resp.code !== 235) {
        throw new Error(
          `SMTP XOAUTH2 authentication failed (${resp.code}): ${resp.lines.join(" ")}`,
        );
      }
      return;
    }

    const authCapLine = this.#capabilities.find((cap) => /^AUTH\b/i.test(cap)) ?? "";
    const mechanisms = new Set(
      authCapLine
        .replace(/^AUTH[\s=]+/i, "")
        .split(/\s+/)
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean),
    );

    if (mechanisms.has("LOGIN") && !mechanisms.has("PLAIN")) {
      await this.#sendCommand("AUTH LOGIN", [334], signal);
      await this.#sendCommand(
        Buffer.from(auth.username, "utf8").toString("base64"),
        [334],
        signal,
      );
      await this.#sendCommand(
        Buffer.from(auth.password, "utf8").toString("base64"),
        [235],
        signal,
      );
      return;
    }

    // Default to AUTH PLAIN (with fallback to AUTH LOGIN if server returns 504)
    const plainPayload = Buffer.from(
      `\x00${auth.username}\x00${auth.password}`,
      "utf8",
    ).toString("base64");
    await this.#writeRaw(`AUTH PLAIN ${plainPayload}\r\n`);
    const resp = await this.#readResponse(signal);
    if (resp.code === 235) {
      return;
    }
    if (resp.code === 504) {
      await this.#sendCommand("AUTH LOGIN", [334], signal);
      await this.#sendCommand(
        Buffer.from(auth.username, "utf8").toString("base64"),
        [334],
        signal,
      );
      await this.#sendCommand(
        Buffer.from(auth.password, "utf8").toString("base64"),
        [235],
        signal,
      );
      return;
    }
    throw new Error(
      `SMTP authentication failed (${resp.code}): ${resp.lines.join(" ")}`,
    );
  }

  async sendMail(
    envelope: {
      from: string;
      recipients: readonly string[];
      rawMime: Buffer;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const sender = sanitizeEnvelopeAddress(envelope.from);
    const uniqueRecipients = [
      ...new Set(envelope.recipients.map((r) => sanitizeEnvelopeAddress(r))),
    ];
    if (uniqueRecipients.length === 0) {
      throw new Error("SMTP sendMail requires at least one recipient");
    }

    await this.#sendCommand(`MAIL FROM:<${sender}>`, [250], signal);
    for (const rcpt of uniqueRecipients) {
      await this.#sendCommand(`RCPT TO:<${rcpt}>`, [250, 251], signal);
    }
    await this.#sendCommand("DATA", [354], signal);

    const dataPayload = dotStuffSmtpData(envelope.rawMime);
    await this.#writeRaw(dataPayload);
    const dataResp = await this.#readResponse(signal);
    if (dataResp.code !== 250) {
      throw new Error(
        `SMTP DATA rejected (${dataResp.code}): ${dataResp.lines.join(" ")}`,
      );
    }
  }

  async quit(): Promise<void> {
    if (!this.#socket || this.#socket.destroyed) {
      this.close();
      return;
    }
    try {
      await this.#writeRaw("QUIT\r\n");
      await this.#readResponse(undefined, 1_500).catch(() => undefined);
    } catch {
      // Ignore socket close error during QUIT
    } finally {
      this.close();
    }
  }

  close(): void {
    if (this.#reader) {
      this.#reader.detach();
      this.#reader = null;
    }
    if (this.#socket) {
      this.#socket.destroy();
      this.#socket = null;
    }
  }
}
