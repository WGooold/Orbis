import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES } from "@orbis/protocol";
import { scanWorkspaceFileDependencies } from "./workspace-dependencies.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("scanWorkspaceFileDependencies", () => {
  it("extracts HTML tags, srcset, inline style/script, recursive CSS/JS up to depth 3, and skips non-asset links", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-deps-html-"));
    tempDirs.push(dir);

    await mkdir(join(dir, "assets", "fonts"), { recursive: true });
    await mkdir(join(dir, "styles"), { recursive: true });
    await mkdir(join(dir, "scripts"), { recursive: true });
    await mkdir(join(dir, "data"), { recursive: true });

    await writeFile(join(dir, "assets", "hero.png"), Buffer.from("png-hero"));
    await writeFile(join(dir, "assets", "hero@2x.png"), Buffer.from("png-hero-2x"));
    await writeFile(join(dir, "assets", "bg.webp"), Buffer.from("webp-bg"));
    await writeFile(join(dir, "assets", "poster.jpg"), Buffer.from("jpg-poster"));
    await writeFile(join(dir, "assets", "demo.mp4"), Buffer.from("mp4-video"));
    await writeFile(join(dir, "assets", "sound.mp3"), Buffer.from("mp3-audio"));
    await writeFile(join(dir, "assets", "captions.vtt"), "WEBVTT\n", "utf8");
    await writeFile(join(dir, "assets", "icon.ico"), Buffer.from("ico"));
    await writeFile(join(dir, "assets", "embed.svg"), "<svg/>", "utf8");
    await writeFile(join(dir, "assets", "doc.pdf"), "%PDF-1.4", "utf8");
    await writeFile(join(dir, "assets", "subpage.html"), "<p>frame</p>", "utf8");
    await writeFile(join(dir, "assets", "fonts", "inter.woff2"), Buffer.from("woff2-font"));
    await writeFile(join(dir, "assets", "deep.png"), Buffer.from("deep-png"));
    await writeFile(join(dir, "assets", "too-deep.png"), Buffer.from("too-deep"));
    await writeFile(join(dir, "data", "metrics.json"), '{"ok":true}', "utf8");
    await writeFile(join(dir, "data", "extra.csv"), "a,b\n1,2\n", "utf8");
    await writeFile(join(dir, "nav.html"), "<p>nav</p>", "utf8");

    // Depth 1 -> Depth 2 -> Depth 3 -> Depth 4 CSS chain
    await writeFile(
      join(dir, "styles", "main.css"),
      `/* @import "./ignored-comment.css"; */
       @import "./theme.css";
       body { background: url("../assets/bg.webp?v=1#hash"); }`,
      "utf8",
    );
    await writeFile(
      join(dir, "styles", "theme.css"),
      `@import url("./typography.css");`,
      "utf8",
    );
    await writeFile(
      join(dir, "styles", "typography.css"),
      `@import "./depth4.css";
       @font-face { src: url("../assets/fonts/inter.woff2") format("woff2"); }
       .banner { background-image: url("../assets/deep.png"); }`,
      "utf8",
    );
    await writeFile(
      join(dir, "styles", "depth4.css"),
      `.never-scanned { background: url("../assets/too-deep.png"); }`,
      "utf8",
    );

    // Depth 1 -> Depth 2 JS chain
    await writeFile(
      join(dir, "scripts", "app.js"),
      `// import "./commented.js";
       import React from "react";
       import { fmt } from "./util.mjs";
       export { helper } from "./reexport.js";
       async function run() {
         await import("./lazy.js");
         await fetch("./data/metrics.json");
         await fetch("/api/server-only");
         await fetch("https://example.com/remote.json");
       }`,
      "utf8",
    );
    await writeFile(join(dir, "scripts", "util.mjs"), `export const fmt = (x) => x;`, "utf8");
    await writeFile(join(dir, "scripts", "reexport.js"), `export const helper = 1;`, "utf8");
    await writeFile(join(dir, "scripts", "lazy.js"), `fetch("./data/extra.csv");`, "utf8");
    await writeFile(join(dir, "scripts", "inline-mod.js"), `export const ok = true;`, "utf8");

    const fileUrlImg = join(dir, "assets", "space image.png");
    await writeFile(fileUrlImg, Buffer.from("space-png"));

    const htmlPath = join(dir, "index.html");
    await writeFile(
      htmlPath,
      `<!doctype html>
      <html>
        <head>
          <link rel="stylesheet" href="./styles/main.css?cache=1" />
          <link rel="icon" href="./assets/icon.ico" />
          <link rel="canonical" href="./nav.html" />
          <link rel="alternate" href="./nav.html" />
          <link rel="preconnect" href="https://fonts.googleapis.com" />
          <link rel="dns-prefetch" href="https://cdn.example.com" />
          <style>
            .hero { background: url("./assets/hero.png"); }
          </style>
        </head>
        <body>
          <!-- <img src="./assets/commented.png" /> -->
          <a href="./nav.html">Navigation link ignored</a>
          <img src="./assets/hero.png" srcset="data:image/png;base64,AAAA 1x, ./assets/hero@2x.png 2x" />
          <img src="${pathToFileURL(fileUrlImg).href}" />
          <img src="https://cdn.example.com/remote.png" />
          <img src="//cdn.example.com/proto-relative.png" />
          <img src="data:image/png;base64,iVBOR" />
          <img src="./assets/missing-image.png" />
          <div style="background-image: url('./assets/bg.webp')"></div>
          <video poster="./assets/poster.jpg" src="./assets/demo.mp4">
            <track src="./assets/captions.vtt" />
          </video>
          <audio src="./assets/sound.mp3"></audio>
          <iframe src="./assets/subpage.html"></iframe>
          <object data="./assets/doc.pdf"></object>
          <embed src="./assets/embed.svg" />
          <script type="module" src="./scripts/app.js"></script>
          <script type="module">
            import { ok } from "./scripts/inline-mod.js";
            console.log(ok);
          </script>
        </body>
      </html>`,
      "utf8",
    );

    const result = await scanWorkspaceFileDependencies(htmlPath);
    expect(result.truncated).toBe(false);

    const byPath = new Map(result.dependencies.map(d => [d.path, d]));

    // Direct HTML assets
    expect(byPath.get(join(dir, "styles", "main.css"))).toMatchObject({
      reference: "./styles/main.css?cache=1",
      kind: "style",
      mimeType: "text/css; charset=utf-8",
      exists: true,
    });
    expect(byPath.get(join(dir, "assets", "icon.ico"))).toMatchObject({
      kind: "image",
      mimeType: "image/x-icon",
      exists: true,
    });
    expect(byPath.get(join(dir, "assets", "hero.png"))).toMatchObject({
      kind: "image",
      mimeType: "image/png",
      exists: true,
    });
    expect(byPath.get(join(dir, "assets", "hero@2x.png"))?.exists).toBe(true);
    expect(byPath.get(fileUrlImg)?.exists).toBe(true);
    expect(byPath.get(join(dir, "assets", "bg.webp"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "assets", "poster.jpg"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "assets", "demo.mp4"))).toMatchObject({ kind: "media", mimeType: "video/mp4", exists: true });
    expect(byPath.get(join(dir, "assets", "sound.mp3"))).toMatchObject({ kind: "media", mimeType: "audio/mpeg", exists: true });
    expect(byPath.get(join(dir, "assets", "captions.vtt"))?.kind).toBe("media");
    expect(byPath.get(join(dir, "assets", "subpage.html"))?.kind).toBe("document");
    expect(byPath.get(join(dir, "assets", "doc.pdf"))).toMatchObject({ kind: "document", mimeType: "application/pdf" });
    expect(byPath.get(join(dir, "assets", "embed.svg"))).toMatchObject({ kind: "image", mimeType: "image/svg+xml" });

    // Missing asset reported with exists: false
    expect(byPath.get(join(dir, "assets", "missing-image.png"))).toMatchObject({
      reference: "./assets/missing-image.png",
      kind: "image",
      sizeBytes: 0,
      modifiedAtMs: 0,
      exists: false,
    });

    // Recursive CSS up to depth 3
    expect(byPath.get(join(dir, "styles", "theme.css"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "styles", "typography.css"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "assets", "fonts", "inter.woff2"))).toMatchObject({
      kind: "font",
      mimeType: "font/woff2",
      exists: true,
    });
    expect(byPath.get(join(dir, "assets", "deep.png"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "styles", "depth4.css"))?.exists).toBe(true);
    // Depth 4 contents must NOT be scanned
    expect(byPath.has(join(dir, "assets", "too-deep.png"))).toBe(false);

    // Recursive JS & inline module script
    expect(byPath.get(join(dir, "scripts", "app.js"))).toMatchObject({ kind: "script", mimeType: "text/javascript; charset=utf-8" });
    expect(byPath.get(join(dir, "scripts", "util.mjs"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "scripts", "reexport.js"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "scripts", "lazy.js"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "scripts", "inline-mod.js"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "data", "metrics.json"))).toMatchObject({ kind: "data", mimeType: "application/json; charset=utf-8" });
    expect(byPath.get(join(dir, "data", "extra.csv"))?.kind).toBe("data");

    // Skipped items: <a href>, <link rel="canonical"/"alternate">, HTML comments, CSS/JS comments, bare package imports, API routes
    expect(byPath.has(join(dir, "nav.html"))).toBe(false);
    expect(byPath.has(join(dir, "assets", "commented.png"))).toBe(false);
    expect(byPath.has(join(dir, "styles", "ignored-comment.css"))).toBe(false);
    expect(byPath.has(join(dir, "scripts", "commented.js"))).toBe(false);
    expect(result.dependencies.some(d => d.reference.includes("react") || d.reference.includes("/api/"))).toBe(false);

    // Deduplicated: hero.png appeared in <style> and <img>, bg.webp in inline style and main.css
    const heroMatches = result.dependencies.filter(d => d.path === join(dir, "assets", "hero.png"));
    expect(heroMatches).toHaveLength(1);

    // totalBytes matches sum of existing dependencies
    const expectedTotal = result.dependencies
      .filter(d => d.exists)
      .reduce((sum, d) => sum + d.sizeBytes, 0);
    expect(result.totalBytes).toBe(expectedTotal);
  });

  it("extracts Markdown images, local links, and embedded HTML while skipping code blocks, codespans, directories, and external URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-deps-md-"));
    tempDirs.push(dir);

    await mkdir(join(dir, "images"), { recursive: true });
    await mkdir(join(dir, "subdir"), { recursive: true });
    await mkdir(join(dir, "src"), { recursive: true });

    await writeFile(join(dir, "images", "arch.png"), Buffer.from("arch-png"));
    await writeFile(join(dir, "images", "badge.svg"), "<svg/>", "utf8");
    await writeFile(join(dir, "images", "html-img.jpg"), Buffer.from("html-jpg"));
    await writeFile(join(dir, "images", "poster.png"), Buffer.from("poster"));
    await writeFile(join(dir, "images", "clip.mp4"), Buffer.from("video"));
    await writeFile(join(dir, "images", "voice.wav"), Buffer.from("audio"));
    await writeFile(join(dir, "notes.md"), "# Notes\n", "utf8");
    await writeFile(join(dir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    await writeFile(join(dir, "report.pdf"), "%PDF-1.7", "utf8");

    const mdPath = join(dir, "README.md");
    await writeFile(
      mdPath,
      `# Design Spec

![Architecture](./images/arch.png)
[![Badge](./images/badge.svg)](https://example.com/build)
See [Notes](./notes.md#section-2), [Code](./src/app.ts:10-20), and [Missing](./missing.md).
Directory links should be skipped: [Subdir](./subdir) and [Trailing](./subdir/).
External links ignored: [Web](https://example.com), [Mail](mailto:a@b.com), [Anchor](#intro), [MsgRef](orbis-message-file:${"a".repeat(64)}).

Inline code ignored: \`![Fake](./images/fake-inline.png)\` and \`[Fake](./fake-inline.md)\`.

\`\`\`markdown
![Fake Block](./images/fake-block.png)
[Fake Doc](./fake-block.md)
<img src="./images/fake-html-in-code.png" />
\`\`\`

<div align="center">
  <img src="./images/html-img.jpg" />
  <video poster="./images/poster.png">
    <source src="./images/clip.mp4" />
  </video>
  <audio src="./images/voice.wav"></audio>
  <a href="./report.pdf">Download PDF</a>
</div>
`,
      "utf8",
    );

    const result = await scanWorkspaceFileDependencies(mdPath);
    expect(result.truncated).toBe(false);

    const byPath = new Map(result.dependencies.map(d => [d.path, d]));
    expect(byPath.get(join(dir, "images", "arch.png"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "images", "badge.svg"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "notes.md"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "src", "app.ts"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "images", "html-img.jpg"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "images", "poster.png"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "images", "clip.mp4"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "images", "voice.wav"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "report.pdf"))?.exists).toBe(true);
    expect(byPath.get(join(dir, "missing.md"))).toMatchObject({ exists: false, sizeBytes: 0, kind: "document" });

    // Directories, code blocks, codespans, external links must all be excluded
    expect(byPath.has(join(dir, "subdir"))).toBe(false);
    expect(byPath.has(join(dir, "images", "fake-inline.png"))).toBe(false);
    expect(byPath.has(join(dir, "fake-inline.md"))).toBe(false);
    expect(byPath.has(join(dir, "images", "fake-block.png"))).toBe(false);
    expect(byPath.has(join(dir, "fake-block.md"))).toBe(false);
    expect(byPath.has(join(dir, "images", "fake-html-in-code.png"))).toBe(false);
    expect(result.dependencies.some(d => d.reference.startsWith("http") || d.reference.startsWith("mailto:") || d.reference.startsWith("orbis-message-file:"))).toBe(false);
  });

  it("handles CSS/JS cycles, oversized inline flag, dependency truncation at 128, and non-HTML/MD files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "orbis-ws-deps-edge-"));
    tempDirs.push(dir);

    // Cycle test: a.css <-> b.css and a.js <-> b.js + symlink to root
    await writeFile(join(dir, "a.css"), `@import "./b.css"; @import "./a.css";`, "utf8");
    await writeFile(join(dir, "b.css"), `@import "./a.css";`, "utf8");
    await writeFile(join(dir, "a.js"), `import "./b.js"; import "./a.js";`, "utf8");
    await writeFile(join(dir, "b.js"), `import "./a.js";`, "utf8");
    const bigAsset = join(dir, "huge.bin");
    await writeFile(bigAsset, Buffer.alloc(SHARED_WORKSPACE_SAFE_INLINE_MAX_BYTES + 1024, 0x20));

    const cycleHtml = join(dir, "cycle.html");
    await writeFile(
      cycleHtml,
      `<link rel="stylesheet" href="./a.css">
       <script type="module" src="./a.js"></script>
       <object data="./huge.bin"></object>
       <iframe src="./cycle.html"></iframe>`,
      "utf8",
    );
    await symlink(cycleHtml, join(dir, "self-link.html"));

    const cycleRes = await scanWorkspaceFileDependencies(cycleHtml);
    expect(cycleRes.truncated).toBe(false);
    const names = cycleRes.dependencies.map(d => d.name).sort();
    expect(names).toEqual(["a.css", "a.js", "b.css", "b.js", "huge.bin"]);
    const hugeDep = cycleRes.dependencies.find(d => d.name === "huge.bin");
    expect(hugeDep?.exists).toBe(true);
    expect(hugeDep?.tooLargeForInline).toBe(true);

    // Truncation at 128 dependencies
    const manyTags = Array.from({ length: 140 }, (_, i) => `<img src="./img-${i}.png">`).join("\n");
    const manyHtml = join(dir, "many.html");
    await writeFile(manyHtml, manyTags, "utf8");
    const manyRes = await scanWorkspaceFileDependencies(manyHtml);
    expect(manyRes.dependencies).toHaveLength(128);
    expect(manyRes.truncated).toBe(true);

    // Unsupported extension returns empty
    const txtPath = join(dir, "plain.txt");
    await writeFile(txtPath, `<img src="./a.css">`, "utf8");
    const txtRes = await scanWorkspaceFileDependencies(txtPath);
    expect(txtRes).toEqual({ dependencies: [], totalBytes: 0, truncated: false });
  });
});
