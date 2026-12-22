import { access, chmod, cp, mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseQaPackageOptions, loadPackageQaActivation, stageQaActivation } from "./qa-package-options.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
const preservedMetadataPattern = /^(?:package\.json|(?:licen[cs]e|notice|copying|authors|patents|copyright|third[-_]?party[-_]?notices?)(?:$|[._-]))/iu;
const declarationOrBuildInfoPattern = /(?:\.d\.[cm]?ts(?:\.map)?|\.tsbuildinfo)$/iu;
const thirdPartySourceMapPattern = /\.(?:[cm]?[jt]s|wasm|css)\.map$/iu;
const thirdPartyTypeScriptPattern = /\.[cm]?ts$/iu;
const thirdPartyDocPattern = /^(?:readme|changelog|changes|history|contributing|security|code_of_conduct|maintainers|governance|funding|support)(?:$|\.)/iu;

export function shouldIncludeWorkspaceDistFile(relativePath) {
  const base = basename(relativePath);
  return !declarationOrBuildInfoPattern.test(base);
}

export function shouldIncludeThirdPartyPackageFile(relativePath) {
  const segments = relativePath.split(/[\\/]+/u).filter(Boolean);
  if (segments.some(segment => segment === "node_modules" || segment === ".git" || segment === ".github")) return false;
  const base = segments[segments.length - 1] ?? "";
  if (!base) return false;
  if (preservedMetadataPattern.test(base)) return true;
  if (declarationOrBuildInfoPattern.test(base)) return false;
  if (thirdPartySourceMapPattern.test(base)) return false;
  if (thirdPartyTypeScriptPattern.test(base)) return false;
  if (thirdPartyDocPattern.test(base)) return false;
  return true;
}

export async function copyFilteredDirectory(sourceDir, targetDir, predicate, relativePrefix = "", visitedDirs = new Set()) {
  const realSource = await realpath(sourceDir);
  if (visitedDirs.has(realSource)) return false;
  const nextVisited = new Set(visitedDirs);
  nextVisited.add(realSource);
  let wroteAny = false;
  let dirCreated = false;
  for (const name of await readdir(sourceDir)) {
    if (name === "node_modules" || name === ".git" || name === ".github") continue;
    const relPath = relativePrefix ? `${relativePrefix}/${name}` : name;
    const from = join(sourceDir, name);
    const entryStat = await stat(from);
    const to = join(targetDir, name);
    if (entryStat.isDirectory()) {
      if (await copyFilteredDirectory(from, to, predicate, relPath, nextVisited)) {
        wroteAny = true;
        dirCreated = true;
      }
    } else if (predicate(relPath)) {
      if (!dirCreated) {
        await mkdir(targetDir, { recursive: true });
        dirCreated = true;
      }
      await cp(from, to, { dereference: true });
      wroteAny = true;
    }
  }
  return wroteAny;
}

