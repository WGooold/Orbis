import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { McpContentBlock, McpToolResult } from "../mcp-tools.js";
import { readLegacyOrWebDocument } from "./legacy-and-web-reader.js";
import { readOdfOrEpubDocument } from "./odf-epub-reader.js";
import { readOoxmlDocument } from "./ooxml-reader.js";
import { readPdfDocument } from "./pdf-reader.js";
import {
  DEFAULT_DOC_IMAGE_MAX_DIMENSION,
  DEFAULT_DOC_IMAGE_QUALITY,
  DEFAULT_DOC_MAX_CHARS,
  DEFAULT_MAX_VISUAL_IMAGES,
  DEFAULT_SHEET_MAX_ROWS,
  HARD_DOC_MAX_CHARS,
  HARD_MAX_VISUAL_IMAGES,
  HARD_SHEET_MAX_ROWS,
  MAX_DOC_IMAGE_MAX_DIMENSION,
  MAX_DOC_SOURCE_BYTES,
  MAX_DOC_TOTAL_IMAGE_BYTES,
  MIN_DOC_IMAGE_MAX_DIMENSION,
  detectDocumentFormatForReader,
  detectRasterImageMime,
  formatPageRangesCompact,
  getSafeTempRoot,
  parsePageSelector,
  type DocumentOcrMode,
  type DocumentReadMode,
  type ExtractedVisualImage,
  type NormalizedReadDocumentOptions,
  type ParsedDocumentOutput,
  type RichDocumentFormat,
} from "./types.js";

const execFileAsync = promisify(execFile);

const VALID_MODES: ReadonlySet<string> = new Set(["auto", "toc", "text", "visual", "hybrid"]);
const VALID_OCR_MODES: ReadonlySet<string> = new Set(["auto", "always", "off"]);
// Stay safely inside Gemini Web Custom MCP's ~25-30s HTTP RPC deadline.
const GLOBAL_READ_DOCUMENT_TIMEOUT_MS = 22_000;
const MAX_DOC_SERIALIZED_RESPONSE_BYTES = Math.floor(3.75 * 1024 * 1024);

