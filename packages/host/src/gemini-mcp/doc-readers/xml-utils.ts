/**
 * Lightweight, zero-XXE, zero-entity-expansion XML & HTML parser utilities (`DOC-MCP-07`).
 * Custom `<!DOCTYPE>` / `<!ENTITY>` declarations are strictly rejected or ignored so
 * Billion-Laughs exponential entity attacks and external entity reads are impossible.
 */

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
};

export interface XmlNode {
  readonly kind: "element" | "text";
  readonly tag: string;
  readonly localName: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
  readonly text: string;
}

const MAX_XML_NODES = 350_000;
const MAX_XML_DEPTH = 512;
const MAX_ENTITY_DECLS_ALLOWED = 0;

export function assertSafeXmlDoctype(xml: string): void {
  if (/<!ENTITY\b/i.test(xml)) {
    const matches = xml.match(/<!ENTITY\b/gi);
    if ((matches?.length ?? 0) > MAX_ENTITY_DECLS_ALLOWED) {
      throw new Error("Security guard: XML DTD <!ENTITY> declarations are prohibited (XXE / entity-expansion defense)");
    }
  }
  if (/<!DOCTYPE[^>]*\b(?:SYSTEM|PUBLIC)\b/i.test(xml)) {
    // Standard XHTML/ODF public DOCTYPE declarations without <!ENTITY> are safe only when ignored;
    // any <!ENTITY> was already rejected above.
  }
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]{1,15}));/g, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return "";
    }
    if (named !== undefined) {
      const hit = NAMED_ENTITIES[named] ?? NAMED_ENTITIES[named.toLowerCase()];
      return hit !== undefined ? hit : full;
    }
    return full;
  });
}

function stripNamespace(tag: string): string {
  const colon = tag.indexOf(":");
  return colon === -1 ? tag : tag.slice(colon + 1);
}

export function parseXmlAttributes(attrRaw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!attrRaw.trim()) return attrs;
  const attrRe = /([^\s=/>"']+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrRaw)) !== null) {
    const name = m[1];
    if (!name) continue;
    const val = m[3] ?? m[4] ?? m[5] ?? "";
    attrs[name] = decodeXmlEntities(val);
  }
  return attrs;
}

/**
 * Non-validating, streaming-safe DOM-lite parser for OOXML, ODF, EPUB OPF/NCX/XHTML, and HTML fragments.
 */