export async function packageHostRuntime(argv = process.argv.slice(2), { root = defaultRoot, bundleNode = true } = {}) {
  const rawRoot = resolve(root);
  const resolvedRoot = await realpath(rawRoot);
  const options = parseQaPackageOptions(argv);
  const rawOutput = resolve(rawRoot, options.output ?? ".artifacts/host/OrbisHost/runtime");
  const output = rawOutput.startsWith(rawRoot + sep)
    ? join(resolvedRoot, relative(rawRoot, rawOutput))
    : rawOutput;
  if (!output.startsWith(join(resolvedRoot, ".artifacts") + sep)) {
    throw new Error("Runtime output must be inside this worktree's .artifacts directory");
  }
  const activation = options.activationFile
    ? await loadPackageQaActivation(
      options.activationFile,
      (await import(pathToFileURL(join(resolvedRoot, "packages/protocol/dist/qa-activation.js")).href)).parseQaActivation,
    )
    : undefined;
  await mkdir(output, { recursive: true });
  // Invalidate stale activation data immediately, even if repackaging later fails.
  await stageQaActivation(output, undefined);
  await writeFile(join(output, "package.json"), JSON.stringify({ name: "orbis-host-runtime", private: true, type: "module", version: "0.1.0" }, null, 2));
  await cp(join(resolvedRoot, "LICENSE"), join(output, "LICENSE"));
  await cp(join(resolvedRoot, "THIRD-PARTY-NOTICES.md"), join(output, "THIRD-PARTY-NOTICES.md"));
  const copied = new Map();
  const inventory = [];

  async function locate(name, from) {
    let current = from;
    while (true) {
      const candidate = join(current, "node_modules", ...name.split("/"));
      try { await access(join(candidate, "package.json")); return candidate; } catch { /* continue searching */ }
      const parent = dirname(current); if (parent === current) return undefined; current = parent;
    }
  }

  async function bundle(source, target) {
    const actual = await realpath(source);
    const existing = copied.get(target);
    if (existing) {
      if (existing === actual) return;
      throw new Error(`Conflicting runtime dependency target ${target}: ${existing} vs ${actual}`);
    }
    copied.set(target, actual);
    const manifest = JSON.parse(await readFile(join(actual, "package.json"), "utf8"));
    await mkdir(target, { recursive: true });
    const workspace = actual.startsWith(join(resolvedRoot, "packages") + sep);
    if (workspace) {
      await copyFilteredDirectory(join(actual, "dist"), join(target, "dist"), shouldIncludeWorkspaceDistFile);
      await cp(join(actual, "package.json"), join(target, "package.json"));
      await cp(join(resolvedRoot, "LICENSE"), join(target, "LICENSE"));
    } else {
      await copyFilteredDirectory(actual, target, shouldIncludeThirdPartyPackageFile);
    }
    inventory.push({
      name: manifest.name,
      version: manifest.version,
      license: manifest.license ?? "See package source",
      path: relative(output, target).replaceAll("\\", "/"),
    });
    // Our own peers are supplied by the host program: Pi aliases @earendil-works/pi-coding-agent to the
    // running copy for every extension it loads. Bundling one would ship an extra, unused Pi that Host
    // then mistakes for the user's installation.
    const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...(workspace ? {} : manifest.peerDependencies) };
    for (const name of Object.keys(dependencies)) {
      if (name.split("/").some(part => !part || part === "." || part === ".." || part.includes(":") || part.includes("\\"))) {
        throw new Error(`Invalid runtime dependency name: ${name}`);
      }
      const dependency = (await locate(name, source)) ?? (await locate(name, actual));
      if (!dependency) {
        if (manifest.optionalDependencies?.[name] || manifest.peerDependenciesMeta?.[name]?.optional) continue;
        throw new Error(`Missing runtime dependency ${name} required by ${manifest.name}`);
      }
      const depActual = await realpath(dependency);
      // Place dependencies where Node's runtime module loader resolves them from `target`:
      // hoist to `output/node_modules/<name>` unless a different version is already hoisted there,
      // in which case nest under `target/node_modules/<name>` rather than preserving unreachable
      // symlink-target paths such as `pi-coding-agent/node_modules/...`.
      const hoistedTarget = join(output, "node_modules", ...name.split("/"));
      const hoistedActual = copied.get(hoistedTarget);
      const depTarget = !hoistedActual || hoistedActual === depActual
        ? hoistedTarget
        : join(target, "node_modules", ...name.split("/"));
      await bundle(dependency, depTarget);
    }
  }

  for (const name of ["host", "pi-extension", ...(activation ? ["relay"] : [])]) {
    await bundle(join(resolvedRoot, "packages", name), join(output, "packages", name));
  }
  // The Claude Code plugin is loaded in place by Claude itself (TypeScript hooks module, Node hook
  // script), so it ships as source. Its directory is also the local marketplace Host registers.
  {
    const source = join(resolvedRoot, "packages", "claude-mod");
    const target = join(output, "packages", "claude-mod");
    for (const entry of [".claude-plugin", "hooks", "scripts", "src", "package.json"]) {
      await cp(join(source, entry), join(target, entry), {
        recursive: true,
        filter: path => !path.endsWith(".gitignore") && path !== join(source, ".claude-plugin", "types"),
      });
    }
    await cp(join(resolvedRoot, "LICENSE"), join(target, "LICENSE"));
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    inventory.push({ name: manifest.name, version: manifest.version, license: "See package source", path: relative(output, target).replaceAll("\\", "/") });
  }
  if (bundleNode) {
    const nodeRoot = dirname(process.execPath);
    await mkdir(join(output, "node", "node_modules"), { recursive: true });
    const windows = process.platform === "win32";
    const bundledNode = join(output, "node", windows ? "node.exe" : "node");
    await cp(process.execPath, bundledNode);
    const npmCandidates = [join(nodeRoot, "node_modules", "npm"), join(nodeRoot, "..", "lib", "node_modules", "npm")];
    try { npmCandidates.push(dirname(dirname(await realpath(join(nodeRoot, "npm"))))); } catch { /* not every Node installation has a launcher */ }
    let npmRoot;
    for (const candidate of npmCandidates) {
      try { await access(join(candidate, "bin", "npm-cli.js")); npmRoot = candidate; break; } catch { /* try the next installation layout */ }
    }
    if (!npmRoot) throw new Error("Cannot locate npm next to the pinned Node installation");
    await cp(npmRoot, join(output, "node", "node_modules", "npm"), { recursive: true, dereference: true });
    // npm lifecycle scripts may invoke npm/npx themselves; keep those launchers next to the pinned Node.
    for (const launcher of windows ? ["npm.cmd", "npx.cmd", "npm", "npx"] : []) {
      try { await access(join(nodeRoot, launcher)); } catch { continue; }
      await cp(join(nodeRoot, launcher), join(output, "node", launcher));
    }
    if (!windows) {
      await chmod(bundledNode, 0o755);
      for (const name of ["npm", "npx"]) {
        const launcher = join(output, "node", name);
        await writeFile(launcher, `#!/bin/sh\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$basedir/node" "$basedir/node_modules/npm/bin/${name}-cli.js" "$@"\n`);
        await chmod(launcher, 0o755);
      }
    }
    for (const file of await readdir(nodeRoot)) if (/^(LICENSE|LICENSE\.txt)$/i.test(file)) await cp(join(nodeRoot, file), join(output, "node", file));
    if (!windows) {
      // Official Unix Node archives put the license above bin/node.
      const license = join(nodeRoot, "..", "LICENSE");
      await access(license);
      await cp(license, join(output, "node", "LICENSE"));
    }
  }
  await writeFile(join(output, "DEPENDENCIES.json"), JSON.stringify({ node: process.version, packages: inventory }, null, 2));
  await stageQaActivation(output, activation);
  console.log(`Packaged Node ${process.version} and ${inventory.length} runtime packages into ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await packageHostRuntime();
}
