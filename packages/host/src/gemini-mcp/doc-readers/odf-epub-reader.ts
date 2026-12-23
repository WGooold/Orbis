import { posix } from "node:path";
import {
  DEFAULT_SHEET_MAX_ROWS,
  HARD_MAX_VISUAL_IMAGES,
  HARD_SHEET_MAX_ROWS,
  detectRasterImageMime,
  formatToMimeType,
  parsePageSelector,
  type DocumentOutlineItem,
  type DocumentSheetSummary,
  type ExtractedVisualImage,
  type NormalizedReadDocumentOptions,
  type ParsedDocumentOutput,
} from "./types.js";
import { ZipArchiveReader } from "./zip-reader.js";
import {
  collectText,
  findFirstDescendant,
  findAllDescendants,
  formatMarkdownTable,
  getAttr,
  htmlToMarkdown,
  parseXmlDocument,
  type XmlNode,
} from "./xml-utils.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function dirOf(zipPath: string): string {
  const slash = zipPath.lastIndexOf("/");
  return slash === -1 ? "" : zipPath.slice(0, slash);
}

function resolveRelativeZipPath(baseDir: string, hrefRaw: string): string | undefined {
  let href = hrefRaw.trim();
  if (!href) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) return undefined;
  const hashIdx = href.indexOf("#");
  if (hashIdx !== -1) href = href.slice(0, hashIdx);
  const queryIdx = href.indexOf("?");
  if (queryIdx !== -1) href = href.slice(0, queryIdx);
  if (!href) return undefined;
  try {
    href = decodeURIComponent(href);
  } catch {
    // keep raw path if percent-decoding fails
  }
  href = href.replace(/\\/g, "/");
  const combined = href.startsWith("/") ? href.slice(1) : baseDir ? posix.join(baseDir, href) : href;
  const normalized = posix.normalize(combined);
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return undefined;
  }
  return normalized;
}

function actualEntry(zip: ZipArchiveReader, entry: string): string | undefined {
  if (zip.has(entry)) return entry;
  try {
    const decoded = decodeURIComponent(entry);
    if (decoded !== entry && zip.has(decoded)) return decoded;
  } catch {
    // ignore malformed URI escapes
  }
  return undefined;
}

async function readOptionalEntryText(zip: ZipArchiveReader, entry: string): Promise<string | undefined> {
  const actual = actualEntry(zip, entry);
  if (!actual) return undefined;
  try {
    return await zip.readEntryText(actual);
  } catch {
    zip.throwIfAborted();
    return undefined;
  }
}

function findChildrenByLower(node: XmlNode, lowerName: string): XmlNode[] {
  const target = lowerName.toLowerCase();
  return node.children.filter(
    (c): c is XmlNode => c.kind === "element" && c.localName.toLowerCase() === target,
  );
}

function findFirstDescendantByLower(node: XmlNode, lowerName: string): XmlNode | undefined {
  const target = lowerName.toLowerCase();
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== "element") continue;
    if (cur.localName.toLowerCase() === target) return cur;
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]!);
  }
  return undefined;
}

function findAllDescendantsByLower(node: XmlNode, lowerName: string): XmlNode[] {
  const target = lowerName.toLowerCase();
  const out: XmlNode[] = [];
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== "element") continue;
    if (cur.localName.toLowerCase() === target) out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]!);
  }
  return out;
}

interface ImageAnchorRecord {
  readonly entry: string;
  readonly index: number;
  readonly page: number | undefined;
}

class MediaCollector {
  readonly #zip: ZipArchiveReader;
  readonly #enabled: boolean;
  readonly #anchorIndex = new Map<string, number>();
  readonly #anchorOrder: ImageAnchorRecord[] = [];
  readonly #loadedEntries = new Set<string>();
  readonly images: ExtractedVisualImage[] = [];

  constructor(zip: ZipArchiveReader, enabled: boolean) {
    this.#zip = zip;
    this.#enabled = enabled;
  }

  get anchorCount(): number {
    return this.#anchorOrder.length;
  }

  describeAnchors(): string[] {
    return this.#anchorOrder.map((a) => `#${a.index}: ${a.entry}`);
  }

  assign(entry: string, page?: number): number {
    const existing = this.#anchorIndex.get(entry);
    if (existing !== undefined) return existing;
    const index = this.#anchorOrder.length + 1;
    this.#anchorIndex.set(entry, index);
    this.#anchorOrder.push({ entry, index, page });
    return index;
  }