export function parseXmlDocument(xml: string, options: { htmlMode?: boolean } = {}): XmlNode {
  assertSafeXmlDoctype(xml);
  const htmlMode = options.htmlMode === true;
  const voidHtmlTags = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]);

  const root: XmlNode = {
    kind: "element",
    tag: "#document",
    localName: "#document",
    attrs: {},
    children: [],
    text: "",
  };
  const stack: XmlNode[] = [root];
  let nodeCount = 0;
  let cursor = 0;
  const len = xml.length;

  const pushText = (raw: string) => {
    if (!raw) return;
    const decoded = decodeXmlEntities(raw);
    if (!decoded) return;
    if (++nodeCount > MAX_XML_NODES) {
      throw new Error(`XML node count exceeded ${MAX_XML_NODES} safety budget`);
    }
    stack[stack.length - 1]!.children.push({
      kind: "text",
      tag: "#text",
      localName: "#text",
      attrs: {},
      children: [],
      text: decoded,
    });
  };

  while (cursor < len) {
    const lt = xml.indexOf("<", cursor);
    if (lt === -1) {
      pushText(xml.slice(cursor));
      break;
    }
    if (lt > cursor) {
      pushText(xml.slice(cursor, lt));
    }

    // Comment <!-- ... -->
    if (xml.startsWith("<!--", lt)) {
      const endComment = xml.indexOf("-->", lt + 4);
      cursor = endComment === -1 ? len : endComment + 3;
      continue;
    }
    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith("<![CDATA[", lt)) {
      const endCdata = xml.indexOf("]]>", lt + 9);
      const cdataBody = endCdata === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, endCdata);
      if (cdataBody) {
        if (++nodeCount > MAX_XML_NODES) {
          throw new Error(`XML node count exceeded ${MAX_XML_NODES} safety budget`);
        }
        stack[stack.length - 1]!.children.push({
          kind: "text",
          tag: "#text",
          localName: "#text",
          attrs: {},
          children: [],
          text: cdataBody,
        });
      }
      cursor = endCdata === -1 ? len : endCdata + 3;
      continue;
    }
    // Processing instruction <? ... ?> or <!DOCTYPE ... >
    if (xml.startsWith("<?", lt)) {
      const endPi = xml.indexOf("?>", lt + 2);
      cursor = endPi === -1 ? len : endPi + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const endDecl = xml.indexOf(">", lt + 2);
      cursor = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    // Find tag closing '>' respecting quoted attribute values
    let gt = lt + 1;
    let quote: string | undefined;
    while (gt < len) {
      const ch = xml[gt]!;
      if (quote) {
        if (ch === quote) quote = undefined;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt += 1;
    }
    if (gt >= len) break;

    const inside = xml.slice(lt + 1, gt).trim();
    cursor = gt + 1;
    if (!inside) continue;

    // Closing tag </tag>
    if (inside.startsWith("/")) {
      const closeTagRaw = inside.slice(1).trim().split(/\s+/)[0] ?? "";
      const closeTag = htmlMode ? closeTagRaw.toLowerCase() : closeTagRaw;
      const closeLocal = stripNamespace(closeTag);
      for (let idx = stack.length - 1; idx >= 1; idx--) {
        const candidate = stack[idx]!;
        if (
          candidate.tag === closeTag ||
          (htmlMode && candidate.localName === closeLocal) ||
          candidate.localName === closeLocal
        ) {
          stack.length = idx;
          break;
        }
      }
      continue;
    }

    const selfClosing = inside.endsWith("/");
    const cleanInside = selfClosing ? inside.slice(0, -1).trim() : inside;
    const spaceMatch = /\s/.exec(cleanInside);
    const rawTagName = spaceMatch ? cleanInside.slice(0, spaceMatch.index) : cleanInside;
    if (!rawTagName) continue;
    const attrPart = spaceMatch ? cleanInside.slice(spaceMatch.index + 1) : "";
    const tag = htmlMode ? rawTagName.toLowerCase() : rawTagName;
    const localName = stripNamespace(tag);

    if (htmlMode && (localName === "script" || localName === "style")) {
      const closeRe = new RegExp(`</\\s*${localName}\\s*>`, "ig");
      closeRe.lastIndex = cursor;
      const closeHit = closeRe.exec(xml);
      cursor = closeHit ? closeHit.index + closeHit[0].length : len;
      continue;
    }

    if (++nodeCount > MAX_XML_NODES) {
      throw new Error(`XML node count exceeded ${MAX_XML_NODES} safety budget`);
    }

    const elem: XmlNode = {
      kind: "element",
      tag,
      localName,
      attrs: parseXmlAttributes(attrPart),
      children: [],
      text: "",
    };
    stack[stack.length - 1]!.children.push(elem);

    const isVoid = selfClosing || (htmlMode && voidHtmlTags.has(localName));
    if (!isVoid) {
      if (stack.length >= MAX_XML_DEPTH) {
        throw new Error(`XML/HTML nesting depth exceeds ${MAX_XML_DEPTH} safety limit`);
      }
      stack.push(elem);
    }
  }

  return root;
}

export function getAttr(node: XmlNode, ...names: string[]): string | undefined {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(node.attrs, name)) {
      return node.attrs[name];
    }
  }
  const lowerTargets = names.map((n) => n.toLowerCase());
  for (const [k, v] of Object.entries(node.attrs)) {
    const kLower = k.toLowerCase();
    const kLocal = stripNamespace(kLower);
    if (lowerTargets.includes(kLower) || lowerTargets.includes(kLocal)) {
      return v;
    }
  }
  return undefined;
}

