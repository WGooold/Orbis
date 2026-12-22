import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  packageHostRuntime,
  shouldIncludeThirdPartyPackageFile,
  shouldIncludeWorkspaceDistFile,
} from "./package-host-runtime.mjs";

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("package-host-runtime compile-time dead-weight filtering", () => {
  it("strips only declaration and tsbuildinfo files from workspace dist while keeping .js.map", () => {
    expect(shouldIncludeWorkspaceDistFile("cli.js")).toBe(true);
    expect(shouldIncludeWorkspaceDistFile("cli.js.map")).toBe(true);
    expect(shouldIncludeWorkspaceDistFile("web/index.html")).toBe(true);
    expect(shouldIncludeWorkspaceDistFile("index.d.ts")).toBe(false);
    expect(shouldIncludeWorkspaceDistFile("index.d.ts.map")).toBe(false);
    expect(shouldIncludeWorkspaceDistFile("index.d.mts")).toBe(false);
    expect(shouldIncludeWorkspaceDistFile("index.d.cts.map")).toBe(false);
    expect(shouldIncludeWorkspaceDistFile("tsconfig.tsbuildinfo")).toBe(false);
  });

  it("strips third-party declarations, sourcemaps, raw TS sources, and standard docs while preserving licenses and runtime data", () => {
    expect(shouldIncludeThirdPartyPackageFile("package.json")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("esm/package.json")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("LICENSE")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("LICENSE.md")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("LICENCE.txt")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("NOTICE.md")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("COPYING")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("AUTHORS.md")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("PATENTS")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("THIRD-PARTY-NOTICES.md")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("man/marked.1.md")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("dist/emscripten-module.wasm")).toBe(true);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.mjs")).toBe(true);

    expect(shouldIncludeThirdPartyPackageFile("dist/index.d.ts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.d.mts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.d.cts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.d.ts.map")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.js.map")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/index.mjs.map")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("dist/emscripten-module.wasm.map")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("src/index.ts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("src/internal.mts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("src/legacy.cts")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("tsconfig.tsbuildinfo")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("README.md")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("CHANGELOG.md")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("SECURITY.md")).toBe(false);
    expect(shouldIncludeThirdPartyPackageFile("node_modules/nested/index.js")).toBe(false);
  });

  it("packages workspace .js.map and claude-mod .ts sources while omitting third-party TS/maps/empty dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-runtime-pkg-"));
    try {
      await writeFile(join(root, "LICENSE"), "MIT");
      await writeFile(join(root, "THIRD-PARTY-NOTICES.md"), "# Notices");

      for (const pkg of ["host", "pi-extension"]) {
        const dir = join(root, "packages", pkg);
        await mkdir(join(dir, "dist"), { recursive: true });
        await writeFile(
          join(dir, "package.json"),
          JSON.stringify({
            name: `@orbis/${pkg}`,
            version: "0.1.0",
            type: "module",
            dependencies: pkg === "host" ? { "fixture-dep": "1.0.0" } : {},
          }),
        );
        await writeFile(join(dir, "dist", "index.js"), "export const ok = true;\n");
        await writeFile(join(dir, "dist", "index.js.map"), "{\"version\":3}");
        await writeFile(join(dir, "dist", "index.d.ts"), "export declare const ok: boolean;\n");
        await writeFile(join(dir, "dist", "index.d.ts.map"), "{\"version\":3}");
      }

      const claude = join(root, "packages", "claude-mod");
      for (const sub of [".claude-plugin/types", "hooks", "scripts", "src"]) {
        await mkdir(join(claude, sub), { recursive: true });
      }
      await writeFile(join(claude, "package.json"), JSON.stringify({ name: "@orbis/claude-mod", version: "0.1.0" }));
      await writeFile(join(claude, ".claude-plugin", "plugin.json"), "{}");
      await writeFile(join(claude, ".claude-plugin", "types", "generated.d.ts"), "declare module 'x';");
      await writeFile(join(claude, "hooks", "hooks.json"), "{}");
      await writeFile(join(claude, "scripts", "hook.mjs"), "export {};\n");
      await writeFile(join(claude, "src", "index.ts"), "export const hook = 1;\n");

      const dep = join(root, "node_modules", "fixture-dep");
      await mkdir(join(dep, "dist"), { recursive: true });
      await mkdir(join(dep, "src", "internal"), { recursive: true });
      await mkdir(join(dep, "man"), { recursive: true });
      await writeFile(join(dep, "package.json"), JSON.stringify({ name: "fixture-dep", version: "1.0.0", license: "MIT" }));
      await writeFile(join(dep, "LICENSE.md"), "MIT License");
      await writeFile(join(dep, "README.md"), "# Fixture");
      await writeFile(join(dep, "CHANGELOG.md"), "# Changelog");
      await writeFile(join(dep, "man", "fixture.1.md"), "manpage");
      await writeFile(join(dep, "dist", "index.js"), "export default 1;\n");
      await writeFile(join(dep, "dist", "index.js.map"), "{\"version\":3}");
      await writeFile(join(dep, "dist", "index.d.ts"), "export default number;\n");
      await writeFile(join(dep, "src", "internal", "index.ts"), "export default 1;\n");

      const out = join(root, ".artifacts", "runtime");
      await packageHostRuntime([out], { root, bundleNode: false });

      // Workspace keeps .js and .js.map, strips .d.ts and .d.ts.map
      expect(await exists(join(out, "packages/host/dist/index.js"))).toBe(true);
      expect(await exists(join(out, "packages/host/dist/index.js.map"))).toBe(true);
      expect(await exists(join(out, "packages/host/dist/index.d.ts"))).toBe(false);
      expect(await exists(join(out, "packages/host/dist/index.d.ts.map"))).toBe(false);

      // Claude plugin keeps raw TypeScript source
      expect(await exists(join(out, "packages/claude-mod/src/index.ts"))).toBe(true);
      expect(await exists(join(out, "packages/claude-mod/.claude-plugin/types"))).toBe(false);

      // Third-party keeps runtime JS, LICENSE.md, and manpage .md, while omitting TS, maps, docs, and empty src/
      expect(await exists(join(out, "node_modules/fixture-dep/dist/index.js"))).toBe(true);
      expect(await exists(join(out, "node_modules/fixture-dep/LICENSE.md"))).toBe(true);
      expect(await exists(join(out, "node_modules/fixture-dep/man/fixture.1.md"))).toBe(true);
      expect(await exists(join(out, "node_modules/fixture-dep/dist/index.js.map"))).toBe(false);
      expect(await exists(join(out, "node_modules/fixture-dep/dist/index.d.ts"))).toBe(false);
      expect(await exists(join(out, "node_modules/fixture-dep/README.md"))).toBe(false);
      expect(await exists(join(out, "node_modules/fixture-dep/CHANGELOG.md"))).toBe(false);
      expect(await exists(join(out, "node_modules/fixture-dep/src"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
