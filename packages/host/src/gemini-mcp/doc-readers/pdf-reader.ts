import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inflateRawSync, inflateSync } from "node:zlib";
import { resolveDesktopHelperExecutable } from "../../remote-desktop-helper-client.js";
import {
  DEFAULT_MAX_VISUAL_IMAGES,
  HARD_MAX_VISUAL_IMAGES,
  MAX_DOC_SOURCE_BYTES,
  MAX_DOC_TOTAL_IMAGE_BYTES,
  formatPageRangesCompact,
  formatToMimeType,
  getSafeTempRoot,
  parsePageSelector,
  type DocumentOutlineItem,
  type DocumentReadMode,
  type ExtractedVisualImage,
  type NormalizedReadDocumentOptions,
  type ParsedDocumentOutput,
} from "./types.js";

const execFileAsync = promisify(execFile);

const PDF_MIME = formatToMimeType("pdf");
const ENCRYPTED_PDF_ERROR =
  "Document is password-protected / encrypted (pdf); please provide an unprotected copy.";
const AUTO_MAX_VISUAL_IMAGES = 4;
const DEFAULT_HELPER_TIMEOUT_MS = 14_000;
const WINDOWS_HELPER_TIMEOUT_MS = 12_000;
const DEFAULT_EXTERNAL_TIMEOUT_MS = 15_000;
const HELPER_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_PDF_SINGLE_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_PDF_TOTAL_DECODED_STREAM_BYTES = 96 * 1024 * 1024;
const MAX_PDF_NESTING_DEPTH = 128;
const MAX_PDF_GRAPHICS_STACK_DEPTH = 128;
const MAX_PDF_OBJECT_RESOLVE_DEPTH = 64;

class PdfStreamBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfStreamBudgetError";
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function readPdfDocument(
  options: NormalizedReadDocumentOptions,
  pdfBuffer?: Buffer,
): Promise<ParsedDocumentOutput> {
  throwIfAborted(options.signal);
  const buffer = pdfBuffer ?? (await readFile(options.path, options.signal ? { signal: options.signal } : undefined));
  throwIfAborted(options.signal);
  if (buffer.length > MAX_DOC_SOURCE_BYTES) {
    throw new Error(
      `PDF source exceeds ${MAX_DOC_SOURCE_BYTES} bytes (${buffer.length} bytes); split the document or use a streaming external tool.`,
    );
  }

  const warnings: string[] = [];
  if (process.platform === "darwin") {
    return readPdfOnMac(options, buffer, warnings);
  }
  if (process.platform === "win32") {
    return readPdfOnWindows(options, buffer, warnings, pdfBuffer !== undefined);
  }
  return readPdfOnLinux(options, buffer, warnings);
}

// ---------------------------------------------------------------------------
// Selection / shared output assembly
// ---------------------------------------------------------------------------

interface SelectionPlan {
  readonly selectedPages: number[];
  readonly defaultNextPages: number[];
  readonly visualTruncatedPages: number[];
}

function rangePages(start: number, end: number): number[] {
  const out: number[] = [];
  if (end < start) return out;
  for (let p = start; p <= end; p++) out.push(p);
  return out;
}

function computeSelection(options: NormalizedReadDocumentOptions, totalPages: number): SelectionPlan {
  const explicit = parsePageSelector(options.pagesRaw, totalPages);
  let selectedPages: number[] = [];
  let defaultNextPages: number[] = [];
  const visualTruncatedPages: number[] = [];

  if (options.mode === "toc") {
    selectedPages = [];
  } else if (explicit !== undefined) {
    selectedPages = explicit.filter((p) => p >= 1 && p <= totalPages);
  } else if (options.mode === "visual" || options.mode === "hybrid") {
    const first = Math.min(totalPages, DEFAULT_MAX_VISUAL_IMAGES);
    selectedPages = rangePages(1, first);
    if (totalPages > first) {
      defaultNextPages = rangePages(first + 1, Math.min(totalPages, first + 10));
    }
  } else {
    if (totalPages <= 10) {
      selectedPages = rangePages(1, totalPages);
    } else {
      selectedPages = rangePages(1, 5);
      defaultNextPages = rangePages(6, Math.min(totalPages, 15));
    }
  }

  if (options.mode === "visual" || options.mode === "hybrid") {
    const cap = options.pagesRaw === undefined ? DEFAULT_MAX_VISUAL_IMAGES : HARD_MAX_VISUAL_IMAGES;
    if (selectedPages.length > cap) {
      visualTruncatedPages.push(...selectedPages.slice(cap));
      selectedPages = selectedPages.slice(0, cap);
    }
  }

  return { selectedPages, defaultNextPages, visualTruncatedPages };
}

interface PageImageView {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly width?: number;
  readonly height?: number;
}

interface FinalPageView {
  readonly page: number;
  readonly text: string;
  readonly sparse: boolean;
  readonly ocrText?: string;
  readonly image?: PageImageView;
}

interface AssembleParams {
  readonly options: NormalizedReadDocumentOptions;
  readonly totalPages: number;
  readonly title: string | undefined;
  readonly author: string | undefined;
  readonly subject: string | undefined;
  readonly outline: readonly DocumentOutlineItem[];
  readonly pageViews: readonly FinalPageView[];
  readonly nextPageCandidates: readonly number[];
  readonly visualMode: ParsedDocumentOutput["visualMode"];
  readonly warnings: readonly string[];
  readonly tocOnly: boolean;
}

function isSparseText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 20) return true;
  let total = 0;
  let pua = 0;
  for (const ch of trimmed) {
    if (/\s/u.test(ch)) continue;
    total++;
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (
      (cp >= 0xe000 && cp <= 0xf8ff) ||
      (cp >= 0xf0000 && cp <= 0xffffd) ||
      (cp >= 0x100000 && cp <= 0x10fffd)
    ) {
      pua++;
    }
  }
  return total > 0 && pua / total > 0.4;
}

