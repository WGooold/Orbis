import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentEnablementCatalog } from "../../host/src/agent-enablement.js";
import { createWebHandler } from "./web.js";

const cinemaSource = readFileSync(new URL("./web/cinema.js", import.meta.url), "utf8");
const relayAssetsSource = readFileSync(new URL("./web.ts", import.meta.url), "utf8");

describe("public website content", () => {
  it("leads with the native desktop demo, then downloads and interactive work sessions", () => {
    const html = readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
    expect(html.match(/<header\b/g)).toHaveLength(1);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toMatch(/<main id="main">\s*<section class="stage-section" id="stage" aria-labelledby="stage-title">/);
    expect(html).toContain('<h1 id="stage-title">');
    expect(html).toContain('<h2 id="agents-title">');
    expect(html).toContain('href="assets/stage/stage.css"');
    expect(html).toContain('src="assets/stage/demo.js"');
    const nav = html.match(/<nav aria-label="主导航">(.*?)<\/nav>/s)?.[1] ?? "";
    expect([...nav.matchAll(/href="([^"]+)"/g)].map(match => match[1])).toEqual([
      "#stage", "#agents", "#bot", "#mcp", "https://github.com/WGooold/Orbis",
    ]);
    const sections = ["stage", "download", "agents", "bot", "mcp"];
    expect([...html.matchAll(/id="(stage|download|agents|experience|mcp|bot)"/g)].map(match => match[1])).toEqual(sections);
  });

  // Relay serves only explicitly registered files, including indirect module imports and in-panel images.
  it("serves every stage asset from the allowlist with the right content type and bytes", async () => {
    const dir = new URL("./web/stage/", import.meta.url);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => relative(fileURLToPath(dir), `${entry.parentPath}/${entry.name}`).replaceAll("\\", "/"));
    const registered = [...relayAssetsSource.matchAll(/"\/assets\/stage\/([^"]+)"/g)].map(match => match[1]);
    expect(registered.sort()).toEqual(files.sort());
    const types: Record<string, string> = {
      ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
      ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    };
    const serve = await createWebHandler();
    for (const file of files) {
      const path = `/assets/stage/${file}`;
      let statusCode: number | undefined;
      let body: Buffer | undefined;
      const response = {
        writeHead(status: number, headers: Record<string, string>) {
          statusCode = status;
          expect(headers["content-type"], path).toBe(types[extname(file)]);
        },
        end(data: Buffer) { body = data; },
      };
      expect(await serve({ method: "GET" } as IncomingMessage, response as unknown as ServerResponse, path), path).toBe(true);
      expect(statusCode, path).toBe(200);
      expect(body?.equals(readFileSync(new URL(file, dir))), path).toBe(true);
    }
  });

  it("keeps the website agent sessions aligned with the current Host catalog", () => {
    const agents = [...cinemaSource.matchAll(/\{ name: '([^']+)', image: '([^']+)'/g)];
    // Gemini Web is intentionally not a public session; it is a logged-in local Chrome bridge.
    const websiteNameByKind: Partial<Record<keyof typeof agentEnablementCatalog, string>> = {
      codex: "Codex", codexDesktop: "Codex Desktop", claude: "Claude Code", dsh: "DeepSeek",
      dshDesktop: "DeepSeek", pi: "Pi", kimiCode: "Kimi Code", kimiCodeDesktop: "Kimi Code",
      opencode: "OpenCode", agy: "Antigravity", agyDesktop: "Antigravity", hermes: "Hermes", openclaw: "OpenClaw",
    };
    const activeCatalogNames = [...new Set((Object.keys(agentEnablementCatalog) as Array<keyof typeof agentEnablementCatalog>)
      .flatMap(kind => websiteNameByKind[kind] ? [websiteNameByKind[kind]!] : []))].sort();
    expect(agents.map(([, name]) => name).sort()).toEqual(activeCatalogNames);
    for (const [, , image] of agents) {
      expect(relayAssetsSource).toContain(`/assets/promo/agents/${image}`);
      expect(existsSync(new URL(`./web/promo/agents/${image}`, import.meta.url))).toBe(true);
    }
  });

  it("keeps supporting Windows Host docs current", () => {
    const hostGuide = readFileSync(new URL("../../../packages/windows-host/README.md", import.meta.url), "utf8");
    for (const agent of ["Kimi Code Web/Desktop", "OpenCode", "Antigravity CLI", "Hermes Agent", "OpenClaw"]) {
      expect(hostGuide).toContain(agent);
    }
    expect(hostGuide).not.toContain("Pi/Codex/DeepSeek Harness on the Agent page");
  });

  it("serves the linked styles, interaction modules and icons with strict CSP", async () => {
    const handler = await createWebHandler();
    const html = readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
    const files = new Set([...html.matchAll(/(?:src|href)="assets\/([^"?]+)"/g)].map(match => match[1]!));
    for (const match of cinemaSource.matchAll(/from '\.\/([^']+)'/g)) files.add(match[1]!);
    for (const file of files) {
      const path = `/assets/${file}`;
      const response = {
        writeHead(status: number, headers: Record<string, string>) {
          expect(status, path).toBe(200);
          expect(headers["content-security-policy"]).not.toContain("unsafe-inline");
        },
        end(data: Buffer) { expect(data.equals(readFileSync(new URL(`./web/${file}`, import.meta.url))), path).toBe(true); },
      };
      expect(await handler({ method: "GET" } as IncomingMessage, response as unknown as ServerResponse, path), path).toBe(true);
    }
    expect(relayAssetsSource).not.toMatch(/assets\/(?:film|feature-demos|vendor\/gsap)/);
  });

  it("keeps local demos free of inline handlers, styles, remote calls and unreleased promises", () => {
    const html = readFileSync(new URL("./web/index.html", import.meta.url), "utf8");
    const demos = ["cinema", "design-demo", "mcp-section", "phone3d"].map(name =>
      readFileSync(new URL(`./web/${name}.js`, import.meta.url), "utf8")).join("\n");
    expect(html + demos).not.toMatch(/<[^>]*\s(?:style|on\w+)\s*=\s*["']/i);
    expect(demos).not.toMatch(/\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(/);
    expect(html.slice(html.indexOf('id="agents"'), html.indexOf("</main>")) + demos)
      .not.toMatch(/即将|尚未开放|微信|QQ|！|\p{Extended_Pictographic}/u);
  });
});