  async extractAll(): Promise<void> {
    if (!this.#enabled) return;
    for (const record of this.#anchorOrder) {
      if (this.images.length >= HARD_MAX_VISUAL_IMAGES) break;
      await this.#loadEntry(record);
    }
  }

  async #loadEntry(record: ImageAnchorRecord): Promise<void> {
    if (this.images.length >= HARD_MAX_VISUAL_IMAGES) return;
    if (this.#loadedEntries.has(record.entry)) return;
    this.#loadedEntries.add(record.entry);
    const actual = actualEntry(this.#zip, record.entry);
    if (!actual) return;
    try {
      const buf = await this.#zip.readEntryBuffer(actual);
      const mimeType = detectRasterImageMime(actual, buf);
      if (!mimeType) return;
      this.images.push({
        label: `Embedded Image #${record.index} (${actual})`,
        ...(record.page !== undefined ? { page: record.page } : {}),
        sourceEntry: actual,
        mimeType,
        data: buf,
      });
    } catch {
      this.#zip.throwIfAborted();
      // Unreadable media entries are skipped without failing the document read.
    }
  }
}

function buildEmbeddedMediaOutput(
  collector: MediaCollector,
): Pick<ParsedDocumentOutput, "visualImages" | "visualMode"> {
  if (collector.images.length === 0) return {};
  return { visualImages: collector.images, visualMode: "embedded_media" };
}

// ---------------------------------------------------------------------------
// ODF shared parsing
// ---------------------------------------------------------------------------

interface OdfMeta {
  readonly title?: string;
  readonly author?: string;
}

async function readOdfMeta(zip: ZipArchiveReader): Promise<OdfMeta> {
  const xml = await readOptionalEntryText(zip, "meta.xml");
  if (!xml) return {};
  try {
    const doc = parseXmlDocument(xml);
    const titleNode = findFirstDescendantByLower(doc, "title");
    const creatorNode =
      findFirstDescendantByLower(doc, "creator") ?? findFirstDescendantByLower(doc, "initial-creator");
    const title = titleNode ? collectText(titleNode).replace(/\s+/g, " ").trim() : "";
    const author = creatorNode ? collectText(creatorNode).replace(/\s+/g, " ").trim() : "";
    return {
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
    };
  } catch {
    return {};
  }
}

interface OdfPlainTextOptions {
  readonly skipAnnotations?: boolean;
  readonly skipPlaceholders?: boolean;
}

function odfPlainText(node: XmlNode, options: OdfPlainTextOptions = {}): string {
  const skipAnnotations = options.skipAnnotations !== false;
  const skipPlaceholders = options.skipPlaceholders === true;
  let out = "";
  const visit = (cur: XmlNode): void => {
    if (cur.kind === "text") {
      out += cur.text;
      return;
    }
    const ln = cur.localName;
    if (skipAnnotations && ln === "annotation") return;
    if (
      skipPlaceholders &&
      (ln === "page-number" || ln === "date" || ln === "footer" || ln === "header")
    ) {
      return;
    }
    if (ln === "s") {
      const cRaw = getAttr(cur, "text:c", "c");
      const c = cRaw ? Number.parseInt(cRaw, 10) : 1;
      out += " ".repeat(Number.isFinite(c) && c > 0 ? Math.min(c, 80) : 1);
      return;
    }
    if (ln === "tab") {
      out += "\t";
      return;
    }
    if (ln === "line-break") {
      out += "\n";
      return;
    }
    for (const child of cur.children) visit(child);
  };
  visit(node);
  return out;
}

interface OdfRenderContext {
  readonly zip: ZipArchiveReader;
  readonly collector: MediaCollector;
  readonly includeNotes: boolean;
  readonly page: number | undefined;
  commentCount: number;
}

function resolveOdfImageAnchor(
  zip: ZipArchiveReader,
  collector: MediaCollector,
  hrefRaw: string | undefined,
  page: number | undefined,
): string | undefined {
  if (!hrefRaw) return undefined;
  const entry = resolveRelativeZipPath("", hrefRaw);
  if (!entry) return undefined;
  const actual = actualEntry(zip, entry);
  if (!actual) return undefined;
  const index = collector.assign(actual, page);
  return `[Embedded Image #${index}: ${actual}]`;
}

function createOdfInlineRenderer(ctx: OdfRenderContext): (node: XmlNode) => string {
  function renderInline(node: XmlNode): string {
    if (node.kind === "text") return node.text;
    const ln = node.localName;
    if (ln === "s") {
      const cRaw = getAttr(node, "text:c", "c");
      const c = cRaw ? Number.parseInt(cRaw, 10) : 1;
      return " ".repeat(Number.isFinite(c) && c > 0 ? Math.min(c, 80) : 1);
    }
    if (ln === "tab") return "\t";
    if (ln === "line-break") return "\n";
    if (ln === "a") {
      const href = getAttr(node, "xlink:href", "href") ?? "";
      const inner = node.children.map(renderInline).join("");
      if (!href) return inner;
      const label = inner.trim() || href;
      return `[${label}](${href})`;
    }
    if (ln === "annotation") {
      if (!ctx.includeNotes) return "";
      ctx.commentCount += 1;
      const creatorNode = findFirstDescendantByLower(node, "creator");
      const creator = creatorNode ? collectText(creatorNode).trim() : "";
      const paragraphs = findAllDescendantsByLower(node, "p");
      const text = paragraphs
        .map((p) => p.children.map(renderInline).join("").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" ");
      const authorPart = creator ? ` (${creator})` : "";
      const textPart = text ? `: ${text}` : "";
      return `[Comment${authorPart}${textPart}]`;
    }
    if (ln === "image") {
      const href = getAttr(node, "xlink:href", "href");
      return resolveOdfImageAnchor(ctx.zip, ctx.collector, href, ctx.page) ?? "";
    }
    if (ln === "note") {
      if (!ctx.includeNotes) return "";
      const body = findFirstDescendantByLower(node, "note-body") ?? node;
      const text = odfPlainText(body, { skipAnnotations: true, skipPlaceholders: true })
        .replace(/\s+/g, " ")
        .trim();
      return text ? `[Note: ${text}]` : "";
    }
    if (ln === "page-number" || ln === "note-citation") return "";
    if (ln === "text-box") {
      const parts: string[] = [];
      for (const child of node.children) {
        if (child.kind !== "element") continue;
        const cln = child.localName;
        if (cln === "p" || cln === "h") {
          const t = child.children.map(renderInline).join("").trim();
          if (t) parts.push(t);
        } else if (cln === "list") {
          for (const item of findAllDescendantsByLower(child, "p")) {
            const t = item.children.map(renderInline).join("").trim();
            if (t) parts.push(t);
          }
        }
      }
      return parts.join("\n");
    }
    if (ln === "p" || ln === "h") {
      const inner = node.children.map(renderInline).join("");
      return inner.trim() ? `${inner}\n` : "";
    }
    return node.children.map(renderInline).join("");
  }
  return renderInline;
}

function renderOdfParagraphText(pNode: XmlNode, renderInline: (node: XmlNode) => string): string {
  return pNode.children
    .map(renderInline)
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function renderOdfListLines(
  listNode: XmlNode,
  depth: number,
  renderInline: (node: XmlNode) => string,
): string[] {
  const lines: string[] = [];
  const indent = "  ".repeat(Math.min(depth, 8));
  const items = findChildrenByLower(listNode, "list-item");
  for (const item of items) {
    for (const child of item.children) {
      if (child.kind !== "element") continue;
      const ln = child.localName.toLowerCase();
      if (ln === "p" || ln === "h" || ln === "list-header") {
        if (ln === "list-header") {
          for (const sub of child.children) {
            if (sub.kind !== "element") continue;
            if (sub.localName.toLowerCase() === "p" || sub.localName.toLowerCase() === "h") {
              const text = renderOdfParagraphText(sub, renderInline);
              if (text) lines.push(`${indent}- ${text}`);
            }
          }
        } else {
          const text = renderOdfParagraphText(child, renderInline);
          if (text) lines.push(`${indent}- ${text}`);
        }
      } else if (ln === "list") {
        lines.push(...renderOdfListLines(child, depth + 1, renderInline));
      } else if (ln === "table") {
        const md = renderOdfTable(child, renderInline);
        if (md) lines.push(md);
      }
    }
  }
  return lines;
}

const MAX_ODF_INTERNAL_COLS = 512;
const MAX_ODF_ROW_COPY = 64;
const MAX_SHEET_OUTPUT_COLS = 32;

function collectOdfParagraphsOutsideAnnotations(root: XmlNode): XmlNode[] {
  const out: XmlNode[] = [];
  const visit = (node: XmlNode): void => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      if (child.localName.toLowerCase() === "annotation") continue;
      if (child.localName.toLowerCase() === "p") out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

function extractOdfAnnotationComment(annotationNode: XmlNode): string {
  const creatorNode = findFirstDescendantByLower(annotationNode, "creator");
  const creator = creatorNode ? collectText(creatorNode).trim() : "";
  const paragraphs = findAllDescendantsByLower(annotationNode, "p");
  const text = paragraphs
    .map((p) => odfPlainText(p, { skipAnnotations: true }).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");
  const authorPart = creator ? ` (${creator})` : "";
  const textPart = text ? `: ${text}` : "";
  return text || creator ? `[Comment${authorPart}${textPart}]` : "";
}

function collectOdfTableRowNodes(tableNode: XmlNode): XmlNode[] {
  const rows: XmlNode[] = [];
  const visit = (node: XmlNode): void => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      const ln = child.localName.toLowerCase();
      if (ln === "table-row") {
        rows.push(child);
      } else if (ln === "table-header-rows" || ln === "table-row-group" || ln === "table-rows") {
        visit(child);
      }
    }
  };
  visit(tableNode);
  return rows;
}

function parseOdfRowCells(trNode: XmlNode, renderInline: (node: XmlNode) => string): string[] {
  const cells: string[] = [];
  let pendingEmpty = 0;
  const cellNodes = trNode.children.filter(
    (c): c is XmlNode =>
      c.kind === "element" &&
      (c.localName.toLowerCase() === "table-cell" || c.localName.toLowerCase() === "covered-table-cell"),
  );
  for (const cell of cellNodes) {
    const repeatRaw = getAttr(cell, "table:number-columns-repeated", "number-columns-repeated");
    const parsedRepeat = repeatRaw ? Number.parseInt(repeatRaw, 10) : 1;
    const repeat = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
    if (cell.localName.toLowerCase() === "covered-table-cell") {
      pendingEmpty = Math.min(MAX_ODF_INTERNAL_COLS, pendingEmpty + repeat);
      continue;
    }
    const pNodes = collectOdfParagraphsOutsideAnnotations(cell);
    const textParts = pNodes
      .map((p) => p.children.map(renderInline).join("").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const annotation of findAllDescendantsByLower(cell, "annotation")) {
      const rendered = renderInline(annotation);
      if (rendered) textParts.push(rendered);
    }
    const text = textParts.join(" ").trim();
    if (!text) {
      pendingEmpty = Math.min(MAX_ODF_INTERNAL_COLS, pendingEmpty + repeat);
      continue;
    }
    if (cells.length >= MAX_ODF_INTERNAL_COLS) break;
    const flushCount = Math.min(pendingEmpty, MAX_ODF_INTERNAL_COLS - cells.length);
    for (let i = 0; i < flushCount; i++) cells.push("");
    pendingEmpty = 0;
    const reps = Math.min(repeat, MAX_ODF_INTERNAL_COLS - cells.length);
    for (let i = 0; i < reps; i++) cells.push(text);
  }
  // Trailing pendingEmpty cells are intentionally dropped (never materialized).
  return cells;
}

function renderOdfTable(tableNode: XmlNode, renderInline: (node: XmlNode) => string): string {
  const rows: string[][] = [];
  for (const tr of collectOdfTableRowNodes(tableNode)) {
    const repeatRaw = getAttr(tr, "table:number-rows-repeated", "number-rows-repeated");
    const parsedRepeat = repeatRaw ? Number.parseInt(repeatRaw, 10) : 1;
    const repeat = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
    const cells = parseOdfRowCells(tr, renderInline);
    if (!cells.some((c) => c.length > 0)) continue;
    const copies = Math.min(repeat, MAX_ODF_ROW_COPY);
    for (let k = 0; k < copies; k++) rows.push([...cells]);
  }
  if (rows.length === 0) return "";
  // formatMarkdownTable also trims trailing all-empty columns across rows.
  return formatMarkdownTable(rows);
}

function normalizeOdfFormula(raw: string): string {
  let f = raw.trim();
  if (!f) return "";
  if (/^[a-zA-Z]+:/.test(f)) {
    const colon = f.indexOf(":");
    f = colon === -1 ? f : f.slice(colon + 1);
  }
  if (f.startsWith("=")) f = f.slice(1);
  return f.trim();
}

// ---------------------------------------------------------------------------
// ODT
// ---------------------------------------------------------------------------

async function readOdtDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const meta = await readOdfMeta(zip);
  const contentActual = actualEntry(zip, "content.xml") ?? "content.xml";
  const contentXml = await zip.readEntryText(contentActual);
  const contentDoc = parseXmlDocument(contentXml);
  const bodyNode = findFirstDescendantByLower(contentDoc, "body");
  const textRoot = bodyNode ? findFirstDescendantByLower(bodyNode, "text") : undefined;

  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled && options.mode !== "toc");
  const ctx: OdfRenderContext = {
    zip,
    collector,
    includeNotes: options.includeNotesAndComments,
    page: undefined,
    commentCount: 0,
  };
  const renderInline = createOdfInlineRenderer(ctx);

  const outline: DocumentOutlineItem[] = [];
  const blocks: string[] = [];
  let tableCount = 0;

  const renderTable = (tableNode: XmlNode): string => renderOdfTable(tableNode, renderInline);

  const walkBlocks = (container: XmlNode): void => {
    for (const child of container.children) {
      if (child.kind !== "element") continue;
      const ln = child.localName.toLowerCase();
      if (ln === "h") {
        const levelRaw = getAttr(child, "text:outline-level", "outline-level");
        const parsed = levelRaw ? Number.parseInt(levelRaw, 10) : 1;
        const level = Number.isFinite(parsed) ? Math.max(1, Math.min(6, parsed)) : 1;
        const text = renderOdfParagraphText(child, renderInline);
        if (!text) continue;
        blocks.push(`${"#".repeat(level)} ${text}`);
        const plainTitle = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();
        if (plainTitle) outline.push({ title: plainTitle, level });
      } else if (ln === "p") {
        const text = renderOdfParagraphText(child, renderInline);
        if (text) blocks.push(text);
      } else if (ln === "list") {
        const lines = renderOdfListLines(child, 0, renderInline);
        if (lines.length > 0) blocks.push(lines.join("\n"));
      } else if (ln === "table") {
        const md = renderTable(child);
        if (md) {
          blocks.push(md);
          tableCount += 1;
        }
      } else if (ln === "tracked-changes" || ln === "sequence-decls" || ln === "variable-decls" || ln === "forms" || ln === "bookmark") {
        continue;
      } else if (ln === "frame" || ln === "custom-shape") {
        const t = renderInline(child).trim();
        if (t) blocks.push(t);
      } else if (ln === "section" || ln === "index-body") {
        walkBlocks(child);
      } else {
        const hasBlockChild = child.children.some(
          (c) =>
            c.kind === "element" &&
            (c.localName.toLowerCase() === "p" ||
              c.localName.toLowerCase() === "h" ||
              c.localName.toLowerCase() === "list" ||
              c.localName.toLowerCase() === "table"),
        );
        if (hasBlockChild) walkBlocks(child);
      }
    }
  };

  if (textRoot) walkBlocks(textRoot);

  if (options.mode === "toc") {
    const lines: string[] = [];
    if (meta.title) lines.push(`# ${meta.title}`);
    if (meta.author) lines.push(`Author: ${meta.author}`);
    lines.push("## Outline");
    if (outline.length === 0) lines.push("(no headings found)");
    else {
      for (const item of outline) {
        lines.push(`${"  ".repeat(Math.max(0, item.level - 1))}- ${item.title}`);
      }
    }
    lines.push(
      `Summary: ${tableCount} tables, ${ctx.commentCount} comments, ${collector.anchorCount} embedded media reference(s).`,
    );
    if (collector.anchorCount > 0) {
      lines.push("Embedded media:");
      for (const item of collector.describeAnchors()) lines.push(`- ${item}`);
    }
    return {
      format: "odt",
      mimeType: formatToMimeType("odt"),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.author ? { author: meta.author } : {}),
      outline,
      markdown: lines.join("\n"),
    };
  }