export function findChildren(node: XmlNode, localName: string): XmlNode[] {
  return node.children.filter((c) => c.kind === "element" && c.localName === localName);
}

export function findFirstDescendant(node: XmlNode, localName: string): XmlNode | undefined {
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== "element") continue;
    if (cur.localName === localName) return cur;
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]!);
  }
  return undefined;
}

export function findAllDescendants(node: XmlNode, localName: string): XmlNode[] {
  const out: XmlNode[] = [];
  const stack: XmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind !== "element") continue;
    if (cur.localName === localName) out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]!);
  }
  return out;
}

export function collectText(node: XmlNode): string {
  let out = "";
  const stack: XmlNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.kind === "text") {
      out += cur.text;
      continue;
    }
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]!);
  }
  return out;
}

export function formatMarkdownTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return "";
  const colCount = Math.max(0, ...rows.map((r) => r.length));
  if (colCount === 0) return "";

  const escapeCell = (val: string): string =>
    val
      .replace(/\r?\n+/g, " ")
      .replace(/\|/g, "\\|")
      .replace(/\s+/g, " ")
      .trim();

  const normalizedRows = rows.map((row) => {
    const cells: string[] = [];
    for (let i = 0; i < colCount; i++) {
      cells.push(escapeCell(row[i] ?? ""));
    }
    return cells;
  });

  // Drop trailing completely empty columns
  let effectiveCols = colCount;
  while (effectiveCols > 1 && normalizedRows.every((r) => !r[effectiveCols - 1])) {
    effectiveCols -= 1;
  }

  const trimmed = normalizedRows.map((r) => r.slice(0, effectiveCols));
  const header = trimmed[0]!;
  const sep = header.map(() => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...trimmed.slice(1).map((r) => `| ${r.join(" | ")} |`),
  ];
  return lines.join("\n");
}

/**
 * Converts HTML / XHTML AST or raw HTML string into clean, noise-free Markdown
 * preserving headings, links, lists, code blocks, and tables.
 */
