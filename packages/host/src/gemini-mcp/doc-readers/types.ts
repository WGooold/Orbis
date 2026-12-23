import { tmpdir } from "node:os";
import { extname } from "node:path";

export const MAX_DOC_SOURCE_BYTES = 64 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 4096;
export const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 96 * 1024 * 1024;
export const MAX_ZIP_INFLATION_RATIO = 100;
/** Keep total raw image bytes <= 2.4 MiB so base64 JSON-RPC stays safely below Relay's 4 MiB TCP high-water mark. */
export const MAX_DOC_TOTAL_IMAGE_BYTES = Math.floor(2.4 * 1024 * 1024);
export const DEFAULT_MAX_VISUAL_IMAGES = 6;
export const HARD_MAX_VISUAL_IMAGES = 10;
export const DEFAULT_DOC_MAX_CHARS = 48_000;
export const HARD_DOC_MAX_CHARS = 200_000;
export const DEFAULT_SHEET_MAX_ROWS = 200;
export const HARD_SHEET_MAX_ROWS = 2000;
export const DEFAULT_DOC_IMAGE_MAX_DIMENSION = 1568;
export const MIN_DOC_IMAGE_MAX_DIMENSION = 256;
export const MAX_DOC_IMAGE_MAX_DIMENSION = 3072;
export const DEFAULT_DOC_IMAGE_QUALITY = 82;

export type DocumentReadMode = "auto" | "toc" | "text" | "visual" | "hybrid";
export type DocumentOcrMode = "auto" | "always" | "off";

export type RichDocumentFormat =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "doc"
  | "xls"
  | "ppt"
  | "rtf"
  | "pages"
  | "numbers"
  | "key"
  | "epub"
  | "ipynb"
  | "html"
  | "mhtml"
  | "eml"
  | "csv"
  | "tsv";

export interface NormalizedReadDocumentOptions {
  readonly path: string;
  readonly mode: DocumentReadMode;
  readonly pagesRaw?: string;
  readonly sheets?: readonly string[];
  readonly rowOffset: number;
  readonly maxRows: number;
  readonly includeFormulas: boolean;
  readonly includeNotesAndComments: boolean;
  readonly includeEmbeddedImages: boolean;
  readonly ocr: DocumentOcrMode;
  readonly charOffset: number;
  readonly maxChars: number;
  readonly maxDimension: number;
  readonly quality: number;
  readonly elevated: boolean;
  readonly signal?: AbortSignal;
}

export interface DocumentOutlineItem {
  readonly title: string;
  readonly page?: number;
  readonly level: number;
}

export interface DocumentSheetSummary {
  readonly index: number;
  readonly name: string;
  readonly hidden?: boolean;
  readonly totalRows?: number;
  readonly totalCols?: number;
  readonly returnedRows?: string;
}

export interface ExtractedVisualImage {
  readonly label: string;
  readonly page?: number;
  readonly sourceEntry?: string;
  readonly mimeType: string;
  readonly data: Buffer;
  readonly width?: number;
  readonly height?: number;
}

export interface ParsedDocumentOutput {
  readonly format: RichDocumentFormat;
  readonly mimeType: string;
  readonly title?: string;
  readonly author?: string;
  readonly totalPages?: number;
  readonly returnedPages?: readonly number[];
  readonly nextPages?: string;
  readonly outline?: readonly DocumentOutlineItem[];
  readonly sheets?: readonly DocumentSheetSummary[];
  readonly nextRowOffset?: number;
  readonly markdown: string;
  readonly visualImages?: readonly ExtractedVisualImage[];
  readonly visualMode?:
    | "none"
    | "native_pdf_raster"
    | "embedded_preview_pdf"
    | "embedded_media"
    | "quicklook_thumbnail"
    | "libreoffice_pdf_raster"
    | "external_pdf_raster"
    | "unavailable";
  readonly warnings?: readonly string[];
}

export type FileHeaderClassification =
  | { readonly kind: "utf8_text" }
  | { readonly kind: "utf16_text"; readonly encoding: "utf-16le" | "utf-16be"; readonly bomBytes: 2 }
  | { readonly kind: "image"; readonly mimeType: string }
  | { readonly kind: "rich_document"; readonly format: RichDocumentFormat; readonly encryptedHint?: boolean }
  | { readonly kind: "binary"; readonly reason: string };