  await collector.extractAll();
  let markdown = blocks.join("\n\n").trim();
  if (!markdown) markdown = "(document contains no extractable text)";

  return {
    format: "odt",
    mimeType: formatToMimeType("odt"),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    outline,
    markdown,
    ...buildEmbeddedMediaOutput(collector),
  };
}

// ---------------------------------------------------------------------------
// ODS
// ---------------------------------------------------------------------------

interface OdsSheetDef {
  readonly index: number;
  readonly name: string;
  readonly hidden: boolean;
  readonly node: XmlNode;
}

interface OdsParsedRow {
  readonly rowNumber: number;
  readonly cells: Map<number, string>;
}

interface OdsParsedSheet {
  readonly rows: OdsParsedRow[];
  readonly minCol: number;
  readonly maxCol: number;
}

function selectSheetDefs<T extends { readonly index: number; readonly name: string; readonly hidden: boolean }>(
  defs: readonly T[],
  requested: readonly string[] | undefined,
): { readonly selected: T[]; readonly warnings: string[] } {
  const warnings: string[] = [];
  if (!requested || requested.length === 0) {
    const visible = defs.filter((d) => !d.hidden);
    return { selected: visible.length > 0 ? visible : [...defs], warnings };
  }
  const selected: T[] = [];
  const seen = new Set<number>();
  for (const raw of requested) {
    const token = raw.trim();
    if (!token) continue;
    let match: T | undefined;
    if (/^\d+$/.test(token)) {
      const idx = Number.parseInt(token, 10);
      match = defs.find((d) => d.index === idx);
    } else {
      const lower = token.toLowerCase();
      match = defs.find((d) => d.name.toLowerCase() === lower);
    }
    if (!match) {
      warnings.push(`Sheet not found: ${token}`);
      continue;
    }
    if (!seen.has(match.index)) {
      seen.add(match.index);
      selected.push(match);
    }
  }
  return { selected, warnings };
}