export function htmlToMarkdown(
  html: string,
  options: {
    onImageSrc?: (src: string, alt: string) => string | undefined;
  } = {},
): { title?: string; markdown: string } {
  const doc = parseXmlDocument(html, { htmlMode: true });
  const titleNode = findFirstDescendant(doc, "title");
  const rawTitle = titleNode ? collectText(titleNode).replace(/\s+/g, " ").trim() : "";

  const IgnoredTags = new Set(["head", "script", "style", "noscript", "svg", "template"]);

  const renderInline = (node: XmlNode): string => {
    if (node.kind === "text") return node.text.replace(/\s+/g, " ");
    const tag = node.localName.toLowerCase();
    if (IgnoredTags.has(tag)) return "";
    if (tag === "br") return "\n";
    if (tag === "img") {
      const src = getAttr(node, "src") ?? "";
      const alt = (getAttr(node, "alt") ?? "").trim();
      const custom = options.onImageSrc?.(src, alt);
      if (custom !== undefined) return custom;
      return alt ? `[Image: ${alt}]` : src && !src.startsWith("data:") ? `[Image: ${src}]` : "[Embedded Image]";
    }
    const inner = node.children.map(renderInline).join("");
    if (tag === "strong" || tag === "b") return inner.trim() ? `**${inner.trim()}**` : "";
    if (tag === "em" || tag === "i") return inner.trim() ? `*${inner.trim()}*` : "";
    if (tag === "code") return inner.trim() ? `\`${inner.trim()}\`` : "";
    if (tag === "del" || tag === "s" || tag === "strike") return inner.trim() ? `~~${inner.trim()}~~` : "";
    if (tag === "a") {
      const href = (getAttr(node, "href") ?? "").trim();
      const label = inner.trim() || href;
      if (!href || href.startsWith("javascript:")) return label;
      return `[${label}](${href})`;
    }
    return inner;
  };

  const blocks: string[] = [];

  const renderTable = (tableNode: XmlNode): string => {
    const trNodes = findAllDescendants(tableNode, "tr");
    const rows: string[][] = [];
    for (const tr of trNodes) {
      const cells: string[] = [];
      for (const child of tr.children) {
        if (child.kind !== "element") continue;
        const ct = child.localName.toLowerCase();
        if (ct === "td" || ct === "th") {
          const text = renderInline(child).replace(/\s+/g, " ").trim();
          const colspan = Math.min(16, Math.max(1, Number.parseInt(getAttr(child, "colspan") ?? "1", 10) || 1));
          cells.push(text);
          for (let k = 1; k < colspan; k++) cells.push("");
        }
      }
      if (cells.some((c) => c.length > 0)) rows.push(cells);
    }
    return formatMarkdownTable(rows);
  };

  const visitBlock = (node: XmlNode, listDepth = 0): void => {
    if (node.kind === "text") {
      const t = node.text.replace(/\s+/g, " ").trim();
      if (t) blocks.push(t);
      return;
    }
    const tag = node.localName.toLowerCase();
    if (IgnoredTags.has(tag)) return;

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const text = renderInline(node).replace(/\s+/g, " ").trim();
      if (text) blocks.push(`${"#".repeat(level)} ${text}`);
      return;
    }
    if (tag === "p" || tag === "blockquote") {
      const text = renderInline(node).replace(/[ \t]+\n/g, "\n").trim();
      if (text) blocks.push(tag === "blockquote" ? `> ${text.replace(/\n/g, "\n> ")}` : text);
      return;
    }
    if (tag === "pre") {
      const raw = collectText(node).replace(/\r\n/g, "\n").trimEnd();
      if (raw.trim()) blocks.push(`\`\`\`\n${raw}\n\`\`\``);
      return;
    }
    if (tag === "table") {
      const tbl = renderTable(node);
      if (tbl) blocks.push(tbl);
      return;
    }
    if (tag === "ul" || tag === "ol") {
      let itemIdx = 1;
      const listLines: string[] = [];
      for (const li of node.children) {
        if (li.kind !== "element" || li.localName.toLowerCase() !== "li") continue;
        const inlineParts: string[] = [];
        const nestedLists: XmlNode[] = [];
        for (const sub of li.children) {
          if (sub.kind === "element" && (sub.localName.toLowerCase() === "ul" || sub.localName.toLowerCase() === "ol")) {
            nestedLists.push(sub);
          } else {
            inlineParts.push(renderInline(sub));
          }
        }
        const lineText = inlineParts.join("").replace(/\s+/g, " ").trim();
        const prefix = tag === "ol" ? `${itemIdx++}. ` : "- ";
        const indent = "  ".repeat(Math.min(4, listDepth));
        if (lineText) listLines.push(`${indent}${prefix}${lineText}`);
        if (nestedLists.length > 0) {
          if (listLines.length > 0) {
            blocks.push(listLines.join("\n"));
            listLines.length = 0;
          }
          for (const nested of nestedLists) visitBlock(nested, listDepth + 1);
        }
      }
      if (listLines.length > 0) blocks.push(listLines.join("\n"));
      return;
    }

    // Container tag (html, body, div, section, article, main, etc.)
    const hasBlockChild = node.children.some(
      (c) =>
        c.kind === "element" &&
        /^(?:html|body|div|section|article|main|header|footer|nav|aside|p|h[1-6]|ul|ol|table|pre|blockquote|dl|figure)$/i.test(
          c.localName,
        ),
    );
    if (!hasBlockChild) {
      const inline = renderInline(node).replace(/[ \t]+\n/g, "\n").trim();
      if (inline) blocks.push(inline);
      return;
    }
    for (const child of node.children) {
      visitBlock(child, listDepth);
    }
  };

  visitBlock(doc);
  const markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    ...(rawTitle ? { title: rawTitle } : {}),
    markdown,
  };
}