function buildMarkdown(params: {
  options: NormalizedReadDocumentOptions;
  totalPages: number;
  title: string | undefined;
  author: string | undefined;
  subject: string | undefined;
  outline: readonly DocumentOutlineItem[];
  pageViews: readonly FinalPageView[];
  nextPages: string | undefined;
  tocOnly: boolean;
}): string {
  const lines: string[] = [];
  const heading = params.title ?? (params.options.path ? basename(params.options.path) : "PDF Document");
  lines.push(`# ${heading}`, "");
  lines.push("- Format: PDF");
  if (params.totalPages > 0) lines.push(`- Page count: ${params.totalPages}`);
  if (params.author) lines.push(`- Author: ${params.author}`);
  if (params.subject) lines.push(`- Subject: ${params.subject}`);
  if (params.options.mode === "toc") {
    lines.push("- Mode: toc");
  } else if (params.pageViews.length > 0) {
    const returned = formatPageRangesCompact(params.pageViews.map((v) => v.page));
    if (returned) lines.push(`- Returned pages: ${returned}`);
  }
  if (params.nextPages) lines.push(`- Next pages: ${params.nextPages}`);
  lines.push("");

  if (params.outline.length > 0) {
    lines.push("## Outline");
    const maxOutline = 100;
    for (const item of params.outline.slice(0, maxOutline)) {
      const indent = "  ".repeat(Math.max(0, Math.min(8, item.level - 1)));
      const pageSuffix = item.page !== undefined ? ` (p. ${item.page})` : "";
      lines.push(`${indent}- ${item.title}${pageSuffix}`);
    }
    if (params.outline.length > maxOutline) {
      lines.push(`- ... ${params.outline.length - maxOutline} more outline items omitted`);
    }
    lines.push("");
  } else if (params.tocOnly) {
    lines.push("## Outline");
    lines.push("No outline/bookmarks found in this PDF.");
    lines.push("");
  }

  if (!params.tocOnly) {
    for (const view of params.pageViews) {
      lines.push(`<!-- Page ${view.page} / ${params.totalPages} -->`);
      const body = formatPageBody(view, params.options.mode);
      if (body) lines.push(body);
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}

function formatPageBody(view: FinalPageView, mode: DocumentReadMode): string {
  const text = view.text.trim();
  const ocr = view.ocrText?.trim() ?? "";
  const parts: string[] = [];
  if (text) parts.push(text);
  if (ocr && ocr !== text) {
    const prefix = mode === "visual" && !text ? "" : "";
    parts.push(`${prefix}[OCR]\n${ocr}`);
  } else if (!text && ocr) {
    parts.push(`[OCR]\n${ocr}`);
  }
  if (parts.length === 0) {
    return view.image ? "(no selectable text; page image attached)" : "(no extractable text)";
  }
  return parts.join("\n");
}

function assembleOutput(params: AssembleParams): ParsedDocumentOutput {
  const selectedSet = new Set(params.pageViews.map((v) => v.page));
  const nextCandidates = params.nextPageCandidates.filter(
    (p) => p >= 1 && p <= params.totalPages && !selectedSet.has(p),
  );
  const nextPages = formatPageRangesCompact(nextCandidates);

  const markdown = buildMarkdown({
    options: params.options,
    totalPages: params.totalPages,
    title: params.title,
    author: params.author,
    subject: params.subject,
    outline: params.outline,
    pageViews: params.pageViews,
    nextPages,
    tocOnly: params.tocOnly,
  });

  const visualImages: ExtractedVisualImage[] = [];
  for (const view of params.pageViews) {
    if (!view.image) continue;
    visualImages.push({
      label: `Page ${view.page}`,
      page: view.page,
      mimeType: view.image.mimeType,
      data: view.image.data,
      ...(view.image.width !== undefined ? { width: view.image.width } : {}),
      ...(view.image.height !== undefined ? { height: view.image.height } : {}),
    });
  }

  const returnedPages = params.tocOnly ? undefined : params.pageViews.map((v) => v.page);
  const hasImages = visualImages.length > 0;
  const visualMode: ParsedDocumentOutput["visualMode"] =
    params.visualMode === "unavailable" || params.visualMode === "none"
      ? params.visualMode
      : hasImages
        ? params.visualMode
        : "unavailable";

  return {
    format: "pdf",
    mimeType: PDF_MIME,
    ...(params.title !== undefined ? { title: params.title } : {}),
    ...(params.author !== undefined ? { author: params.author } : {}),
    totalPages: params.totalPages,
    ...(returnedPages !== undefined ? { returnedPages } : {}),
    ...(nextPages !== undefined ? { nextPages } : {}),
    ...(params.outline.length > 0 ? { outline: params.outline } : {}),
    markdown,
    ...(hasImages ? { visualImages } : {}),
    visualMode: visualMode ?? "none",
    ...(params.warnings.length > 0 ? { warnings: [...params.warnings] } : {}),
  };
}

/**
 * Applies the Relay image-byte budget. In visual/hybrid mode a page whose image cannot fit is
 * deferred to `nextPages`; in auto mode the selectable text is kept and only the image is dropped.
 */
function applyImageBudget(params: {
  options: NormalizedReadDocumentOptions;
  pageViews: FinalPageView[];
  warnings: string[];
  nextPageCandidates: number[];
}): FinalPageView[] {
  const { options, warnings, nextPageCandidates } = params;
  let usedBytes = 0;
  let deferredAny = false;
  const kept: FinalPageView[] = [];

  for (const view of params.pageViews) {
    if (!view.image) {
      kept.push(view);
      continue;
    }
    const size = view.image.data.length;
    if (usedBytes + size <= MAX_DOC_TOTAL_IMAGE_BYTES) {
      usedBytes += size;
      kept.push(view);
      continue;
    }
    deferredAny = true;
    if (options.mode === "visual" || options.mode === "hybrid") {
      nextPageCandidates.push(view.page);
    } else {
      kept.push({
        page: view.page,
        text: view.text,
        sparse: view.sparse,
        ...(view.ocrText !== undefined ? { ocrText: view.ocrText } : {}),
      });
    }
  }

  if (deferredAny) {
    warnings.push(
      `Rendered page images exceeded the ${MAX_DOC_TOTAL_IMAGE_BYTES}-byte transport budget; excess pages were deferred to next_pages. Request fewer pages or a lower max_dimension/quality.`,
    );
  }
  return kept;
}

function collectNextCandidates(...lists: readonly (readonly number[])[]): number[] {
  const out = new Set<number>();
  for (const list of lists) {
    for (const p of list) out.add(p);
  }
  return [...out].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Temp file helpers
// ---------------------------------------------------------------------------

function createAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError();
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "ABORT_ERR");
}

function isEncryptedPdfError(err: unknown): boolean {
  return err instanceof Error && err.message === ENCRYPTED_PDF_ERROR;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function materializePdfInput(
  buffer: Buffer,
  elevated = false,
): Promise<{ readonly path: string; readonly cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(getSafeTempRoot(elevated), "orbis-mcp-pdf-"));
  const path = join(dir, "input.pdf");
  try {
    await writeFile(path, buffer, { mode: 0o600 });
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return {
    path,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// macOS native helper (PDFKit + Vision)
// ---------------------------------------------------------------------------

interface RawHelperOutlineItem {
  title?: unknown;
  page?: unknown;
  level?: unknown;
}

interface RawHelperPage {
  page?: unknown;
  text?: unknown;
  ocrText?: unknown;
  sparse?: unknown;
  imageBase64?: unknown;
  mimeType?: unknown;
  width?: unknown;
  height?: unknown;
}

interface RawHelperResponse {
  ok?: unknown;
  error?: unknown;
  encrypted?: unknown;
  pageCount?: unknown;
  title?: unknown;
  author?: unknown;
  subject?: unknown;
  outline?: unknown;
  pages?: unknown;
}

interface HelperRequest {
  readonly path: string;
  readonly pages: number[];
  readonly renderImages: boolean;
  readonly autoVisualOnSparse: boolean;
  readonly maxDimension: number;
  readonly format: "jpeg" | "png";
  readonly quality: number;
  readonly ocr: "auto" | "always" | "off";
}

function isTrustedElevatedMacHelper(candidate: string): boolean {
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const real = realpathSync(candidate);
    if (!real.startsWith("/Applications/OrbisHost.app/Contents/MacOS/")) return false;
    const checkPaths = [
      real,
      "/Applications/OrbisHost.app/Contents/MacOS",
      "/Applications/OrbisHost.app/Contents",
      "/Applications/OrbisHost.app",
    ];
    for (const p of checkPaths) {
      const st = statSync(p);
      // Reject group-writable, world-writable, or non-root-owned bundle components
      if ((st.mode & 0o022) !== 0) return false;
      if (st.uid !== 0) return false;
    }
    accessSync(real, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findMacDesktopHelper(elevated: boolean): string | undefined {
  if (elevated) {
    const fixedSystemBundleHelper = "/Applications/OrbisHost.app/Contents/MacOS/orbis-desktop-helper";
    return isTrustedElevatedMacHelper(fixedSystemBundleHelper) ? fixedSystemBundleHelper : undefined;
  }

  const envPath = process.env.ORBIS_DESKTOP_HELPER_PATH?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  const resolved = resolveDesktopHelperExecutable();
  if (resolved && existsSync(resolved)) return resolved;

  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..", "..", "..", "..", "..");
  const candidates = [
    join(repoRoot, ".artifacts", "orbis-desktop-helper"),
    join(repoRoot, ".artifacts", "host", "OrbisHost.app", "Contents", "MacOS", "orbis-desktop-helper"),
    join(repoRoot, "packages", "windows-host", "macos", "build", "orbis-desktop-helper"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function callMacHelper(
  helperPath: string,
  request: HelperRequest,
  elevated: boolean,
  signal?: AbortSignal,
): Promise<RawHelperResponse> {
  const dir = await mkdtemp(join(getSafeTempRoot(elevated), "orbis-mcp-pdf-req-"));
  try {
    const requestPath = join(dir, "request.json");
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
    throwIfAborted(signal);
    const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
      const child = execFile(
        helperPath,
        ["--pdf-op", requestPath],
        {
          timeout: DEFAULT_HELPER_TIMEOUT_MS,
          maxBuffer: HELPER_MAX_BUFFER_BYTES,
          windowsHide: true,
          ...(elevated ? { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: dir, TMPDIR: dir } } : {}),
          ...(signal ? { signal } : {}),
        },
        (err, out) => {
          if (err) {
            rejectPromise(err);
            return;
          }
          resolvePromise(out);
        },
      );
      // Close stdin immediately so pre-ADR-0134 helper binaries exit cleanly on EOF instead of waiting for ORH frames
      child.stdin?.end();
    });
    const trimmed = stdout.trim();
    if (!trimmed) throw new Error("orbis-desktop-helper returned empty output");
    return JSON.parse(trimmed) as RawHelperResponse;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function normalizeHelperOutline(raw: unknown): DocumentOutlineItem[] {
  if (!Array.isArray(raw)) return [];
  const items: DocumentOutlineItem[] = [];
  for (const entry of raw) {
    if (items.length >= 500) break;
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as RawHelperOutlineItem;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "(untitled)";
    const levelRaw = typeof obj.level === "number" && Number.isFinite(obj.level) ? Math.floor(obj.level) : 1;
    const level = Math.max(1, Math.min(32, levelRaw));
    const page =
      typeof obj.page === "number" && Number.isFinite(obj.page) && obj.page >= 1
        ? Math.floor(obj.page)
        : undefined;
    items.push(page !== undefined ? { title, page, level } : { title, level });
  }
  return items;
}

function normalizeHelperOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function toPageView(raw: RawHelperPage, fallbackPage: number): FinalPageView {
  const page = typeof raw.page === "number" && Number.isFinite(raw.page) ? Math.floor(raw.page) : fallbackPage;
  const text = typeof raw.text === "string" ? raw.text : "";
  const ocrText = typeof raw.ocrText === "string" && raw.ocrText.length > 0 ? raw.ocrText : undefined;
  const sparse = typeof raw.sparse === "boolean" ? raw.sparse : isSparseText(text);
  let image: PageImageView | undefined;
  if (typeof raw.imageBase64 === "string" && raw.imageBase64.length > 0) {
    const data = Buffer.from(raw.imageBase64, "base64");
    if (data.length > 0) {
      const mimeType = raw.mimeType === "image/png" ? "image/png" : "image/jpeg";
      const width =
        typeof raw.width === "number" && Number.isFinite(raw.width) && raw.width > 0 ? Math.round(raw.width) : undefined;
      const height =
        typeof raw.height === "number" && Number.isFinite(raw.height) && raw.height > 0
          ? Math.round(raw.height)
          : undefined;
      image = {
        data,
        mimeType,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      };
    }
  }
  return {
    page,
    text,
    sparse,
    ...(ocrText !== undefined ? { ocrText } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

function helperPagesToViews(raw: unknown, requestedPages: readonly number[]): Map<number, FinalPageView> {
  const map = new Map<number, FinalPageView>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const view = toPageView(entry as RawHelperPage, requestedPages[0] ?? 1);
      map.set(view.page, view);
    }
  }
  for (const page of requestedPages) {
    if (!map.has(page)) {
      map.set(page, { page, text: "", sparse: true });
    }
  }
  return map;
}

async function readPdfOnMac(
  options: NormalizedReadDocumentOptions,
  buffer: Buffer,
  warnings: string[],
): Promise<ParsedDocumentOutput> {
  const helperPath = findMacDesktopHelper(options.elevated);
  if (helperPath) {
    let materialized: { readonly path: string; readonly cleanup: () => Promise<void> } | undefined;
    try {
      const inputPath = buffer ? (materialized = await materializePdfInput(buffer, options.elevated)).path : options.path;
      const output = await readPdfWithMacHelper(helperPath, options, inputPath, warnings);
      if (output) return output;
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) throw err;
      if (isEncryptedPdfError(err) || err instanceof PdfStreamBudgetError) throw err;
      warnings.push(
        `macOS orbis-desktop-helper PDF operation failed (${errorMessage(err)}); falling back to pure TypeScript extraction.`,
      );
    } finally {
      if (materialized) await materialized.cleanup();
    }
  } else {
    warnings.push(
      options.elevated
        ? "Elevated AdminWorker isolation bypassed untrusted helper overrides; using pure TypeScript PDF extraction (with fixed /usr/bin/sips page-1 fallback)."
        : "macOS orbis-desktop-helper was not found; falling back to pure TypeScript PDF extraction (sips page-1 fallback only).",
    );
  }

  const pure = parsePdfPureTs(buffer, options.signal);
  return finalizePurePdfOnMac(options, pure, buffer, warnings);
}

async function readPdfWithMacHelper(
  helperPath: string,
  options: NormalizedReadDocumentOptions,
  inputPath: string,
  warnings: string[],
): Promise<ParsedDocumentOutput | undefined> {
  const signal = options.signal;
  const baseRequest = {
    maxDimension: options.maxDimension,
    format: "jpeg" as const,
    quality: options.quality,
  };

  const meta = await callMacHelper(
    helperPath,
    {
      path: inputPath,
      pages: [],
      renderImages: false,
      autoVisualOnSparse: false,
      ocr: "off",
      ...baseRequest,
    },
    options.elevated,
    signal,
  );
  if (meta.ok !== true) {
    if (meta.encrypted === true) throw new Error(ENCRYPTED_PDF_ERROR);
    const msg = typeof meta.error === "string" && meta.error ? meta.error : "orbis-desktop-helper failed to open PDF";
    if (/password-protected|encrypted/i.test(msg)) throw new Error(ENCRYPTED_PDF_ERROR);
    throw new Error(msg);
  }

  const totalPages =
    typeof meta.pageCount === "number" && Number.isFinite(meta.pageCount) && meta.pageCount >= 0
      ? Math.floor(meta.pageCount)
      : 0;
  const title = normalizeHelperOptionalString(meta.title);
  const author = normalizeHelperOptionalString(meta.author);
  const subject = normalizeHelperOptionalString(meta.subject);
  const outline = normalizeHelperOutline(meta.outline);
  const selection = computeSelection(options, totalPages);
  const nextCandidates = [...selection.defaultNextPages, ...selection.visualTruncatedPages];

  if (options.mode === "toc" || selection.selectedPages.length === 0) {
    return assembleOutput({
      options,
      totalPages,
      title,
      author,
      subject,
      outline,
      pageViews: [],
      nextPageCandidates: selection.defaultNextPages,
      visualMode: "none",
      warnings,
      tocOnly: options.mode === "toc",
    });
  }

  const runTextCall = async (pages: readonly number[]): Promise<Map<number, FinalPageView>> => {
    const response = await callMacHelper(
      helperPath,
      {
        path: inputPath,
        pages: [...pages],
        renderImages: false,
        autoVisualOnSparse: false,
        ocr: "off",
        ...baseRequest,
      },
      options.elevated,
      signal,
    );
    if (response.ok !== true) {
      if (response.encrypted === true) throw new Error(ENCRYPTED_PDF_ERROR);
      throw new Error(typeof response.error === "string" ? response.error : "PDF text extraction failed");
    }
    return helperPagesToViews(response.pages, pages);
  };

  const runRenderCall = async (pages: readonly number[]): Promise<Map<number, FinalPageView>> => {
    const response = await callMacHelper(
      helperPath,
      {
        path: inputPath,
        pages: [...pages],
        renderImages: true,
        autoVisualOnSparse: false,
        ocr: options.ocr,
        ...baseRequest,
      },
      options.elevated,
      signal,
    );
    if (response.ok !== true) {
      if (response.encrypted === true) throw new Error(ENCRYPTED_PDF_ERROR);
      throw new Error(typeof response.error === "string" ? response.error : "PDF page rendering failed");
    }
    return helperPagesToViews(response.pages, pages);
  };

  const mergeRenderIntoViews = (
    views: Map<number, FinalPageView>,
    rendered: Map<number, FinalPageView>,
  ): void => {
    for (const [page, renderView] of rendered) {
      const existing = views.get(page);
      if (!existing) {
        views.set(page, renderView);
        continue;
      }
      views.set(page, {
        page,
        text: existing.text,
        sparse: existing.sparse,
        ...(renderView.ocrText !== undefined ? { ocrText: renderView.ocrText } : {}),
        ...(renderView.image !== undefined ? { image: renderView.image } : {}),
      });
    }
  };

  let views: Map<number, FinalPageView>;
  let visualMode: ParsedDocumentOutput["visualMode"] = "none";

  if (options.mode === "visual" || options.mode === "hybrid") {
    views = await runRenderCall(selection.selectedPages);
    const imageCount = [...views.values()].filter((v) => v.image !== undefined).length;
    if (imageCount > 0) {
      visualMode = "native_pdf_raster";
    } else {
      visualMode = "unavailable";
      warnings.push("macOS PDFKit helper did not return any rendered page images.");
    }
  } else {
    views = await runTextCall(selection.selectedPages);
    if (options.mode === "auto") {
      const sparsePages = selection.selectedPages.filter((p) => views.get(p)?.sparse === true);
      const renderPages = sparsePages.slice(0, AUTO_MAX_VISUAL_IMAGES);
      if (sparsePages.length > AUTO_MAX_VISUAL_IMAGES) {
        warnings.push(
          `Auto visual OCR capped at ${AUTO_MAX_VISUAL_IMAGES} sparse pages per call; ${sparsePages.length - AUTO_MAX_VISUAL_IMAGES} additional sparse pages were left as selectable text.`,
        );
      }
      if (renderPages.length > 0) {
        const rendered = await runRenderCall(renderPages);
        mergeRenderIntoViews(views, rendered);
        const anyImage = renderPages.some((p) => views.get(p)?.image !== undefined);
        visualMode = anyImage ? "native_pdf_raster" : "unavailable";
        if (!anyImage) {
          warnings.push("Auto visual rendering was requested for sparse pages but no images were produced.");
        }
      }
    }
  }

  let pageViews = selection.selectedPages
    .map((p) => views.get(p))
    .filter((v): v is FinalPageView => v !== undefined);
  pageViews = applyImageBudget({ options, pageViews, warnings, nextPageCandidates: nextCandidates });

  return assembleOutput({
    options,
    totalPages,
    title,
    author,
    subject,
    outline,
    pageViews,
    nextPageCandidates: collectNextCandidates(nextCandidates),
    visualMode,
    warnings,
    tocOnly: false,
  });
}

async function finalizePurePdfOnMac(
  options: NormalizedReadDocumentOptions,
  pure: PurePdfDocument,
  buffer: Buffer,
  warnings: string[],
): Promise<ParsedDocumentOutput> {
  const selection = computeSelection(options, pure.pageCount);
  const nextCandidates = [...selection.defaultNextPages, ...selection.visualTruncatedPages];

  if (options.mode === "toc") {
    return assembleOutput({
      options,
      totalPages: pure.pageCount,
      title: pure.title,
      author: pure.author,
      subject: pure.subject,
      outline: pure.outline,
      pageViews: [],
      nextPageCandidates: selection.defaultNextPages,
      visualMode: "none",
      warnings,
      tocOnly: true,
    });
  }

  const textMap = new Map<number, string>();
  for (const page of pure.pages) textMap.set(page.page, page.text);

  const views = new Map<number, FinalPageView>();
  for (const page of selection.selectedPages) {
    const text = textMap.get(page) ?? "";
    views.set(page, { page, text, sparse: isSparseText(text) });
  }

  let renderPages: number[] = [];
  if (options.mode === "visual" || options.mode === "hybrid") {
    renderPages = [...selection.selectedPages];
  } else if (options.mode === "auto") {
    const sparsePages = selection.selectedPages.filter((p) => views.get(p)?.sparse === true);
    renderPages = sparsePages.slice(0, AUTO_MAX_VISUAL_IMAGES);
    if (sparsePages.length > AUTO_MAX_VISUAL_IMAGES) {
      warnings.push(
        `Auto visual rendering capped at ${AUTO_MAX_VISUAL_IMAGES} sparse pages per call; ${sparsePages.length - AUTO_MAX_VISUAL_IMAGES} additional sparse pages were returned as text only.`,
      );
    }
  }

  let visualMode: ParsedDocumentOutput["visualMode"] = "none";
  if (renderPages.length > 0) {
    visualMode = "unavailable";
    const canSips = isExecutableFile("/usr/bin/sips");
    if (!canSips) {
      warnings.push(
        "Visual PDF rendering unavailable: macOS orbis-desktop-helper is missing and /usr/bin/sips was not found.",
      );
    } else if (!renderPages.includes(1)) {
      warnings.push(
        "macOS visual PDF rendering unavailable for the requested pages: the helper is missing and /usr/bin/sips can only rasterize page 1.",
      );
    } else {
      let materialized: { readonly path: string; readonly cleanup: () => Promise<void> } | undefined;
      const outDir = await mkdtemp(join(getSafeTempRoot(options.elevated), "orbis-mcp-pdf-sips-"));
      try {
        const inputPath = buffer ? (materialized = await materializePdfInput(buffer, options.elevated)).path : options.path;
        const outPath = join(outDir, "page-1.jpg");
        await execFileAsync(
          "/usr/bin/sips",
          [
            "-Z",
            String(Math.round(options.maxDimension)),
            "-s",
            "format",
            "jpeg",
            "-s",
            "formatOptions",
            String(Math.max(1, Math.min(100, Math.round(options.quality)))),
            inputPath,
            "--out",
            outPath,
          ],
          {
            timeout: DEFAULT_EXTERNAL_TIMEOUT_MS,
            ...(options.signal ? { signal: options.signal } : {}),
          },
        );
        const data = await readFile(outPath);
        const dims = readImageDimensions(data);
        const existing = views.get(1);
        if (existing && data.length > 0) {
          views.set(1, {
            ...existing,
            image: {
              data,
              mimeType: "image/jpeg",
              ...(dims ? { width: dims.width, height: dims.height } : {}),
            },
          });
          visualMode = "external_pdf_raster";
          if (renderPages.length > 1) {
            warnings.push(
              "Fallback /usr/bin/sips rasterized only page 1; other requested pages were returned as selectable text.",
            );
          }
        }
      } catch (err) {
        if (isAbortError(err) || options.signal?.aborted) throw err;
        warnings.push(`Fallback /usr/bin/sips PDF page-1 rendering failed: ${errorMessage(err)}`);
      } finally {
        if (materialized) await materialized.cleanup();
        await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  let pageViews = selection.selectedPages
    .map((p) => views.get(p))
    .filter((v): v is FinalPageView => v !== undefined);
  pageViews = applyImageBudget({ options, pageViews, warnings, nextPageCandidates: nextCandidates });

  return assembleOutput({
    options,
    totalPages: pure.pageCount,
    title: pure.title,
    author: pure.author,
    subject: pure.subject,
    outline: pure.outline,
    pageViews,
    nextPageCandidates: collectNextCandidates(nextCandidates),
    visualMode,
    warnings,
    tocOnly: false,
  });
}

// ---------------------------------------------------------------------------
// Windows: pure TS text + WinRT Windows.Data.Pdf / Windows.Media.Ocr via PowerShell
// ---------------------------------------------------------------------------

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getWindowsPowerShellPath(elevated: boolean): string {
  if (elevated) {
    return "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const WINDOWS_WINRT_PDF_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$path = $env:ORBIS_PDF_PATH
$pages = @($env:ORBIS_PDF_RENDER_PAGES -split ',' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
$ocrPages = @()
if ($env:ORBIS_PDF_OCR_PAGES) {
  $ocrPages = @($env:ORBIS_PDF_OCR_PAGES -split ',' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
}
$maxDim = [int]$env:ORBIS_PDF_MAX_DIM
$quality = [int]$env:ORBIS_PDF_QUALITY
$needOcr = $ocrPages.Count -gt 0

Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataReader,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
[Windows.UI.Color,Windows.UI,ContentType=WindowsRuntime] | Out-Null
if ($needOcr) {
  [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]

function Await($op, $type) {
  $m = $asTaskGeneric.MakeGenericMethod($type)
  $t = $m.Invoke($null, @($op))
  if (-not $t.Wait(10000)) { throw 'WinRT async operation timed out' }
  return $t.Result
}
function AwaitAction($action) {
  $t = $asTaskAction.Invoke($null, @($action))
  if (-not $t.Wait(10000)) { throw 'WinRT async action timed out' }
}

$ocrEngine = $null
if ($needOcr) {
  try { $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() } catch { $ocrEngine = $null }
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
$doc = $null
try {
  $doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $outPages = @()
  foreach ($pageNumber in $pages) {
    if ($pageNumber -lt 1 -or $pageNumber -gt $doc.PageCount) { continue }
    $pdfPage = $doc.GetPage([uint32]($pageNumber - 1))
    try {
      $size = $pdfPage.Size
      $scale = [Math]::Min($maxDim / $size.Width, $maxDim / $size.Height)
      $destW = [uint32][Math]::Max(1, [Math]::Round($size.Width * $scale))
      $destH = [uint32][Math]::Max(1, [Math]::Round($size.Height * $scale))
      $opts = New-Object Windows.Data.Pdf.PdfPageRenderOptions
      $opts.DestinationWidth = $destW
      $opts.DestinationHeight = $destH
      $opts.BackgroundColor = [Windows.UI.Color]::FromArgb(255, 255, 255, 255)
      $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
      try {
        AwaitAction ($pdfPage.RenderToStreamAsync($stream, $opts))
        $stream.Seek(0)
        $sizeBytes = [uint32]$stream.Size
        $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt([uint64]0))
        try {
          Await ($reader.LoadAsync($sizeBytes)) ([uint32]) | Out-Null
          $raw = [byte[]]::new([int]$sizeBytes)
          $reader.ReadBytes($raw)
        } finally {
          if ($null -ne $reader) { $reader.Dispose() }
        }
        $ms = New-Object System.IO.MemoryStream(,$raw)
        try {
          $img = [System.Drawing.Image]::FromStream($ms)
          try {
            $width = $img.Width
            $height = $img.Height
            $jpegMs = New-Object System.IO.MemoryStream
            try {
              $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
              $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
              try {
                $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
                $img.Save($jpegMs, $jpegCodec, $encParams)
              } finally {
                if ($null -ne $encParams.Param[0]) { $encParams.Param[0].Dispose() }
                if ($null -ne $encParams) { $encParams.Dispose() }
              }
              $jpegBytes = $jpegMs.ToArray()
            } finally {
              if ($null -ne $jpegMs) { $jpegMs.Dispose() }
            }
            $entry = [ordered]@{
              page = $pageNumber
              mimeType = 'image/jpeg'
              width = $width
              height = $height
              imageBase64 = [Convert]::ToBase64String($jpegBytes)
            }
            if (($ocrPages -contains $pageNumber) -and ($ocrEngine -ne $null)) {
              try {
                $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
                try {
                  $writer = New-Object Windows.Storage.Streams.DataWriter($ras.GetOutputStreamAt([uint64]0))
                  try {
                    $writer.WriteBytes($jpegBytes)
                    Await ($writer.StoreAsync()) ([uint32]) | Out-Null
                  } finally {
                    if ($null -ne $writer) { $writer.Dispose() }
                  }
                  $ras.Seek(0)
                  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
                  $sbmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
                  try {
                    $ocrResult = Await ($ocrEngine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
                    $lines = @()
                    foreach ($line in $ocrResult.Lines) { $lines += $line.Text }
                    $entry['ocrText'] = ($lines -join [string][char]10)
                  } finally {
                    if ($null -ne $sbmp) { $sbmp.Dispose() }
                  }
                } finally {
                  if ($null -ne $ras) { $ras.Dispose() }
                }
              } catch {
                $entry['ocrText'] = ''
              }
            }
            $outPages += $entry
          } finally {
            if ($null -ne $img) { $img.Dispose() }
          }
        } finally {
          if ($null -ne $ms) { $ms.Dispose() }
        }
      } finally {
        if ($null -ne $stream) { $stream.Dispose() }
      }
    } finally {
      if ($null -ne $pdfPage) { $pdfPage.Dispose() }
    }
  }
  $result = [ordered]@{ ok = $true; pageCount = $doc.PageCount; pages = $outPages }
  $result | ConvertTo-Json -Depth 6 -Compress
} finally {
  if ($null -ne $doc) { $doc.Dispose() }
}
`;

interface RawWindowsRenderResponse {
  ok?: unknown;
  error?: unknown;
  encrypted?: unknown;
  pageCount?: unknown;
  pages?: unknown;
}

async function runWindowsPdfRender(params: {
  readonly inputPath: string;
  readonly renderPages: readonly number[];
  readonly ocrPages: readonly number[];
  readonly options: NormalizedReadDocumentOptions;
}): Promise<RawWindowsRenderResponse> {
  const powershell = getWindowsPowerShellPath(params.options.elevated);
  const baseEnv: NodeJS.ProcessEnv = params.options.elevated
    ? {
        SystemDrive: process.env.SystemDrive || "C:",
        SystemRoot: "C:\\Windows",
        WINDIR: "C:\\Windows",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        ProgramData: process.env.ProgramData || "C:\\ProgramData",
        PATH: "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
        TEMP: getSafeTempRoot(params.options.elevated),
        TMP: getSafeTempRoot(params.options.elevated),
      }
    : { ...process.env };
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ORBIS_PDF_PATH: params.inputPath,
    ORBIS_PDF_RENDER_PAGES: params.renderPages.join(","),
    ORBIS_PDF_OCR_PAGES: params.ocrPages.join(","),
    ORBIS_PDF_MAX_DIM: String(Math.round(params.options.maxDimension)),
    ORBIS_PDF_QUALITY: String(Math.round(params.options.quality)),
  };
  const helperAbort = AbortSignal.timeout(WINDOWS_HELPER_TIMEOUT_MS);
  const childSignal = params.options.signal
    ? AbortSignal.any([params.options.signal, helperAbort])
    : helperAbort;
  const { stdout } = await execFileAsync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_WINRT_PDF_SCRIPT],
    {
      timeout: WINDOWS_HELPER_TIMEOUT_MS,
      maxBuffer: HELPER_MAX_BUFFER_BYTES,
      windowsHide: true,
      env,
      signal: childSignal,
    },
  );
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("PowerShell WinRT PDF renderer returned empty output");
  const jsonLine =
    trimmed
      .split(/\r?\n/u)
      .reverse()
      .find((line) => line.trim().startsWith("{")) ?? trimmed;
  return JSON.parse(jsonLine.trim()) as RawWindowsRenderResponse;
}

async function readPdfOnWindows(
  options: NormalizedReadDocumentOptions,
  buffer: Buffer,
  warnings: string[],
  isSyntheticBuffer = false,
): Promise<ParsedDocumentOutput> {
  const pure = parsePdfPureTs(buffer, options.signal);
  const selection = computeSelection(options, pure.pageCount);
  const nextCandidates = [...selection.defaultNextPages, ...selection.visualTruncatedPages];

  if (options.mode === "toc") {
    return assembleOutput({
      options,
      totalPages: pure.pageCount,
      title: pure.title,
      author: pure.author,
      subject: pure.subject,
      outline: pure.outline,
      pageViews: [],
      nextPageCandidates: selection.defaultNextPages,
      visualMode: "none",
      warnings,
      tocOnly: true,
    });
  }

  const textMap = new Map<number, string>();
  for (const page of pure.pages) textMap.set(page.page, page.text);
  const views = new Map<number, FinalPageView>();
  for (const page of selection.selectedPages) {
    const text = textMap.get(page) ?? "";
    views.set(page, { page, text, sparse: isSparseText(text) });
  }

  let renderPages: number[] = [];
  if (options.mode === "visual" || options.mode === "hybrid") {
    renderPages = [...selection.selectedPages];
  } else if (options.mode === "auto") {
    const sparsePages = selection.selectedPages.filter((p) => views.get(p)?.sparse === true);
    renderPages = sparsePages.slice(0, AUTO_MAX_VISUAL_IMAGES);
    if (sparsePages.length > AUTO_MAX_VISUAL_IMAGES) {
      warnings.push(
        `Auto visual OCR capped at ${AUTO_MAX_VISUAL_IMAGES} sparse pages per call; additional sparse pages were returned as selectable text.`,
      );
    }
  }

  let visualMode: ParsedDocumentOutput["visualMode"] = "none";
  if (renderPages.length > 0) {
    const ocrPages =
      options.ocr === "off"
        ? []
        : options.ocr === "always"
          ? renderPages
          : renderPages.filter((p) => views.get(p)?.sparse === true);
    if (options.ocr !== "off" && ocrPages.length === 0) {
      // nothing to OCR in this batch
    }
    let materialized: { readonly path: string; readonly cleanup: () => Promise<void> } | undefined;
    try {
      const inputPath =
        isSyntheticBuffer || !options.path || !existsSync(options.path)
          ? (materialized = await materializePdfInput(buffer, options.elevated)).path
          : options.path;
      const response = await runWindowsPdfRender({ inputPath, renderPages, ocrPages, options });
      if (response.ok !== true) {
        const msg = typeof response.error === "string" ? response.error : "WinRT PDF rendering failed";
        throw new Error(msg);
      }
      const rendered = helperPagesToViews(response.pages, renderPages);
      let anyImage = false;
      for (const page of renderPages) {
        const renderView = rendered.get(page);
        const existing = views.get(page);
        if (!existing) continue;
        if (renderView?.image) {
          anyImage = true;
          views.set(page, {
            page,
            text: existing.text,
            sparse: existing.sparse,
            ...(renderView.ocrText !== undefined ? { ocrText: renderView.ocrText } : {}),
            image: renderView.image,
          });
        } else if (renderView?.ocrText !== undefined) {
          views.set(page, {
            page,
            text: existing.text,
            sparse: existing.sparse,
            ocrText: renderView.ocrText,
          });
        }
      }
      if (anyImage) {
        visualMode = "native_pdf_raster";
      } else {
        visualMode = "unavailable";
        warnings.push("Windows WinRT PDF renderer returned no page images.");
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
      warnings.push(`Windows WinRT PDF rendering/OCR failed: ${errorMessage(err)}`);
      visualMode = "unavailable";
    } finally {
      if (materialized) await materialized.cleanup();
    }
  }

  let pageViews = selection.selectedPages
    .map((p) => views.get(p))
    .filter((v): v is FinalPageView => v !== undefined);
  pageViews = applyImageBudget({ options, pageViews, warnings, nextPageCandidates: nextCandidates });

  return assembleOutput({
    options,
    totalPages: pure.pageCount,
    title: pure.title,
    author: pure.author,
    subject: pure.subject,
    outline: pure.outline,
    pageViews,
    nextPageCandidates: collectNextCandidates(nextCandidates),
    visualMode,
    warnings,
    tocOnly: false,
  });
}

// ---------------------------------------------------------------------------
// Linux: pure TS text + fixed-path optional pdftoppm/mutool when not elevated
// ---------------------------------------------------------------------------

async function readPdfOnLinux(
  options: NormalizedReadDocumentOptions,
  buffer: Buffer,
  warnings: string[],
): Promise<ParsedDocumentOutput> {
  const pure = parsePdfPureTs(buffer, options.signal);
  const selection = computeSelection(options, pure.pageCount);
  const nextCandidates = [...selection.defaultNextPages, ...selection.visualTruncatedPages];

  if (options.mode === "toc") {
    return assembleOutput({
      options,
      totalPages: pure.pageCount,
      title: pure.title,
      author: pure.author,
      subject: pure.subject,
      outline: pure.outline,
      pageViews: [],
      nextPageCandidates: selection.defaultNextPages,
      visualMode: "none",
      warnings,
      tocOnly: true,
    });
  }

  const textMap = new Map<number, string>();
  for (const page of pure.pages) textMap.set(page.page, page.text);
  const views = new Map<number, FinalPageView>();
  for (const page of selection.selectedPages) {
    const text = textMap.get(page) ?? "";
    views.set(page, { page, text, sparse: isSparseText(text) });
  }

  let renderPages: number[] = [];
  if (options.mode === "visual" || options.mode === "hybrid") {
    renderPages = [...selection.selectedPages];
  } else if (options.mode === "auto") {
    const sparsePages = selection.selectedPages.filter((p) => views.get(p)?.sparse === true);
    renderPages = sparsePages.slice(0, AUTO_MAX_VISUAL_IMAGES);
    if (sparsePages.length > AUTO_MAX_VISUAL_IMAGES) {
      warnings.push(
        `Auto visual rendering capped at ${AUTO_MAX_VISUAL_IMAGES} sparse pages per call; additional sparse pages were returned as selectable text.`,
      );
    }
  }

  let visualMode: ParsedDocumentOutput["visualMode"] = "none";
  if (renderPages.length > 0) {
    const wantsOcr =
      options.ocr === "always" ||
      (options.ocr === "auto" && renderPages.some((p) => views.get(p)?.sparse === true));
    if (options.elevated) {
      visualMode = "unavailable";
      warnings.push(
        "Visual PDF rendering is disabled in elevated/AdminWorker mode (DOC-MCP-07); returning extracted selectable text only.",
      );
      if (wantsOcr) warnings.push("On-device OCR is unavailable on Linux; returning extracted selectable text only.");
    } else if (!isExecutableFile("/usr/bin/pdftoppm") && !isExecutableFile("/usr/bin/mutool")) {
      visualMode = "unavailable";
      warnings.push(
        "Visual PDF rendering unavailable on Linux: neither /usr/bin/pdftoppm nor /usr/bin/mutool is installed.",
      );
      if (wantsOcr) warnings.push("On-device OCR is unavailable on Linux; returning extracted selectable text only.");
    } else {
      const pdftoppm = isExecutableFile("/usr/bin/pdftoppm") ? "/usr/bin/pdftoppm" : undefined;
      const mutool = !pdftoppm && isExecutableFile("/usr/bin/mutool") ? "/usr/bin/mutool" : undefined;
      let materialized: { readonly path: string; readonly cleanup: () => Promise<void> } | undefined;
      const outDir = await mkdtemp(join(getSafeTempRoot(options.elevated), "orbis-mcp-pdf-linux-"));
      try {
        const inputPath = buffer ? (materialized = await materializePdfInput(buffer, options.elevated)).path : options.path;
        let anyImage = false;
        for (const page of renderPages) {
          throwIfAborted(options.signal);
          try {
            if (pdftoppm) {
              const prefix = join(outDir, `page-${page}`);
              await execFileAsync(
                pdftoppm,
                [
                  "-jpeg",
                  "-r",
                  "150",
                  "-scale-to",
                  String(Math.round(options.maxDimension)),
                  "-f",
                  String(page),
                  "-l",
                  String(page),
                  "-singlefile",
                  inputPath,
                  prefix,
                ],
                {
                  timeout: DEFAULT_EXTERNAL_TIMEOUT_MS,
                  ...(options.signal ? { signal: options.signal } : {}),
                },
              );
              const outPath = `${prefix}.jpg`;
              if (existsSync(outPath)) {
                const data = await readFile(outPath);
                const dims = readImageDimensions(data);
                const existing = views.get(page);
                if (existing && data.length > 0) {
                  views.set(page, {
                    ...existing,
                    image: {
                      data,
                      mimeType: "image/jpeg",
                      ...(dims ? { width: dims.width, height: dims.height } : {}),
                    },
                  });
                  anyImage = true;
                }
              }
            } else if (mutool) {
              const outPath = join(outDir, `page-${page}.png`);
              await execFileAsync(
                mutool,
                [
                  "draw",
                  "-F",
                  "png",
                  "-o",
                  outPath,
                  "-w",
                  String(Math.round(options.maxDimension)),
                  "-h",
                  String(Math.round(options.maxDimension)),
                  inputPath,
                  String(page),
                ],
                {
                  timeout: DEFAULT_EXTERNAL_TIMEOUT_MS,
                  ...(options.signal ? { signal: options.signal } : {}),
                },
              );
              if (existsSync(outPath)) {
                const data = await readFile(outPath);
                const dims = readImageDimensions(data);
                const existing = views.get(page);
                if (existing && data.length > 0) {
                  views.set(page, {
                    ...existing,
                    image: {
                      data,
                      mimeType: "image/png",
                      ...(dims ? { width: dims.width, height: dims.height } : {}),
                    },
                  });
                  anyImage = true;
                }
              }
            }
          } catch (err) {
            if (isAbortError(err) || options.signal?.aborted) throw err;
            warnings.push(`Failed to rasterize PDF page ${page} on Linux: ${errorMessage(err)}`);
          }
        }
        visualMode = anyImage ? "external_pdf_raster" : "unavailable";
        if (!anyImage) warnings.push("External Linux PDF rasterizer produced no page images.");
        if (wantsOcr) warnings.push("On-device OCR is unavailable on Linux; returning selectable text and rendered images.");
      } finally {
        if (materialized) await materialized.cleanup();
        await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  let pageViews = selection.selectedPages
    .map((p) => views.get(p))
    .filter((v): v is FinalPageView => v !== undefined);
  pageViews = applyImageBudget({ options, pageViews, warnings, nextPageCandidates: nextCandidates });

  return assembleOutput({
    options,
    totalPages: pure.pageCount,
    title: pure.title,
    author: pure.author,
    subject: pure.subject,
    outline: pure.outline,
    pageViews,
    nextPageCandidates: collectNextCandidates(nextCandidates),
    visualMode,
    warnings,
    tocOnly: false,
  });
}

// ---------------------------------------------------------------------------
// Image dimension sniffing (for external rasterizers)
// ---------------------------------------------------------------------------

function readImageDimensions(buf: Buffer): { width: number; height: number } | undefined {
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      let marker = buf[offset + 1] ?? 0;
      while (marker === 0xff) {
        offset++;
        marker = buf[offset + 1] ?? 0;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      if (offset + 4 > buf.length) break;
      const segLength = buf.readUInt16BE(offset + 2);
      if (segLength < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (offset + 9 > buf.length) break;
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      offset += 2 + segLength;
    }
  }
  return undefined;
}

// ===========================================================================
// Pure TypeScript PDF parser (PDF 1.4 - 2.0, xref tables, xref streams, ObjStm)
// ===========================================================================

const ENCRYPTED_MESSAGE = ENCRYPTED_PDF_ERROR;

// ---------------------------------------------------------------------------
// PDF object model
// ---------------------------------------------------------------------------

interface PdfName {
  readonly type: "name";
  readonly name: string;
}

interface PdfString {
  readonly type: "string";
  readonly bytes: Buffer;
  readonly hex: boolean;
}

interface PdfRef {
  readonly type: "ref";
  readonly num: number;
  readonly gen: number;
}

interface PdfArray {
  readonly type: "array";
  readonly items: PdfValue[];
}

interface PdfDict {
  readonly type: "dict";
  readonly map: Map<string, PdfValue>;
}

interface PdfStream {
  readonly type: "stream";
  readonly dict: PdfDict;
  readonly raw: Buffer;
}

type PdfValue = number | boolean | null | PdfName | PdfString | PdfRef | PdfArray | PdfDict | PdfStream;

function isPdfName(v: PdfValue | undefined): v is PdfName {
  return typeof v === "object" && v !== null && v.type === "name";
}

function isPdfString(v: PdfValue | undefined): v is PdfString {
  return typeof v === "object" && v !== null && v.type === "string";
}

function isPdfRef(v: PdfValue | undefined): v is PdfRef {
  return typeof v === "object" && v !== null && v.type === "ref";
}

function isPdfArray(v: PdfValue | undefined): v is PdfArray {
  return typeof v === "object" && v !== null && v.type === "array";
}

function isPdfDict(v: PdfValue | undefined): v is PdfDict {
  return typeof v === "object" && v !== null && v.type === "dict";
}

function isPdfStream(v: PdfValue | undefined): v is PdfStream {
  return typeof v === "object" && v !== null && v.type === "stream";
}

function isPdfWhitespace(b: number): boolean {
  return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
}

function isPdfDelimiter(b: number): boolean {
  return (
    b === 0x28 ||
    b === 0x29 ||
    b === 0x3c ||
    b === 0x3e ||
    b === 0x5b ||
    b === 0x5d ||
    b === 0x7b ||
    b === 0x7d ||
    b === 0x2f ||
    b === 0x25
  );
}

function isPdfRegular(b: number): boolean {
  return !isPdfWhitespace(b) && !isPdfDelimiter(b);
}

// ---------------------------------------------------------------------------
// PDF tokenizer / object syntax parser
// ---------------------------------------------------------------------------

class PdfValueParser {
  readonly buf: Buffer;
  pos: number;
  readonly end: number;

  constructor(buf: Buffer, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = Math.max(0, Math.min(pos, buf.length));
    this.end = Math.max(this.pos, Math.min(end, buf.length));
  }

  skipWhitespace(): void {
    while (this.pos < this.end) {
      const b = this.buf[this.pos]!;
      if (isPdfWhitespace(b)) {
        this.pos++;
        continue;
      }
      if (b === 0x25) {
        while (this.pos < this.end && this.buf[this.pos] !== 0x0a && this.buf[this.pos] !== 0x0d) {
          this.pos++;
        }
        continue;
      }
      break;
    }
  }

  private matchKeywordAtPos(keyword: string): boolean {
    const len = keyword.length;
    if (len === 0 || this.pos + len > this.end) return false;
    for (let i = 0; i < len; i++) {
      if (this.buf[this.pos + i] !== keyword.charCodeAt(i)) return false;
    }
    const next = this.pos + len < this.end ? this.buf[this.pos + len]! : undefined;
    if (next !== undefined && isPdfRegular(next)) return false;
    return true;
  }

  startsWithKeyword(keyword: string): boolean {
    const save = this.pos;
    this.skipWhitespace();
    const ok = this.matchKeywordAtPos(keyword);
    this.pos = save;
    return ok;
  }

  consumeKeyword(keyword: string): boolean {
    this.skipWhitespace();
    if (!this.matchKeywordAtPos(keyword)) return false;
    this.pos += keyword.length;
    return true;
  }

  readWordToken(): string | undefined {
    this.skipWhitespace();
    if (this.pos >= this.end) return undefined;
    if (!isPdfRegular(this.buf[this.pos]!)) return undefined;
    const start = this.pos;
    while (this.pos < this.end && isPdfRegular(this.buf[this.pos]!)) this.pos++;
    return this.buf.toString("latin1", start, this.pos);
  }

  readUnsignedInt(): number | undefined {
    this.skipWhitespace();
    const start = this.pos;
    let value = 0;
    let digits = 0;
    while (this.pos < this.end) {
      const b = this.buf[this.pos]!;
      if (b < 0x30 || b > 0x39) break;
      value = value * 10 + (b - 0x30);
      if (value > Number.MAX_SAFE_INTEGER) return undefined;
      this.pos++;
      digits++;
    }
    if (digits === 0) {
      this.pos = start;
      return undefined;
    }
    return value;
  }

  parseValue(depth = 0): PdfValue | undefined {
    if (depth > MAX_PDF_NESTING_DEPTH) {
      throw new PdfStreamBudgetError("PDF object nesting depth exceeds 128 safety limit");
    }
    this.skipWhitespace();
    if (this.pos >= this.end) return undefined;
    const b = this.buf[this.pos]!;
    if (b === 0x2f) return this.parseName();
    if (b === 0x28) return this.parseLiteralString();
    if (b === 0x3c) {
      const next = this.pos + 1 < this.end ? this.buf[this.pos + 1] : undefined;
      if (next === 0x3c) return this.parseDict(depth);
      return this.parseHexString();
    }
    if (b === 0x5b) return this.parseArray(depth);
    if (b === 0x2b || b === 0x2d || b === 0x2e || (b >= 0x30 && b <= 0x39)) {
      const start = this.pos;
      const first = this.parseNumber();
      if (first === undefined) return undefined;
      const rawFirst = this.buf.toString("latin1", start, this.pos);
      if (/^\d+$/.test(rawFirst)) {
        const afterFirst = this.pos;
        this.skipWhitespace();
        if (this.pos > afterFirst) {
          const secondStart = this.pos;
          const secondGen = this.readUnsignedInt();
          if (secondGen !== undefined) {
            const afterSecond = this.pos;
            this.skipWhitespace();
            if (this.pos > afterSecond && this.matchKeywordAtPos("R")) {
              this.pos += 1;
              return { type: "ref", num: first, gen: secondGen };
            }
          }
          this.pos = secondStart;
        }
        this.pos = afterFirst;
      }
      return first;
    }
    const save = this.pos;
    const word = this.readWordToken();
    if (save === this.pos || word === undefined) {
      this.pos = save;
      return undefined;
    }
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    this.pos = save;
    return undefined;
  }

  private parseNumber(): number | undefined {
    const start = this.pos;
    if (this.buf[this.pos] === 0x2b || this.buf[this.pos] === 0x2d) this.pos++;
    let digits = 0;
    while (this.pos < this.end) {
      const b = this.buf[this.pos]!;
      if (b < 0x30 || b > 0x39) break;
      this.pos++;
      digits++;
    }
    if (this.pos < this.end && this.buf[this.pos] === 0x2e) {
      this.pos++;
      while (this.pos < this.end) {
        const b = this.buf[this.pos]!;
        if (b < 0x30 || b > 0x39) break;
        this.pos++;
        digits++;
      }
    }
    if (digits === 0) {
      this.pos = start;
      return undefined;
    }
    if (this.pos < this.end && (this.buf[this.pos] === 0x65 || this.buf[this.pos] === 0x45)) {
      const expSave = this.pos;
      this.pos++;
      if (this.pos < this.end && (this.buf[this.pos] === 0x2b || this.buf[this.pos] === 0x2d)) this.pos++;
      let expDigits = 0;
      while (this.pos < this.end) {
        const b = this.buf[this.pos]!;
        if (b < 0x30 || b > 0x39) break;
        this.pos++;
        expDigits++;
      }
      if (expDigits === 0) this.pos = expSave;
    }
    const value = Number(this.buf.toString("latin1", start, this.pos));
    if (!Number.isFinite(value)) {
      this.pos = start;
      return undefined;
    }
    return value;
  }

  private hexValueAt(offset: number): number | undefined {
    if (offset < 0 || offset >= this.end) return undefined;
    const b = this.buf[offset]!;
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
    if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
    return undefined;
  }

  private parseName(): PdfName {
    this.pos++; // '/'
    const bytes: number[] = [];
    while (this.pos < this.end) {
      const b = this.buf[this.pos]!;
      if (isPdfWhitespace(b) || isPdfDelimiter(b)) break;
      if (b === 0x23) {
        const h1 = this.hexValueAt(this.pos + 1);
        const h2 = this.hexValueAt(this.pos + 2);
        if (h1 !== undefined && h2 !== undefined) {
          bytes.push((h1 << 4) | h2);
          this.pos += 3;
          continue;
        }
      }
      bytes.push(b);
      this.pos++;
    }
    return { type: "name", name: Buffer.from(bytes).toString("latin1") };
  }

  private parseLiteralString(): PdfString {
    this.pos++; // '('
    const out: number[] = [];
    let depth = 1;
    while (this.pos < this.end && depth > 0) {
      const b = this.buf[this.pos]!;
      if (b === 0x5c) {
        this.pos++;
        if (this.pos >= this.end) break;
        const esc = this.buf[this.pos]!;
        this.pos++;
        if (esc === 0x6e) out.push(0x0a);
        else if (esc === 0x72) out.push(0x0d);
        else if (esc === 0x74) out.push(0x09);
        else if (esc === 0x62) out.push(0x08);
        else if (esc === 0x66) out.push(0x0c);
        else if (esc === 0x28 || esc === 0x29 || esc === 0x5c) out.push(esc);
        else if (esc === 0x0d) {
          if (this.pos < this.end && this.buf[this.pos] === 0x0a) this.pos++;
        } else if (esc === 0x0a) {
          // line continuation
        } else if (esc >= 0x30 && esc <= 0x37) {
          let oct = esc - 0x30;
          for (let i = 0; i < 2; i++) {
            if (this.pos < this.end) {
              const d = this.buf[this.pos]!;
              if (d >= 0x30 && d <= 0x37) {
                oct = (oct << 3) | (d - 0x30);
                this.pos++;
              } else break;
            }
          }
          out.push(oct & 0xff);
        } else {
          out.push(esc);
        }
        continue;
      }
      if (b === 0x28) {
        depth++;
        out.push(0x28);
        this.pos++;
        continue;
      }
      if (b === 0x29) {
        depth--;
        if (depth > 0) out.push(0x29);
        this.pos++;
        continue;
      }
      if (b === 0x0d) {
        if (this.pos + 1 < this.end && this.buf[this.pos + 1] === 0x0a) this.pos++;
        out.push(0x0a);
        this.pos++;
        continue;
      }
      out.push(b);
      this.pos++;
    }
    return { type: "string", bytes: Buffer.from(out), hex: false };
  }

  private parseHexString(): PdfString {
    this.pos++; // '<'
    const digits: string[] = [];
    while (this.pos < this.end) {
      const b = this.buf[this.pos]!;
      this.pos++;
      if (b === 0x3e) break;
      if (isPdfWhitespace(b)) continue;
      const v = this.hexValueAt(this.pos - 1);
      if (v !== undefined) digits.push(v.toString(16));
    }
    if (digits.length % 2 === 1) digits.push("0");
    const hex = digits.join("");
    return { type: "string", bytes: Buffer.from(hex, "hex"), hex: true };
  }

  private parseArray(depth: number): PdfArray {
    this.pos++; // '['
    const items: PdfValue[] = [];
    while (this.pos < this.end) {
      this.skipWhitespace();
      if (this.pos >= this.end) break;
      if (this.buf[this.pos] === 0x5d) {
        this.pos++;
        break;
      }
      const before = this.pos;
      const value = this.parseValue(depth + 1);
      if (value === undefined) {
        this.pos = before + 1;
        continue;
      }
      items.push(value);
    }
    return { type: "array", items };
  }

  private parseDict(depth: number): PdfDict {
    this.pos += 2; // '<<'
    const map = new Map<string, PdfValue>();
    while (this.pos < this.end) {
      this.skipWhitespace();
      if (this.pos >= this.end) break;
      if (this.buf[this.pos] === 0x3e && this.pos + 1 < this.end && this.buf[this.pos + 1] === 0x3e) {
        this.pos += 2;
        break;
      }
      if (this.buf[this.pos] !== 0x2f) {
        this.pos++;
        continue;
      }
      const key = this.parseName();
      const value = this.parseValue(depth + 1);
      map.set(key.name, value === undefined ? null : value);
    }
    return { type: "dict", map };
  }
}

// ---------------------------------------------------------------------------
// Stream filters
// ---------------------------------------------------------------------------

function normalizePdfFilterName(raw: string): string {
  switch (raw) {
    case "Fl":
      return "FlateDecode";
    case "AHx":
      return "ASCIIHexDecode";
    case "A85":
      return "ASCII85Decode";
    case "RL":
      return "RunLengthDecode";
    case "LZW":
      return "LZWDecode";
    default:
      return raw;
  }
}

function decodeAsciiHex(input: Buffer): Buffer {
  const out: number[] = [];
  let high: number | undefined;
  for (let i = 0; i < input.length; i++) {
    const b = input[i]!;
    if (b === 0x3e) break;
    if (isPdfWhitespace(b)) continue;
    let nibble: number | undefined;
    if (b >= 0x30 && b <= 0x39) nibble = b - 0x30;
    else if (b >= 0x41 && b <= 0x46) nibble = b - 0x41 + 10;
    else if (b >= 0x61 && b <= 0x66) nibble = b - 0x61 + 10;
    if (nibble === undefined) continue;
    if (high === undefined) high = nibble;
    else {
      out.push((high << 4) | nibble);
      high = undefined;
    }
  }
  if (high !== undefined) out.push(high << 4);
  return Buffer.from(out);
}

function decodeAscii85(input: Buffer, maxOut: number): Buffer {
  const out: number[] = [];
  let group: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const b = input[i]!;
    if (b === 0x7e) {
      // '~>' EOD marker
      if (i + 1 < input.length && input[i + 1] === 0x3e) break;
      continue;
    }
    if (isPdfWhitespace(b)) continue;
    if (b === 0x7a && group.length === 0) {
      if (out.length + 4 > maxOut) {
        throw new PdfStreamBudgetError(`PDF ASCII85 stream exceeds ${maxOut} bytes decompression safety limit`);
      }
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b < 0x21 || b > 0x75) continue;
    group.push(b - 0x21);
    if (group.length === 5) {
      if (out.length + 4 > maxOut) {
        throw new PdfStreamBudgetError(`PDF ASCII85 stream exceeds ${maxOut} bytes decompression safety limit`);
      }
      let value = 0;
      for (const d of group) value = value * 85 + d;
      out.push(
        Math.floor(value / 0x1000000) & 0xff,
        Math.floor(value / 0x10000) & 0xff,
        Math.floor(value / 0x100) & 0xff,
        value & 0xff,
      );
      group = [];
    }
  }
  if (group.length > 1) {
    const count = group.length;
    if (out.length + count - 1 > maxOut) {
      throw new PdfStreamBudgetError(`PDF ASCII85 stream exceeds ${maxOut} bytes decompression safety limit`);
    }
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const d of group) value = value * 85 + d;
    const bytes = [
      Math.floor(value / 0x1000000) & 0xff,
      Math.floor(value / 0x10000) & 0xff,
      Math.floor(value / 0x100) & 0xff,
      value & 0xff,
    ];
    for (let i = 0; i < count - 1; i++) out.push(bytes[i]!);
  }
  return Buffer.from(out);
}

function decodeRunLength(input: Buffer, maxOut: number): Buffer {
  const out: number[] = [];
  let i = 0;
  while (i < input.length) {
    const len = input[i]!;
    i++;
    if (len === 128) break;
    if (len <= 127) {
      const count = len + 1;
      if (out.length + count > maxOut) {
        throw new PdfStreamBudgetError(`PDF RunLength stream exceeds ${maxOut} bytes decompression safety limit`);
      }
      for (let j = 0; j < count && i < input.length; j++, i++) out.push(input[i]!);
    } else {
      const count = 257 - len;
      if (i >= input.length) break;
      if (out.length + count > maxOut) {
        throw new PdfStreamBudgetError(`PDF RunLength stream exceeds ${maxOut} bytes decompression safety limit`);
      }
      const value = input[i]!;
      i++;
      for (let j = 0; j < count; j++) out.push(value);
    }
  }
  return Buffer.from(out);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function applyPdfPredictor(
  data: Buffer,
  predictor: number,
  colors: number,
  bpc: number,
  columns: number,
): Buffer {
  if (predictor <= 1) return data;
  if (columns > 65_536 || colors > 16 || bpc > 32) return data;
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBytes = Math.max(1, Math.floor((columns * colors * bpc + 7) / 8));
  if (predictor === 2) {
    if (bpc !== 8) return data;
    const rows = Math.floor(data.length / rowBytes);
    const out = Buffer.from(data);
    for (let r = 0; r < rows; r++) {
      const rowStart = r * rowBytes;
      for (let i = bytesPerPixel; i < rowBytes; i++) {
        out[rowStart + i] = (out[rowStart + i]! + out[rowStart + i - bytesPerPixel]!) & 0xff;
      }
    }
    return out;
  }
  if (predictor < 10 || predictor > 15) return data;
  const stride = rowBytes + 1;
  if (data.length < stride) return data;
  const rows = Math.floor(data.length / stride);
  const out = Buffer.alloc(rows * rowBytes);
  let prev = Buffer.alloc(rowBytes);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * stride]!;
    const cur = Buffer.alloc(rowBytes);
    const rowOffset = r * stride + 1;
    for (let i = 0; i < rowBytes; i++) {
      const raw = data[rowOffset + i] ?? 0;
      const left = i >= bytesPerPixel ? cur[i - bytesPerPixel]! : 0;
      const up = prev[i]!;
      const upLeft = i >= bytesPerPixel ? prev[i - bytesPerPixel]! : 0;
      let val: number;
      switch (filter) {
        case 1:
          val = raw + left;
          break;
        case 2:
          val = raw + up;
          break;
        case 3:
          val = raw + Math.floor((left + up) / 2);
          break;
        case 4:
          val = raw + paethPredictor(left, up, upLeft);
          break;
        default:
          val = raw;
          break;
      }
      cur[i] = val & 0xff;
    }
    cur.copy(out, r * rowBytes);
    prev = cur;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cross-reference table / stream + indirect object store
// ---------------------------------------------------------------------------

type XrefEntry =
  | { readonly type: 1; readonly offset: number; readonly gen: number }
  | { readonly type: 2; readonly stm: number; readonly idx: number };

interface ParsedIndirectObject {
  readonly num: number;
  readonly gen: number;
  readonly value: PdfValue | undefined;
}

function readBigEndianField(data: Buffer, offset: number, width: number): number {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + (data[offset + i] ?? 0);
  }
  return value;
}

class PdfDocumentParser {
  readonly buf: Buffer;
  readonly latin1: string;
  readonly entries = new Map<number, XrefEntry>();
  readonly trailerDicts: PdfDict[] = [];
  readonly cache = new Map<number, PdfValue>();
  private readonly parsing = new Set<number>();
  private readonly loadedObjectStreams = new Set<number>();
  private scanOffsets: Map<number, number> | undefined;
  readonly signal: AbortSignal | undefined;
  private initialized = false;
  private didTrailerFallback = false;
  private totalDecodedStreamBytes = 0;
  private objectDepth = 0;

  constructor(buf: Buffer, signal?: AbortSignal) {
    this.buf = buf;
    this.latin1 = buf.toString("latin1");
    this.signal = signal;
  }

  initialize(): void {
    if (this.initialized) return;
    throwIfAborted(this.signal);
    this.initialized = true;
    try {
      this.parseXrefChain();
    } catch (err) {
      if (err instanceof PdfStreamBudgetError) throw err;
      // Fall through to damaged-file scanning below.
    }
    if (this.trailerDicts.length === 0) {
      this.scanFallbackTrailers();
    }
    // Try to resolve Root early so broken xref offsets can trigger a scan fallback.
    if (this.findTrailerValue("Root") === undefined) {
      this.scanFallbackTrailers();
    }
  }

  private parseXrefChain(): void {
    const len = this.latin1.length;
    const tailStart = Math.max(0, len - 8192);
    const tail = this.latin1.slice(tailStart);
    const matches = [...tail.matchAll(/startxref\s+(\d+)/g)];
    let offset: number | undefined =
      matches.length > 0 ? Number(matches[matches.length - 1]![1]) : undefined;
    const visited = new Set<number>();
    let guard = 0;
    while (offset !== undefined && Number.isFinite(offset) && offset > 0 && offset < len && !visited.has(offset) && guard < 64) {
      throwIfAborted(this.signal);
      visited.add(offset);
      guard++;
      let prev: number | undefined;
      try {
        prev = this.parseXrefSection(offset, visited, 0);
      } catch (err) {
        if (err instanceof PdfStreamBudgetError) throw err;
        break;
      }
      offset = prev;
    }
  }

  private parseXrefSection(offset: number, visited: Set<number>, depth: number): number | undefined {
    throwIfAborted(this.signal);
    if (depth >= 32) return undefined;
    const p = new PdfValueParser(this.buf, offset);
    p.skipWhitespace();
    if (p.startsWithKeyword("xref")) {
      p.consumeKeyword("xref");
      let done = false;
      while (!done) {
        p.skipWhitespace();
        if (p.pos >= p.end) break;
        if (p.startsWithKeyword("trailer")) break;
        const start = p.readUnsignedInt();
        const count = p.readUnsignedInt();
        if (start === undefined || count === undefined || count > 2_000_000) break;
        for (let i = 0; i < count; i++) {
          const off = p.readUnsignedInt();
          const gen = p.readUnsignedInt();
          p.skipWhitespace();
          let kind = "";
          if (p.pos < p.end) {
            kind = String.fromCharCode(this.buf[p.pos]!);
            p.pos++;
          }
          if (off === undefined || gen === undefined) {
            done = true;
            break;
          }
          if (kind === "n") {
            const num = start + i;
            if (!this.entries.has(num)) {
              this.entries.set(num, { type: 1, offset: off, gen });
            }
          }
        }
      }
      if (p.consumeKeyword("trailer")) {
        const dictVal = p.parseValue();
        if (isPdfDict(dictVal)) {
          this.trailerDicts.push(dictVal);
          const xrefStm = dictVal.map.get("XRefStm");
          if (
            typeof xrefStm === "number" &&
            Number.isFinite(xrefStm) &&
            xrefStm > 0 &&
            xrefStm < this.buf.length &&
            !visited.has(xrefStm)
          ) {
            visited.add(xrefStm);
            try {
              this.parseXrefSection(xrefStm, visited, depth + 1);
            } catch (err) {
              if (err instanceof PdfStreamBudgetError) throw err;
              // ignore hybrid xref stream errors
            }
          }
          const prev = dictVal.map.get("Prev");
          return typeof prev === "number" ? prev : undefined;
        }
      }
      return undefined;
    }

    const parsed = this.parseIndirectObjectAt(offset);
    if (!parsed || !isPdfStream(parsed.value)) return undefined;
    const stream = parsed.value;
    const dict = stream.dict;
    this.trailerDicts.push(dict);
    this.parseXrefStreamEntries(dict, stream);
    const prev = dict.map.get("Prev");
    return typeof prev === "number" ? prev : undefined;
  }

  private parseXrefStreamEntries(dict: PdfDict, stream: PdfStream): void {
    const wVal = this.resolve(dict.map.get("W"));
    if (!isPdfArray(wVal) || wVal.items.length < 3) return;
    const widths: number[] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const item = this.resolve(wVal.items[i]);
      widths[i] = typeof item === "number" && Number.isFinite(item) ? Math.max(0, Math.min(8, Math.floor(item))) : 0;
    }
    const w1 = widths[0]!;
    const w2 = widths[1]!;
    const w3 = widths[2]!;
    const sizeVal = this.resolve(dict.map.get("Size"));
    const size = typeof sizeVal === "number" && sizeVal > 0 ? Math.floor(sizeVal) : 0;
    const indexVal = this.resolve(dict.map.get("Index"));
    const indexPairs: [number, number][] = [];
    if (isPdfArray(indexVal)) {
      for (let i = 0; i + 1 < indexVal.items.length; i += 2) {
        const s = this.resolve(indexVal.items[i]);
        const c = this.resolve(indexVal.items[i + 1]);
        if (typeof s === "number" && typeof c === "number" && s >= 0 && c >= 0) {
          indexPairs.push([Math.floor(s), Math.min(Math.floor(c), 2_000_000)]);
        }
      }
    } else if (size > 0) {
      indexPairs.push([0, Math.min(size, 2_000_000)]);
    }
    if (indexPairs.length === 0) return;

    let data: Buffer;
    try {
      data = this.decodeStream(stream);
    } catch (err) {
      if (err instanceof PdfStreamBudgetError) throw err;
      return;
    }
    // Per ISO 32000-1 §7.5.8.3, each xref stream entry contains:
    //   field 1: entry type (defaults to 1 when W[0] == 0)
    //   field 2: byte offset (type 1) or object-stream number (type 2)
    //   field 3: generation number (type 1) or index within object stream (type 2)
    const typeWidth = w1;
    const secondWidth = w2;
    const thirdWidth = w3;
    let cursor = 0;
    for (const [start, count] of indexPairs) {
      for (let i = 0; i < count; i++) {
        if (cursor + typeWidth + secondWidth + thirdWidth > data.length) return;
        const entryType = typeWidth === 0 ? 1 : readBigEndianField(data, cursor, typeWidth);
        cursor += typeWidth;
        const field2 = readBigEndianField(data, cursor, secondWidth);
        cursor += secondWidth;
        const field3 = thirdWidth === 0 ? 0 : readBigEndianField(data, cursor, thirdWidth);
        cursor += thirdWidth;
        const num = start + i;
        if (this.entries.has(num)) continue;
        if (entryType === 1) {
          this.entries.set(num, { type: 1, offset: field2, gen: field3 });
        } else if (entryType === 2) {
          this.entries.set(num, { type: 2, stm: field2, idx: field3 });
        }
      }
    }
  }

  private scanFallbackTrailers(): void {
    if (this.didTrailerFallback) return;
    this.didTrailerFallback = true;
    throwIfAborted(this.signal);

    // Classic trailer dictionaries.
    const trailerRegex = /\btrailer\b/g;
    let match: RegExpExecArray | null;
    while ((match = trailerRegex.exec(this.latin1)) !== null) {
      throwIfAborted(this.signal);
      const p = new PdfValueParser(this.buf, match.index);
      if (!p.consumeKeyword("trailer")) continue;
      const dictVal = p.parseValue();
      if (isPdfDict(dictVal)) {
        this.trailerDicts.push(dictVal);
      }
    }

    // Cross-reference streams whose startxref was damaged.
    const offsets = this.getScanOffsets();
    if (this.trailerDicts.length === 0 || this.findTrailerValue("Root") === undefined) {
      for (const offset of offsets.values()) {
        if (offset >= this.buf.length) continue;
        try {
          const parsed = this.parseIndirectObjectAt(offset);
          if (!parsed || !isPdfStream(parsed.value)) continue;
          const stream = parsed.value;
          const typeVal = stream.dict.map.get("Type");
          const typeName = isPdfName(typeVal) ? typeVal.name : undefined;
          if (typeName === "XRef") {
            this.trailerDicts.push(stream.dict);
            this.parseXrefStreamEntries(stream.dict, stream);
          }
        } catch (err) {
          if (err instanceof PdfStreamBudgetError) throw err;
          // ignore malformed objects during scan
        }
      }
    }

    if (this.trailerDicts.length === 0) {
      // Last resort: find any catalog object directly.
      for (const offset of offsets.values()) {
        try {
          const parsed = this.parseIndirectObjectAt(offset);
          if (!parsed || !isPdfDict(parsed.value)) continue;
          const typeVal = parsed.value.map.get("Type");
          if (isPdfName(typeVal) && typeVal.name === "Catalog") {
            const dict: PdfDict = {
              type: "dict",
              map: new Map<string, PdfValue>([
                ["Type", { type: "name", name: "Catalog" }],
                ["Root", { type: "ref", num: parsed.num, gen: parsed.gen }],
              ]),
            };
            this.trailerDicts.push(dict);
            break;
          }
        } catch (err) {
          if (err instanceof PdfStreamBudgetError) throw err;
          // ignore
        }
      }
    }
  }

  private getScanOffsets(): Map<number, number> {
    if (this.scanOffsets) return this.scanOffsets;
    const map = new Map<number, number>();
    const regex = /(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(this.latin1)) !== null) {
      const num = Number(match[1]);
      if (!Number.isSafeInteger(num) || num < 0) continue;
      map.set(num, match.index);
    }
    this.scanOffsets = map;
    return map;
  }

  private findTrailerValue(key: string): PdfValue | undefined {
    for (const dict of this.trailerDicts) {
      const value = dict.map.get(key);
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  }

  hasEncryptDictionary(): boolean {
    for (const dict of this.trailerDicts) {
      const enc = dict.map.get("Encrypt");
      if (enc !== undefined && enc !== null) return true;
    }
    if (this.trailerDicts.length === 0) {
      return /\/Encrypt\b/.test(this.latin1);
    }
    return false;
  }

  getRootCatalog(): PdfDict | undefined {
    let rootRaw = this.findTrailerValue("Root");
    if (rootRaw === undefined) {
      this.scanFallbackTrailers();
      rootRaw = this.findTrailerValue("Root");
    }
    const root = this.resolve(rootRaw);
    if (isPdfDict(root)) return root;
    // Fallback: scan objects for /Type /Catalog
    const offsets = this.getScanOffsets();
    for (const offset of offsets.values()) {
      try {
        const parsed = this.parseIndirectObjectAt(offset);
        if (parsed && isPdfDict(parsed.value)) {
          const typeVal = parsed.value.map.get("Type");
          if (isPdfName(typeVal) && typeVal.name === "Catalog") return parsed.value;
        }
      } catch (err) {
        if (err instanceof PdfStreamBudgetError) throw err;
        // ignore
      }
    }
    return undefined;
  }

  getInfoDict(): PdfDict | undefined {
    let infoRaw = this.findTrailerValue("Info");
    if (infoRaw === undefined) {
      this.scanFallbackTrailers();
      infoRaw = this.findTrailerValue("Info");
    }
    const info = this.resolve(infoRaw);
    return isPdfDict(info) ? info : undefined;
  }

  parseIndirectObjectAt(offset: number): ParsedIndirectObject | undefined {
    if (offset < 0 || offset >= this.buf.length) return undefined;
    const p = new PdfValueParser(this.buf, offset);
    p.skipWhitespace();
    const num = p.readUnsignedInt();
    const gen = p.readUnsignedInt();
    if (num === undefined || gen === undefined) return undefined;
    if (!p.consumeKeyword("obj")) return undefined;
    const value = p.parseValue();
    if (value === undefined) {
      return { num, gen, value: undefined };
    }
    if (isPdfDict(value)) {
      const save = p.pos;
      p.skipWhitespace();
      if (p.consumeKeyword("stream")) {
        const stream = this.extractStreamValue(p, value);
        return { num, gen, value: stream };
      }
      p.pos = save;
    }
    return { num, gen, value };
  }

  private resolveStreamLength(dict: PdfDict): number | undefined {
    const lenVal = dict.map.get("Length");
    if (typeof lenVal === "number" && Number.isFinite(lenVal) && lenVal >= 0) {
      return Math.floor(lenVal);
    }
    if (isPdfRef(lenVal)) {
      try {
        const resolved = this.resolve(lenVal);
        if (typeof resolved === "number" && Number.isFinite(resolved) && resolved >= 0) {
          return Math.floor(resolved);
        }
      } catch (err) {
        if (err instanceof PdfStreamBudgetError) throw err;
        // fall through to endstream search
      }
    }
    return undefined;
  }

  private extractStreamValue(p: PdfValueParser, dict: PdfDict): PdfStream {
    let pos = p.pos;
    if (pos < this.buf.length && this.buf[pos] === 0x0d) pos++;
    if (pos < this.buf.length && this.buf[pos] === 0x0a) pos++;
    const dataStart = pos;
    const length = this.resolveStreamLength(dict);
    if (length !== undefined && dataStart + length <= this.buf.length) {
      return { type: "stream", dict, raw: this.buf.subarray(dataStart, dataStart + length) };
    }
    const endIdx = this.buf.indexOf("endstream", dataStart, "latin1");
    let end = endIdx === -1 ? this.buf.length : endIdx;
    if (end > dataStart && this.buf[end - 1] === 0x0a) end--;
    if (end > dataStart && this.buf[end - 1] === 0x0d) end--;
    return { type: "stream", dict, raw: this.buf.subarray(dataStart, end) };
  }

  parseObject(num: number): PdfValue | undefined {
    throwIfAborted(this.signal);
    this.objectDepth += 1;
    try {
      if (this.objectDepth > MAX_PDF_OBJECT_RESOLVE_DEPTH) {
        throw new PdfStreamBudgetError(
          `PDF object resolution / object-stream nesting depth exceeds ${MAX_PDF_OBJECT_RESOLVE_DEPTH} safety limit`,
        );
      }
      if (this.cache.has(num)) return this.cache.get(num);
      if (this.parsing.has(num)) return undefined;
      this.parsing.add(num);
      try {
        const entry = this.entries.get(num);
        let value: PdfValue | undefined;
        if (entry?.type === 1) {
          const parsed = this.parseIndirectObjectAt(entry.offset);
          if (parsed) value = parsed.value;
        } else if (entry?.type === 2) {
          this.loadObjectStream(entry.stm);
          value = this.cache.get(num);
        }
        if (value === undefined) {
          const scanOffset = this.getScanOffsets().get(num);
          if (scanOffset !== undefined) {
            const parsed = this.parseIndirectObjectAt(scanOffset);
            if (parsed) value = parsed.value;
          }
        }
        if (value !== undefined) this.cache.set(num, value);
        return value;
      } catch (err) {
        if (err instanceof PdfStreamBudgetError) throw err;
        return undefined;
      } finally {
        this.parsing.delete(num);
      }
    } finally {
      this.objectDepth -= 1;
    }
  }

  private loadObjectStream(stmNum: number): void {
    throwIfAborted(this.signal);
    if (this.loadedObjectStreams.has(stmNum)) return;
    this.loadedObjectStreams.add(stmNum);
    const stmObj = this.parseObject(stmNum);
    if (!isPdfStream(stmObj)) return;
    const nVal = this.resolve(stmObj.dict.map.get("N"));
    const firstVal = this.resolve(stmObj.dict.map.get("First"));
    const n = typeof nVal === "number" ? Math.floor(nVal) : 0;
    const first = typeof firstVal === "number" ? Math.floor(firstVal) : 0;
    if (n <= 0 || n > 131_072) return;
    let data: Buffer;
    try {
      data = this.decodeStream(stmObj);
    } catch (err) {
      if (err instanceof PdfStreamBudgetError) throw err;
      return;
    }
    const headerEnd = Math.min(Math.max(0, first), data.length);
    const headerParser = new PdfValueParser(data, 0, headerEnd);
    const pairs: { num: number; off: number }[] = [];
    for (let i = 0; i < n; i++) {
      const objNum = headerParser.readUnsignedInt();
      const relOffset = headerParser.readUnsignedInt();
      if (objNum === undefined || relOffset === undefined) break;
      pairs.push({ num: objNum, off: relOffset });
    }
    for (const pair of pairs) {
      if (this.cache.has(pair.num)) continue;
      const start = first + pair.off;
      if (start < 0 || start >= data.length) continue;
      const valueParser = new PdfValueParser(data, start);
      const value = valueParser.parseValue();
      if (value !== undefined) this.cache.set(pair.num, value);
    }
  }

  resolve(value: PdfValue | undefined, depth = 0): PdfValue | undefined {
    if (depth > 32) return undefined;
    if (!isPdfRef(value)) return value;
    const target = this.parseObject(value.num);
    if (isPdfRef(target)) return this.resolve(target, depth + 1);
    return target;
  }

  resolveNumber(value: PdfValue | undefined): number | undefined {
    const resolved = this.resolve(value);
    return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : undefined;
  }

  resolveName(value: PdfValue | undefined): string | undefined {
    const resolved = this.resolve(value);
    return isPdfName(resolved) ? resolved.name : undefined;
  }

  resolveDict(value: PdfValue | undefined): PdfDict | undefined {
    const resolved = this.resolve(value);
    return isPdfDict(resolved) ? resolved : undefined;
  }

  decodeStream(stream: PdfStream): Buffer {
    let data = stream.raw;
    const filterRaw = this.resolve(stream.dict.map.get("Filter"));
    const parmsRaw = this.resolve(stream.dict.map.get("DecodeParms") ?? stream.dict.map.get("DP"));
    const filters: string[] = [];
    if (isPdfName(filterRaw)) {
      filters.push(filterRaw.name);
    } else if (isPdfArray(filterRaw)) {
      for (const item of filterRaw.items) {
        const name = this.resolveName(item);
        if (name) filters.push(name);
      }
    }
    const parmsList: (PdfDict | undefined)[] = [];
    if (isPdfArray(parmsRaw)) {
      for (const item of parmsRaw.items) {
        parmsList.push(this.resolveDict(item));
      }
    } else if (isPdfDict(parmsRaw)) {
      parmsList.push(parmsRaw);
    }

    for (let i = 0; i < filters.length; i++) {
      const filter = normalizePdfFilterName(filters[i]!);
      const parms = parmsList[i];
      if (filter === "FlateDecode") {
        const remaining = MAX_PDF_TOTAL_DECODED_STREAM_BYTES - this.totalDecodedStreamBytes;
        const maxOut = Math.min(MAX_PDF_SINGLE_STREAM_BYTES, remaining);
        if (maxOut <= 0) {
          throw new PdfStreamBudgetError(
            `PDF cumulative decoded stream size exceeds ${MAX_PDF_TOTAL_DECODED_STREAM_BYTES} bytes safety limit`,
          );
        }
        let inflated: Buffer;
        try {
          inflated = inflateSync(data, { maxOutputLength: maxOut });
        } catch (err1) {
          if (err1 && typeof err1 === "object" && (err1 as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
            throw new PdfStreamBudgetError(
              `PDF compressed stream exceeds ${maxOut} bytes decompression safety limit`,
            );
          }
          try {
            inflated = inflateRawSync(data, { maxOutputLength: maxOut });
          } catch (err2) {
            if (err2 && typeof err2 === "object" && (err2 as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
              throw new PdfStreamBudgetError(
                `PDF compressed stream exceeds ${maxOut} bytes decompression safety limit`,
              );
            }
            inflated = data;
          }
        }
        this.totalDecodedStreamBytes += inflated.length;
        if (parms) {
          const predictor = this.resolveNumber(parms.map.get("Predictor")) ?? 1;
          const colors = this.resolveNumber(parms.map.get("Colors")) ?? 1;
          const bpc = this.resolveNumber(parms.map.get("BitsPerComponent")) ?? 8;
          const columns = this.resolveNumber(parms.map.get("Columns")) ?? 1;
          data = applyPdfPredictor(inflated, Math.floor(predictor), Math.max(1, Math.floor(colors)), Math.max(1, Math.floor(bpc)), Math.max(1, Math.floor(columns)));
        } else {
          data = inflated;
        }
      } else if (filter === "ASCIIHexDecode") {
        const remaining = MAX_PDF_TOTAL_DECODED_STREAM_BYTES - this.totalDecodedStreamBytes;
        const maxOut = Math.min(MAX_PDF_SINGLE_STREAM_BYTES, remaining);
        if (maxOut <= 0 || Math.ceil(data.length / 2) > maxOut) {
          throw new PdfStreamBudgetError(`PDF ASCIIHex stream exceeds ${Math.max(0, maxOut)} bytes decompression safety limit`);
        }
        data = decodeAsciiHex(data);
        this.totalDecodedStreamBytes += data.length;
      } else if (filter === "ASCII85Decode") {
        const remaining = MAX_PDF_TOTAL_DECODED_STREAM_BYTES - this.totalDecodedStreamBytes;
        const maxOut = Math.min(MAX_PDF_SINGLE_STREAM_BYTES, remaining);
        if (maxOut <= 0) {
          throw new PdfStreamBudgetError(`PDF cumulative decoded stream size exceeds ${MAX_PDF_TOTAL_DECODED_STREAM_BYTES} bytes safety limit`);
        }
        data = decodeAscii85(data, maxOut);
        this.totalDecodedStreamBytes += data.length;
      } else if (filter === "RunLengthDecode") {
        const remaining = MAX_PDF_TOTAL_DECODED_STREAM_BYTES - this.totalDecodedStreamBytes;
        const maxOut = Math.min(MAX_PDF_SINGLE_STREAM_BYTES, remaining);
        if (maxOut <= 0) {
          throw new PdfStreamBudgetError(`PDF cumulative decoded stream size exceeds ${MAX_PDF_TOTAL_DECODED_STREAM_BYTES} bytes safety limit`);
        }
        data = decodeRunLength(data, maxOut);
        this.totalDecodedStreamBytes += data.length;
      } else {
        // Unsupported filters (e.g. LZW) are left untouched; callers degrade gracefully.
        return data;
      }
    }
    return data;
  }
}

// ---------------------------------------------------------------------------
// Text strings, CMaps, fonts
// ---------------------------------------------------------------------------

const winAnsiDecoder = new TextDecoder("windows-1252");
const utf16BeDecoder = new TextDecoder("utf-16be");
const utf16LeDecoder = new TextDecoder("utf-16le");

function decodeWithDecoder(decoder: TextDecoder, bytes: Buffer): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

function decodePdfTextBytes(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeWithDecoder(utf16BeDecoder, bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeWithDecoder(utf16LeDecoder, bytes.subarray(2));
  }
  return decodeWithDecoder(winAnsiDecoder, bytes);
}

function decodePdfTextValue(parser: PdfDocumentParser, value: PdfValue | undefined): string | undefined {
  const resolved = parser.resolve(value);
  if (isPdfString(resolved)) return decodePdfTextBytes(resolved.bytes);
  if (isPdfName(resolved)) return resolved.name;
  return undefined;
}

interface ParsedCMap {
  readonly map: Map<string, string>;
  readonly lengths: number[];
}

function cleanHexString(raw: string): string {
  return raw.replace(/\s+/g, "");
}

function decodeUtf16Hex(hex: string): string {
  if (hex.length === 0) return "";
  const evenHex = hex.length % 2 === 0 ? hex : `${hex}0`;
  const bytes = Buffer.from(evenHex, "hex");
  if (bytes.length === 0) return "";
  if (bytes.length === 1) return String.fromCharCode(bytes[0]!);
  return decodeWithDecoder(utf16BeDecoder, bytes);
}

function parseToUnicodeCMap(text: string): ParsedCMap {
  const map = new Map<string, string>();
  const lengths = new Set<number>();
  let cursor = 0;
  const maxLen = text.length;

  while (cursor < maxLen) {
    const rest = text.slice(cursor);
    const startMatch = /begin(bfchar|bfrange)/i.exec(rest);
    if (!startMatch) break;
    const start = cursor + startMatch.index;
    const kind = startMatch[1]!.toLowerCase() === "bfchar" ? "char" : "range";
    const keywordLen = startMatch[0].length;
    const endToken = kind === "char" ? "endbfchar" : "endbfrange";
    const afterStart = start + keywordLen;
    const endRel = new RegExp(endToken, "i").exec(text.slice(afterStart));
    const end = endRel ? afterStart + endRel.index : -1;
    const block = text.slice(afterStart, end === -1 ? maxLen : end);

    if (kind === "char") {
      const pairRegex = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>/g;
      let m: RegExpExecArray | null;
      while ((m = pairRegex.exec(block)) !== null) {
        const src = cleanHexString(m[1] ?? "").toUpperCase();
        const dst = cleanHexString(m[2] ?? "");
        if (src.length > 0 && src.length % 2 === 0) {
          map.set(src, decodeUtf16Hex(dst));
          lengths.add(src.length / 2);
        }
      }
    } else {
      const rangeRegex = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(?:<([0-9A-Fa-f\s]+)>|\[([^\]]*)\])/g;
      let m: RegExpExecArray | null;
      while ((m = rangeRegex.exec(block)) !== null) {
        const srcStartHex = cleanHexString(m[1] ?? "").toUpperCase();
        const srcEndHex = cleanHexString(m[2] ?? "").toUpperCase();
        if (srcStartHex.length === 0 || srcStartHex.length % 2 !== 0 || srcStartHex.length > 8) continue;
        const width = srcStartHex.length;
        const startCode = parseInt(srcStartHex, 16);
        const endCode = parseInt(srcEndHex, 16);
        if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode) continue;
        const count = Math.min(endCode - startCode + 1, 65_536);
        lengths.add(width / 2);
        const arrayGroup = m[4];
        const singleDest = m[3];
        if (arrayGroup !== undefined) {
          const dests: string[] = [];
          const destRegex = /<([0-9A-Fa-f\s]+)>/g;
          let dm: RegExpExecArray | null;
          while ((dm = destRegex.exec(arrayGroup)) !== null) {
            dests.push(cleanHexString(dm[1] ?? ""));
          }
          for (let i = 0; i < count && i < dests.length; i++) {
            const codeHex = (startCode + i).toString(16).toUpperCase().padStart(width, "0");
            map.set(codeHex, decodeUtf16Hex(dests[i]!));
          }
        } else if (singleDest !== undefined) {
          const destStartHex = cleanHexString(singleDest).toUpperCase();
          if (destStartHex.length === 0) continue;
          if (destStartHex.length > 4) {
            const prefixPart = destStartHex.slice(0, destStartHex.length - 4);
            const tailStart = parseInt(destStartHex.slice(-4), 16);
            if (!Number.isFinite(tailStart)) continue;
            for (let i = 0; i < count; i++) {
              const codeHex = (startCode + i).toString(16).toUpperCase().padStart(width, "0");
              const tailHex = (tailStart + i).toString(16).toUpperCase().padStart(4, "0");
              map.set(codeHex, decodeUtf16Hex(prefixPart + tailHex));
            }
          } else {
            const destStartCode = parseInt(destStartHex, 16);
            if (!Number.isFinite(destStartCode)) continue;
            for (let i = 0; i < count; i++) {
              const codeHex = (startCode + i).toString(16).toUpperCase().padStart(width, "0");
              const destHex = (destStartCode + i).toString(16).padStart(destStartHex.length, "0");
              map.set(codeHex, decodeUtf16Hex(destHex));
            }
          }
        }
      }
    }
    cursor = end === -1 ? maxLen : end + endToken.length;
  }

  const sortedLengths = [...lengths].filter((n) => n >= 1 && n <= 8).sort((a, b) => a - b);
  return { map, lengths: sortedLengths };
}

interface FontInfo {
  readonly isType0: boolean;
  readonly toUnicode: Map<string, string> | undefined;
  readonly codeByteLengths: number[] | undefined;
  readonly differences: Map<number, string>;
  readonly baseEncoding: string | undefined;
}

const GLYPH_NAME_TO_UNICODE: Readonly<Record<string, string>> = {
  space: " ",
  exclam: "!",
  quotedbl: '"',
  numbersign: "#",
  dollar: "$",
  percent: "%",
  ampersand: "&",
  quotesingle: "'",
  parenleft: "(",
  parenright: ")",
  asterisk: "*",
  plus: "+",
  comma: ",",
  hyphen: "-",
  period: ".",
  slash: "/",
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  colon: ":",
  semicolon: ";",
  less: "<",
  equal: "=",
  greater: ">",
  question: "?",
  at: "@",
  bracketleft: "[",
  backslash: "\\",
  bracketright: "]",
  asciicircum: "^",
  underscore: "_",
  grave: "`",
  braceleft: "{",
  bar: "|",
  braceright: "}",
  asciitilde: "~",
  quoteright: "\u2019",
  quoteleft: "\u2018",
  quotedblleft: "\u201c",
  quotedblright: "\u201d",
  endash: "\u2013",
  emdash: "\u2014",
  bullet: "\u2022",
  ellipsis: "\u2026",
  fi: "fi",
  fl: "fl",
  ffi: "ffi",
  ffl: "ffl",
  nbspace: " ",
  minus: "\u2212",
  degree: "\u00b0",
  copyright: "\u00a9",
  registered: "\u00ae",
  trademark: "\u2122",
  section: "\u00a7",
  paragraph: "\u00b6",
  periodcentered: "\u00b7",
  quotesinglbase: "\u201a",
  quotedblbase: "\u201e",
};

function glyphNameToUnicode(name: string): string | undefined {
  const mapped = GLYPH_NAME_TO_UNICODE[name];
  if (mapped !== undefined) return mapped;
  if (name.length === 1) return name;
  const uniMatch = /^uni([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uniMatch) {
    const cp = parseInt(uniMatch[1]!, 16);
    if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
  }
  const uMatch = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uMatch) {
    const cp = parseInt(uMatch[1]!, 16);
    if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
  }
  if (name.startsWith("f_") && name.length === 3) return name[2];
  return undefined;
}

function buildFontInfoMap(parser: PdfDocumentParser, resources: PdfDict | undefined): Map<string, FontInfo> {
  const out = new Map<string, FontInfo>();
  if (!resources) return out;
  const fontDict = parser.resolveDict(resources.map.get("Font"));
  if (!fontDict) return out;
  for (const [resourceName, rawFont] of fontDict.map) {
    const fontDictVal = parser.resolve(rawFont);
    if (!isPdfDict(fontDictVal)) continue;
    const subtype = parser.resolveName(fontDictVal.map.get("Subtype")) ?? "";
    const isType0 = subtype === "Type0";
    let toUnicode: Map<string, string> | undefined;
    let codeByteLengths: number[] | undefined;
    const tuVal = fontDictVal.map.get("ToUnicode");
    if (tuVal !== undefined) {
      const tuStream = parser.resolve(tuVal);
      if (isPdfStream(tuStream)) {
        try {
          const cmapText = parser.decodeStream(tuStream).toString("latin1");
          const parsed = parseToUnicodeCMap(cmapText);
          if (parsed.map.size > 0) {
            toUnicode = parsed.map;
            codeByteLengths = parsed.lengths.length > 0 ? parsed.lengths : isType0 ? [2] : [1];
          }
        } catch (err) {
          if (err instanceof PdfStreamBudgetError) throw err;
          // ignore broken CMap
        }
      }
    }
    const differences = new Map<number, string>();
    let baseEncoding: string | undefined;
    const encVal = parser.resolve(fontDictVal.map.get("Encoding"));
    if (isPdfName(encVal)) {
      baseEncoding = encVal.name;
    } else if (isPdfDict(encVal)) {
      const baseVal = parser.resolve(encVal.map.get("BaseEncoding"));
      if (isPdfName(baseVal)) baseEncoding = baseVal.name;
      const diffsVal = parser.resolve(encVal.map.get("Differences"));
      if (isPdfArray(diffsVal)) {
        let code = 0;
        for (const item of diffsVal.items) {
          const resolved = parser.resolve(item);
          if (typeof resolved === "number") {
            code = Math.floor(resolved);
          } else if (isPdfName(resolved)) {
            const ch = glyphNameToUnicode(resolved.name);
            if (ch !== undefined) differences.set(code, ch);
            code++;
          }
        }
      }
    }
    out.set(resourceName, {
      isType0,
      toUnicode,
      codeByteLengths,
      differences,
      baseEncoding,
    });
  }
  return out;
}

function decodeSingleByte(byte: number, font: FontInfo | undefined): string {
  if (font) {
    const diff = font.differences.get(byte);
    if (diff !== undefined) return diff;
  }
  const decoded = decodeWithDecoder(winAnsiDecoder, Buffer.from([byte]));
  return decoded || String.fromCharCode(byte);
}

function decodeTextBytesForFont(bytes: Buffer, font: FontInfo | undefined): string {
  if (bytes.length === 0) return "";
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeWithDecoder(utf16BeDecoder, bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return decodeWithDecoder(utf16LeDecoder, bytes.subarray(2));
  }
  const out: string[] = [];
  if (font?.toUnicode && font.toUnicode.size > 0) {
    const lengths = font.codeByteLengths ?? (font.isType0 ? [2] : [1]);
    let i = 0;
    while (i < bytes.length) {
      let matched = false;
      for (const len of lengths) {
        if (len <= 0 || i + len > bytes.length) continue;
        const key = bytes.subarray(i, i + len).toString("hex").toUpperCase();
        const mapped = font.toUnicode.get(key);
        if (mapped !== undefined) {
          out.push(mapped);
          i += len;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      if (font.isType0 && i + 1 < bytes.length) {
        out.push(decodeWithDecoder(utf16BeDecoder, bytes.subarray(i, i + 2)));
        i += 2;
      } else {
        out.push(decodeSingleByte(bytes[i]!, font));
        i++;
      }
    }
    return out.join("");
  }
  if (font?.isType0) {
    if (bytes.length >= 2) {
      return decodeWithDecoder(utf16BeDecoder, bytes.length % 2 === 0 ? bytes : bytes.subarray(0, bytes.length - 1));
    }
    return decodeWithDecoder(utf16BeDecoder, bytes);
  }
  for (let i = 0; i < bytes.length; i++) {
    out.push(decodeSingleByte(bytes[i]!, font));
  }
  return out.join("");
}

// ---------------------------------------------------------------------------
// Content stream text interpretation
// ---------------------------------------------------------------------------

type Matrix6 = [number, number, number, number, number, number];

function identityMatrix(): Matrix6 {
  return [1, 0, 0, 1, 0, 0];
}

function cloneMatrix(m: Matrix6): Matrix6 {
  return [m[0], m[1], m[2], m[3], m[4], m[5]];
}

function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function applyMatrixPoint(m: Matrix6, x: number, y: number): { readonly x: number; readonly y: number } {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

function charEmWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0.5;
  if (ch === " ") return 0.28;
  if (cp > 0x2e80) return 1.0;
  if (cp >= 0x30 && cp <= 0x39) return 0.5;
  if (cp >= 0x41 && cp <= 0x5a) return 0.65;
  if (cp >= 0x61 && cp <= 0x7a) return 0.5;
  return 0.45;
}

interface TextRun {
  readonly x: number;
  readonly y: number;
  readonly endX: number;
  readonly fontSize: number;
  readonly text: string;
}

function skipInlineImageData(p: PdfValueParser): void {
  const buf = p.buf;
  let pos = p.pos;
  let idPos = -1;
  while (pos < p.end) {
    const idx = buf.indexOf("ID", pos, "latin1");
    if (idx === -1 || idx + 2 > p.end) break;
    const prev = idx > 0 ? buf[idx - 1]! : 32;
    const next = idx + 2 < p.end ? buf[idx + 2]! : 32;
    if (isPdfWhitespace(prev) && isPdfWhitespace(next)) {
      idPos = idx;
      break;
    }
    pos = idx + 1;
  }
  if (idPos === -1) {
    p.pos = p.end;
    return;
  }
  let search = idPos + 3;
  while (search < p.end) {
    const idx = buf.indexOf("EI", search, "latin1");
    if (idx === -1) {
      p.pos = p.end;
      return;
    }
    const prev = idx > 0 ? buf[idx - 1]! : 32;
    const after = idx + 2 < p.end ? buf[idx + 2]! : 32;
    if (isPdfWhitespace(prev) && (idx + 2 >= p.end || isPdfWhitespace(after) || isPdfDelimiter(after))) {
      p.pos = idx + 2;
      return;
    }
    search = idx + 1;
  }
  p.pos = p.end;
}

function readContentOperator(p: PdfValueParser): string | undefined {
  p.skipWhitespace();
  if (p.pos >= p.end) return undefined;
  const b = p.buf[p.pos]!;
  if (b === 0x27 || b === 0x22) {
    p.pos++;
    return String.fromCharCode(b);
  }
  if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) {
    const start = p.pos;
    while (p.pos < p.end) {
      const c = p.buf[p.pos]!;
      if (
        (c >= 0x41 && c <= 0x5a) ||
        (c >= 0x61 && c <= 0x7a) ||
        (c >= 0x30 && c <= 0x39) ||
        c === 0x2a
      ) {
        p.pos++;
      } else {
        break;
      }
    }
    return p.buf.toString("latin1", start, p.pos);
  }
  return undefined;
}

function interpretContentStream(content: Buffer, fonts: Map<string, FontInfo>): string {
  const p = new PdfValueParser(content);
  const runs: TextRun[] = [];
  const operands: PdfValue[] = [];

  let ctm: Matrix6 = identityMatrix();
  interface GraphicsTextState {
    ctm: Matrix6;
    currentFont: FontInfo | undefined;
    fontSize: number;
    leading: number;
    charSpacing: number;
    wordSpacing: number;
    hScale: number;
    rise: number;
  }
  const stateStack: GraphicsTextState[] = [];
  let textMatrix: Matrix6 = identityMatrix();
  let lineMatrix: Matrix6 = identityMatrix();
  let leading = 0;
  let fontSize = 12;
  let charSpacing = 0;
  let wordSpacing = 0;
  let hScale = 1;
  let rise = 0;
  let currentFont: FontInfo | undefined;

  const numAt = (index: number): number | undefined => {
    const v = operands[index];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const stringAt = (index: number): PdfString | undefined => {
    const v = operands[index];
    return isPdfString(v) ? v : undefined;
  };

  const moveTextLine = (tx: number, ty: number): void => {
    lineMatrix = multiplyMatrix([1, 0, 0, 1, tx, ty], lineMatrix);
    textMatrix = cloneMatrix(lineMatrix);
  };

  const showString = (str: PdfString | undefined): void => {
    if (!str) return;
    const decoded = decodeTextBytesForFont(str.bytes, currentFont);
    if (!decoded) return;
    const origin = applyMatrixPoint(ctm, textMatrix[4], textMatrix[5]);
    const verticalScale = Math.hypot(textMatrix[2], textMatrix[3]) || 1;
    const horizontalScale = Math.hypot(textMatrix[0], textMatrix[1]) || 1;
    const effectiveFontSize = Math.max(1, Math.abs(fontSize) * verticalScale);

    let advance = 0;
    for (const ch of decoded) {
      advance += charEmWidth(ch) * fontSize * hScale;
      if (ch === " ") advance += wordSpacing * hScale;
      advance += charSpacing * hScale;
    }
    const widthPx = Math.abs(advance) * horizontalScale;
    runs.push({
      x: origin.x,
      y: origin.y,
      endX: origin.x + widthPx,
      fontSize: effectiveFontSize,
      text: decoded,
    });
    textMatrix[4] = textMatrix[4] + advance * textMatrix[0];
    textMatrix[5] = textMatrix[5] + advance * textMatrix[1];
  };

  while (p.pos < p.end) {
    p.skipWhitespace();
    if (p.pos >= p.end) break;
    const b = p.buf[p.pos]!;
    const isOpStart =
      (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x27 || b === 0x22;
    if (isOpStart) {
      const op = readContentOperator(p);
      if (op === undefined) {
        p.pos++;
        continue;
      }
      if (op === "true") {
        operands.push(true);
        continue;
      }
      if (op === "false") {
        operands.push(false);
        continue;
      }
      if (op === "null") {
        operands.push(null);
        continue;
      }
      if (op === "BI") {
        skipInlineImageData(p);
        operands.length = 0;
        continue;
      }

      switch (op) {
        case "q":
          if (stateStack.length >= MAX_PDF_GRAPHICS_STACK_DEPTH) {
            throw new PdfStreamBudgetError(
              `PDF graphics state stack depth exceeds ${MAX_PDF_GRAPHICS_STACK_DEPTH} safety limit`,
            );
          }
          stateStack.push({
            ctm: cloneMatrix(ctm),
            currentFont,
            fontSize,
            leading,
            charSpacing,
            wordSpacing,
            hScale,
            rise,
          });
          break;
        case "Q": {
          const previous = stateStack.pop();
          if (previous) {
            ctm = previous.ctm;
            currentFont = previous.currentFont;
            fontSize = previous.fontSize;
            leading = previous.leading;
            charSpacing = previous.charSpacing;
            wordSpacing = previous.wordSpacing;
            hScale = previous.hScale;
            rise = previous.rise;
          }
          break;
        }
        case "cm": {
          const a = numAt(0);
          const bb = numAt(1);
          const c = numAt(2);
          const d = numAt(3);
          const e = numAt(4);
          const f = numAt(5);
          if (a !== undefined && bb !== undefined && c !== undefined && d !== undefined && e !== undefined && f !== undefined) {
            ctm = multiplyMatrix([a, bb, c, d, e, f], ctm);
          }
          break;
        }
        case "BT":
          textMatrix = identityMatrix();
          lineMatrix = identityMatrix();
          break;
        case "ET":
          break;
        case "Tf": {
          const nameVal = operands[0];
          if (isPdfName(nameVal)) currentFont = fonts.get(nameVal.name);
          const size = numAt(1);
          if (size !== undefined) fontSize = size;
          break;
        }
        case "Tm": {
          const a = numAt(0);
          const bb = numAt(1);
          const c = numAt(2);
          const d = numAt(3);
          const e = numAt(4);
          const f = numAt(5);
          if (a !== undefined && bb !== undefined && c !== undefined && d !== undefined && e !== undefined && f !== undefined) {
            textMatrix = [a, bb, c, d, e, f];
            lineMatrix = cloneMatrix(textMatrix);
          }
          break;
        }
        case "Td": {
          const tx = numAt(0);
          const ty = numAt(1);
          if (tx !== undefined && ty !== undefined) moveTextLine(tx, ty);
          break;
        }
        case "TD": {
          const tx = numAt(0);
          const ty = numAt(1);
          if (tx !== undefined && ty !== undefined) {
            leading = -ty;
            moveTextLine(tx, ty);
          }
          break;
        }
        case "T*":
          moveTextLine(0, -leading);
          break;
        case "TL": {
          const value = numAt(0);
          if (value !== undefined) leading = value;
          break;
        }
        case "Tc": {
          const value = numAt(0);
          if (value !== undefined) charSpacing = value;
          break;
        }
        case "Tw": {
          const value = numAt(0);
          if (value !== undefined) wordSpacing = value;
          break;
        }
        case "Tz": {
          const value = numAt(0);
          if (value !== undefined) hScale = value / 100;
          break;
        }
        case "Ts": {
          const value = numAt(0);
          if (value !== undefined) rise = value;
          break;
        }
        case "Tj":
          showString(stringAt(0));
          break;
        case "TJ": {
          const arr = operands[0];
          if (isPdfArray(arr)) {
            for (const item of arr.items) {
              if (typeof item === "number" && Number.isFinite(item)) {
                const tx = -(item / 1000) * fontSize * hScale;
                textMatrix[4] = textMatrix[4] + tx * textMatrix[0];
                textMatrix[5] = textMatrix[5] + tx * textMatrix[1];
              } else if (isPdfString(item)) {
                showString(item);
              }
            }
          }
          break;
        }
        case "'":
          moveTextLine(0, -leading);
          showString(stringAt(0));
          break;
        case '"': {
          const aw = numAt(0);
          const ac = numAt(1);
          if (aw !== undefined) wordSpacing = aw;
          if (ac !== undefined) charSpacing = ac;
          moveTextLine(0, -leading);
          showString(stringAt(2));
          break;
        }
        default:
          break;
      }
      operands.length = 0;
    } else {
      const before = p.pos;
      const value = p.parseValue();
      if (value === undefined) {
        p.pos = before + 1;
      } else {
        operands.push(value);
      }
    }
  }

  // Silence unused-variable warning for rise (kept for text-state fidelity).
  void rise;

  return buildTextLinesFromRuns(runs);
}

function buildTextLinesFromRuns(runs: readonly TextRun[]): string {
  if (runs.length === 0) return "";
  const sorted = [...runs].sort((a, b) => b.y - a.y || a.x - b.x);
  interface Row {
    y: number;
    fontSize: number;
    runs: TextRun[];
  }
  const rows: Row[] = [];
  for (const run of sorted) {
    let target: Row | undefined;
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 4); i--) {
      const candidate = rows[i]!;
      const tol = Math.max(2, Math.max(candidate.fontSize, run.fontSize) * 0.35);
      if (Math.abs(candidate.y - run.y) <= tol) {
        target = candidate;
        break;
      }
    }
    if (target) {
      target.runs.push(run);
    } else {
      rows.push({ y: run.y, fontSize: run.fontSize, runs: [run] });
    }
  }

  const lines: string[] = [];
  for (const row of rows) {
    row.runs.sort((a, b) => a.x - b.x);
    let line = "";
    let prev: TextRun | undefined;
    for (const run of row.runs) {
      if (prev) {
        const gap = run.x - prev.endX;
        const size = Math.max(1, Math.min(prev.fontSize, run.fontSize));
        if (gap > size * 1.5) line += "\t";
        else if (gap > size * 0.2) line += " ";
      }
      line += run.text;
      prev = run;
    }
    lines.push(line.replace(/[ \t]+$/u, ""));
  }
  return lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim();
}

// ---------------------------------------------------------------------------
// Pure TS PDF document extraction
// ---------------------------------------------------------------------------

export interface PurePdfPage {
  readonly page: number;
  readonly text: string;
}

export interface PurePdfDocument {
  readonly pageCount: number;
  readonly title: string | undefined;
  readonly author: string | undefined;
  readonly subject: string | undefined;
  readonly outline: DocumentOutlineItem[];
  readonly pages: PurePdfPage[];
}

interface PurePageInfo {
  readonly pageNumber: number;
  readonly dict: PdfDict;
  readonly resources: PdfDict | undefined;
}

function collectPagesTree(
  parser: PdfDocumentParser,
  catalog: PdfDict,
  signal?: AbortSignal,
): { readonly pages: PurePageInfo[]; readonly pageByRef: Map<number, number>; readonly pageByDict: Map<PdfDict, number> } {
  const pages: PurePageInfo[] = [];
  const pageByRef = new Map<number, number>();
  const pageByDict = new Map<PdfDict, number>();
  const visited = new Set<PdfDict>();

  const walk = (nodeVal: PdfValue | undefined, inheritedResources: PdfDict | undefined, depth: number): void => {
    throwIfAborted(signal);
    if (depth > 64) return;
    const nodeResolved = parser.resolve(nodeVal);
    if (!isPdfDict(nodeResolved)) return;
    if (visited.has(nodeResolved)) return;
    visited.add(nodeResolved);

    let resources = inheritedResources;
    if (nodeResolved.map.has("Resources")) {
      const res = parser.resolveDict(nodeResolved.map.get("Resources"));
      if (res) resources = res;
    }

    const typeName = parser.resolveName(nodeResolved.map.get("Type"));
    const kidsVal = parser.resolve(nodeResolved.map.get("Kids"));
    const isPagesNode = typeName === "Pages" || (isPdfArray(kidsVal) && typeName !== "Page");
    if (isPagesNode && isPdfArray(kidsVal)) {
      for (const kid of kidsVal.items) {
        throwIfAborted(signal);
        walk(kid, resources, depth + 1);
      }
      return;
    }
    if (typeName === "Page" || nodeResolved.map.has("Contents") || !isPdfArray(kidsVal)) {
      const pageNumber = pages.length + 1;
      pages.push({ pageNumber, dict: nodeResolved, resources });
      pageByDict.set(nodeResolved, pageNumber);
      if (isPdfRef(nodeVal)) pageByRef.set(nodeVal.num, pageNumber);
    }
  };

  walk(catalog.map.get("Pages"), undefined, 0);
  return { pages, pageByRef, pageByDict };
}

function extractOutline(
  parser: PdfDocumentParser,
  catalog: PdfDict,
  pageByRef: Map<number, number>,
  pageByDict: Map<PdfDict, number>,
  totalPages: number,
): DocumentOutlineItem[] {
  const outlineRoot = parser.resolveDict(catalog.map.get("Outlines"));
  if (!outlineRoot) return [];
  const catalogDests = parser.resolveDict(catalog.map.get("Dests"));
  const items: DocumentOutlineItem[] = [];
  const visited = new Set<PdfDict>();
  const maxItems = 500;

  const resolveDestPage = (destVal: PdfValue | undefined, depth: number): number | undefined => {
    if (depth > 8) return undefined;
    const dest = parser.resolve(destVal);
    if (isPdfArray(dest)) {
      const first = dest.items[0];
      if (first === undefined) return undefined;
      if (isPdfRef(first)) {
        const mapped = pageByRef.get(first.num);
        if (mapped !== undefined) return mapped;
      }
      const resolvedFirst = parser.resolve(first);
      if (typeof resolvedFirst === "number" && Number.isFinite(resolvedFirst)) {
        const pageNum = Math.floor(resolvedFirst) + 1;
        if (pageNum >= 1 && pageNum <= totalPages) return pageNum;
      }
      if (isPdfDict(resolvedFirst)) {
        const mappedDict = pageByDict.get(resolvedFirst);
        if (mappedDict !== undefined) return mappedDict;
      }
      return undefined;
    }
    if (isPdfDict(dest)) {
      if (dest.map.has("D")) return resolveDestPage(dest.map.get("D"), depth + 1);
      return undefined;
    }
    if (isPdfName(dest) && catalogDests) {
      const entry = catalogDests.map.get(dest.name);
      if (entry !== undefined && entry !== destVal) return resolveDestPage(entry, depth + 1);
    }
    if (isPdfString(dest) && catalogDests) {
      const key = decodePdfTextBytes(dest.bytes);
      const entry = catalogDests.map.get(key);
      if (entry !== undefined && entry !== destVal) return resolveDestPage(entry, depth + 1);
    }
    return undefined;
  };

  const getItemPage = (item: PdfDict): number | undefined => {
    if (item.map.has("Dest")) {
      const page = resolveDestPage(item.map.get("Dest"), 0);
      if (page !== undefined) return page;
    }
    const actionVal = parser.resolveDict(item.map.get("A"));
    if (actionVal) {
      const actionType = parser.resolveName(actionVal.map.get("S"));
      if (actionType === "GoTo" || actionType === "GoToR") {
        return resolveDestPage(actionVal.map.get("D"), 0);
      }
    }
    return undefined;
  };

  const walkSiblings = (firstVal: PdfValue | undefined, level: number, depth: number): void => {
    if (depth > 32 || level > 32) return;
    let currentVal = firstVal;
    let guard = 0;
    while (currentVal !== undefined && guard < maxItems) {
      if (items.length >= maxItems) return;
      guard++;
      const current = parser.resolve(currentVal);
      if (!isPdfDict(current)) return;
      if (visited.has(current)) return;
      visited.add(current);

      const rawTitle = current.map.get("Title");
      const title = decodePdfTextValue(parser, rawTitle)?.trim() || "(untitled)";
      const page = getItemPage(current);
      items.push(page !== undefined ? { title, page, level } : { title, level });

      if (current.map.has("First")) {
        walkSiblings(current.map.get("First"), level + 1, depth + 1);
      }
      if (current.map.has("Next")) {
        currentVal = current.map.get("Next");
      } else {
        currentVal = undefined;
      }
    }
  };

  walkSiblings(outlineRoot.map.get("First"), 1, 0);
  return items;
}

function extractPageText(parser: PdfDocumentParser, pageInfo: PurePageInfo): string {
  const contentsVal = parser.resolve(pageInfo.dict.map.get("Contents"));
  const streams: PdfStream[] = [];
  if (isPdfStream(contentsVal)) {
    streams.push(contentsVal);
  } else if (isPdfArray(contentsVal)) {
    for (const item of contentsVal.items) {
      const resolved = parser.resolve(item);
      if (isPdfStream(resolved)) streams.push(resolved);
    }
  }
  if (streams.length === 0) return "";

  const parts: Buffer[] = [];
  for (let i = 0; i < streams.length; i++) {
    if (i > 0) parts.push(Buffer.from("\n"));
    try {
      parts.push(parser.decodeStream(streams[i]!));
    } catch (err) {
      if (err instanceof PdfStreamBudgetError) throw err;
      // ignore broken content stream
    }
  }
  if (parts.length === 0) return "";
  const content = Buffer.concat(parts);
  const fonts = buildFontInfoMap(parser, pageInfo.resources);
  return interpretContentStream(content, fonts);
}

export function parsePdfPureTs(buf: Buffer, signal?: AbortSignal): PurePdfDocument {
  throwIfAborted(signal);
  if (buf.length === 0 || buf.subarray(0, Math.min(1024, buf.length)).indexOf("%PDF-") === -1) {
    throw new Error("Invalid PDF document: missing %PDF- header");
  }
  const parser = new PdfDocumentParser(buf, signal);
  parser.initialize();
  throwIfAborted(signal);

  if (parser.hasEncryptDictionary()) {
    throw new Error(ENCRYPTED_MESSAGE);
  }

  const catalog = parser.getRootCatalog();
  if (!catalog) {
    throw new Error("Invalid PDF document: missing document catalog (/Root)");
  }

  let title: string | undefined;
  let author: string | undefined;
  let subject: string | undefined;
  const info = parser.getInfoDict();
  if (info) {
    const rawTitle = decodePdfTextValue(parser, info.map.get("Title"))?.trim();
    if (rawTitle) title = rawTitle;
    const rawAuthor = decodePdfTextValue(parser, info.map.get("Author"))?.trim();
    if (rawAuthor) author = rawAuthor;
    const rawSubject = decodePdfTextValue(parser, info.map.get("Subject"))?.trim();
    if (rawSubject) subject = rawSubject;
  }

  const { pages, pageByRef, pageByDict } = collectPagesTree(parser, catalog, signal);
  throwIfAborted(signal);
  const outline = extractOutline(parser, catalog, pageByRef, pageByDict, pages.length);
  throwIfAborted(signal);
  const extractedPages: PurePdfPage[] = [];
  for (const pageInfo of pages) {
    throwIfAborted(signal);
    let text = "";
    try {
      text = extractPageText(parser, pageInfo);
    } catch (err) {
      if (err instanceof PdfStreamBudgetError) throw err;
      text = "";
    }
    extractedPages.push({ page: pageInfo.pageNumber, text });
  }

  return {
    pageCount: pages.length,
    title,
    author,
    subject,
    outline,
    pages: extractedPages,
  };
}