function extractOdsCellDisplay(cell: XmlNode, includeFormulas: boolean, includeNotes = false): string {
  const pNodes = collectOdfParagraphsOutsideAnnotations(cell);
  const textParts = pNodes
    .map((p) => odfPlainText(p, { skipAnnotations: true }).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (includeNotes) {
    for (const annotation of findAllDescendantsByLower(cell, "annotation")) {
      const comment = extractOdfAnnotationComment(annotation);
      if (comment) textParts.push(comment);
    }
  }
  const text = textParts.join(" ").trim();
  let value = text;
  if (!value) {
    const vt = (getAttr(cell, "office:value-type", "value-type") ?? "").toLowerCase();
    if (vt === "float" || vt === "percentage" || vt === "currency") {
      value = getAttr(cell, "office:value", "value") ?? "";
    } else if (vt === "date") {
      value = getAttr(cell, "office:date-value", "date-value") ?? "";
    } else if (vt === "time") {
      value = getAttr(cell, "office:time-value", "time-value") ?? "";
    } else if (vt === "boolean") {
      const b = (getAttr(cell, "office:boolean-value", "boolean-value") ?? "").toLowerCase();
      value = b === "true" ? "TRUE" : b === "false" ? "FALSE" : "";
    } else if (vt === "string") {
      value = getAttr(cell, "office:string-value", "string-value") ?? "";
    }
  }

  const formulaRaw = getAttr(cell, "table:formula", "formula");
  let display = value;
  if (includeFormulas && formulaRaw) {
    const formula = normalizeOdfFormula(formulaRaw);
    if (formula) display = value ? `${value} [=${formula}]` : `[=${formula}]`;
  }
  return display;
}

function parseOdsRowCells(trNode: XmlNode, includeFormulas: boolean, includeNotes = false): Map<number, string> {
  const cells = new Map<number, string>();
  let col = 0;
  const cellNodes = trNode.children.filter(
    (c): c is XmlNode =>
      c.kind === "element" &&
      (c.localName.toLowerCase() === "table-cell" || c.localName.toLowerCase() === "covered-table-cell"),
  );
  for (const cell of cellNodes) {
    const repeatRaw = getAttr(cell, "table:number-columns-repeated", "number-columns-repeated");
    const parsedRepeat = repeatRaw ? Number.parseInt(repeatRaw, 10) : 1;
    const repeat = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
    if (cell.localName.toLowerCase() === "covered-table-cell") {
      col = Math.min(MAX_ODF_INTERNAL_COLS, col + Math.min(repeat, MAX_ODF_INTERNAL_COLS));
      if (col >= MAX_ODF_INTERNAL_COLS) break;
      continue;
    }
    const display = extractOdsCellDisplay(cell, includeFormulas, includeNotes);
    if (!display) {
      col = Math.min(MAX_ODF_INTERNAL_COLS, col + Math.min(repeat, MAX_ODF_INTERNAL_COLS));
      if (col >= MAX_ODF_INTERNAL_COLS) break;
      continue;
    }
    if (col >= MAX_ODF_INTERNAL_COLS) break;
    const reps = Math.min(repeat, MAX_ODF_INTERNAL_COLS - col);
    for (let i = 0; i < reps; i++) {
      if (col < MAX_ODF_INTERNAL_COLS) {
        cells.set(col, display);
        col += 1;
      }
    }
  }
  return cells;
}

function parseOdsSheet(
  sheetNode: XmlNode,
  sheetName: string,
  includeFormulas: boolean,
  warnings?: string[],
  includeNotes = false,
): OdsParsedSheet {
  const rows: OdsParsedRow[] = [];
  let rowNumber = 0;
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = -1;
  const rowNodes: XmlNode[] = [];
  const collectRows = (node: XmlNode): void => {
    for (const child of node.children) {
      if (child.kind !== "element") continue;
      const ln = child.localName.toLowerCase();
      if (ln === "table-row") {
        rowNodes.push(child);
      } else if (ln === "table-header-rows" || ln === "table-row-group" || ln === "table-rows") {
        collectRows(child);
      }
    }
  };
  collectRows(sheetNode);

  for (const tr of rowNodes) {
    const repeatRaw = getAttr(tr, "table:number-rows-repeated", "number-rows-repeated");
    const parsedRepeat = repeatRaw ? Number.parseInt(repeatRaw, 10) : 1;
    const repeat = Number.isFinite(parsedRepeat) && parsedRepeat > 0 ? parsedRepeat : 1;
    const cells = parseOdsRowCells(tr, includeFormulas, includeNotes);
    if (cells.size === 0) {
      rowNumber += repeat;
      continue;
    }
    for (const c of cells.keys()) {
      if (c < minCol) minCol = c;
      if (c > maxCol) maxCol = c;
    }
    if (repeat > HARD_SHEET_MAX_ROWS) {
      warnings?.push(
        `Collapsed ${repeat} identical repeated rows in sheet '${sheetName}' to ${HARD_SHEET_MAX_ROWS} preview rows`,
      );
    }
    const copies = Math.min(repeat, HARD_SHEET_MAX_ROWS);
    for (let k = 0; k < copies; k++) {
      rowNumber += 1;
      rows.push({ rowNumber, cells: new Map(cells) });
    }
    rowNumber += repeat - copies;
  }

  if (rows.length === 0) return { rows, minCol: 0, maxCol: -1 };
  return { rows, minCol, maxCol };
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

function renderOdsSheetMarkdown(
  sheet: OdsParsedSheet,
  selectedRows: readonly OdsParsedRow[],
  maxCol: number,
  warnings: string[],
): string {
  if (sheet.rows.length === 0) return "(empty sheet)";
  const firstRow = sheet.rows[0]!.rowNumber;
  const lastRow = sheet.rows[sheet.rows.length - 1]!.rowNumber;
  const lines: string[] = [
    `rows: ${firstRow}..${lastRow} (${sheet.rows.length} non-empty), cols: ${columnIndexToLetters(sheet.minCol)}..${columnIndexToLetters(Math.max(sheet.minCol, maxCol))}`,
  ];
  if (selectedRows.length === 0) {
    lines.push("(no rows in requested range)");
    return lines.join("\n");
  }
  const span = maxCol - sheet.minCol + 1;
  const headerCols: string[] = [];
  const colIndices: number[] = [];
  let truncatedCols = false;
  if (span <= MAX_SHEET_OUTPUT_COLS) {
    for (let i = 0; i < span; i++) colIndices.push(sheet.minCol + i);
  } else {
    const populated = new Set<number>();
    for (const row of sheet.rows) {
      for (const c of row.cells.keys()) {
        if (c >= sheet.minCol && c <= maxCol) populated.add(c);
      }
    }
    const sortedPopulated = [...populated].sort((a, b) => a - b);
    if (sortedPopulated.length > MAX_SHEET_OUTPUT_COLS) {
      colIndices.push(...sortedPopulated.slice(0, MAX_SHEET_OUTPUT_COLS));
      truncatedCols = true;
    } else if (sortedPopulated.length > 0) {
      colIndices.push(...sortedPopulated);
    } else {
      for (let i = 0; i < MAX_SHEET_OUTPUT_COLS; i++) colIndices.push(sheet.minCol + i);
      truncatedCols = true;
    }
  }
  if (truncatedCols) {
    warnings.push(`Sheet table truncated to first ${MAX_SHEET_OUTPUT_COLS} columns (${span} columns present)`);
  }
  for (const colIdx of colIndices) {
    headerCols.push(columnIndexToLetters(colIdx));
  }
  const tableRows: string[][] = [headerCols];
  for (const row of selectedRows) {
    tableRows.push(colIndices.map((c) => row.cells.get(c) ?? ""));
  }
  lines.push(formatMarkdownTable(tableRows));
  return lines.join("\n");
}

async function readOdsDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const meta = await readOdfMeta(zip);
  const contentActual = actualEntry(zip, "content.xml") ?? "content.xml";
  const contentXml = await zip.readEntryText(contentActual);
  const contentDoc = parseXmlDocument(contentXml);
  const spreadsheet = findFirstDescendantByLower(contentDoc, "spreadsheet");
  const sheetNodes = spreadsheet ? findChildrenByLower(spreadsheet, "table") : [];
  const sheetDefs: OdsSheetDef[] = sheetNodes.map((node, i) => {
    const name = getAttr(node, "table:name", "name") ?? `Sheet${i + 1}`;
    const visibility = (getAttr(node, "table:visibility", "visibility") ?? "").toLowerCase();
    const display = (getAttr(node, "table:display", "display") ?? "").toLowerCase();
    const hidden = visibility === "collapse" || visibility === "hidden" || display === "false";
    return { index: i + 1, name, hidden, node };
  });

  const selection = selectSheetDefs(sheetDefs, options.sheets);
  const warnings = [...selection.warnings];
  const maxRowsRaw = options.maxRows > 0 ? options.maxRows : DEFAULT_SHEET_MAX_ROWS;
  const maxRows = Math.max(1, Math.min(HARD_SHEET_MAX_ROWS, maxRowsRaw));
  const rowOffset = Math.max(1, options.rowOffset);

  const summaries: DocumentSheetSummary[] = [];
  const sections: string[] = [];
  let anyMoreRows = false;

  for (const def of selection.selected) {
    let sheet: OdsParsedSheet = { rows: [], minCol: 0, maxCol: -1 };
    try {
      sheet = parseOdsSheet(def.node, def.name, options.includeFormulas, warnings, options.includeNotesAndComments);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to read sheet '${def.name}': ${msg}`);
    }

    if (options.mode === "toc") {
      summaries.push({
        index: def.index,
        name: def.name,
        ...(def.hidden ? { hidden: true } : {}),
        totalRows: sheet.rows.length,
        totalCols: sheet.rows.length > 0 ? sheet.maxCol - sheet.minCol + 1 : 0,
      });
      if (sheet.rows.length === 0) {
        sections.push(`- **${def.name}**${def.hidden ? " (hidden)" : ""}: empty sheet`);
      } else {
        const firstRow = sheet.rows[0]!.rowNumber;
        const lastRow = sheet.rows[sheet.rows.length - 1]!.rowNumber;
        sections.push(
          `- **${def.name}**${def.hidden ? " (hidden)" : ""}: rows ${firstRow}..${lastRow} (${sheet.rows.length} non-empty), cols ${columnIndexToLetters(sheet.minCol)}..${columnIndexToLetters(sheet.maxCol)} (${sheet.maxCol - sheet.minCol + 1} cols)`,
        );
      }
      continue;
    }

    const startIndex = rowOffset - 1;
    const selectedRows = sheet.rows.slice(startIndex, startIndex + maxRows);
    const hasMore = sheet.rows.length > startIndex + selectedRows.length;
    if (hasMore) anyMoreRows = true;
    const returnedRows = selectedRows.length > 0
      ? `${startIndex + 1}-${startIndex + selectedRows.length} of ${sheet.rows.length}`
      : `0 of ${sheet.rows.length}`;
    summaries.push({
      index: def.index,
      name: def.name,
      ...(def.hidden ? { hidden: true } : {}),
      totalRows: sheet.rows.length,
      totalCols: sheet.rows.length > 0 ? sheet.maxCol - sheet.minCol + 1 : 0,
      returnedRows,
    });

    const sheetParts: string[] = [`## Sheet: ${def.name}${def.hidden ? " (hidden)" : ""}`];
    sheetParts.push(renderOdsSheetMarkdown(sheet, selectedRows, sheet.maxCol, warnings));
    sections.push(sheetParts.join("\n\n"));
  }

  let markdown: string;
  if (options.mode === "toc") {
    const lines: string[] = [];
    if (meta.title) lines.push(`# ${meta.title}`);
    if (meta.author) lines.push(`Author: ${meta.author}`);
    lines.push(`## Sheets (${selection.selected.length} of ${sheetDefs.length})`);
    sections.forEach((line) => lines.push(line));
    markdown = lines.join("\n\n");
  } else {
    markdown = sections.join("\n\n");
    if (!markdown) markdown = "(spreadsheet contains no selected sheets)";
  }

  return {
    format: "ods",
    mimeType: formatToMimeType("ods"),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    sheets: summaries,
    ...(anyMoreRows && options.mode !== "toc" ? { nextRowOffset: rowOffset + maxRows } : {}),
    markdown,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---------------------------------------------------------------------------
// ODP
// ---------------------------------------------------------------------------

function extractOdpNotesText(slideNode: XmlNode): string {
  const notes = findFirstDescendantByLower(slideNode, "notes");
  if (!notes) return "";
  const paragraphs = findAllDescendantsByLower(notes, "p");
  const texts: string[] = [];
  for (const p of paragraphs) {
    if (
      findFirstDescendantByLower(p, "page-number") ||
      findFirstDescendantByLower(p, "date") ||
      findFirstDescendantByLower(p, "footer") ||
      findFirstDescendantByLower(p, "header")
    ) {
      continue;
    }
    const text = odfPlainText(p, { skipAnnotations: true, skipPlaceholders: true })
      .replace(/\s+/g, " ")
      .trim();
    if (text) texts.push(text);
  }
  return texts.join("\n");
}

function inspectOdpTitle(slideNode: XmlNode): string {
  for (const frame of findAllDescendantsByLower(slideNode, "frame")) {
    const pclass = (getAttr(frame, "presentation:class", "class") ?? "").toLowerCase();
    if (pclass !== "title") continue;
    const paragraphs = findAllDescendantsByLower(frame, "p");
    const texts = paragraphs
      .map((p) => odfPlainText(p, { skipAnnotations: true, skipPlaceholders: true }).replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (texts.length > 0) return texts.join(" ");
  }
  return "";
}

function selectPresentationPages(totalPages: number, options: NormalizedReadDocumentOptions): { pages: number[]; nextPages?: string } {
  if (options.pagesRaw !== undefined) {
    const selected = parsePageSelector(options.pagesRaw, totalPages) ?? [];
    return { pages: selected };
  }
  if (totalPages <= 0) return { pages: [] };
  const makeRange = (start: number, end: number): number[] => {
    const out: number[] = [];
    for (let p = start; p <= end; p++) out.push(p);
    return out;
  };
  if (options.mode === "visual" || options.mode === "hybrid") {
    const end = Math.min(totalPages, 6);
    const pages = makeRange(1, end);
    if (totalPages > 6) return { pages, nextPages: `7-${totalPages}` };
    return { pages };
  }
  if (totalPages > 25) {
    return { pages: makeRange(1, 15), nextPages: `16-${totalPages}` };
  }
  return { pages: makeRange(1, totalPages) };
}

async function readOdpDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const meta = await readOdfMeta(zip);
  const contentActual = actualEntry(zip, "content.xml") ?? "content.xml";
  const contentXml = await zip.readEntryText(contentActual);
  const contentDoc = parseXmlDocument(contentXml);
  const presentation = findFirstDescendantByLower(contentDoc, "presentation");
  const slideNodes = presentation ? findChildrenByLower(presentation, "page") : [];
  const totalPages = slideNodes.length;

  if (options.mode === "toc") {
    const outline: DocumentOutlineItem[] = [];
    const lines: string[] = [];
    if (meta.title) lines.push(`# ${meta.title}`);
    if (meta.author) lines.push(`Author: ${meta.author}`);
    lines.push(`## Slides (${totalPages})`);
    for (let i = 0; i < slideNodes.length; i++) {
      const page = i + 1;
      const slide = slideNodes[i]!;
      const slideName = getAttr(slide, "draw:name", "name") ?? "";
      const title = inspectOdpTitle(slide) || slideName || `Slide ${page}`;
      const notesText = extractOdpNotesText(slide);
      const imageCount = findAllDescendantsByLower(slide, "image").length;
      const commentCount = findAllDescendantsByLower(slide, "annotation").length;
      const flags: string[] = [];
      if (notesText) flags.push("notes");
      if (imageCount > 0) flags.push(`${imageCount} image${imageCount === 1 ? "" : "s"}`);
      if (commentCount > 0) flags.push(`${commentCount} comment${commentCount === 1 ? "" : "s"}`);
      outline.push({ title, page, level: 1 });
      lines.push(`${page}. ${title}${flags.length > 0 ? ` — ${flags.join(", ")}` : ""}`);
    }
    if (totalPages === 0) lines.push("(no slides found)");
    return {
      format: "odp",
      mimeType: formatToMimeType("odp"),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.author ? { author: meta.author } : {}),
      totalPages,
      outline,
      markdown: lines.join("\n"),
    };
  }

  const selection = selectPresentationPages(totalPages, options);
  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled);

  const outline: DocumentOutlineItem[] = [];
  const slideMarkdowns: string[] = [];

  for (const page of selection.pages) {
    const slide = slideNodes[page - 1];
    if (!slide) continue;
    const slideName = getAttr(slide, "draw:name", "name") ?? "";
    const ctx: OdfRenderContext = {
      zip,
      collector,
      includeNotes: options.includeNotesAndComments,
      page,
      commentCount: 0,
    };
    const renderInline = createOdfInlineRenderer(ctx);
    let slideTitle = "";
    const bodyBlocks: string[] = [];

    const walk = (container: XmlNode): void => {
      for (const child of container.children) {
        if (child.kind !== "element") continue;
        const ln = child.localName.toLowerCase();
        if (ln === "notes") continue;
        if (ln === "frame") {
          const pclass = (getAttr(child, "presentation:class", "class") ?? "").toLowerCase();
          if (pclass === "title") {
            const paragraphs = findAllDescendantsByLower(child, "p");
            const texts = paragraphs
              .map((p) => renderOdfParagraphText(p, renderInline))
              .filter(Boolean);
            if (texts.length > 0) slideTitle = texts.join(" ");
            else if (!slideTitle) {
              const fallback = odfPlainText(child, { skipAnnotations: true, skipPlaceholders: true }).trim();
              if (fallback) slideTitle = fallback;
            }
            continue;
          }
          if (pclass === "subtitle") {
            const paragraphs = findAllDescendantsByLower(child, "p");
            const texts = paragraphs
              .map((p) => renderOdfParagraphText(p, renderInline))
              .filter(Boolean);
            if (texts.length > 0) bodyBlocks.push(`### ${texts.join(" ")}`);
            continue;
          }
          walk(child);
          continue;
        }
        if (ln === "text-box") {
          const lines: string[] = [];
          for (const sub of child.children) {
            if (sub.kind !== "element") continue;
            const sln = sub.localName.toLowerCase();
            if (sln === "p") {
              const t = renderOdfParagraphText(sub, renderInline);
              if (t) lines.push(t);
            } else if (sln === "h") {
              const t = renderOdfParagraphText(sub, renderInline);
              if (t) lines.push(`### ${t}`);
            } else if (sln === "list") {
              lines.push(...renderOdfListLines(sub, 0, renderInline));
            } else if (sln === "table") {
              const md = renderOdfTable(sub, renderInline);
              if (md) lines.push(md);
            }
          }
          if (lines.length > 0) bodyBlocks.push(lines.join("\n"));
          continue;
        }
        if (ln === "table") {
          const md = renderOdfTable(child, renderInline);
          if (md) bodyBlocks.push(md);
          continue;
        }
        if (ln === "image") {
          const href = getAttr(child, "xlink:href", "href");
          const anchor = resolveOdfImageAnchor(zip, collector, href, page);
          if (anchor) bodyBlocks.push(anchor);
          continue;
        }
        if (ln === "p") {
          const t = renderOdfParagraphText(child, renderInline);
          if (t) bodyBlocks.push(t);
          continue;
        }
        if (ln === "h") {
          const t = renderOdfParagraphText(child, renderInline);
          if (t) bodyBlocks.push(`### ${t}`);
          continue;
        }
        if (ln === "list") {
          const lines = renderOdfListLines(child, 0, renderInline);
          if (lines.length > 0) bodyBlocks.push(lines.join("\n"));
          continue;
        }
        if (ln === "annotation") continue;
        walk(child);
      }
    };

    walk(slide);

    if (options.includeNotesAndComments) {
      const notesText = extractOdpNotesText(slide);
      if (notesText) bodyBlocks.push(`**Speaker Notes:**\n${notesText}`);
    }

    const resolvedTitle = slideTitle || slideName || `Slide ${page}`;
    outline.push({ title: resolvedTitle, page, level: 1 });
    const parts: string[] = [`<!-- Page ${page} / ${totalPages} -->`];
    if (resolvedTitle) parts.push(`# ${resolvedTitle}`);
    if (bodyBlocks.length > 0) parts.push(bodyBlocks.join("\n\n"));
    slideMarkdowns.push(parts.join("\n\n"));
  }

  await collector.extractAll();
  let markdown = slideMarkdowns.join("\n\n---\n\n");
  if (!markdown) markdown = "(no slides selected)";

  return {
    format: "odp",
    mimeType: formatToMimeType("odp"),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    totalPages,
    returnedPages: selection.pages,
    ...(selection.nextPages !== undefined ? { nextPages: selection.nextPages } : {}),
    outline,
    markdown,
    ...buildEmbeddedMediaOutput(collector),
  };
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

interface EpubSpineItem {
  readonly path: string;
  readonly href: string;
  readonly mediaType: string;
}

interface EpubManifestItem {
  readonly id: string;
  readonly href: string;
  readonly path: string | undefined;
  readonly mediaType: string;
  readonly properties: string;
}

async function parseEpubNavToc(
  zip: ZipArchiveReader,
  navPath: string,
  pageByPath: ReadonlyMap<string, number>,
): Promise<DocumentOutlineItem[]> {
  const html = await zip.readEntryText(navPath);
  const doc = parseXmlDocument(html, { htmlMode: true });
  const navs = findAllDescendantsByLower(doc, "nav");
  let tocNav: XmlNode | undefined;
  for (const nav of navs) {
    const type = (getAttr(nav, "epub:type", "type") ?? "").toLowerCase().split(/\s+/);
    if (type.includes("toc")) {
      tocNav = nav;
      break;
    }
  }
  if (!tocNav) tocNav = navs[0];
  if (!tocNav) return [];

  const baseDir = dirOf(navPath);
  const outline: DocumentOutlineItem[] = [];

  const walkOl = (ol: XmlNode, level: number): void => {
    for (const li of findChildrenByLower(ol, "li")) {
      const labelNode =
        findChildrenByLower(li, "a")[0] ?? findChildrenByLower(li, "span")[0];
      let title = "";
      let page: number | undefined;
      if (labelNode) {
        title = collectText(labelNode).replace(/\s+/g, " ").trim();
        if (labelNode.localName.toLowerCase() === "a") {
          const href = getAttr(labelNode, "href");
          if (href) {
            const resolved = resolveRelativeZipPath(baseDir, href);
            if (resolved) {
              const actual = actualEntry(zip, resolved) ?? resolved;
              page = pageByPath.get(actual);
            }
          }
        }
      }
      if (title) {
        outline.push({
          title,
          ...(page !== undefined ? { page } : {}),
          level,
        });
      }
      for (const sub of findChildrenByLower(li, "ol")) {
        walkOl(sub, level + 1);
      }
    }
  };

  const topOl = findFirstDescendantByLower(tocNav, "ol");
  if (topOl) walkOl(topOl, 1);
  return outline;
}

async function parseEpubNcxToc(
  zip: ZipArchiveReader,
  ncxPath: string,
  pageByPath: ReadonlyMap<string, number>,
): Promise<DocumentOutlineItem[]> {
  const xml = await zip.readEntryText(ncxPath);
  const doc = parseXmlDocument(xml);
  const navMap = findFirstDescendantByLower(doc, "navmap");
  if (!navMap) return [];
  const baseDir = dirOf(ncxPath);
  const outline: DocumentOutlineItem[] = [];

  const walkNavPoints = (container: XmlNode, level: number): void => {
    for (const np of findChildrenByLower(container, "navpoint")) {
      const label = findFirstDescendantByLower(np, "navlabel");
      const title = label ? collectText(label).replace(/\s+/g, " ").trim() : "";
      const content = findChildrenByLower(np, "content")[0] ?? findFirstDescendantByLower(np, "content");
      let page: number | undefined;
      const src = content ? getAttr(content, "src") : undefined;
      if (src) {
        const resolved = resolveRelativeZipPath(baseDir, src);
        if (resolved) {
          const actual = actualEntry(zip, resolved) ?? resolved;
          page = pageByPath.get(actual);
        }
      }
      if (title) {
        outline.push({
          title,
          ...(page !== undefined ? { page } : {}),
          level,
        });
      }
      walkNavPoints(np, level + 1);
    }
  };

  walkNavPoints(navMap, 1);
  return outline;
}

function extractHtmlBodyInner(html: string): string {
  const match = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  if (match && match[1] !== undefined) return match[1];
  return html;
}

function extractHtmlTitleText(html: string): string | undefined {
  try {
    const doc = parseXmlDocument(html, { htmlMode: true });
    const titleNode = findFirstDescendantByLower(doc, "title");
    if (!titleNode) return undefined;
    const title = collectText(titleNode).replace(/\s+/g, " ").trim();
    return title || undefined;
  } catch {
    return undefined;
  }
}

async function readEpubDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const containerXml = await zip.readEntryText(
    actualEntry(zip, "META-INF/container.xml") ?? "META-INF/container.xml",
  );
  const containerDoc = parseXmlDocument(containerXml);
  const rootfile = findFirstDescendantByLower(containerDoc, "rootfile");
  const opfFullPath = rootfile ? getAttr(rootfile, "full-path") : undefined;
  const opfPath = opfFullPath ? resolveRelativeZipPath("", opfFullPath) : undefined;
  if (!opfPath) {
    throw new Error("Invalid EPUB: META-INF/container.xml is missing rootfile full-path");
  }
  const opfActual = actualEntry(zip, opfPath);
  if (!opfActual) {
    throw new Error(`Invalid EPUB: OPF package entry not found: ${opfPath}`);
  }
  const opfXml = await zip.readEntryText(opfActual);
  const opfDoc = parseXmlDocument(opfXml);
  const opfDir = dirOf(opfActual);

  const titleNode = findFirstDescendant(opfDoc, "title");
  const creatorNode = findFirstDescendant(opfDoc, "creator");
  const title = titleNode ? collectText(titleNode).replace(/\s+/g, " ").trim() : "";
  const author = creatorNode ? collectText(creatorNode).replace(/\s+/g, " ").trim() : "";

  const manifestMap = new Map<string, EpubManifestItem>();
  for (const item of findAllDescendants(opfDoc, "item")) {
    const id = getAttr(item, "id");
    if (!id) continue;
    const href = getAttr(item, "href") ?? "";
    const path = href ? resolveRelativeZipPath(opfDir, href) : undefined;
    const mediaType = getAttr(item, "media-type", "mediatype") ?? "";
    const properties = getAttr(item, "properties") ?? "";
    manifestMap.set(id, { id, href, path, mediaType, properties });
  }

  const spineNode = findFirstDescendantByLower(opfDoc, "spine");
  const itemrefs = spineNode ? findChildrenByLower(spineNode, "itemref") : [];
  const spineItems: EpubSpineItem[] = [];
  for (const itemref of itemrefs) {
    const idref = getAttr(itemref, "idref");
    if (!idref) continue;
    const item = manifestMap.get(idref);
    if (!item || !item.path) continue;
    const actual = actualEntry(zip, item.path);
    spineItems.push({
      path: actual ?? item.path,
      href: item.href,
      mediaType: item.mediaType,
    });
  }
  const totalPages = spineItems.length;
  const pageByPath = new Map<string, number>();
  for (let i = 0; i < spineItems.length; i++) {
    const item = spineItems[i]!;
    if (!pageByPath.has(item.path)) pageByPath.set(item.path, i + 1);
  }

  let outline: DocumentOutlineItem[] = [];
  const navItem = [...manifestMap.values()].find((it) =>
    it.properties.toLowerCase().split(/\s+/).includes("nav"),
  );
  if (navItem?.path) {
    const actual = actualEntry(zip, navItem.path);
    if (actual) {
      try {
        outline = await parseEpubNavToc(zip, actual, pageByPath);
      } catch {
        zip.throwIfAborted();
        outline = [];
      }
    }
  }
  if (outline.length === 0) {
    const ncxItem = [...manifestMap.values()].find((it) => {
      const media = it.mediaType.toLowerCase();
      return (
        media.includes("dtbncx") ||
        it.id.toLowerCase() === "ncx" ||
        /\.ncx$/i.test(it.href)
      );
    });
    if (ncxItem?.path) {
      const actual = actualEntry(zip, ncxItem.path);
      if (actual) {
        try {
          outline = await parseEpubNcxToc(zip, actual, pageByPath);
        } catch {
          zip.throwIfAborted();
          outline = [];
        }
      }
    }
  }

  const titleByPage = new Map<number, string>();
  for (const item of outline) {
    if (item.page !== undefined && !titleByPage.has(item.page)) {
      titleByPage.set(item.page, item.title);
    }
  }

  if (options.mode === "toc") {
    const lines: string[] = [];
    if (title) lines.push(`# ${title}`);
    if (author) lines.push(`Author: ${author}`);
    lines.push(`## Chapters (${totalPages})`);
    for (let i = 0; i < spineItems.length; i++) {
      const page = i + 1;
      const item = spineItems[i]!;
      const tocTitle = titleByPage.get(page);
      if (tocTitle) {
        lines.push(`${page}. ${tocTitle}${item.href ? ` (${item.href})` : ""}`);
      } else {
        lines.push(`${page}. ${item.href || `Chapter ${page}`}`);
      }
    }
    if (totalPages === 0) lines.push("(no spine chapters found)");
    if (outline.length > 0) {
      lines.push("## Table of Contents");
      for (const item of outline) {
        const pagePart = item.page !== undefined ? ` (page ${item.page})` : "";
        lines.push(`${"  ".repeat(Math.max(0, item.level - 1))}- ${item.title}${pagePart}`);
      }
    }
    return {
      format: "epub",
      mimeType: formatToMimeType("epub"),
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      totalPages,
      outline,
      markdown: lines.join("\n"),
    };
  }

  let selectedPages: number[];
  let nextPages: string | undefined;
  if (options.pagesRaw !== undefined) {
    selectedPages = parsePageSelector(options.pagesRaw, totalPages) ?? [];
  } else if (totalPages > 8) {
    selectedPages = [1, 2, 3, 4, 5];
    nextPages = `6-${totalPages}`;
  } else {
    selectedPages = [];
    for (let p = 1; p <= totalPages; p++) selectedPages.push(p);
  }

  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled);
  const warnings: string[] = [];
  const chapterMarkdowns: string[] = [];

  for (const page of selectedPages) {
    const spineItem = spineItems[page - 1];
    if (!spineItem) continue;
    let html: string;
    try {
      const actual = actualEntry(zip, spineItem.path) ?? spineItem.path;
      html = await zip.readEntryText(actual);
    } catch (err) {
      zip.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to read chapter ${page} (${spineItem.href}): ${msg}`);
      continue;
    }
    const chapterDir = dirOf(spineItem.path);
    const htmlTitle = extractHtmlTitleText(html);
    let parsed: { title?: string; markdown: string };
    try {
      parsed = htmlToMarkdown(extractHtmlBodyInner(html), {
        onImageSrc: (src) => {
          const entry = resolveRelativeZipPath(chapterDir, src);
          if (!entry) return undefined;
          if (!/\.(?:png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(entry)) return undefined;
          const actual = actualEntry(zip, entry);
          if (!actual) return undefined;
          const idx = collector.assign(actual, page);
          return `[Embedded Image #${idx}: ${actual}]`;
        },
      });
    } catch (err) {
      zip.throwIfAborted();
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Failed to parse chapter ${page} (${spineItem.href}): ${msg}`);
      continue;
    }

    const resolvedTitle =
      titleByPage.get(page) ??
      (parsed.title && parsed.title.trim() ? parsed.title.trim() : undefined) ??
      htmlTitle ??
      `Chapter ${page}`;
    let chapterMd = parsed.markdown.trim();
    if (!chapterMd) {
      chapterMd = `## ${resolvedTitle}`;
    } else if (!/^#{1,6}\s/.test(chapterMd)) {
      chapterMd = `## ${resolvedTitle}\n\n${chapterMd}`;
    }
    chapterMarkdowns.push(`<!-- Page ${page} / ${totalPages} -->\n\n${chapterMd}`);
  }

  await collector.extractAll();
  let markdown = chapterMarkdowns.join("\n\n---\n\n");
  if (!markdown) markdown = "(no chapters selected)";

  return {
    format: "epub",
    mimeType: formatToMimeType("epub"),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    totalPages,
    returnedPages: selectedPages,
    ...(nextPages !== undefined ? { nextPages } : {}),
    outline,
    markdown,
    ...buildEmbeddedMediaOutput(collector),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function readOdfOrEpubDocument(
  format: "odt" | "ods" | "odp" | "epub",
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  options.signal?.throwIfAborted();
  const zip = await ZipArchiveReader.fromFile(options.path, options.signal);
  try {
    if (format === "odt") return await readOdtDocument(zip, options);
    if (format === "ods") return await readOdsDocument(zip, options);
    if (format === "odp") return await readOdpDocument(zip, options);
    return await readEpubDocument(zip, options);
  } finally {
    await zip.close().catch(() => {});
  }
}