const EXT_TO_DOC_FORMAT: Readonly<Record<string, RichDocumentFormat>> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".docm": "docx",
  ".dotx": "docx",
  ".dotm": "docx",
  ".xlsx": "xlsx",
  ".xlsm": "xlsx",
  ".xltx": "xlsx",
  ".xltm": "xlsx",
  ".pptx": "pptx",
  ".pptm": "pptx",
  ".potx": "pptx",
  ".potm": "pptx",
  ".ppsx": "pptx",
  ".odt": "odt",
  ".ott": "odt",
  ".ods": "ods",
  ".ots": "ods",
  ".odp": "odp",
  ".otp": "odp",
  ".doc": "doc",
  ".dot": "doc",
  ".xls": "xls",
  ".xlt": "xls",
  ".ppt": "ppt",
  ".pps": "ppt",
  ".pot": "ppt",
  ".rtf": "rtf",
  ".pages": "pages",
  ".numbers": "numbers",
  ".key": "key",
  ".epub": "epub",
  ".ipynb": "ipynb",
  ".html": "html",
  ".htm": "html",
  ".xhtml": "html",
  ".mhtml": "mhtml",
  ".mht": "mhtml",
  ".eml": "eml",
  ".csv": "csv",
  ".tsv": "tsv",
};

const RICH_BINARY_EXTS: ReadonlySet<string> = new Set([
  ".pdf",
  ".docx",
  ".docm",
  ".dotx",
  ".dotm",
  ".xlsx",
  ".xlsm",
  ".xltx",
  ".xltm",
  ".pptx",
  ".pptm",
  ".potx",
  ".potm",
  ".ppsx",
  ".odt",
  ".ott",
  ".ods",
  ".ots",
  ".odp",
  ".otp",
  ".doc",
  ".dot",
  ".xls",
  ".xlt",
  ".ppt",
  ".pps",
  ".pot",
  ".pages",
  ".numbers",
  ".key",
  ".epub",
]);

const KNOWN_PLAIN_TEXT_EXTS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".py",
  ".sh",
  ".rb",
  ".go",
  ".rs",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".swift",
  ".kt",
  ".java",
  ".cs",
  ".sql",
  ".css",
  ".scss",
  ".xml",
  ".svg",
  ".ipynb",
  ".html",
  ".htm",
  ".xhtml",
  ".mhtml",
  ".eml",
  ".csv",
  ".tsv",
  ".log",
]);

const NON_DOCUMENT_ARCHIVE_EXTS: ReadonlySet<string> = new Set([
  ".zip",
  ".jar",
  ".war",
  ".ear",
  ".apk",
  ".aab",
  ".ipa",
  ".whl",
  ".egg",
  ".nupkg",
  ".crx",
  ".vsix",
  ".xpi",
]);

export function formatToMimeType(format: RichDocumentFormat): string {
  switch (format) {
    case "pdf":
      return "application/pdf";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "odt":
      return "application/vnd.oasis.opendocument.text";
    case "ods":
      return "application/vnd.oasis.opendocument.spreadsheet";
    case "odp":
      return "application/vnd.oasis.opendocument.presentation";
    case "doc":
      return "application/msword";
    case "xls":
      return "application/vnd.ms-excel";
    case "ppt":
      return "application/vnd.ms-powerpoint";
    case "rtf":
      return "application/rtf";
    case "pages":
      return "application/vnd.apple.pages";
    case "numbers":
      return "application/vnd.apple.numbers";
    case "key":
      return "application/vnd.apple.keynote";
    case "epub":
      return "application/epub+xml";
    case "ipynb":
      return "application/x-ipynb+json";
    case "html":
      return "text/html";
    case "mhtml":
      return "multipart/related";
    case "eml":
      return "message/rfc822";
    case "csv":
      return "text/csv";
    case "tsv":
      return "text/tab-separated-values";
  }
}

export function detectRasterImageMime(target: string, buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6) {
    const header = buf.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "heim" ||
      brand === "heis" ||
      brand === "hevm" ||
      brand === "hevs" ||
      brand === "mif1" ||
      brand === "msf1"
    ) {
      return brand === "mif1" && extname(target).toLowerCase() === ".heif" ? "image/heif" : "image/heic";
    }
  }
  return undefined;
}

