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
  findChildren,
  findFirstDescendant,
  findAllDescendants,
  formatMarkdownTable,
  getAttr,
  parseXmlDocument,
  type XmlNode,
} from "./xml-utils.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface CoreProps {
  readonly title?: string;
  readonly author?: string;
}

function dirOf(zipPath: string): string {
  const slash = zipPath.lastIndexOf("/");
  return slash === -1 ? "" : zipPath.slice(0, slash);
}

function relationshipsPathFor(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  const dir = slash === -1 ? "" : partPath.slice(0, slash);
  const base = slash === -1 ? partPath : partPath.slice(slash + 1);
  return dir ? `${dir}/_rels/${base}.rels` : `_rels/${base}.rels`;
}

function resolveZipTarget(baseDir: string, rawTarget: string): string | undefined {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return undefined;
  const stripped = trimmed.replace(/\\/g, "/");
  const combined = stripped.startsWith("/") ? stripped.slice(1) : baseDir ? posix.join(baseDir, stripped) : stripped;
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

async function readCoreProps(zip: ZipArchiveReader): Promise<CoreProps> {
  const xml = await readOptionalEntryText(zip, "docProps/core.xml");
  if (!xml) return {};
  try {
    const doc = parseXmlDocument(xml);
    const titleNode = findFirstDescendant(doc, "title");
    const creatorNode = findFirstDescendant(doc, "creator");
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

interface RelInfo {
  readonly id: string;
  readonly type: string;
  readonly rawTarget: string;
  readonly target: string | undefined;
  readonly external: boolean;
}

interface RelationshipMap {
  readonly byId: Map<string, RelInfo>;
  readonly list: readonly RelInfo[];
}

function emptyRelationships(): RelationshipMap {
  return { byId: new Map<string, RelInfo>(), list: [] };
}

function parseRelationshipsXml(xml: string, baseDir: string): RelationshipMap {
  const doc = parseXmlDocument(xml);
  const byId = new Map<string, RelInfo>();
  const list: RelInfo[] = [];
  for (const node of findAllDescendantsByLower(doc, "relationship")) {
    const id = getAttr(node, "Id", "id") ?? "";
    if (!id) continue;
    const type = getAttr(node, "Type", "type") ?? "";
    const rawTarget = getAttr(node, "Target", "target") ?? "";
    const mode = (getAttr(node, "TargetMode", "targetmode") ?? "").toLowerCase();
    const external = mode === "external";
    const target = external ? undefined : resolveZipTarget(baseDir, rawTarget);
    const info: RelInfo = {
      id,
      type,
      rawTarget,
      target: target ?? (rawTarget.startsWith("#") ? rawTarget : undefined),
      external,
    };
    byId.set(id, info);
    list.push(info);
  }
  return { byId, list };
}

async function loadRelationships(zip: ZipArchiveReader, sourcePartPath: string): Promise<RelationshipMap> {
  const relsPath = relationshipsPathFor(sourcePartPath);
  const actual = actualEntry(zip, relsPath);
  if (!actual) return emptyRelationships();
  try {
    const xml = await zip.readEntryText(actual);
    return parseRelationshipsXml(xml, dirOf(sourcePartPath));
  } catch {
    zip.throwIfAborted();
    return emptyRelationships();
  }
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

/**
 * OOXML Markup Compatibility: expand <mc:AlternateContent> using only its first non-empty
 * <mc:Choice> (or <mc:Fallback> when Choice is absent/empty) so content is neither dropped
 * nor duplicated from both branches.
 */
function unwrapAlternateContent(nodes: readonly XmlNode[]): XmlNode[] {
  const out: XmlNode[] = [];
  const stack: XmlNode[] = [];
  for (let i = nodes.length - 1; i >= 0; i--) stack.push(nodes[i]!);
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind === "element" && node.localName.toLowerCase() === "alternatecontent") {
      const branches = node.children.filter((c): c is XmlNode => c.kind === "element");
      const choices = branches.filter((b) => b.localName.toLowerCase() === "choice");
      const fallbacks = branches.filter((b) => b.localName.toLowerCase() === "fallback");
      let chosen: XmlNode | undefined;
      for (const branch of choices) {
        if (branch.children.some((c) => c.kind === "element")) {
          chosen = branch;
          break;
        }
      }
      if (!chosen) {
        for (const branch of fallbacks) {
          if (branch.children.some((c) => c.kind === "element")) {
            chosen = branch;
            break;
          }
        }
      }
      if (!chosen) chosen = choices[0] ?? fallbacks[0];
      if (chosen) {
        for (let i = chosen.children.length - 1; i >= 0; i--) stack.push(chosen.children[i]!);
      }
      continue;
    }
    out.push(node);
  }
  return out;
}

function shiftSharedFormula(formula: string, rowDelta: number, colDelta: number): string {
  let out = "";
  let i = 0;
  while (i < formula.length) {
    const ch = formula[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < formula.length) {
        if (formula[j] === '"') {
          if (formula[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += formula.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < formula.length) {
        if (formula[j] === "'") {
          if (formula[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += formula.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      while (j < formula.length && formula[j] !== "]") j += 1;
      if (j < formula.length) j += 1;
      out += formula.slice(i, j);
      i = j;
      continue;
    }
    const prev = i > 0 ? formula[i - 1]! : "";
    if (!/[A-Za-z0-9_]/.test(prev)) {
      const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)/.exec(formula.slice(i));
      if (m) {
        const whole = m[0]!;
        const colDollar = m[1]!;
        const colLetters = m[2]!;
        const rowDollar = m[3]!;
        const rowDigits = m[4]!;
        const after = formula[i + whole.length] ?? "";
        if (!/[A-Za-z0-9_(!]/.test(after)) {
          let colNumber = 0;
          const upper = colLetters.toUpperCase();
          for (let k = 0; k < upper.length; k++) {
            colNumber = colNumber * 26 + (upper.charCodeAt(k) - 64);
          }
          const baseCol = colNumber - 1;
          const baseRow = Number.parseInt(rowDigits, 10);
          const targetCol = colDollar ? baseCol : baseCol + colDelta;
          const targetRow = rowDollar ? baseRow : baseRow + rowDelta;
          if (
            !Number.isFinite(targetCol) ||
            !Number.isFinite(targetRow) ||
            targetCol < 0 ||
            targetCol > 16383 ||
            targetRow < 1 ||
            targetRow > 1_048_576
          ) {
            out += "#REF!";
          } else {
            out += `${colDollar}${columnIndexToLetters(targetCol)}${rowDollar}${targetRow}`;
          }
          i += whole.length;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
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

  get active(): boolean {
    return this.#enabled;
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
      // Unreadable/unsupported media entries are skipped without failing the document read.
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
// Chart XML parser
// ---------------------------------------------------------------------------

function extractChartTitle(titleNode: XmlNode): string {
  const tNodes = findAllDescendants(titleNode, "t");
  const fromT = tNodes.map((n) => collectText(n)).join("");
  const text = (fromT || collectText(titleNode)).replace(/\s+/g, " ").trim();
  return text;
}

const MAX_CHART_SERIES = 64;
const MAX_CHART_POINTS = 256;

function extractChartPoints(node: XmlNode, onTruncated?: () => void): Map<number, string> {
  const map = new Map<number, string>();
  const points = findAllDescendants(node, "pt");
  let seq = 0;
  for (const pt of points) {
    const idxAttr = getAttr(pt, "idx");
    const parsedIdx = idxAttr !== undefined ? Number.parseInt(idxAttr, 10) : seq;
    const idx = Number.isFinite(parsedIdx) && parsedIdx >= 0 ? parsedIdx : seq;
    seq = idx + 1;
    if (!map.has(idx) && map.size >= MAX_CHART_POINTS) {
      onTruncated?.();
      break;
    }
    const valueNode = findFirstDescendant(pt, "v") ?? findFirstDescendant(pt, "t");
    const value = (valueNode ? collectText(valueNode) : collectText(pt)).trim();
    map.set(idx, value);
  }
  if (map.size === 0) {
    const literal = findFirstDescendant(node, "v");
    if (literal) {
      const value = collectText(literal).trim();
      if (value) map.set(0, value);
    }
  }
  return map;
}

/**
 * Parses OOXML DrawingML chart XML (`chart*.xml`) into a high-fidelity Markdown data table
 * preserving chart title, series names, category caches, and numeric value caches.
 */
export function parseOoxmlChartMarkdown(chartXml: string): string {
  let doc: XmlNode;
  try {
    doc = parseXmlDocument(chartXml);
  } catch {
    return "";
  }

  const titleNode = findFirstDescendant(doc, "title");
  const title = titleNode ? extractChartTitle(titleNode) : "";

  interface SeriesData {
    readonly name: string;
    readonly categories: Map<number, string>;
    readonly values: Map<number, string>;
  }

  let chartTruncated = false;
  const markTruncated = (): void => {
    chartTruncated = true;
  };

  const seriesList: SeriesData[] = [];
  const serNodes = findAllDescendants(doc, "ser");
  if (serNodes.length > MAX_CHART_SERIES) markTruncated();
  for (let i = 0; i < Math.min(serNodes.length, MAX_CHART_SERIES); i++) {
    const ser = serNodes[i]!;
    const txNode = findFirstDescendant(ser, "tx");
    let name = "";
    if (txNode) {
      const vNode = findFirstDescendant(txNode, "v");
      const tNodes = findAllDescendants(txNode, "t");
      name = (vNode ? collectText(vNode) : tNodes.map((n) => collectText(n)).join("")).trim();
    }
    if (!name) name = `Series ${i + 1}`;

    const catNode = findFirstDescendant(ser, "cat") ?? findFirstDescendant(ser, "xVal");
    const valNode = findFirstDescendant(ser, "val") ?? findFirstDescendant(ser, "yVal");
    const categories = catNode ? extractChartPoints(catNode, markTruncated) : new Map<number, string>();
    const values = valNode ? extractChartPoints(valNode, markTruncated) : new Map<number, string>();
    seriesList.push({ name, categories, values });
  }

  const categoryKeys = new Set<number>();
  for (const s of seriesList) {
    for (const k of s.categories.keys()) categoryKeys.add(k);
  }
  const allCategoryKeys = [...categoryKeys].sort((a, b) => a - b);
  if (allCategoryKeys.length > MAX_CHART_POINTS) markTruncated();
  const sortedCategoryKeys = allCategoryKeys.slice(0, MAX_CHART_POINTS);

  const valueKeys = new Set<number>();
  for (const s of seriesList) {
    for (const k of s.values.keys()) valueKeys.add(k);
  }
  const allValueKeys = [...valueKeys].sort((a, b) => a - b);
  if (allValueKeys.length > MAX_CHART_POINTS) markTruncated();
  const sortedValueKeys = allValueKeys.slice(0, MAX_CHART_POINTS);

  const tableRows: string[][] = [];
  if (seriesList.length > 0) {
    if (sortedCategoryKeys.length > 0) {
      tableRows.push([
        "Series",
        ...sortedCategoryKeys.map((k) => {
          const label = seriesList.find((s) => s.categories.get(k))?.categories.get(k);
          return label && label.length > 0 ? label : `#${k + 1}`;
        }),
      ]);
      for (const s of seriesList) {
        tableRows.push([s.name, ...sortedCategoryKeys.map((k) => s.values.get(k) ?? "")]);
      }
    } else if (sortedValueKeys.length > 0) {
      tableRows.push(["Series", ...sortedValueKeys.map((k) => `#${k + 1}`)]);
      for (const s of seriesList) {
        tableRows.push([s.name, ...sortedValueKeys.map((k) => s.values.get(k) ?? "")]);
      }
    } else {
      tableRows.push(["Series", "Value"]);
      for (const s of seriesList) tableRows.push([s.name, ""]);
    }
  }

  const parts: string[] = [];
  if (title) parts.push(`**Chart: ${title}**`);
  if (tableRows.length > 0) {
    const table = formatMarkdownTable(tableRows);
    if (table) parts.push(table);
  }
  if (chartTruncated) parts.push("_… (chart points truncated)_");
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Excel helpers (styles, numFmt, dates, A1 references)
// ---------------------------------------------------------------------------

interface StylesState {
  readonly numFmts: Map<number, string>;
  readonly styleNumFmtIds: number[];
}

type NumFmtKind =
  | { readonly kind: "date" }
  | { readonly kind: "datetime" }
  | { readonly kind: "time" }
  | { readonly kind: "percent"; readonly decimals: number };

const BUILTIN_DATE_IDS = new Set<number>([
  14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);
const BUILTIN_TIME_IDS = new Set<number>([18, 19, 20, 21, 32, 33, 45, 46, 47]);
const BUILTIN_PERCENT_DECIMALS = new Map<number, number>([
  [9, 0],
  [10, 2],
]);

function parseStylesXml(xml: string | undefined): StylesState {
  const numFmts = new Map<number, string>();
  const styleNumFmtIds: number[] = [];
  if (!xml) return { numFmts, styleNumFmtIds };
  try {
    const doc = parseXmlDocument(xml);
    const numFmtsNode = findFirstDescendant(doc, "numFmts");
    if (numFmtsNode) {
      for (const nf of findChildren(numFmtsNode, "numFmt")) {
        const id = Number.parseInt(getAttr(nf, "numFmtId") ?? "", 10);
        const code = getAttr(nf, "formatCode");
        if (Number.isFinite(id) && code !== undefined) numFmts.set(id, code);
      }
    }
    const cellXfs = findFirstDescendant(doc, "cellXfs");
    if (cellXfs) {
      for (const xf of findChildren(cellXfs, "xf")) {
        const id = Number.parseInt(getAttr(xf, "numFmtId") ?? "0", 10);
        styleNumFmtIds.push(Number.isFinite(id) ? id : 0);
      }
    }
  } catch {
    // Malformed styles fall back to raw values.
  }
  return { numFmts, styleNumFmtIds };
}

function analyzeFormatCode(codeRaw: string): NumFmtKind | undefined {
  const code = codeRaw.trim();
  if (!code) return undefined;
  // Use the positive/primary section before any `;` section separator.
  const firstSection = code.split(";")[0] ?? code;
  let s = firstSection;
  s = s.replace(/"[^"]*"/g, "");
  s = s.replace(/\\./g, "");
  s = s.replace(/_.|\*./g, "");
  s = s.replace(/\[(?![hms]+\])[^\]]*\]/gi, "");
  s = s.replace(/\[([hms]+)\]/gi, "$1");

  if (s.includes("%")) {
    let decimals = 0;
    const m = /([0#.,]+)%/.exec(s);
    if (m && m[1]) {
      const numPart = m[1];
      const dot = numPart.indexOf(".");
      if (dot !== -1) decimals = numPart.slice(dot + 1).replace(/[^0#]/g, "").length;
    }
    return { kind: "percent", decimals: Math.min(6, Math.max(0, decimals)) };
  }

  const hasAmPm = /am\/pm|a\/p/i.test(s);
  if (hasAmPm) s = s.replace(/am\/pm|a\/p/gi, "");
  if (/general/i.test(s)) return undefined;

  const hasY = /y/i.test(s);
  const hasD = /d/i.test(s);
  const hasH = /h/i.test(s);
  const hasS = /s/i.test(s);
  const hasM = /m/i.test(s);
  if (!hasY && !hasD && !hasH && !hasS && !hasM) return undefined;

  const hasDate = hasY || hasD || (hasM && !hasH && !hasS && !hasAmPm);
  const hasTime = hasH || hasS || hasAmPm || (hasM && (hasH || hasS));
  if (hasDate && hasTime) return { kind: "datetime" };
  if (hasDate) return { kind: "date" };
  return { kind: "time" };
}

function classifyNumFmt(numFmtId: number, customCode: string | undefined): NumFmtKind | undefined {
  if (customCode !== undefined) {
    return analyzeFormatCode(customCode);
  }
  const percentDecimals = BUILTIN_PERCENT_DECIMALS.get(numFmtId);
  if (percentDecimals !== undefined) return { kind: "percent", decimals: percentDecimals };
  if (BUILTIN_DATE_IDS.has(numFmtId)) return { kind: "date" };
  if (BUILTIN_TIME_IDS.has(numFmtId)) return { kind: "time" };
  if (numFmtId === 22) return { kind: "datetime" };
  return undefined;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatExcelSerialDate(serial: number, date1904: boolean, kind: "date" | "datetime" | "time"): string {
  let adjusted = serial + (date1904 ? 1462 : 0);
  // Excel's fictional 1900-02-29 (serial 60) requires a one-day correction for serials >= 60.
  if (adjusted >= 60) adjusted -= 1;
  const totalMs = Math.round(adjusted * 86_400_000);
  const date = new Date(Date.UTC(1899, 11, 31) + totalMs);
  const year = date.getUTCFullYear();
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  const hours = pad2(date.getUTCHours());
  const minutes = pad2(date.getUTCMinutes());
  const seconds = pad2(date.getUTCSeconds());
  if (kind === "time") return `${hours}:${minutes}:${seconds}`;
  if (kind === "date") return `${year}-${month}-${day}`;
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function formatCellValue(
  raw: string,
  cellType: string | undefined,
  styleIndex: number | undefined,
  styles: StylesState,
  date1904: boolean,
): string {
  if (cellType === "b") {
    const lowered = raw.trim().toLowerCase();
    return lowered === "1" || lowered === "true" ? "TRUE" : "FALSE";
  }
  if (cellType === "e") return raw;
  if (cellType === "s" || cellType === "str" || cellType === "inlineStr" || cellType === "d") return raw;
  if (raw.trim() === "") return "";
  const num = Number(raw);
  if (Number.isFinite(num) && styleIndex !== undefined) {
    const numFmtId = styles.styleNumFmtIds[styleIndex];
    if (numFmtId !== undefined) {
      const custom = styles.numFmts.get(numFmtId);
      const kind = classifyNumFmt(numFmtId, custom);
      if (kind?.kind === "percent") {
        return `${(num * 100).toFixed(kind.decimals)}%`;
      }
      if (kind) return formatExcelSerialDate(num, date1904, kind.kind);
    }
  }
  return raw;
}

function parseCellRef(ref: string): { col: number; row: number } | undefined {
  const m = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(ref.trim());
  if (!m) return undefined;
  const letters = m[1];
  const rowRaw = m[2];
  if (!letters || !rowRaw) return undefined;
  const upper = letters.toUpperCase();
  let col = 0;
  for (let i = 0; i < upper.length; i++) {
    col = col * 26 + (upper.charCodeAt(i) - 64);
  }
  col -= 1;
  const row = Number.parseInt(rowRaw, 10);
  if (!Number.isFinite(col) || col < 0 || col > 16383 || !Number.isFinite(row) || row < 1 || row > 1_048_576) {
    return undefined;
  }
  return { col, row };
}

function columnIndexToLetters(index: number): string {
  if (!Number.isFinite(index) || index < 0 || index > 16383) return "?";
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function collectRichText(node: XmlNode): string {
  let out = "";
  const visit = (cur: XmlNode): void => {
    if (cur.kind === "text") return;
    const lower = cur.localName.toLowerCase();
    if (lower === "rph" || lower === "phoneticpr") return;
    if (lower === "t") {
      out += collectText(cur);
      return;
    }
    if (cur === node && lower === "text") {
      const hasElementChild = cur.children.some((c) => c.kind === "element");
      if (!hasElementChild) {
        out += collectText(cur);
        return;
      }
      for (const child of cur.children) {
        if (child.kind === "element") visit(child);
      }
      return;
    }
    for (const child of cur.children) {
      if (child.kind === "element") visit(child);
    }
  };
  visit(node);
  return out;
}

// ---------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------

interface XlsxSheetDef {
  readonly index: number;
  readonly name: string;
  readonly hidden: boolean;
  readonly entry: string | undefined;
}

interface ParsedSheetRow {
  readonly rowNumber: number;
  readonly cells: Map<number, string>;
}

interface ParsedSheetData {
  readonly rows: ParsedSheetRow[];
  readonly minCol: number;
  readonly maxCol: number;
}

interface CellComment {
  readonly author?: string;
  readonly text: string;
}

const MAX_SHEET_OUTPUT_COLS = 32;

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

function parseWorksheetXml(
  xml: string,
  sharedStrings: readonly string[],
  styles: StylesState,
  date1904: boolean,
  options: NormalizedReadDocumentOptions,
): ParsedSheetData {
  const doc = parseXmlDocument(xml);
  const sheetData = findFirstDescendant(doc, "sheetData");
  const rows: ParsedSheetRow[] = [];
  let minCol = Number.POSITIVE_INFINITY;
  let maxCol = -1;
  if (!sheetData) return { rows, minCol: 0, maxCol: -1 };

  const sharedFormulas = new Map<string, { row: number; col: number; formula: string }>();
  let implicitRow = 0;
  for (const rowNode of findChildren(sheetData, "row")) {
    const rowAttr = getAttr(rowNode, "r");
    const parsedRow = rowAttr !== undefined ? Number.parseInt(rowAttr, 10) : implicitRow + 1;
    const rowNumber = Number.isFinite(parsedRow) && parsedRow > 0 ? parsedRow : implicitRow + 1;
    implicitRow = rowNumber;

    const cells = new Map<number, string>();
    let implicitCol = 0;
    for (const cellNode of findChildren(rowNode, "c")) {
      const refAttr = getAttr(cellNode, "r");
      const ref = refAttr ? parseCellRef(refAttr) : undefined;
      const col = ref ? ref.col : implicitCol;
      implicitCol = col + 1;

      const cellType = getAttr(cellNode, "t");
      const styleAttr = getAttr(cellNode, "s");
      const styleIndex = styleAttr !== undefined ? Number.parseInt(styleAttr, 10) : undefined;

      const formulaNode = findChildren(cellNode, "f")[0];
      let formulaRaw = formulaNode ? collectText(formulaNode).trim() : "";
      const formulaType = formulaNode ? getAttr(formulaNode, "t") : undefined;
      const formulaSi = formulaNode ? getAttr(formulaNode, "si") : undefined;
      if (formulaType === "shared" && formulaSi !== undefined) {
        if (formulaRaw) {
          sharedFormulas.set(formulaSi, { row: rowNumber, col, formula: formulaRaw });
        } else {
          const master = sharedFormulas.get(formulaSi);
          if (master) {
            formulaRaw = shiftSharedFormula(master.formula, rowNumber - master.row, col - master.col);
          }
        }
      }

      const valueNode = findChildren(cellNode, "v")[0];
      let rawValue = valueNode ? collectText(valueNode) : "";
      if (cellType === "inlineStr") {
        const isNode = findFirstDescendant(cellNode, "is");
        rawValue = isNode ? collectRichText(isNode) : rawValue;
      } else if (cellType === "s") {
        const idx = Number.parseInt(rawValue.trim(), 10);
        rawValue = Number.isFinite(idx) ? (sharedStrings[idx] ?? "") : "";
      }

      const formatted = formatCellValue(
        rawValue,
        cellType,
        styleIndex !== undefined && Number.isFinite(styleIndex) ? styleIndex : undefined,
        styles,
        date1904,
      );
      let display = formatted;
      if (options.includeFormulas && formulaRaw) {
        const formula = formulaRaw.replace(/^=/, "");
        display = formatted ? `${formatted} [=${formula}]` : `[=${formula}]`;
      }
      if (display.length > 0) {
        cells.set(col, display);
        if (col < minCol) minCol = col;
        if (col > maxCol) maxCol = col;
      }
    }

    if (cells.size > 0) {
      rows.push({ rowNumber, cells });
    }
  }

  if (rows.length === 0) return { rows, minCol: 0, maxCol: -1 };
  return { rows, minCol, maxCol };
}

async function loadSheetComments(
  zip: ZipArchiveReader,
  sheetEntry: string,
  sheetIndex: number,
): Promise<Map<string, CellComment>> {
  const result = new Map<string, CellComment>();
  const rels = await loadRelationships(zip, sheetEntry);
  const targets: string[] = [];
  for (const rel of rels.list) {
    const low = `${rel.type} ${rel.rawTarget}`.toLowerCase();
    if (low.includes("comment") && rel.target) {
      const actual = actualEntry(zip, rel.target);
      if (actual) targets.push(actual);
    }
  }
  if (targets.length === 0) {
    for (const candidate of [
      `xl/comments${sheetIndex}.xml`,
      `xl/threadedComments/threadedComment${sheetIndex}.xml`,
    ]) {
      const actual = actualEntry(zip, candidate);
      if (actual) targets.push(actual);
    }
  }
  if (targets.length === 0) return result;

  // Author display names for threaded comments live in xl/persons/person.xml.
  const personNames = new Map<string, string>();
  const personXml = await readOptionalEntryText(zip, "xl/persons/person.xml");
  if (personXml) {
    try {
      const personDoc = parseXmlDocument(personXml);
      for (const p of findAllDescendantsByLower(personDoc, "person")) {
        const id = getAttr(p, "id");
        const name = getAttr(p, "displayName", "displayname");
        if (id && name) personNames.set(id, name);
      }
    } catch {
      // ignore person metadata failures
    }
  }

  for (const target of targets) {
    let xml: string;
    try {
      xml = await zip.readEntryText(target);
    } catch {
      continue;
    }
    const doc = parseXmlDocument(xml);
    const authors: string[] = [];
    const authorsNode = findFirstDescendantByLower(doc, "authors");
    if (authorsNode) {
      for (const authorNode of findChildren(authorsNode, "author")) {
        authors.push(collectText(authorNode).trim());
      }
    }

    for (const commentNode of findAllDescendantsByLower(doc, "comment")) {
      const ref = getAttr(commentNode, "ref");
      if (!ref) continue;
      const authorIdRaw = getAttr(commentNode, "authorId", "authorid");
      const authorId = authorIdRaw !== undefined ? Number.parseInt(authorIdRaw, 10) : undefined;
      const author = authorId !== undefined && Number.isFinite(authorId) ? authors[authorId] : undefined;
      const textNode = findFirstDescendantByLower(commentNode, "text");
      const text = (textNode ? collectRichText(textNode) : collectText(commentNode)).replace(/\s+/g, " ").trim();
      if (!text && !author) continue;
      result.set(ref, {
        ...(author ? { author } : {}),
        text,
      });
    }

    for (const commentNode of findAllDescendantsByLower(doc, "threadedcomment")) {
      const ref = getAttr(commentNode, "ref");
      if (!ref) continue;
      const personId = getAttr(commentNode, "personId", "personid");
      const author = personId ? personNames.get(personId) : undefined;
      const textNode = findFirstDescendantByLower(commentNode, "text");
      const text = (textNode ? collectRichText(textNode) : collectText(commentNode)).replace(/\s+/g, " ").trim();
      if (!text && !author) continue;
      result.set(ref, {
        ...(author ? { author } : {}),
        text,
      });
    }
  }
  return result;
}

interface StoredChart {
  readonly entry: string;
  readonly markdown: string;
}

async function loadSheetCharts(zip: ZipArchiveReader, sheetEntry: string): Promise<StoredChart[]> {
  const sheetRels = await loadRelationships(zip, sheetEntry);
  const drawingTargets: string[] = [];
  const directChartTargets: string[] = [];
  for (const rel of sheetRels.list) {
    if (!rel.target) continue;
    const lowType = rel.type.toLowerCase();
    if (lowType.endsWith("/drawing") || /\/drawings\//i.test(rel.target)) {
      const actual = actualEntry(zip, rel.target);
      if (actual && !drawingTargets.includes(actual)) drawingTargets.push(actual);
    } else if (lowType.endsWith("/chart") || /\/charts\/chart/i.test(rel.target)) {
      const actual = actualEntry(zip, rel.target);
      if (actual && !directChartTargets.includes(actual)) directChartTargets.push(actual);
    }
  }

  const charts: StoredChart[] = [];
  const seenCharts = new Set<string>();
  const chartTargets: string[] = [...directChartTargets];
  for (const drawing of drawingTargets) {
    const drawingRels = await loadRelationships(zip, drawing);
    for (const rel of drawingRels.list) {
      if (!rel.target) continue;
      const lowType = rel.type.toLowerCase();
      if (!lowType.endsWith("/chart") && !/\/charts\/chart/i.test(rel.target)) continue;
      const actual = actualEntry(zip, rel.target);
      if (actual && !chartTargets.includes(actual)) chartTargets.push(actual);
    }
  }
  for (const actual of chartTargets) {
    if (seenCharts.has(actual)) continue;
    seenCharts.add(actual);
    try {
      const chartXml = await zip.readEntryText(actual);
      const markdown = parseOoxmlChartMarkdown(chartXml);
      if (markdown) charts.push({ entry: actual, markdown });
    } catch {
      // skip unreadable chart
    }
  }
  return charts;
}

function buildSheetDimensionLine(firstRow: number, lastRow: number, count: number, minCol: number, maxCol: number): string {
  const firstLetter = columnIndexToLetters(minCol);
  const lastLetter = columnIndexToLetters(Math.max(minCol, maxCol));
  return `rows: ${firstRow}..${lastRow} (${count} non-empty), cols: ${firstLetter}..${lastLetter}`;
}

function renderXlsxSheetMarkdown(
  data: ParsedSheetData,
  selectedRows: readonly ParsedSheetRow[],
  maxCol: number,
  warnings: string[],
): string {
  if (data.rows.length === 0) return "(empty sheet)";
  const firstRow = data.rows[0]!.rowNumber;
  const lastRow = data.rows[data.rows.length - 1]!.rowNumber;
  const lines: string[] = [buildSheetDimensionLine(firstRow, lastRow, data.rows.length, data.minCol, maxCol)];
  if (selectedRows.length === 0) {
    lines.push("(no rows in requested range)");
    return lines.join("\n");
  }
  const span = maxCol - data.minCol + 1;
  const colIndices: number[] = [];
  if (span <= MAX_SHEET_OUTPUT_COLS) {
    for (let i = 0; i < span; i++) colIndices.push(data.minCol + i);
  } else {
    const populatedSet = new Set<number>();
    for (const row of selectedRows) {
      for (const [colIdx, val] of row.cells) {
        if (val.trim().length > 0) populatedSet.add(colIdx);
      }
    }
    if (populatedSet.size === 0) {
      for (const row of data.rows) {
        for (const [colIdx, val] of row.cells) {
          if (val.trim().length > 0) populatedSet.add(colIdx);
        }
      }
    }
    const sortedPopulated = [...populatedSet].sort((a, b) => a - b);
    if (sortedPopulated.length > 0) {
      colIndices.push(...sortedPopulated.slice(0, MAX_SHEET_OUTPUT_COLS));
      if (sortedPopulated.length > MAX_SHEET_OUTPUT_COLS) {
        warnings.push(
          `Sheet table truncated to first ${MAX_SHEET_OUTPUT_COLS} populated columns (${sortedPopulated.length} populated columns across ${span} column span)`,
        );
      }
    } else {
      for (let i = 0; i < MAX_SHEET_OUTPUT_COLS; i++) colIndices.push(data.minCol + i);
      warnings.push(`Sheet table truncated to first ${MAX_SHEET_OUTPUT_COLS} columns (${span} columns present)`);
    }
  }
  const headerCols = colIndices.map((colIdx) => columnIndexToLetters(colIdx));
  const tableRows: string[][] = [headerCols];
  for (const row of selectedRows) {
    tableRows.push(colIndices.map((c) => row.cells.get(c) ?? ""));
  }
  lines.push(formatMarkdownTable(tableRows));
  return lines.join("\n");
}

async function readXlsxDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const core = await readCoreProps(zip);
  const workbookActual = actualEntry(zip, "xl/workbook.xml") ?? "xl/workbook.xml";
  const workbookXml = await zip.readEntryText(workbookActual);
  const workbookDoc = parseXmlDocument(workbookXml);
  const workbookPr = findFirstDescendant(workbookDoc, "workbookPr");
  const date1904Raw = workbookPr ? getAttr(workbookPr, "date1904") : undefined;
  const date1904 = date1904Raw === "1" || (date1904Raw ?? "").toLowerCase() === "true";

  const workbookRels = await loadRelationships(zip, "xl/workbook.xml");
  const sheetsNode = findFirstDescendant(workbookDoc, "sheets");
  const sheetEls = sheetsNode ? findChildren(sheetsNode, "sheet") : [];
  const sheetDefs: XlsxSheetDef[] = [];
  for (let i = 0; i < sheetEls.length; i++) {
    const node = sheetEls[i]!;
    const name = getAttr(node, "name") ?? `Sheet${i + 1}`;
    const rid = getAttr(node, "r:id", "id");
    const rel = rid ? workbookRels.byId.get(rid) : undefined;
    const target = rel?.target;
    const entry = target ? actualEntry(zip, target) : undefined;
    const state = (getAttr(node, "state") ?? "").toLowerCase();
    const hidden = state === "hidden" || state === "veryhidden";
    sheetDefs.push({ index: i + 1, name, hidden, entry });
  }

  const selection = selectSheetDefs(sheetDefs, options.sheets);
  const warnings = [...selection.warnings];

  const sharedStrings: string[] = [];
  const sharedXml = await readOptionalEntryText(zip, "xl/sharedStrings.xml");
  if (sharedXml) {
    try {
      const ssDoc = parseXmlDocument(sharedXml);
      for (const si of findAllDescendantsByLower(ssDoc, "si")) {
        sharedStrings.push(collectRichText(si));
      }
    } catch {
      // malformed shared strings simply yield empty lookups
    }
  }

  const styles = parseStylesXml(await readOptionalEntryText(zip, "xl/styles.xml"));
  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled && options.mode !== "toc");

  const maxRowsRaw = options.maxRows > 0 ? options.maxRows : DEFAULT_SHEET_MAX_ROWS;
  const maxRows = Math.max(1, Math.min(HARD_SHEET_MAX_ROWS, maxRowsRaw));
  const rowOffset = Math.max(1, options.rowOffset);

  const summaries: DocumentSheetSummary[] = [];
  const sections: string[] = [];
  let anyMoreRows = false;

  for (const def of selection.selected) {
    let data: ParsedSheetData = { rows: [], minCol: 0, maxCol: -1 };
    if (def.entry) {
      try {
        const xml = await zip.readEntryText(def.entry);
        data = parseWorksheetXml(xml, sharedStrings, styles, date1904, options);
      } catch (err) {
        zip.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to read sheet '${def.name}': ${msg}`);
      }
    } else {
      warnings.push(`Worksheet entry missing for sheet '${def.name}'`);
    }

    if (options.mode === "toc") {
      summaries.push({
        index: def.index,
        name: def.name,
        ...(def.hidden ? { hidden: true } : {}),
        totalRows: data.rows.length,
        totalCols: data.rows.length > 0 ? data.maxCol - data.minCol + 1 : 0,
      });
      if (data.rows.length === 0) {
        sections.push(`- **${def.name}**${def.hidden ? " (hidden)" : ""}: empty sheet`);
      } else {
        const firstRow = data.rows[0]!.rowNumber;
        const lastRow = data.rows[data.rows.length - 1]!.rowNumber;
        sections.push(
          `- **${def.name}**${def.hidden ? " (hidden)" : ""}: rows ${firstRow}..${lastRow} (${data.rows.length} non-empty), cols ${columnIndexToLetters(data.minCol)}..${columnIndexToLetters(data.maxCol)} (${data.maxCol - data.minCol + 1} cols)`,
        );
      }
      continue;
    }

    const startIndex = rowOffset - 1;
    const selectedRows = data.rows.slice(startIndex, startIndex + maxRows);
    const hasMore = data.rows.length > startIndex + selectedRows.length;
    if (hasMore) anyMoreRows = true;

    const returnedRows = selectedRows.length > 0
      ? `${startIndex + 1}-${startIndex + selectedRows.length} of ${data.rows.length}`
      : `0 of ${data.rows.length}`;
    summaries.push({
      index: def.index,
      name: def.name,
      ...(def.hidden ? { hidden: true } : {}),
      totalRows: data.rows.length,
      totalCols: data.rows.length > 0 ? data.maxCol - data.minCol + 1 : 0,
      returnedRows,
    });

    const sheetParts: string[] = [];
    sheetParts.push(`## Sheet: ${def.name}${def.hidden ? " (hidden)" : ""}`);
    sheetParts.push(renderXlsxSheetMarkdown(data, selectedRows, data.maxCol, warnings));

    if (def.entry && options.includeNotesAndComments) {
      try {
        const comments = await loadSheetComments(zip, def.entry, def.index);
        if (comments.size > 0) {
          const lines = [...comments.entries()].map(([ref, c]) => {
            const authorPart = c.author ? ` (${c.author})` : "";
            return `- ${ref}${authorPart}: ${c.text}`;
          });
          sheetParts.push(`**Cell Comments:**\n${lines.join("\n")}`);
        }
      } catch (err) {
        zip.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to read comments for sheet '${def.name}': ${msg}`);
      }
    }

    if (def.entry) {
      try {
        const charts = await loadSheetCharts(zip, def.entry);
        for (const chart of charts) {
          sheetParts.push(`**Chart (${chart.entry})**\n\n${chart.markdown}`);
        }
      } catch (err) {
        zip.throwIfAborted();
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to read charts for sheet '${def.name}': ${msg}`);
      }
    }

    sections.push(sheetParts.join("\n\n"));
  }

  // Collect workbook-level embedded raster images from xl/media/* when visual/hybrid is requested.
  if (mediaEnabled && options.mode !== "toc") {
    for (const entry of zip.listEntries()) {
      if (entry.isDirectory) continue;
      if (!/^xl\/media\//i.test(entry.name)) continue;
      if (!/\.(?:png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(entry.name)) continue;
      collector.assign(entry.name);
      if (collector.anchorCount >= HARD_MAX_VISUAL_IMAGES) break;
    }
    await collector.extractAll();
    if (collector.anchorCount > 0) {
      const lines = collector.describeAnchors().map((item) => `- ${item}`);
      sections.push(`**Embedded Images:**\n${lines.join("\n")}`);
    }
  }

  let markdown: string;
  if (options.mode === "toc") {
    const lines: string[] = [];
    if (core.title) lines.push(`# ${core.title}`);
    if (core.author) lines.push(`Author: ${core.author}`);
    lines.push(`## Sheets (${selection.selected.length} of ${sheetDefs.length})`);
    sections.forEach((line) => lines.push(line));
    markdown = lines.join("\n\n");
  } else {
    markdown = sections.join("\n\n");
    if (!markdown) markdown = "(workbook contains no selected sheets)";
  }

  return {
    format: "xlsx",
    mimeType: formatToMimeType("xlsx"),
    ...(core.title ? { title: core.title } : {}),
    ...(core.author ? { author: core.author } : {}),
    sheets: summaries,
    ...(anyMoreRows && options.mode !== "toc" ? { nextRowOffset: rowOffset + maxRows } : {}),
    markdown,
    ...buildEmbeddedMediaOutput(collector),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ---------------------------------------------------------------------------
// DOCX
// ---------------------------------------------------------------------------

interface WordComment {
  readonly id: string;
  readonly author?: string;
  readonly date?: string;
  readonly text: string;
}

function extractWordFlowText(node: XmlNode): string {
  let out = "";
  const visit = (cur: XmlNode): void => {
    if (cur.kind === "text") {
      out += cur.text;
      return;
    }
    const ln = cur.localName;
    if (ln === "tab") {
      out += "\t";
      return;
    }
    if (ln === "br" || ln === "cr") {
      out += "\n";
      return;
    }
    if (ln === "p") {
      if (out.length > 0 && !out.endsWith("\n")) out += "\n";
    }
    for (const child of cur.children) visit(child);
    if (ln === "p" && !out.endsWith("\n")) out += "\n";
  };
  for (const child of node.children) visit(child);
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
}

async function parseWordComments(zip: ZipArchiveReader): Promise<Map<string, WordComment>> {
  const out = new Map<string, WordComment>();
  const xml = await readOptionalEntryText(zip, "word/comments.xml");
  if (!xml) return out;
  try {
    const doc = parseXmlDocument(xml);
    for (const node of findAllDescendantsByLower(doc, "comment")) {
      const id = getAttr(node, "w:id", "id");
      if (!id) continue;
      const author = getAttr(node, "w:author", "author");
      const date = getAttr(node, "w:date", "date");
      const text = extractWordFlowText(node).replace(/\s+/g, " ").trim();
      out.set(id, {
        id,
        ...(author ? { author } : {}),
        ...(date ? { date } : {}),
        text,
      });
    }
  } catch {
    // malformed comments are ignored
  }
  return out;
}

async function parseWordNotes(zip: ZipArchiveReader, entry: string, tagLower: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const xml = await readOptionalEntryText(zip, entry);
  if (!xml) return out;
  try {
    const doc = parseXmlDocument(xml);
    for (const node of findAllDescendantsByLower(doc, tagLower)) {
      const id = getAttr(node, "w:id", "id");
      if (!id || id.startsWith("-") || id === "0") continue;
      const text = extractWordFlowText(node).replace(/\s+/g, " ").trim();
      if (text) out.set(id, text);
    }
  } catch {
    // malformed notes are ignored
  }
  return out;
}

function parseWordHeadingLevel(styleVal: string): number | undefined {
  const v = styleVal.trim();
  if (!v) return undefined;
  const m = /^Heading\s*([1-6])$/i.exec(v);
  if (m && m[1]) return Number.parseInt(m[1], 10);
  if (/^[1-6]$/.test(v)) return Number.parseInt(v, 10);
  if (/^title$/i.test(v)) return 1;
  if (/^subtitle$/i.test(v)) return 2;
  return undefined;
}

interface WordRunFormatting {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly code: boolean;
}

function getWordRunFormatting(runNode: XmlNode): WordRunFormatting {
  const rPr = findChildren(runNode, "rPr")[0];
  if (!rPr) return { bold: false, italic: false, code: false };
  const boolProp = (name: string): boolean => {
    const node = findChildren(rPr, name)[0];
    if (!node) return false;
    const val = getAttr(node, "w:val", "val");
    if (val === undefined) return true;
    const low = val.toLowerCase();
    return low !== "0" && low !== "false" && low !== "none";
  };
  let code = false;
  const rStyle = findChildren(rPr, "rStyle")[0];
  if (rStyle) {
    const val = (getAttr(rStyle, "w:val", "val") ?? "").toLowerCase();
    if (val.includes("code") || val.includes("verbatim")) code = true;
  }
  const rFonts = findChildren(rPr, "rFonts")[0];
  if (rFonts) {
    const font = (getAttr(rFonts, "w:ascii", "ascii") ?? getAttr(rFonts, "w:hAnsi", "hAnsi") ?? "").toLowerCase();
    if (
      font.includes("consolas") ||
      font.includes("courier") ||
      font.includes("menlo") ||
      font.includes("monaco") ||
      font.includes("mono")
    ) {
      code = true;
    }
  }
  return {
    bold: boolProp("b"),
    italic: boolProp("i"),
    code,
  };
}

function wrapWordMarkdownFormatting(text: string, fmt: WordRunFormatting): string {
  if (!text) return text;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!m) return text;
  const lead = m[1] ?? "";
  const core = m[2] ?? "";
  const trail = m[3] ?? "";
  if (!core) return text;
  let wrapped = core;
  if (fmt.code) {
    wrapped = `\`${wrapped}\``;
  } else {
    if (fmt.italic) wrapped = `*${wrapped}*`;
    if (fmt.bold) wrapped = `**${wrapped}**`;
  }
  return `${lead}${wrapped}${trail}`;
}

interface DocxContext {
  readonly zip: ZipArchiveReader;
  readonly rels: RelationshipMap;
  readonly comments: Map<string, WordComment>;
  readonly chartMarkdown: Map<string, string>;
  readonly collector: MediaCollector;
  readonly includeNotes: boolean;
  readonly commentSeen: Set<string>;
}

async function readDocxDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const core = await readCoreProps(zip);
  const rels = await loadRelationships(zip, "word/document.xml");
  const comments = options.includeNotesAndComments ? await parseWordComments(zip) : new Map<string, WordComment>();
  const footnotes = options.includeNotesAndComments
    ? await parseWordNotes(zip, "word/footnotes.xml", "footnote")
    : new Map<string, string>();
  const endnotes = options.includeNotesAndComments
    ? await parseWordNotes(zip, "word/endnotes.xml", "endnote")
    : new Map<string, string>();

  const headerTexts: string[] = [];
  const footerTexts: string[] = [];
  for (const rel of rels.list) {
    if (!rel.target) continue;
    const lowType = rel.type.toLowerCase();
    const isHeader = lowType.endsWith("/header");
    const isFooter = lowType.endsWith("/footer");
    if (!isHeader && !isFooter) continue;
    const actual = actualEntry(zip, rel.target);
    if (!actual) continue;
    try {
      const xml = await zip.readEntryText(actual);
      const partDoc = parseXmlDocument(xml);
      const text = extractWordFlowText(partDoc).replace(/\s+/g, " ").trim();
      if (!text) continue;
      if (isHeader) headerTexts.push(text);
      else footerTexts.push(text);
    } catch {
      zip.throwIfAborted();
      // malformed header/footer parts are ignored
    }
  }

  const chartMarkdown = new Map<string, string>();
  for (const rel of rels.list) {
    if (!rel.target) continue;
    const lowType = rel.type.toLowerCase();
    if (!lowType.endsWith("/chart") && !/\/charts\/chart/i.test(rel.target)) continue;
    if (chartMarkdown.has(rel.target)) continue;
    const actual = actualEntry(zip, rel.target);
    if (!actual) continue;
    try {
      const xml = await zip.readEntryText(actual);
      const md = parseOoxmlChartMarkdown(xml);
      if (md) chartMarkdown.set(rel.target, md);
    } catch {
      zip.throwIfAborted();
      // skip unreadable chart
    }
  }

  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled && options.mode !== "toc");
  const ctx: DocxContext = {
    zip,
    rels,
    comments,
    chartMarkdown,
    collector,
    includeNotes: options.includeNotesAndComments,
    commentSeen: new Set<string>(),
  };

  const imageAnchorFromRid = (rid: string): string | undefined => {
    const rel = ctx.rels.byId.get(rid);
    const target = rel?.target;
    if (!target) {
      const external = rel?.external ? rel.rawTarget : undefined;
      return external;
    }
    const actual = actualEntry(ctx.zip, target) ?? target;
    const index = ctx.collector.assign(actual);
    return `[Embedded Image #${index}: ${actual}]`;
  };

  const renderCommentMarker = (node: XmlNode): string => {
    if (!ctx.includeNotes) return "";
    const id = getAttr(node, "w:id", "id");
    if (!id) return "";
    if (ctx.commentSeen.has(id)) return "";
    ctx.commentSeen.add(id);
    const comment = ctx.comments.get(id);
    if (!comment) return `[Comment #${id}]`;
    const authorPart = comment.author ? ` (${comment.author})` : "";
    const textPart = comment.text ? `: ${comment.text}` : "";
    return `[Comment #${id}${authorPart}${textPart}]`;
  };

  const renderDrawingOrPict = (node: XmlNode): string => {
    const segments: string[] = [];
    const visit = (cur: XmlNode): void => {
      if (cur.kind !== "element") return;
      const ln = cur.localName;
      if (ln === "chart") {
        const rid = getAttr(cur, "r:id", "id");
        if (rid) {
          const rel = ctx.rels.byId.get(rid);
          const md = rel?.target ? ctx.chartMarkdown.get(rel.target) : undefined;
          if (md) {
            segments.push(`\n\n${md}\n\n`);
            return;
          }
        }
      }
      if (ln === "blip") {
        const rid = getAttr(cur, "r:embed", "embed", "r:id", "id");
        if (rid) {
          const anchor = imageAnchorFromRid(rid);
          if (anchor) {
            segments.push(anchor);
            return;
          }
        }
      }
      if (ln === "imagedata") {
        const rid = getAttr(cur, "r:id", "id");
        if (rid) {
          const anchor = imageAnchorFromRid(rid);
          if (anchor) {
            segments.push(anchor);
            return;
          }
        }
      }
      for (const child of unwrapAlternateContent(cur.children)) visit(child);
    };
    visit(node);
    return segments.join("");
  };

  function renderRunNode(runNode: XmlNode, deleted: boolean): string {
    const parts: string[] = [];
    for (const child of unwrapAlternateContent(runNode.children)) {
      if (child.kind !== "element") continue;
      const ln = child.localName;
      if (ln === "t") {
        parts.push(collectText(child));
      } else if (ln === "delText") {
        if (deleted) parts.push(collectText(child));
      } else if (ln === "tab") {
        parts.push("\t");
      } else if (ln === "br" || ln === "cr") {
        parts.push("\n");
      } else if (ln === "noBreakHyphen") {
        parts.push("-");
      } else if (ln === "drawing" || ln === "pict" || ln === "object") {
        parts.push(renderDrawingOrPict(child));
      } else if (ln === "commentReference") {
        parts.push(renderCommentMarker(child));
      } else if (ln === "commentRangeStart") {
        parts.push(renderCommentMarker(child));
      } else if (ln === "rPr" || ln === "instrText" || ln === "delInstrText" || ln === "rPrChange") {
        // ignore formatting/instruction metadata
      } else if (ln === "softHyphen" || ln === "bookmarkStart" || ln === "bookmarkEnd") {
        // ignore
      } else if (child.children.length > 0) {
        parts.push(renderInline(child, deleted));
      }
    }
    let text = parts.join("");
    if (deleted) return text;
    // Avoid wrapping synthetic anchors / chart tables in bold/italic markers.
    if (text.includes("[Embedded Image") || text.includes("[Comment #") || text.includes("**Chart:")) {
      return text;
    }
    text = wrapWordMarkdownFormatting(text, getWordRunFormatting(runNode));
    return text;
  }

  function renderHyperlink(node: XmlNode, deleted: boolean): string {
    const inner = unwrapAlternateContent(node.children)
      .map((c) => (c.kind === "element" ? renderInline(c, deleted) : ""))
      .join("");
    const rid = getAttr(node, "r:id", "id");
    const anchor = getAttr(node, "w:anchor", "anchor");
    let href: string | undefined;
    if (rid) {
      const rel = ctx.rels.byId.get(rid);
      if (rel) href = rel.external ? rel.rawTarget : rel.target ?? rel.rawTarget;
    }
    if (!href && anchor) href = `#${anchor}`;
    if (!href) return inner;
    const label = inner.trim() ? inner : href;
    return `[${label}](${href})`;
  }

  function renderInline(node: XmlNode, deleted: boolean): string {
    if (node.kind === "text") return "";
    const ln = node.localName;
    if (ln === "r") return renderRunNode(node, deleted);
    if (ln === "hyperlink") return renderHyperlink(node, deleted);
    if (ln === "ins") {
      const inner = unwrapAlternateContent(node.children).map((c) => renderInline(c, deleted)).join("");
      if (!ctx.includeNotes || deleted) return inner;
      const trimmed = inner.trim();
      return trimmed ? `{++${trimmed}++}` : inner;
    }
    if (ln === "del") {
      const inner = unwrapAlternateContent(node.children).map((c) => renderInline(c, true)).join("");
      if (!ctx.includeNotes) return "";
      const trimmed = inner.trim();
      return trimmed ? `{--${trimmed}--}` : inner;
    }
    if (ln === "commentRangeStart" || ln === "commentReference") {
      return ctx.includeNotes ? renderCommentMarker(node) : "";
    }
    if (ln === "commentRangeEnd") return "";
    if (ln === "drawing" || ln === "pict" || ln === "object") return renderDrawingOrPict(node);
    if (ln === "tab") return "\t";
    if (ln === "br" || ln === "cr") return "\n";
    if (ln === "pPr" || ln === "rPr" || ln === "bookmarkStart" || ln === "bookmarkEnd" || ln === "proofErr") {
      return "";
    }
    if (ln === "sdt") {
      const content = findFirstDescendant(node, "sdtContent");
      return content ? unwrapAlternateContent(content.children).map((c) => renderInline(c, deleted)).join("") : "";
    }
    return unwrapAlternateContent(node.children).map((c) => renderInline(c, deleted)).join("");
  }

  const renderParagraphText = (pNode: XmlNode): string => {
    const parts: string[] = [];
    for (const child of unwrapAlternateContent(pNode.children)) {
      if (child.kind !== "element") continue;
      if (child.localName === "pPr") continue;
      parts.push(renderInline(child, false));
    }
    return parts.join("");
  };

  const headingInfo = (pNode: XmlNode): { level?: number; isList: boolean; ilvl: number } => {
    const pPr = findChildren(pNode, "pPr")[0];
    let level: number | undefined;
    let isList = false;
    let ilvl = 0;
    if (pPr) {
      const pStyle = findChildren(pPr, "pStyle")[0] ?? findFirstDescendant(pPr, "pStyle");
      if (pStyle) {
        const styleVal = getAttr(pStyle, "w:val", "val") ?? "";
        level = parseWordHeadingLevel(styleVal);
      }
      const outlineLvl = findChildren(pPr, "outlineLvl")[0] ?? findFirstDescendant(pPr, "outlineLvl");
      if (level === undefined && outlineLvl) {
        const v = Number.parseInt(getAttr(outlineLvl, "w:val", "val") ?? "", 10);
        if (Number.isFinite(v) && v >= 0 && v <= 5) level = v + 1;
      }
      if (findFirstDescendant(pPr, "numPr")) {
        isList = true;
        const ilvlNode = findFirstDescendant(pPr, "ilvl");
        if (ilvlNode) {
          const v = Number.parseInt(getAttr(ilvlNode, "w:val", "val") ?? "0", 10);
          if (Number.isFinite(v) && v >= 0) ilvl = Math.min(v, 8);
        }
      }
    }
    return { ...(level !== undefined ? { level } : {}), isList, ilvl };
  };

  const outline: DocumentOutlineItem[] = [];
  const blocks: string[] = [];
  let tableCount = 0;

  const renderWordTable = (tblNode: XmlNode): string => {
    const tableRows: string[][] = [];
    const trNodes = unwrapAlternateContent(tblNode.children).filter(
      (c): c is XmlNode => c.kind === "element" && c.localName === "tr",
    );
    for (const tr of trNodes) {
      const cells: string[] = [];
      const tcNodes = unwrapAlternateContent(tr.children).filter(
        (c): c is XmlNode => c.kind === "element" && c.localName === "tc",
      );
      for (const tc of tcNodes) {
        const tcPr = findChildren(tc, "tcPr")[0];
        let span = 1;
        if (tcPr) {
          const gs = findChildren(tcPr, "gridSpan")[0] ?? findFirstDescendant(tcPr, "gridSpan");
          if (gs) {
            const v = Number.parseInt(getAttr(gs, "w:val", "val") ?? "1", 10);
            if (Number.isFinite(v) && v > 0) span = Math.min(v, 64);
          }
        }
        const pTexts: string[] = [];
        const collectCell = (node: XmlNode): void => {
          for (const child of unwrapAlternateContent(node.children)) {
            if (child.kind !== "element") continue;
            const ln = child.localName;
            if (ln === "p") {
              const t = renderParagraphText(child).replace(/\s+/g, " ").trim();
              if (t) pTexts.push(t);
            } else if (ln === "tbl") {
              const nested = renderWordTable(child);
              if (nested) pTexts.push(nested);
            } else if (ln === "tcPr" || ln === "sdtPr") {
              continue;
            } else if (ln === "sdt") {
              const content = findFirstDescendant(child, "sdtContent");
              if (content) collectCell(content);
            } else if (child.children.length > 0) {
              collectCell(child);
            }
          }
        };
        collectCell(tc);
        const cellText = pTexts.join(" ").replace(/\s+/g, " ").trim();
        cells.push(cellText);
        for (let k = 1; k < span; k++) cells.push("");
      }
      if (cells.some((c) => c.length > 0)) tableRows.push(cells);
    }
    return tableRows.length > 0 ? formatMarkdownTable(tableRows) : "";
  };

  const appendParagraph = (pNode: XmlNode): void => {
    const info = headingInfo(pNode);
    const rawText = renderParagraphText(pNode);
    const text = rawText.replace(/[ \t]+\n/g, "\n").trim();
    if (!text) return;
    if (info.level !== undefined) {
      const level = Math.max(1, Math.min(6, info.level));
      const plain = text
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\{\+\+([\s\S]*?)\+\+\}/g, "$1")
        .replace(/\{--[\s\S]*?--\}/g, "")
        .replace(/\[Comment[^\]]*\]/g, "")
        .trim();
      if (plain) outline.push({ title: plain, level });
      blocks.push(`${"#".repeat(level)} ${text}`);
      return;
    }
    if (info.isList) {
      const indent = "  ".repeat(info.ilvl);
      blocks.push(`${indent}- ${text}`);
      return;
    }
    blocks.push(text);
  };

  const walkBody = (container: XmlNode, currentBlocks: string[]): void => {
    for (const child of unwrapAlternateContent(container.children)) {
      if (child.kind !== "element") continue;
      const ln = child.localName;
      if (ln === "p") {
        appendParagraph(child);
      } else if (ln === "tbl") {
        const md = renderWordTable(child);
        if (md) {
          currentBlocks.push(md);
          tableCount += 1;
        }
      } else if (ln === "sdt") {
        const content = findFirstDescendant(child, "sdtContent");
        if (content) walkBody(content, currentBlocks);
      } else if (ln === "ins" || ln === "del") {
        if (ln === "del" && !ctx.includeNotes) continue;
        walkBody(child, currentBlocks);
      } else if (ln === "customXml" || ln === "smartTag") {
        walkBody(child, currentBlocks);
      }
    }
  };

  const documentXml = await zip.readEntryText(actualEntry(zip, "word/document.xml") ?? "word/document.xml");
  const documentDoc = parseXmlDocument(documentXml);
  const bodyNode = findFirstDescendant(documentDoc, "body");
  if (bodyNode) walkBody(bodyNode, blocks);

  if (headerTexts.length > 0) {
    for (const text of [...new Set(headerTexts)]) blocks.push(`**Header:** ${text}`);
  }
  if (footerTexts.length > 0) {
    for (const text of [...new Set(footerTexts)]) blocks.push(`**Footer:** ${text}`);
  }

  if (options.includeNotesAndComments) {
    if (footnotes.size > 0) {
      const lines = [...footnotes.entries()].map(([id, text]) => `- [${id}]: ${text}`);
      blocks.push(`**Footnotes:**\n${lines.join("\n")}`);
    }
    if (endnotes.size > 0) {
      const lines = [...endnotes.entries()].map(([id, text]) => `- [${id}]: ${text}`);
      blocks.push(`**Endnotes:**\n${lines.join("\n")}`);
    }
    if (comments.size > 0) {
      const lines = [...comments.values()].map((c) => {
        const authorPart = c.author ? ` (${c.author})` : "";
        const datePart = c.date ? `, ${c.date}` : "";
        return `- #${c.id}${authorPart}${datePart}: ${c.text}`;
      });
      blocks.push(`**Comments:**\n${lines.join("\n")}`);
    }
  }

  if (options.mode === "toc") {
    const lines: string[] = [];
    if (core.title) lines.push(`# ${core.title}`);
    if (core.author) lines.push(`Author: ${core.author}`);
    lines.push("## Outline");
    if (outline.length === 0) lines.push("(no headings found)");
    else {
      for (const item of outline) {
        lines.push(`${"  ".repeat(Math.max(0, item.level - 1))}- ${item.title}`);
      }
    }
    lines.push(
      `Summary: ${tableCount} tables, ${comments.size} comments, ${collector.anchorCount} embedded media reference(s), ${footnotes.size + endnotes.size} footnotes/endnotes, ${new Set(headerTexts).size} header(s), ${new Set(footerTexts).size} footer(s).`,
    );
    if (collector.anchorCount > 0) {
      lines.push("Embedded media:");
      for (const item of collector.describeAnchors()) lines.push(`- ${item}`);
    }
    return {
      format: "docx",
      mimeType: formatToMimeType("docx"),
      ...(core.title ? { title: core.title } : {}),
      ...(core.author ? { author: core.author } : {}),
      outline,
      markdown: lines.join("\n"),
    };
  }

  await collector.extractAll();
  let markdown = blocks.join("\n\n").trim();
  if (!markdown) markdown = "(document contains no extractable text)";

  return {
    format: "docx",
    mimeType: formatToMimeType("docx"),
    ...(core.title ? { title: core.title } : {}),
    ...(core.author ? { author: core.author } : {}),
    outline,
    markdown,
    ...buildEmbeddedMediaOutput(collector),
  };
}

// ---------------------------------------------------------------------------
// PPTX
// ---------------------------------------------------------------------------

interface SlideSelection {
  readonly pages: number[];
  readonly nextPages?: string;
}

function selectPresentationPages(totalPages: number, options: NormalizedReadDocumentOptions): SlideSelection {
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

function collectPptxParagraphText(pNode: XmlNode): string {
  let out = "";
  const visit = (cur: XmlNode): void => {
    if (cur.kind === "text") {
      out += cur.text;
      return;
    }
    const ln = cur.localName;
    if (ln === "br") {
      out += "\n";
      return;
    }
    if (ln === "pPr") return;
    for (const child of unwrapAlternateContent(cur.children)) visit(child);
  };
  for (const child of unwrapAlternateContent(pNode.children)) visit(child);
  return out;
}

function getShapeOffset(node: XmlNode): { x: number; y: number } | undefined {
  const off = findFirstDescendant(node, "off");
  if (!off) return undefined;
  const x = Number.parseFloat(getAttr(off, "x") ?? "0");
  const y = Number.parseFloat(getAttr(off, "y") ?? "0");
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
}

function sortPptxShapes(shapes: XmlNode[]): void {
  shapes.sort((a, b) => {
    const oa = getShapeOffset(a);
    const ob = getShapeOffset(b);
    if (oa && ob) {
      if (oa.y !== ob.y) return oa.y - ob.y;
      return oa.x - ob.x;
    }
    if (oa) return -1;
    if (ob) return 1;
    return 0;
  });
}

function renderPptxTable(tblNode: XmlNode): string {
  const rows: string[][] = [];
  for (const tr of findChildren(tblNode, "tr")) {
    const cells: string[] = [];
    for (const tc of findChildren(tr, "tc")) {
      let span = 1;
      const tcPr = findChildren(tc, "tcPr")[0];
      if (tcPr) {
        const gsRaw = getAttr(tcPr, "gridSpan", "gridspan");
        if (gsRaw !== undefined) {
          const parsed = Number.parseInt(gsRaw, 10);
          if (Number.isFinite(parsed) && parsed > 0) span = Math.min(parsed, 64);
        }
      }
      const texts: string[] = [];
      const txBody = findFirstDescendant(tc, "txBody");
      if (txBody) {
        for (const p of findChildren(txBody, "p")) {
          const t = collectPptxParagraphText(p).replace(/\s+/g, " ").trim();
          if (t) texts.push(t);
        }
      }
      cells.push(texts.join(" "));
      for (let k = 1; k < span; k++) cells.push("");
    }
    if (cells.some((c) => c.length > 0)) rows.push(cells);
  }
  return rows.length > 0 ? formatMarkdownTable(rows) : "";
}

function extractPptxNotesText(doc: XmlNode): string {
  const texts: string[] = [];
  for (const sp of findAllDescendants(doc, "sp")) {
    const ph = findFirstDescendant(sp, "ph");
    const phType = ph ? (getAttr(ph, "type") ?? "").toLowerCase() : "";
    if (phType === "sldnum" || phType === "hdr" || phType === "ftr" || phType === "dt") continue;
    const txBody = findFirstDescendant(sp, "txBody");
    if (!txBody) continue;
    for (const p of findChildren(txBody, "p")) {
      const t = collectPptxParagraphText(p).trim();
      if (t) texts.push(t);
    }
  }
  return texts.join("\n");
}

function collectPptxChartRids(root: XmlNode | undefined): Set<string> {
  const rids = new Set<string>();
  if (!root) return rids;
  const stack: XmlNode[] = [];
  const rootChildren = unwrapAlternateContent(root.children);
  for (let i = rootChildren.length - 1; i >= 0; i--) stack.push(rootChildren[i]!);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== "element") continue;
    if (cur.localName === "chart") {
      const rid = getAttr(cur, "r:id", "id");
      if (rid) rids.add(rid);
    }
    const children = unwrapAlternateContent(cur.children);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return rids;
}

async function getPptxSlideEntries(zip: ZipArchiveReader): Promise<string[]> {
  const ordered: string[] = [];
  const seen = new Set<string>();
  if (zip.has("ppt/presentation.xml")) {
    try {
      const presDoc = parseXmlDocument(await zip.readEntryText("ppt/presentation.xml"));
      const rels = await loadRelationships(zip, "ppt/presentation.xml");
      const sldIdLst = findFirstDescendant(presDoc, "sldIdLst");
      const sldIds = sldIdLst ? findChildren(sldIdLst, "sldId") : findAllDescendants(presDoc, "sldId");
      for (const sldId of sldIds) {
        const rid = getAttr(sldId, "r:id", "id");
        if (!rid) continue;
        const rel = rels.byId.get(rid);
        const target = rel?.target;
        if (!target) continue;
        const actual = actualEntry(zip, target);
        if (actual && !seen.has(actual)) {
          seen.add(actual);
          ordered.push(actual);
        }
      }
    } catch {
      // fall back to numeric slide filenames
    }
  }
  if (ordered.length === 0) {
    const fallback = zip
      .listEntries()
      .filter((e) => !e.isDirectory && /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
      .map((e) => e.name);
    fallback.sort((a, b) => {
      const ma = /(\d+)\.xml$/i.exec(a);
      const mb = /(\d+)\.xml$/i.exec(b);
      const na = ma && ma[1] ? Number.parseInt(ma[1], 10) : 0;
      const nb = mb && mb[1] ? Number.parseInt(mb[1], 10) : 0;
      return na - nb;
    });
    return fallback;
  }
  return ordered;
}

interface PptxNotesInfo {
  readonly text: string;
  readonly found: boolean;
}

async function loadPptxSlideNotes(
  zip: ZipArchiveReader,
  slideRels: RelationshipMap,
): Promise<PptxNotesInfo> {
  let target: string | undefined;
  for (const rel of slideRels.list) {
    const low = `${rel.type} ${rel.rawTarget}`.toLowerCase();
    if (low.includes("notesslide") && rel.target) {
      target = actualEntry(zip, rel.target);
      if (target) break;
    }
  }
  if (!target) return { text: "", found: false };
  try {
    const xml = await zip.readEntryText(target);
    const doc = parseXmlDocument(xml);
    return { text: extractPptxNotesText(doc), found: true };
  } catch {
    zip.throwIfAborted();
    return { text: "", found: false };
  }
}

async function loadPptxSlideComments(
  zip: ZipArchiveReader,
  slideRels: RelationshipMap,
  page: number,
): Promise<string[]> {
  const targets: string[] = [];
  for (const rel of slideRels.list) {
    const low = `${rel.type} ${rel.rawTarget}`.toLowerCase();
    if (!low.includes("comment") || low.includes("commentauthor")) continue;
    if (rel.target) {
      const actual = actualEntry(zip, rel.target);
      if (actual && !targets.includes(actual)) targets.push(actual);
    }
  }
  if (targets.length === 0) {
    const fallback = actualEntry(zip, `ppt/comments/comment${page}.xml`);
    if (fallback) targets.push(fallback);
  }
  if (targets.length === 0) return [];

  const authors = new Map<string, string>();
  const authorXml = await readOptionalEntryText(zip, "ppt/commentAuthors.xml");
  if (authorXml) {
    try {
      const doc = parseXmlDocument(authorXml);
      for (const cmAuthor of findAllDescendantsByLower(doc, "cmauthor")) {
        const id = getAttr(cmAuthor, "id");
        const name = getAttr(cmAuthor, "name");
        if (id && name) authors.set(id, name);
      }
    } catch {
      // ignore
    }
  }

  const lines: string[] = [];
  for (const target of targets) {
    try {
      const xml = await zip.readEntryText(target);
      const doc = parseXmlDocument(xml);
      for (const cm of findAllDescendantsByLower(doc, "cm")) {
        const authorId = getAttr(cm, "authorId", "authorid");
        const author = authorId ? authors.get(authorId) : undefined;
        const textNode = findFirstDescendantByLower(cm, "text");
        const text = (textNode ? collectText(textNode) : collectText(cm)).replace(/\s+/g, " ").trim();
        if (!text) continue;
        lines.push(author ? `- (${author}): ${text}` : `- ${text}`);
      }
    } catch {
      zip.throwIfAborted();
      // skip unreadable comment part
    }
  }
  return lines;
}

async function readPptxDocument(zip: ZipArchiveReader, options: NormalizedReadDocumentOptions): Promise<ParsedDocumentOutput> {
  const core = await readCoreProps(zip);
  const slideEntries = await getPptxSlideEntries(zip);
  const totalPages = slideEntries.length;

  if (options.mode === "toc") {
    const outline: DocumentOutlineItem[] = [];
    const lines: string[] = [];
    if (core.title) lines.push(`# ${core.title}`);
    if (core.author) lines.push(`Author: ${core.author}`);
    lines.push(`## Slides (${totalPages})`);
    for (let page = 1; page <= totalPages; page++) {
      const entry = slideEntries[page - 1]!;
      let title = "";
      let hasNotes = false;
      let chartCount = 0;
      let imageCount = 0;
      try {
        const xml = await zip.readEntryText(entry);
        const doc = parseXmlDocument(xml);
        const allNodes: XmlNode[] = [];
        const spTree = findFirstDescendant(doc, "spTree");
        if (spTree) {
          const stack: XmlNode[] = [];
          const rootChildren = unwrapAlternateContent(spTree.children);
          for (let i = rootChildren.length - 1; i >= 0; i--) stack.push(rootChildren[i]!);
          while (stack.length > 0) {
            const cur = stack.pop()!;
            if (cur.kind !== "element") continue;
            allNodes.push(cur);
            const children = unwrapAlternateContent(cur.children);
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
          }
        }
        for (const sp of allNodes) {
          if (sp.localName !== "sp") continue;
          const ph = findFirstDescendant(sp, "ph");
          const phType = ph ? (getAttr(ph, "type") ?? "").toLowerCase() : "";
          if (phType !== "title" && phType !== "ctrtitle") continue;
          const txBody = findFirstDescendant(sp, "txBody");
          if (!txBody) continue;
          const parts: string[] = [];
          for (const p of unwrapAlternateContent(txBody.children)) {
            if (p.kind !== "element" || p.localName !== "p") continue;
            const t = collectPptxParagraphText(p).replace(/\s+/g, " ").trim();
            if (t) parts.push(t);
          }
          title = parts.join(" ").trim();
          if (title) break;
        }
        imageCount = allNodes.filter((n) => n.localName === "pic").length;
        const rels = await loadRelationships(zip, entry);
        const referencedChartRids = collectPptxChartRids(spTree);
        chartCount = rels.list.filter((r) => {
          const lowType = r.type.toLowerCase();
          const isChartRel = lowType.endsWith("/chart") || /\/charts\/chart/i.test(r.rawTarget);
          return isChartRel && referencedChartRids.has(r.id);
        }).length;
        const notesInfo = await loadPptxSlideNotes(zip, rels);
        hasNotes = notesInfo.text.trim().length > 0;
      } catch {
        zip.throwIfAborted();
        // leave defaults
      }
      const displayTitle = title || `Slide ${page}`;
      outline.push({ title: displayTitle, page, level: 1 });
      const flags: string[] = [];
      if (hasNotes) flags.push("notes");
      if (chartCount > 0) flags.push(`${chartCount} chart${chartCount === 1 ? "" : "s"}`);
      if (imageCount > 0) flags.push(`${imageCount} image${imageCount === 1 ? "" : "s"}`);
      lines.push(`${page}. ${displayTitle}${flags.length > 0 ? ` — ${flags.join(", ")}` : ""}`);
    }
    if (totalPages === 0) lines.push("(no slides found)");
    return {
      format: "pptx",
      mimeType: formatToMimeType("pptx"),
      ...(core.title ? { title: core.title } : {}),
      ...(core.author ? { author: core.author } : {}),
      totalPages,
      outline,
      markdown: lines.join("\n"),
    };
  }

  const selection = selectPresentationPages(totalPages, options);
  const selectedPages = selection.pages;
  const mediaEnabled =
    options.mode === "hybrid" || options.mode === "visual" || options.includeEmbeddedImages;
  const collector = new MediaCollector(zip, mediaEnabled);

  const outline: DocumentOutlineItem[] = [];
  const slideBlocks: string[] = [];

  for (const page of selectedPages) {
    const entry = slideEntries[page - 1];
    if (!entry) continue;
    const xml = await zip.readEntryText(entry);
    const doc = parseXmlDocument(xml);
    const rels = await loadRelationships(zip, entry);

    const spTree = findFirstDescendant(doc, "spTree");
    const referencedChartRids = collectPptxChartRids(spTree);

    // Preload chart markdown linked via slide relationships (only those referenced by the
    // unwrapped shape tree so unselected mc:Fallback charts are never rendered).
    const chartByRelId = new Map<string, StoredChart>();
    const chartList: StoredChart[] = [];
    const seenChartEntries = new Set<string>();
    for (const rel of rels.list) {
      if (!rel.target || !referencedChartRids.has(rel.id)) continue;
      const lowType = rel.type.toLowerCase();
      if (!lowType.endsWith("/chart") && !/\/charts\/chart/i.test(rel.target)) continue;
      const actual = actualEntry(zip, rel.target);
      if (!actual) continue;
      let stored = chartList.find((c) => c.entry === actual);
      if (!stored && !seenChartEntries.has(actual)) {
        seenChartEntries.add(actual);
        try {
          const chartXml = await zip.readEntryText(actual);
          const md = parseOoxmlChartMarkdown(chartXml);
          if (md) {
            stored = { entry: actual, markdown: md };
            chartList.push(stored);
          }
        } catch {
          zip.throwIfAborted();
          // skip unreadable chart
        }
      }
      if (stored) chartByRelId.set(rel.id, stored);
    }

    const imageAnchorForRid = (rid: string): string | undefined => {
      const rel = rels.byId.get(rid);
      if (!rel) return undefined;
      if (rel.external) return undefined;
      const target = rel.target;
      if (!target) return undefined;
      const actual = actualEntry(zip, target) ?? target;
      const index = collector.assign(actual, page);
      return `[Embedded Image #${index}: ${actual}]`;
    };

    let slideTitle = "";
    const bodyBlocks: string[] = [];
    const renderedCharts = new Set<string>();

    const processShape = (shape: XmlNode): void => {
      const ln = shape.localName;
      if (ln === "grpSp") {
        const children = unwrapAlternateContent(shape.children).filter(
          (c): c is XmlNode =>
            c.kind === "element" && (c.localName === "sp" || c.localName === "graphicFrame" || c.localName === "pic" || c.localName === "grpSp"),
        );
        sortPptxShapes(children);
        for (const child of children) processShape(child);
        return;
      }
      if (ln === "pic") {
        const blip = findFirstDescendant(shape, "blip");
        const rid = blip ? getAttr(blip, "r:embed", "embed") : undefined;
        const anchor = rid ? imageAnchorForRid(rid) : undefined;
        if (anchor) bodyBlocks.push(anchor);
        return;
      }
      if (ln === "graphicFrame") {
        const chartNode = findFirstDescendant(shape, "chart");
        if (chartNode) {
          const rid = getAttr(chartNode, "r:id", "id");
          const chart = rid ? chartByRelId.get(rid) : undefined;
          if (chart) {
            renderedCharts.add(chart.entry);
            bodyBlocks.push(chart.markdown);
            return;
          }
        }
        const tbl = findFirstDescendant(shape, "tbl");
        if (tbl) {
          const md = renderPptxTable(tbl);
          if (md) bodyBlocks.push(md);
          return;
        }
        return;
      }
      if (ln === "sp") {
        const ph = findFirstDescendant(shape, "ph");
        const phType = ph ? (getAttr(ph, "type") ?? "").toLowerCase() : "";
        const txBody = findFirstDescendant(shape, "txBody");
        if (!txBody) return;
        const paragraphTexts: string[] = [];
        for (const p of unwrapAlternateContent(txBody.children)) {
          if (p.kind !== "element" || p.localName !== "p") continue;
          const text = collectPptxParagraphText(p).trim();
          if (!text) continue;
          if (phType === "title" || phType === "ctrtitle") {
            paragraphTexts.push(text.replace(/\s+/g, " "));
            continue;
          }
          const pPr = findChildren(p, "pPr")[0];
          const lvlAttr = pPr ? getAttr(pPr, "lvl") : undefined;
          const lvl = lvlAttr !== undefined ? Math.max(0, Math.min(8, Number.parseInt(lvlAttr, 10) || 0)) : 0;
          if (lvlAttr !== undefined || phType === "body" || phType === "obj") {
            bodyBlocks.push(`${"  ".repeat(lvl)}- ${text}`);
          } else {
            bodyBlocks.push(text);
          }
        }
        if ((phType === "title" || phType === "ctrtitle") && paragraphTexts.length > 0) {
          slideTitle = paragraphTexts.join(" ");
        }
        return;
      }
    };

    if (spTree) {
      const shapes = unwrapAlternateContent(spTree.children).filter(
        (c): c is XmlNode =>
          c.kind === "element" && (c.localName === "sp" || c.localName === "graphicFrame" || c.localName === "pic" || c.localName === "grpSp"),
      );
      sortPptxShapes(shapes);
      for (const shape of shapes) processShape(shape);
    }

    // Append any referenced linked charts not already rendered inline via a graphicFrame.
    for (const rid of referencedChartRids) {
      const chart = chartByRelId.get(rid);
      if (chart && !renderedCharts.has(chart.entry)) {
        renderedCharts.add(chart.entry);
        bodyBlocks.push(chart.markdown);
      }
    }

    if (options.includeNotesAndComments) {
      const notesInfo = await loadPptxSlideNotes(zip, rels);
      if (notesInfo.text.trim()) {
        bodyBlocks.push(`**Speaker Notes:**\n${notesInfo.text.trim()}`);
      }
      const commentLines = await loadPptxSlideComments(zip, rels, page);
      if (commentLines.length > 0) {
        bodyBlocks.push(`**Comments:**\n${commentLines.join("\n")}`);
      }
    }

    if (slideTitle) {
      outline.push({ title: slideTitle, page, level: 1 });
    } else {
      outline.push({ title: `Slide ${page}`, page, level: 1 });
    }

    const slideParts: string[] = [`<!-- Page ${page} / ${totalPages} -->`];
    if (slideTitle) slideParts.push(`# ${slideTitle}`);
    if (bodyBlocks.length > 0) slideParts.push(bodyBlocks.join("\n\n"));
    slideBlocks.push(slideParts.join("\n\n"));
  }

  await collector.extractAll();
  let markdown = slideBlocks.join("\n\n---\n\n");
  if (!markdown) markdown = "(no slides selected)";

  return {
    format: "pptx",
    mimeType: formatToMimeType("pptx"),
    ...(core.title ? { title: core.title } : {}),
    ...(core.author ? { author: core.author } : {}),
    totalPages,
    returnedPages: selectedPages,
    ...(selection.nextPages !== undefined ? { nextPages: selection.nextPages } : {}),
    outline,
    markdown,
    ...buildEmbeddedMediaOutput(collector),
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function readOoxmlDocument(
  format: "docx" | "xlsx" | "pptx",
  options: NormalizedReadDocumentOptions,
): Promise<ParsedDocumentOutput> {
  options.signal?.throwIfAborted();
  const zip = await ZipArchiveReader.fromFile(options.path, options.signal);
  try {
    if (format === "docx") return await readDocxDocument(zip, options);
    if (format === "xlsx") return await readXlsxDocument(zip, options);
    return await readPptxDocument(zip, options);
  } finally {
    await zip.close().catch(() => {});
  }
}