function clampMetaText(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 1)}…`;
}

const FIXED_LIBREOFFICE_PATHS: readonly string[] =
  process.platform === "darwin"
    ? ["/Applications/LibreOffice.app/Contents/MacOS/soffice", "/opt/homebrew/bin/soffice"]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ]
      : ["/usr/bin/soffice", "/usr/bin/libreoffice"];

const OFFICE_LAYOUT_FORMATS: ReadonlySet<RichDocumentFormat> = new Set([
  "docx",
  "xlsx",
  "pptx",
  "odt",
  "ods",
  "odp",
  "doc",
  "xls",
  "ppt",
  "rtf",
]);

async function computeFilePrefixAndSha256(
  filePath: string,
  fileSize: number,
  signal?: AbortSignal,
): Promise<{ prefix: Buffer; sha256: string }> {
  const fh = await open(filePath, "r");
  try {
    const hash = createHash("sha256");
    const prefixParts: Buffer[] = [];
    let prefixCollected = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < fileSize) {
      signal?.throwIfAborted();
      const toRead = Math.min(chunk.length, fileSize - offset);
      const { bytesRead } = await fh.read(chunk, 0, toRead, offset);
      if (bytesRead === 0) break;
      const sub = chunk.subarray(0, bytesRead);
      hash.update(sub);
      if (prefixCollected < 8192) {
        const take = Math.min(8192 - prefixCollected, bytesRead);
        prefixParts.push(Buffer.from(sub.subarray(0, take)));
        prefixCollected += take;
      }
      offset += bytesRead;
    }
    const prefix = Buffer.concat(prefixParts);
    return { prefix, sha256: hash.digest("hex") };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function measureDirectoryBytesBounded(dirPath: string, cap: number, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const queue = [dirPath];
  const rootReal = await realpath(dirPath);
  const isContained = (candidateReal: string): boolean =>
    candidateReal === rootReal || candidateReal.startsWith(rootReal + sep);
  while (queue.length > 0) {
    signal?.throwIfAborted();
    const cur = queue.shift()!;
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) continue;
      const full = join(cur, entry.name);
      let linkInfo;
      try {
        linkInfo = await lstat(full);
      } catch {
        continue;
      }
      if (linkInfo.isSymbolicLink()) continue;
      let realFull: string;
      try {
        realFull = await realpath(full);
      } catch {
        continue;
      }
      if (!isContained(realFull)) continue;
      if (linkInfo.isDirectory()) {
        queue.push(full);
      } else if (linkInfo.isFile()) {
        total += linkInfo.size;
        if (total > cap) return total;
      }
    }
  }
  return total;
}

function normalizeOptions(
  targetPath: string,
  args: Record<string, unknown>,
  context: { elevated?: boolean; signal?: AbortSignal },
): NormalizedReadDocumentOptions {
  const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "auto";
  if (!VALID_MODES.has(rawMode)) {
    throw new Error(`Invalid mode '${String(args.mode)}'. Expected one of: auto, toc, text, visual, hybrid`);
  }
  const mode = rawMode as DocumentReadMode;

  const rawOcr = typeof args.ocr === "string" ? args.ocr.trim().toLowerCase() : "auto";
  if (!VALID_OCR_MODES.has(rawOcr)) {
    throw new Error(`Invalid ocr '${String(args.ocr)}'. Expected one of: auto, always, off`);
  }
  const ocr = rawOcr as DocumentOcrMode;

  const pagesRaw = typeof args.pages === "string" ? args.pages : undefined;

  let sheets: string[] | undefined;
  if (Array.isArray(args.sheets)) {
    sheets = args.sheets
      .filter((s): s is string | number => typeof s === "string" || typeof s === "number")
      .map((s) => String(s).trim())
      .filter((s) => s.length > 0);
  } else if (typeof args.sheets === "string" && args.sheets.trim()) {
    sheets = [args.sheets.trim()];
  }

  const rowOffset =
    typeof args.row_offset === "number" && Number.isFinite(args.row_offset)
      ? Math.max(1, Math.floor(args.row_offset))
      : 1;
  const maxRows =
    typeof args.max_rows === "number" && Number.isFinite(args.max_rows)
      ? Math.min(HARD_SHEET_MAX_ROWS, Math.max(1, Math.floor(args.max_rows)))
      : DEFAULT_SHEET_MAX_ROWS;

  const includeFormulas = args.include_formulas !== false;
  const includeNotesAndComments = args.include_notes_and_comments !== false;
  const includeEmbeddedImages =
    typeof args.include_embedded_images === "boolean"
      ? args.include_embedded_images
      : mode === "hybrid" || mode === "visual";

  const charOffset =
    typeof args.char_offset === "number" && Number.isFinite(args.char_offset)
      ? Math.max(0, Math.floor(args.char_offset))
      : 0;
  const maxChars =
    typeof args.max_chars === "number" && Number.isFinite(args.max_chars)
      ? Math.min(HARD_DOC_MAX_CHARS, Math.max(1_000, Math.floor(args.max_chars)))
      : DEFAULT_DOC_MAX_CHARS;

  const maxDimension =
    typeof args.max_dimension === "number" && Number.isFinite(args.max_dimension)
      ? Math.min(MAX_DOC_IMAGE_MAX_DIMENSION, Math.max(MIN_DOC_IMAGE_MAX_DIMENSION, Math.floor(args.max_dimension)))
      : DEFAULT_DOC_IMAGE_MAX_DIMENSION;
  const quality =
    typeof args.quality === "number" && Number.isFinite(args.quality)
      ? Math.min(100, Math.max(1, Math.floor(args.quality)))
      : DEFAULT_DOC_IMAGE_QUALITY;

  return {
    path: targetPath,
    mode,
    ...(pagesRaw !== undefined ? { pagesRaw } : {}),
    ...(sheets && sheets.length > 0 ? { sheets } : {}),
    rowOffset,
    maxRows,
    includeFormulas,
    includeNotesAndComments,
    includeEmbeddedImages,
    ocr,
    charOffset,
    maxChars,
    maxDimension,
    quality,
    elevated: context.elevated === true,
    ...(context.signal ? { signal: context.signal } : {}),
  };
}

async function tryRenderOfficeVisualLayout(
  opts: NormalizedReadDocumentOptions,
): Promise<{ images: ExtractedVisualImage[]; visualMode: ParsedDocumentOutput["visualMode"]; nextPages?: string; warning?: string } | undefined> {
  // DOC-MCP-07: Never probe or run third-party converters when elevated (AdminWorker).
  if (!opts.elevated) {
    const soffice = FIXED_LIBREOFFICE_PATHS.find((candidate) => existsSync(candidate));
    if (soffice) {
      const workDir = await mkdtemp(join(getSafeTempRoot(opts.elevated), "orbis-mcp-soffice-"));
      try {
        const profileDir = join(workDir, "profile");
        const outDir = join(workDir, "out");
        const profileUrl = pathToFileURL(profileDir).href;
        await execFileAsync(
          soffice,
          [`-env:UserInstallation=${profileUrl}`, "--headless", "--convert-to", "pdf", "--outdir", outDir, opts.path],
          {
            timeout: 18_000,
            windowsHide: true,
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
        );
        const generated = (await readdir(outDir)).find((f) => f.toLowerCase().endsWith(".pdf"));
        if (generated) {
          const pdfOut = await readPdfDocument({
            ...opts,
            path: join(outDir, generated),
            mode: "visual",
          });
          if (pdfOut.visualImages && pdfOut.visualImages.length > 0) {
            return {
              images: [...pdfOut.visualImages],
              visualMode: "libreoffice_pdf_raster",
              ...(pdfOut.nextPages ? { nextPages: pdfOut.nextPages } : {}),
            };
          }
        }
      } catch {
        opts.signal?.throwIfAborted();
        // Fall through to OS QuickLook or embedded media fallback.
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  // macOS zero-install QuickLook thumbnail fallback (fixed system binary /usr/bin/qlmanage, page 1 only)
  const wantsPageOne =
    opts.pagesRaw === undefined || (parsePageSelector(opts.pagesRaw) ?? []).includes(1);
  if (process.platform === "darwin" && !opts.elevated && wantsPageOne && existsSync("/usr/bin/qlmanage")) {
    const workDir = await mkdtemp(join(getSafeTempRoot(opts.elevated), "orbis-mcp-ql-"));
    try {
      await execFileAsync(
        "/usr/bin/qlmanage",
        ["-t", "-s", String(opts.maxDimension), "-o", workDir, opts.path],
        {
          timeout: 12_000,
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );
      const files = await readdir(workDir);
      const thumbName = files.find((f) => /\.(?:png|jpe?g)$/i.test(f));
      if (thumbName) {
        const buf = await readFile(join(workDir, thumbName));
        const mime = detectRasterImageMime(thumbName, buf) ?? "image/png";
        return {
          images: [{ label: "QuickLook Page 1 Preview", page: 1, mimeType: mime, data: buf }],
          visualMode: "quicklook_thumbnail",
          warning:
            "Full multi-page Office layout rasterizer (LibreOffice) is not installed; returned macOS QuickLook preview alongside structured document content.",
        };
      }
    } catch {
      opts.signal?.throwIfAborted();
      // Fall through cleanly.
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return undefined;
}

async function compressSingleImageBuffer(
  img: ExtractedVisualImage,
  targetDim: number,
  quality: number,
  elevated: boolean,
  signal?: AbortSignal,
): Promise<ExtractedVisualImage> {
  if (process.platform !== "darwin" && process.platform !== "win32") return img;
  let workDir: string | undefined;
  try {
    workDir = await mkdtemp(join(getSafeTempRoot(elevated), "orbis-mcp-docimg-"));
    const ext = img.mimeType === "image/png" ? ".png" : img.mimeType === "image/gif" ? ".gif" : ".jpg";
    const inPath = join(workDir, `in${ext}`);
    const outPath = join(workDir, "out.jpg");
    await import("node:fs/promises").then((fs) => fs.writeFile(inPath, img.data));

    if (process.platform === "darwin") {
      await execFileAsync(
        "/usr/bin/sips",
        ["-Z", String(targetDim), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), inPath, "--out", outPath],
        {
          timeout: 12_000,
          ...(elevated ? { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: workDir, TMPDIR: workDir } } : {}),
          ...(signal ? { signal } : {}),
        },
      );
    } else {
      const pwsh = elevated
        ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
        : join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -AssemblyName System.Drawing",
        "$img = [System.Drawing.Image]::FromFile($env:ORBIS_IMG_IN)",
        "try {",
        "  $maxDim = [int]$env:ORBIS_IMG_MAX; $w = $img.Width; $h = $img.Height",
        "  if ($maxDim -gt 0 -and ($w -gt $maxDim -or $h -gt $maxDim)) { $s = [Math]::Min($maxDim / $w, $maxDim / $h); $nw = [Math]::Max(1, [int][Math]::Round($w * $s)); $nh = [Math]::Max(1, [int][Math]::Round($h * $s)) } else { $nw = $w; $nh = $h }",
        "  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)",
        "  try {",
        "    $g = [System.Drawing.Graphics]::FromImage($bmp); try { $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic; $g.DrawImage($img, 0, 0, $nw, $nh) } finally { $g.Dispose() }",
        "    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1",
        "    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1); try { $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long][int]$env:ORBIS_IMG_Q); $bmp.Save($env:ORBIS_IMG_OUT, $codec, $ep) } finally { if ($ep.Param[0]) { $ep.Param[0].Dispose() }; $ep.Dispose() }",
        "  } finally { $bmp.Dispose() }",
        "} finally { $img.Dispose() }",
      ].join("; ");
      const baseEnv: NodeJS.ProcessEnv = elevated
        ? {
            SystemDrive: process.env.SystemDrive || "C:",
            SystemRoot: "C:\\Windows",
            WINDIR: "C:\\Windows",
            ComSpec: "C:\\Windows\\System32\\cmd.exe",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
            ProgramData: process.env.ProgramData || "C:\\ProgramData",
            PATH: "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
            TEMP: workDir,
            TMP: workDir,
          }
        : { ...process.env };
      await execFileAsync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        timeout: 12_000,
        env: {
          ...baseEnv,
          ORBIS_IMG_IN: inPath,
          ORBIS_IMG_OUT: outPath,
          ORBIS_IMG_MAX: String(targetDim),
          ORBIS_IMG_Q: String(quality),
        },
        ...(signal ? { signal } : {}),
      });
    }

    const compressed = await readFile(outPath);
    if (compressed.length < img.data.length) {
      return {
        ...img,
        mimeType: "image/jpeg",
        data: compressed,
      };
    }
    return img;
  } catch {
    signal?.throwIfAborted();
    return img;
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function enforceTotalImagePayloadBudget(
  rawImages: readonly ExtractedVisualImage[],
  opts: NormalizedReadDocumentOptions,
): Promise<{
  kept: ExtractedVisualImage[];
  droppedPages: number[];
  droppedCount: number;
  totalBytes: number;
}> {
  if (rawImages.length === 0) return { kept: [], droppedPages: [], droppedCount: 0, totalBytes: 0 };
  const maxImages = opts.pagesRaw === undefined ? DEFAULT_MAX_VISUAL_IMAGES : HARD_MAX_VISUAL_IMAGES;
  let working = rawImages.slice(0, maxImages);
  const overflowFromCap = rawImages
    .slice(maxImages)
    .map((i) => i.page)
    .filter((p): p is number => typeof p === "number");

  const sumBytes = (items: readonly ExtractedVisualImage[]) => items.reduce((acc, it) => acc + it.data.length, 0);

  const tiers: ReadonlyArray<{ dim: number; quality: number }> = [
    { dim: Math.min(opts.maxDimension, 1280), quality: Math.min(opts.quality, 72) },
    { dim: Math.min(opts.maxDimension, 1024), quality: 62 },
    { dim: Math.min(opts.maxDimension, 768), quality: 52 },
  ];

  // Track corrupt/uncompressible images so we do not re-spawn PowerShell across all 3 tiers on Windows.
  const uncompressible = new WeakSet<ExtractedVisualImage>();
  for (const tier of tiers) {
    if (sumBytes(working) <= MAX_DOC_TOTAL_IMAGE_BYTES) break;
    opts.signal?.throwIfAborted();
    const nextBatch: ExtractedVisualImage[] = [];
    for (const item of working) {
      if (
        !uncompressible.has(item) &&
        item.data.length > Math.floor(MAX_DOC_TOTAL_IMAGE_BYTES / Math.max(1, working.length))
      ) {
        const compressed = await compressSingleImageBuffer(item, tier.dim, tier.quality, opts.elevated, opts.signal);
        if (compressed === item) uncompressible.add(item);
        nextBatch.push(compressed);
      } else {
        nextBatch.push(item);
      }
    }
    working = nextBatch;
  }

  // If still above budget (e.g., 10 dense high-frequency scans), trim trailing images and return continuation pages
  const droppedForBudget: number[] = [];
  while (working.length > 1 && sumBytes(working) > MAX_DOC_TOTAL_IMAGE_BYTES) {
    const popped = working.pop()!;
    if (typeof popped.page === "number") droppedForBudget.unshift(popped.page);
  }

  // Single image still over 2.4 MiB on Linux without resizer: drop image block with warning handled by caller
  if (working.length === 1 && working[0]!.data.length > MAX_DOC_TOTAL_IMAGE_BYTES) {
    const single = working.pop()!;
    if (typeof single.page === "number") droppedForBudget.unshift(single.page);
  }

  return {
    kept: working,
    droppedPages: [...droppedForBudget, ...overflowFromCap],
    droppedCount: Math.max(0, rawImages.length - working.length),
    totalBytes: sumBytes(working),
  };
}

export async function readDocumentForMcp(
  targetPath: string,
  args: Record<string, unknown>,
  context: { elevated?: boolean; signal?: AbortSignal } = {},
): Promise<McpToolResult> {
  const timeoutSignal = AbortSignal.timeout(GLOBAL_READ_DOCUMENT_TIMEOUT_MS);
  const effectiveSignal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;
  effectiveSignal.throwIfAborted();
  const scopedContext = { ...context, signal: effectiveSignal };

  const info = await stat(targetPath);
  const isDir = info.isDirectory();
  if (!info.isFile() && !isDir) {
    throw new Error(`Path is neither a regular file nor an iWork package bundle: ${targetPath}`);
  }

  let prefix: Buffer = Buffer.alloc(0);
  let sha256 = "";
  let sourceBytes = 0;

  if (isDir) {
    sourceBytes = await measureDirectoryBytesBounded(targetPath, MAX_DOC_SOURCE_BYTES + 1, effectiveSignal);
    if (sourceBytes > MAX_DOC_SOURCE_BYTES) {
      throw new Error(`Package bundle size exceeds 64 MiB safety cap: ${targetPath}`);
    }
    sha256 = createHash("sha256").update(`bundle:${targetPath}:${info.mtimeMs}:${sourceBytes}`).digest("hex");
  } else {
    if (info.size === 0) {
      throw new Error(`Document file is empty: ${targetPath}`);
    }
    if (info.size > MAX_DOC_SOURCE_BYTES) {
      throw new Error(`Document size (${info.size} bytes) exceeds 64 MiB safety cap: ${targetPath}`);
    }
    sourceBytes = info.size;
    const probed = await computeFilePrefixAndSha256(targetPath, info.size, scopedContext.signal);
    prefix = probed.prefix;
    sha256 = probed.sha256;
  }

  const format = detectDocumentFormatForReader(targetPath, prefix, isDir);
  if (!format) {
    const imgMime = detectRasterImageMime(targetPath, prefix);
    if (imgMime) {
      throw new Error(
        `${targetPath} is a raster image (${imgMime}). Call read_image({ path: '${targetPath}' }) instead of read_document.`,
      );
    }
    throw new Error(
      `Unsupported document format for ${basename(targetPath)}. Supported formats: PDF, DOCX/DOC/RTF/ODT, XLSX/XLS/ODS/CSV/TSV, PPTX/PPT/ODP, Apple iWork (Pages/Numbers/Keynote), EPUB, IPYNB, HTML/MHTML/EML. For plain source/text files, call read_file.`,
    );
  }

  // Encrypted OOXML files are stored in an OLE2 Compound File container with
  // `EncryptedPackage` + `EncryptionInfo` streams; surface a clear password error
  // instead of failing later with an opaque ZIP signature error.
  if (
    !isDir &&
    (format === "docx" || format === "xlsx" || format === "pptx") &&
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
    throw new Error(
      `Document is password-protected / encrypted (${format}); please provide an unprotected copy.`,
    );
  }

  const opts = normalizeOptions(targetPath, args, scopedContext);
  effectiveSignal.throwIfAborted();

  let parsed: ParsedDocumentOutput;
  switch (format) {
    case "pdf":
      parsed = await readPdfDocument(opts);
      break;
    case "docx":
    case "xlsx":
    case "pptx":
      parsed = await readOoxmlDocument(format, opts);
      break;
    case "odt":
    case "ods":
    case "odp":
    case "epub":
      parsed = await readOdfOrEpubDocument(format, opts);
      break;
    default:
      parsed = await readLegacyOrWebDocument(format, opts, readPdfDocument);
      break;
  }
  effectiveSignal.throwIfAborted();

  const warnings: string[] = [...(parsed.warnings ?? [])];
  let candidateImages: ExtractedVisualImage[] =
    opts.mode === "toc" || opts.mode === "text" ? [] : [...(parsed.visualImages ?? [])];
  let visualMode = opts.mode === "toc" || opts.mode === "text" ? "none" : (parsed.visualMode ?? "none");
  let nextPages = parsed.nextPages;

  if (opts.mode === "visual" && OFFICE_LAYOUT_FORMATS.has(format)) {
    const renderedLayout = await tryRenderOfficeVisualLayout(opts);
    if (renderedLayout) {
      candidateImages = renderedLayout.images;
      visualMode = renderedLayout.visualMode ?? visualMode;
      if (renderedLayout.nextPages) nextPages = renderedLayout.nextPages;
      if (renderedLayout.warning) warnings.push(renderedLayout.warning);
    } else if (candidateImages.length > 0) {
      visualMode = "embedded_media";
      warnings.push(
        "Headless LibreOffice is not installed on this machine; returned embedded media images and structured Markdown instead of full-page Office rasterization.",
      );
    } else {
      visualMode = "unavailable";
      warnings.push(
        "No full-page Office rasterizer (LibreOffice) or embedded media images found; returned structured document Markdown.",
      );
    }
  }

  const priorityWarnings: string[] = [];
  const budgeted = await enforceTotalImagePayloadBudget(candidateImages, opts);
  if (budgeted.droppedPages.length > 0) {
    const mergedRemaining = [
      ...budgeted.droppedPages,
    ];
    const compactDropped = formatPageRangesCompact(mergedRemaining);
    if (compactDropped) {
      nextPages = nextPages ? `${compactDropped},${nextPages}` : compactDropped;
    }
    priorityWarnings.push(
      `Capped visual images in this response to stay within Relay 2.4 MiB transport budget; pass pages='${nextPages ?? compactDropped}' to inspect remaining pages.`,
    );
  } else if (budgeted.droppedCount > 0) {
    priorityWarnings.push(
      `Capped embedded media images to ${budgeted.kept.length} of ${candidateImages.length} in this response to stay within the visual image budget.`,
    );
  }

  // Sanitize & bound metadata fields so pathological documents cannot exceed Relay's 4 MiB frame limit
  const safeTitle = clampMetaText(parsed.title, 512);
  const safeAuthor = clampMetaText(parsed.author, 256);
  const safeOutline = parsed.outline
    ?.slice(0, 500)
    .map((item) => ({
      ...item,
      title: clampMetaText(item.title, 256) ?? "(untitled)",
    }));
  const safeSheets = parsed.sheets
    ?.slice(0, 256)
    .map((s) => ({
      ...s,
      name: clampMetaText(s.name, 256) ?? `Sheet${s.index}`,
    }));

  // Apply character pagination (char_offset / max_chars) + final 3.75 MiB serialized JSON frame guard
  const fullText = parsed.markdown;
  const totalChars = fullText.length;
  const startChar = Math.min(opts.charOffset, totalChars);
  let endChar = Math.min(startChar + opts.maxChars, totalChars);
  const keptImages = budgeted.kept.map((img) => ({
    ...img,
    label: clampMetaText(img.label, 256) ?? "Image",
  }));
  let keptTotalBytes = keptImages.reduce((acc, it) => acc + it.data.length, 0);

  const buildPayload = (): McpToolResult => {
    const slicedMarkdown = fullText.slice(startChar, endChar);
    const charTruncated = endChar < totalChars;
    const nextCharOffset = charTruncated ? endChar : undefined;
    const mergedWarnings = [...priorityWarnings, ...warnings];
    const safeWarnings = mergedWarnings.slice(0, 32).map((w) => clampMetaText(w, 512) ?? w.slice(0, 512));

    const truncated =
      charTruncated ||
      nextPages !== undefined ||
      parsed.nextRowOffset !== undefined ||
      budgeted.droppedPages.length > 0 ||
      budgeted.droppedCount > 0 ||
      keptImages.length < budgeted.kept.length;

    const headerLines: string[] = [
      `[Document Summary] file="${basename(targetPath)}" | format=${parsed.format} | bytes=${sourceBytes} | mode=${opts.mode}`,
    ];
    if (safeTitle) headerLines.push(`title: ${safeTitle}${safeAuthor ? ` | author: ${safeAuthor}` : ""}`);
    if (parsed.totalPages !== undefined) {
      const retText =
        parsed.returnedPages && parsed.returnedPages.length > 0
          ? ` | returned_pages=${formatPageRangesCompact(parsed.returnedPages)}`
          : "";
      const nextText = nextPages ? ` | next_pages=${nextPages}` : "";
      headerLines.push(`total_pages: ${parsed.totalPages}${retText}${nextText}`);
    }
    if (safeSheets && safeSheets.length > 0) {
      const sheetSummary = safeSheets
        .slice(0, 32)
        .map(
          (s) =>
            `${s.index}:${s.name}${s.hidden ? "(hidden)" : ""}${s.totalRows !== undefined ? `[${s.totalRows}x${s.totalCols ?? 0}]` : ""}`,
        )
        .join(", ");
      headerLines.push(
        `sheets (${safeSheets.length}): ${sheetSummary}${parsed.nextRowOffset ? ` | next_row_offset=${parsed.nextRowOffset}` : ""}`,
      );
    }
    if (charTruncated || startChar > 0) {
      headerLines.push(
        `chars: ${startChar}..${endChar} of ${totalChars}${nextCharOffset !== undefined ? ` | next_char_offset=${nextCharOffset}` : ""}`,
      );
    }
    if (keptImages.length > 0) {
      const labels = keptImages.map((img, idx) => `#${idx + 1} ${img.label}`).join(", ");
      headerLines.push(`attached_images (${keptImages.length}, ${keptTotalBytes} bytes): ${labels}`);
    }
    if (safeWarnings.length > 0) {
      headerLines.push(`notes: ${safeWarnings.join(" | ")}`);
    }

    const combinedText = `${headerLines.join("\n")}\n\n${slicedMarkdown}`.trim();

    const content: McpContentBlock[] = [{ type: "text", text: combinedText }];
    for (const img of keptImages) {
      content.push({
        type: "image",
        data: img.data.toString("base64"),
        mimeType: img.mimeType,
      });
    }

    const meta: Record<string, unknown> = {
      path: targetPath,
      sha256,
      bytes: sourceBytes,
      format: parsed.format,
      mime_type: parsed.mimeType,
      mode: opts.mode,
      ...(safeTitle ? { title: safeTitle } : {}),
      ...(safeAuthor ? { author: safeAuthor } : {}),
      ...(parsed.totalPages !== undefined ? { total_pages: parsed.totalPages } : {}),
      ...(parsed.returnedPages ? { returned_pages: parsed.returnedPages } : {}),
      ...(nextPages ? { next_pages: nextPages } : {}),
      ...(safeOutline && safeOutline.length > 0 ? { outline: safeOutline } : {}),
      ...(safeSheets && safeSheets.length > 0 ? { sheets: safeSheets } : {}),
      ...(parsed.nextRowOffset !== undefined ? { next_row_offset: parsed.nextRowOffset } : {}),
      total_chars: totalChars,
      char_offset: startChar,
      ...(nextCharOffset !== undefined ? { next_char_offset: nextCharOffset } : {}),
      truncated,
      visual_mode: keptImages.length > 0 && visualMode === "none" ? "embedded_media" : visualMode,
      image_count: keptImages.length,
      total_image_bytes: keptTotalBytes,
      ...(safeWarnings.length > 0 ? { warnings: safeWarnings } : {}),
    };

    return { content, _meta: meta };
  };

  let payload = buildPayload();
  while (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_DOC_SERIALIZED_RESPONSE_BYTES) {
    if (keptImages.length > 1) {
      const dropped = keptImages.pop()!;
      keptTotalBytes = keptImages.reduce((acc, it) => acc + it.data.length, 0);
      if (typeof dropped.page === "number") {
        const range = String(dropped.page);
        nextPages = nextPages ? `${range},${nextPages}` : range;
      }
      if (!priorityWarnings.some((w) => w.includes("serialized frame budget"))) {
        priorityWarnings.push("Trimmed trailing response payload to fit within Relay 4 MiB serialized frame budget.");
      }
      payload = buildPayload();
      continue;
    }
    const span = endChar - startChar;
    if (span > 4_000) {
      endChar = startChar + Math.max(4_000, Math.floor(span * 0.6));
      if (!priorityWarnings.some((w) => w.includes("serialized frame budget"))) {
        priorityWarnings.push("Trimmed text slice to fit within Relay 4 MiB serialized frame budget; use next_char_offset to continue.");
      }
      payload = buildPayload();
      continue;
    }
    if (keptImages.length === 1) {
      const dropped = keptImages.pop()!;
      keptTotalBytes = 0;
      if (typeof dropped.page === "number") {
        const range = String(dropped.page);
        nextPages = nextPages ? `${range},${nextPages}` : range;
      }
      payload = buildPayload();
      continue;
    }
    break;
  }

  return payload;
}