function sniffZipFormatFromPrefix(ext: string, prefix: Buffer): RichDocumentFormat | undefined {
  const mapped = EXT_TO_DOC_FORMAT[ext];
  if (
    mapped === "docx" ||
    mapped === "xlsx" ||
    mapped === "pptx" ||
    mapped === "odt" ||
    mapped === "ods" ||
    mapped === "odp" ||
    mapped === "epub" ||
    mapped === "pages" ||
    mapped === "numbers" ||
    mapped === "key"
  ) {
    return mapped;
  }
  const ascii = prefix.toString("latin1");
  if (ascii.includes("mimetype") && ascii.includes("application/epub+zip")) return "epub";
  if (ascii.includes("mimetype") && ascii.includes("application/vnd.oasis.opendocument.text")) return "odt";
  if (ascii.includes("mimetype") && ascii.includes("application/vnd.oasis.opendocument.spreadsheet")) return "ods";
  if (ascii.includes("mimetype") && ascii.includes("application/vnd.oasis.opendocument.presentation")) return "odp";
  const hasOoxmlPackageMarkers =
    ascii.includes("[Content_Types].xml") || ascii.includes("_rels/.rels");
  if (hasOoxmlPackageMarkers) {
    if (ascii.includes("word/document.xml") || ascii.includes("word/")) return "docx";
    if (ascii.includes("xl/workbook.xml") || ascii.includes("xl/")) return "xlsx";
    if (ascii.includes("ppt/presentation.xml") || ascii.includes("ppt/")) return "pptx";
  }
  if (ascii.includes("Index/Document.iwa") || ascii.includes("QuickLook/Preview.pdf")) {
    if (ext === ".numbers") return "numbers";
    if (ext === ".key") return "key";
    return "pages";
  }
  return undefined;
}

/**
 * Classifies the initial bytes of a file (up to 8 KiB) for `read_file` binary/mojibake guard
 * and `read_document` format routing.
 */
function hasUtf8Bom(prefix: Buffer): boolean {
  return prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf;
}

function startsWithPdfHeader(prefix: Buffer): boolean {
  const start = hasUtf8Bom(prefix) ? 3 : 0;
  const head = prefix.subarray(start, Math.min(prefix.length, start + 16)).toString("latin1");
  return /^%PDF-\d\.\d[\r\n]/.test(head);
}

function utf8ValidationWindow(prefix: Buffer): Buffer {
  const window = prefix.length > 8192 ? prefix.subarray(0, 8192) : prefix;
  if (window.length !== 8192) return window;
  let i = window.length - 1;
  let continuation = 0;
  while (i >= 0 && (window[i]! & 0xc0) === 0x80 && continuation < 3) {
    i--;
    continuation++;
  }
  if (i < 0) return window;
  const lead = window[i]!;
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  else expected = 1;
  const available = window.length - i;
  if (expected > 1 && available < expected) return window.subarray(0, i);
  return window;
}

export function classifyFileHeader(target: string, prefix: Buffer): FileHeaderClassification {
  const ext = extname(target).toLowerCase();
  if (prefix.length === 0) return { kind: "utf8_text" };

  // 1. Raster images -> route to read_image
  const imgMime = detectRasterImageMime(target, prefix);
  if (imgMime) return { kind: "image", mimeType: imgMime };

  // 3. RTF signature ({\rtf1) must start the file (after optional UTF-8 BOM)
  const rtfStart = prefix.subarray(hasUtf8Bom(prefix) ? 3 : 0, Math.min(prefix.length, 64)).toString("latin1");
  const rtfCandidate = ext === ".rtf" ? rtfStart.trimStart() : rtfStart;
  if (/^\{\\rtf1(?:\\[a-zA-Z]+|\s|\{)/.test(rtfCandidate)) {
    return { kind: "rich_document", format: "rtf" };
  }

  // 4. ZIP container (PK\x03\x04, PK\x05\x06, PK\x07\x08)
  if (
    prefix.length >= 4 &&
    prefix[0] === 0x50 &&
    prefix[1] === 0x4b &&
    ((prefix[2] === 0x03 && prefix[3] === 0x04) ||
      (prefix[2] === 0x05 && prefix[3] === 0x06) ||
      (prefix[2] === 0x07 && prefix[3] === 0x08))
  ) {
    if (NON_DOCUMENT_ARCHIVE_EXTS.has(ext)) {
      return { kind: "binary", reason: `ZIP archive (${ext})` };
    }
    const zipDocFmt = sniffZipFormatFromPrefix(ext, prefix);
    if (zipDocFmt) return { kind: "rich_document", format: zipDocFmt };
    return { kind: "binary", reason: "ZIP archive" };
  }

  // 5. OLE2 Compound File Binary (D0 CF 11 E0 A1 B1 1A E1) — legacy .doc/.xls/.ppt or encrypted OOXML
  if (
    prefix.length >= 8 &&
    prefix[0] === 0xd0 &&
    prefix[1] === 0xcf &&
    prefix[2] === 0x11 &&
    prefix[3] === 0xe0 &&
    prefix[4] === 0xa1 &&
    prefix[5] === 0xb1 &&
    prefix[6] === 0x1a &&
    prefix[7] === 0xe1
  ) {
    const mapped = EXT_TO_DOC_FORMAT[ext];
    if (mapped === "docx" || mapped === "xlsx" || mapped === "pptx") {
      return { kind: "rich_document", format: mapped, encryptedHint: true };
    }
    if (mapped === "xls" || mapped === "ppt" || mapped === "doc") {
      return { kind: "rich_document", format: mapped };
    }
    return { kind: "rich_document", format: "doc" };
  }

  // 5b. PDF signature (%PDF- within first 1024 bytes per PDF spec for .pdf, or at byte 0
  // for trusted non-plaintext extensions only so source/docs mentioning %PDF- stay UTF-8 text).
  // Checked after ZIP/OLE2/RTF containers so a stored %PDF- entry inside a
  // ZIP-packaged iWork/Office file cannot misclassify the container itself.
  const pdfIdx = prefix.subarray(0, Math.min(prefix.length, 1024)).indexOf("%PDF-");
  if (
    (ext === ".pdf" && pdfIdx !== -1) ||
    (startsWithPdfHeader(prefix) && (!KNOWN_PLAIN_TEXT_EXTS.has(ext) || ext === ".txt" || ext === ""))
  ) {
    return { kind: "rich_document", format: "pdf" };
  }

  // 6. UTF-16 BOM check BEFORE NUL-byte check ( exclude UTF-32LE FF FE 00 00 )
  if (prefix.length >= 2 && prefix[0] === 0xff && prefix[1] === 0xfe) {
    const isUtf32Le = prefix.length >= 4 && prefix[2] === 0x00 && prefix[3] === 0x00;
    if (!isUtf32Le) {
      return { kind: "utf16_text", encoding: "utf-16le", bomBytes: 2 };
    }
    return { kind: "binary", reason: "UTF-32LE binary stream" };
  }
  if (prefix.length >= 2 && prefix[0] === 0xfe && prefix[1] === 0xff) {
    return { kind: "utf16_text", encoding: "utf-16be", bomBytes: 2 };
  }

  // 6b. Known binary archive / executable / image headers
  if (prefix.length >= 2 && prefix[0] === 0x1f && prefix[1] === 0x8b) {
    return { kind: "binary", reason: "GZIP archive" };
  }
  if (prefix.length >= 3 && prefix[0] === 0x42 && prefix[1] === 0x5a && prefix[2] === 0x68) {
    return { kind: "binary", reason: "BZIP2 archive" };
  }
  if (
    prefix.length >= 6 &&
    prefix[0] === 0xfd &&
    prefix[1] === 0x37 &&
    prefix[2] === 0x7a &&
    prefix[3] === 0x58 &&
    prefix[4] === 0x5a &&
    prefix[5] === 0x00
  ) {
    return { kind: "binary", reason: "XZ archive" };
  }
  if (
    prefix.length >= 4 &&
    prefix[0] === 0x28 &&
    prefix[1] === 0xb5 &&
    prefix[2] === 0x2f &&
    prefix[3] === 0xfd
  ) {
    return { kind: "binary", reason: "Zstandard archive" };
  }
  if (
    prefix.length >= 6 &&
    prefix[0] === 0x37 &&
    prefix[1] === 0x7a &&
    prefix[2] === 0xbc &&
    prefix[3] === 0xaf &&
    prefix[4] === 0x27 &&
    prefix[5] === 0x1c
  ) {
    return { kind: "binary", reason: "7z archive" };
  }
  if (
    prefix.length >= 7 &&
    prefix[0] === 0x52 &&
    prefix[1] === 0x61 &&
    prefix[2] === 0x72 &&
    prefix[3] === 0x21 &&
    prefix[4] === 0x1a &&
    prefix[5] === 0x07
  ) {
    return { kind: "binary", reason: "RAR archive" };
  }
  if (
    prefix.length >= 4 &&
    ((prefix[0] === 0xfe && prefix[1] === 0xed && prefix[2] === 0xfa && prefix[3] === 0xce) ||
      (prefix[0] === 0xce && prefix[1] === 0xfa && prefix[2] === 0xed && prefix[3] === 0xfe) ||
      (prefix[0] === 0xfe && prefix[1] === 0xed && prefix[2] === 0xfa && prefix[3] === 0xcf) ||
      (prefix[0] === 0xcf && prefix[1] === 0xfa && prefix[2] === 0xed && prefix[3] === 0xfe))
  ) {
    return { kind: "binary", reason: "Mach-O executable/library" };
  }
  if (prefix.length >= 2 && prefix[0] === 0x4d && prefix[1] === 0x5a) {
    let isPe = ext === ".exe" || ext === ".dll" || ext === ".sys" || ext === ".bin";
    if (!isPe && prefix.length >= 0x40) {
      const peOffset = prefix.readUInt32LE(0x3c);
      if (
        peOffset >= 0 &&
        peOffset + 4 <= prefix.length &&
        prefix.subarray(peOffset, peOffset + 4).toString("latin1") === "PE\0\0"
      ) {
        isPe = true;
      }
    }
    if (isPe) return { kind: "binary", reason: "Windows PE executable/library" };
  }
  if (prefix.length >= 262 && prefix.subarray(257, 262).toString("latin1") === "ustar") {
    return { kind: "binary", reason: "TAR archive" };
  }
  if (prefix.length >= 2 && prefix[0] === 0x42 && prefix[1] === 0x4d && ext === ".bmp") {
    return { kind: "binary", reason: "BMP bitmap" };
  }

  // 7. Known binary executable / archive / database headers or NUL bytes
  if (prefix.length >= 16 && prefix.subarray(0, 16).toString("ascii") === "SQLite format 3\0") {
    return { kind: "binary", reason: "SQLite database" };
  }
  if (prefix.length >= 4 && prefix[0] === 0x00 && prefix[1] === 0x61 && prefix[2] === 0x73 && prefix[3] === 0x6d) {
    return { kind: "binary", reason: "WebAssembly binary" };
  }
  if (prefix.length >= 4 && prefix[0] === 0x7f && prefix[1] === 0x45 && prefix[2] === 0x4c && prefix[3] === 0x46) {
    return { kind: "binary", reason: "ELF executable/library" };
  }
  if (prefix.includes(0x00)) {
    if (RICH_BINARY_EXTS.has(ext)) {
      const fmt = EXT_TO_DOC_FORMAT[ext]!;
      return { kind: "rich_document", format: fmt };
    }
    return { kind: "binary", reason: "binary stream containing NUL bytes" };
  }

  // 8. If extension explicitly claims a binary-only document format (e.g. corrupted PDF/DOCX), still route to read_document
  if (RICH_BINARY_EXTS.has(ext)) {
    return { kind: "rich_document", format: EXT_TO_DOC_FORMAT[ext]! };
  }

  // 9. Reject invalid UTF-8 bytes deterministically instead of leaking U+FFFD mojibake.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(utf8ValidationWindow(prefix));
  } catch {
    return { kind: "binary", reason: "invalid UTF-8 byte sequence" };
  }

  return { kind: "utf8_text" };
}

export function detectDocumentFormatForReader(
  target: string,
  prefix: Buffer,
  isDirectory: boolean,
): RichDocumentFormat | undefined {
  const ext = extname(target).toLowerCase();
  if (isDirectory) {
    if (ext === ".pages") return "pages";
    if (ext === ".numbers") return "numbers";
    if (ext === ".key") return "key";
    return undefined;
  }
  if (NON_DOCUMENT_ARCHIVE_EXTS.has(ext)) return undefined;
  const header = classifyFileHeader(target, prefix);
  if (header.kind === "rich_document") return header.format;
  const mapped = EXT_TO_DOC_FORMAT[ext];
  if (mapped === "rtf") return undefined;
  if (mapped) return mapped;
  // Sniff extensionless JSON ipynb / HTML / MIME email
  const sample = prefix.toString("utf8").trimStart();
  if (sample.startsWith("{") && sample.includes('"nbformat"') && sample.includes('"cells"')) {
    return "ipynb";
  }
  if (/^MIME-Version:/im.test(sample) && /multipart\/related/i.test(sample)) {
    return "mhtml";
  }
  if (/^(?:From|Return-Path|Received|Subject|MIME-Version):/im.test(sample) && sample.includes("\n\n")) {
    return "eml";
  }
  if (/^<!DOCTYPE\s+html|^<html\b/i.test(sample)) {
    return "html";
  }
  return undefined;
}

export function decodeUtf16Buffer(
  buf: Buffer,
  encoding: "utf-16le" | "utf-16be",
  skipBom = true,
  fatal = false,
): string {
  const start = skipBom && buf.length >= 2 ? 2 : 0;
  const slice = buf.subarray(start);
  if (encoding === "utf-16le") {
    return new TextDecoder("utf-16le", { fatal }).decode(slice);
  }
  return new TextDecoder("utf-16be", { fatal }).decode(slice);
}

export function getSafeTempRoot(elevated: boolean): string {
  if (!elevated) return tmpdir();
  if (process.platform === "darwin") return "/private/tmp";
  if (process.platform === "win32") return "C:\\Windows\\Temp";
  return "/tmp";
}

/**
 * Parses 1-indexed page/slide/chapter selector strings like "1-5", "3", "1-3,8,10-12".
 * Throws a clear user-facing error on invalid tokens or 0/negative page numbers.
 */
export function parsePageSelector(raw: string | undefined, totalPages?: number): number[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("pages parameter cannot be empty; omit pages or pass ranges like '1-5' or '1-3,8'");

  const selected: number[] = [];
  const seen = new Set<number>();
  const parts = trimmed.split(",");
  for (const partRaw of parts) {
    const part = partRaw.trim();
    if (!part) throw new Error(`Invalid empty segment in pages parameter: '${raw}'`);
    const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw new Error(`Invalid page range '${part}' in pages='${raw}' (pages are 1-indexed and start <= end)`);
      }
      const clampedEnd = totalPages !== undefined ? Math.min(end, totalPages) : end;
      if (clampedEnd - start > 500) {
        throw new Error(`Page range '${part}' spans too many pages (>500); request smaller batches such as 1-20`);
      }
      for (let p = start; p <= clampedEnd; p++) {
        if (!seen.has(p)) {
          seen.add(p);
          selected.push(p);
        }
      }
      continue;
    }
    if (/^\d+$/.test(part)) {
      const page = Number(part);
      if (!Number.isSafeInteger(page) || page < 1) {
        throw new Error(`Invalid 1-indexed page number '${part}' in pages='${raw}'`);
      }
      if (totalPages === undefined || page <= totalPages) {
        if (!seen.has(page)) {
          seen.add(page);
          selected.push(page);
        }
      }
      continue;
    }
    throw new Error(`Invalid pages selector '${raw}'. Expected 1-indexed numbers or ranges like '1-5' or '1-3,8'`);
  }
  if (selected.length === 0 && totalPages !== undefined && totalPages > 0) {
    throw new Error(`Requested pages '${raw}' exceed document page count (${totalPages})`);
  }
  return selected;
}

export function formatPageRangesCompact(pages: readonly number[]): string | undefined {
  if (pages.length === 0) return undefined;
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = start;
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? String(start) : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? String(start) : `${start}-${prev}`);
  return ranges.join(",");
}
