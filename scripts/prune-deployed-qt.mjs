import { execFile } from "node:child_process";
import { access, lstat, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const defaultRoot = fileURLToPath(new URL("../", import.meta.url));

const UNUSED_STYLES = [
  "Imagine",
  "Material",
  "Universal",
  "Fusion",
  "FluentWinUI3",
  "iOS",
  "macOS",
  "Windows",
];

const UNUSED_STYLE_FRAMEWORK_STEMS = [
  "QtQuickControls2Imagine",
  "QtQuickControls2ImagineStyleImpl",
  "QtQuickControls2Material",
  "QtQuickControls2MaterialStyleImpl",
  "QtQuickControls2Universal",
  "QtQuickControls2UniversalStyleImpl",
  "QtQuickControls2Fusion",
  "QtQuickControls2FusionStyleImpl",
  "QtQuickControls2FluentWinUI3",
  "QtQuickControls2FluentWinUI3StyleImpl",
  "QtQuickControls2IOS",
  "QtQuickControls2IOSStyleImpl",
  "QtQuickControls2MacOS",
  "QtQuickControls2MacOSStyleImpl",
  "QtQuickControls2Windows",
  "QtQuickControls2WindowsStyleImpl",
  "QtQuickControls2NativeStyle",
];

const UNUSED_NON_STYLE_FRAMEWORK_STEMS = [
  "QtSql",
  "QtQmlLocalStorage",
  "QtQmlXmlListModel",
  "QtQuickParticles",
];

const UNUSED_MACOS_QUICK_PLUGINS = [
  "libqtquickcontrols2imaginestyleplugin.dylib",
  "libqtquickcontrols2imaginestyleimplplugin.dylib",
  "libqtquickcontrols2materialstyleplugin.dylib",
  "libqtquickcontrols2materialstyleimplplugin.dylib",
  "libqtquickcontrols2universalstyleplugin.dylib",
  "libqtquickcontrols2universalstyleimplplugin.dylib",
  "libqtquickcontrols2fusionstyleplugin.dylib",
  "libqtquickcontrols2fusionstyleimplplugin.dylib",
  "libqtquickcontrols2fluentwinui3styleplugin.dylib",
  "libqtquickcontrols2fluentwinui3styleimplplugin.dylib",
  "libqtquickcontrols2iosstyleplugin.dylib",
  "libqtquickcontrols2iosstyleimplplugin.dylib",
  "libqtquickcontrols2macosstyleplugin.dylib",
  "libqtquickcontrols2macosstyleimplplugin.dylib",
  "libqtquickcontrols2windowsstyleplugin.dylib",
  "libqtquickcontrols2windowsstyleimplplugin.dylib",
  "libqtquickcontrols2nativestyleplugin.dylib",
  "libqmllocalstorageplugin.dylib",
  "libqmlxmllistmodelplugin.dylib",
  "libparticlesplugin.dylib",
  "libquicktoolingplugin.dylib",
];

const UNUSED_QML_SUBPATHS = [
  ...UNUSED_STYLES.map(style => `QtQuick/Controls/${style}`),
  "QtQuick/Controls/designer",
  "QtQuick/NativeStyle",
  "QtQuick/Dialogs/quickimpl/qml/+Fusion",
  "QtQuick/Dialogs/quickimpl/qml/+Imagine",
  "QtQuick/Dialogs/quickimpl/qml/+Material",
  "QtQuick/Dialogs/quickimpl/qml/+Universal",
  "QtQuick/LocalStorage",
  "QtQml/XmlListModel",
  "QtQuick/Particles",
  "QtQuick/tooling",
];

export const FORBIDDEN_PRUNED_QML_MODULES = new Set([
  ...UNUSED_STYLES.flatMap(style => [`QtQuick.Controls.${style}`, `QtQuick.Controls.${style}.impl`]),
  "QtQuick.NativeStyle",
  "QtQuick.LocalStorage",
  "QtQml.XmlListModel",
  "QtQuick.Particles",
  "QtQuick.tooling",
]);

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function measureEntryBytes(target) {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error && error.code === "ENOENT") return 0;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(target)) {
    total += await measureEntryBytes(join(target, entry));
  }
  return total;
}

function stripQmlComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/\/\/[^\r\n]*/gu, "");
}

async function collectQmlFiles(dir) {
  const results = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...(await collectQmlFiles(full)));
    else if (entry.name.endsWith(".qml")) results.push(full);
  }
  return results;
}

export async function verifyQmlImportsAllowPruning(qmlSourceDir) {
  if (!(await pathExists(qmlSourceDir))) {
    throw new Error(`QML source directory not found for pruning guard: ${qmlSourceDir}`);
  }
  const qmlFiles = await collectQmlFiles(qmlSourceDir);
  const violations = [];
  for (const file of qmlFiles) {
    const cleaned = stripQmlComments(await readFile(file, "utf8"));
    for (const match of cleaned.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)/gmu)) {
      const moduleName = match[1];
      if (moduleName && FORBIDDEN_PRUNED_QML_MODULES.has(moduleName)) {
        violations.push(`${file} imports pruned QML module ${moduleName}`);
      }
    }
  }
  const mainCpp = join(qmlSourceDir, "..", "main.cpp");
  if (await pathExists(mainCpp)) {
    const mainSource = stripQmlComments(await readFile(mainCpp, "utf8"));
    for (const match of mainSource.matchAll(/QQuickStyle::setStyle\(\s*"([^"]+)"\s*\)/gu)) {
      if (match[1] !== "Basic") {
        violations.push(`${mainCpp} selects QQuickStyle "${match[1]}" instead of "Basic"`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Refusing to prune deployed Qt modules still referenced by source:\n${violations.join("\n")}`);
  }
}

export async function verifyNoDanglingSymlinks(rootDir, { ignoreNames = new Set(["runtime"]) } = {}) {
  const broken = [];
  async function walk(current, isRoot) {
    for (const name of await readdir(current)) {
      if (isRoot && ignoreNames.has(name)) continue;
      const full = join(current, name);
      const linkInfo = await lstat(full);
      if (linkInfo.isSymbolicLink()) {
        try {
          await stat(full);
        } catch {
          broken.push(full);
        }
      } else if (linkInfo.isDirectory()) {
        await walk(full, false);
      }
    }
  }
  if (await pathExists(rootDir)) await walk(rootDir, true);
  if (broken.length > 0) {
    throw new Error(`Dangling symlinks found after Qt pruning:\n${broken.join("\n")}`);
  }
}

export async function verifyMacOsMachOLinkage(appPath, { otoolPath = "/usr/bin/otool" } = {}) {
  if (!(await pathExists(otoolPath))) return;
  const contents = join(appPath, "Contents");
  const binaries = [];

  const macOsDir = join(contents, "MacOS");
  if (await pathExists(macOsDir)) {
    for (const name of await readdir(macOsDir)) {
      const full = join(macOsDir, name);
      const info = await lstat(full);
      if (info.isFile() && !info.isSymbolicLink()) binaries.push(full);
    }
  }

  const frameworksDir = join(contents, "Frameworks");
  if (await pathExists(frameworksDir)) {
    for (const entry of await readdir(frameworksDir)) {
      const full = join(frameworksDir, entry);
      const info = await lstat(full);
      if (entry.endsWith(".framework") && info.isDirectory()) {
        const stem = entry.slice(0, -".framework".length);
        const versionsDir = join(full, "Versions");
        if (await pathExists(versionsDir)) {
          for (const ver of await readdir(versionsDir)) {
            const verPath = join(versionsDir, ver);
            const verInfo = await lstat(verPath);
            if (!verInfo.isDirectory() || verInfo.isSymbolicLink()) continue;
            const bin = join(verPath, stem);
            if (await pathExists(bin)) {
              const binInfo = await lstat(bin);
              if (binInfo.isFile() && !binInfo.isSymbolicLink()) binaries.push(bin);
            }
          }
        }
      } else if (entry.endsWith(".dylib") && info.isFile() && !info.isSymbolicLink()) {
        binaries.push(full);
      }
    }
  }

  async function collectPluginDylibs(dir) {
    if (!(await pathExists(dir))) return;
    for (const entry of await readdir(dir)) {
      const full = join(dir, entry);
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await collectPluginDylibs(full);
      else if (entry.endsWith(".dylib") && info.isFile()) binaries.push(full);
    }
  }
  await collectPluginDylibs(join(contents, "PlugIns"));
  if (binaries.length === 0) return;

  const isNodeScript = /\.(?:m?js|cjs)$/iu.test(otoolPath);
  const { stdout } = isNodeScript
    ? await execFileAsync(process.execPath, [otoolPath, "-L", ...binaries], { maxBuffer: 16 * 1024 * 1024 })
    : await execFileAsync(otoolPath, ["-L", ...binaries], { maxBuffer: 16 * 1024 * 1024 });
  let currentBinary = "";
  const unresolved = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line) continue;
    if (!line.startsWith("\t") && line.endsWith(":")) {
      currentBinary = line.slice(0, -1);
      continue;
    }
    if (!currentBinary) continue;
    const dep = line.trim().split(" (compatibility ", 1)[0] ?? "";
    if (dep.startsWith("@rpath/")) {
      const rel = dep.slice("@rpath/".length);
      const candidates = [
        join(frameworksDir, rel),
        join(dirname(currentBinary), rel),
        join(macOsDir, rel),
      ];
      let found = false;
      for (const candidate of candidates) {
        if (await pathExists(candidate)) {
          found = true;
          break;
        }
      }
      if (!found) unresolved.push(`${currentBinary} -> ${dep}`);
    } else if (dep.startsWith("@loader_path/")) {
      const rel = dep.slice("@loader_path/".length);
      if (!(await pathExists(join(dirname(currentBinary), rel)))) {
        unresolved.push(`${currentBinary} -> ${dep}`);
      }
    } else if (dep.startsWith("@executable_path/")) {
      const rel = dep.slice("@executable_path/".length);
      if (!(await pathExists(join(macOsDir, rel)))) {
        unresolved.push(`${currentBinary} -> ${dep}`);
      }
    }
  }
  if (unresolved.length > 0) {
    throw new Error(`Unresolved Mach-O dependencies found after Qt pruning:\n${unresolved.join("\n")}`);
  }
}

export function parsePeImportedDllNames(buffer) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) return [];
  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x00004550) return [];
  const coffOffset = peOffset + 4;
  const numberOfSections = buffer.readUInt16LE(coffOffset + 2);
  const sizeOfOptionalHeader = buffer.readUInt16LE(coffOffset + 16);
  const optOffset = coffOffset + 20;
  if (optOffset + sizeOfOptionalHeader > buffer.length || sizeOfOptionalHeader < 96) return [];
  const magic = buffer.readUInt16LE(optOffset);
  let rvaCountOffset;
  let importDirOffset;
  if (magic === 0x10b) {
    rvaCountOffset = optOffset + 92;
    importDirOffset = optOffset + 104;
  } else if (magic === 0x20b) {
    rvaCountOffset = optOffset + 108;
    importDirOffset = optOffset + 120;
  } else {
    return [];
  }
  if (importDirOffset + 8 > optOffset + sizeOfOptionalHeader) return [];
  const numberOfRvaAndSizes = buffer.readUInt32LE(rvaCountOffset);
  if (numberOfRvaAndSizes < 2) return [];
  const importRva = buffer.readUInt32LE(importDirOffset);
  if (importRva === 0) return [];

  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  if (sectionTableOffset + numberOfSections * 40 > buffer.length) return [];
  const sections = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const base = sectionTableOffset + i * 40;
    const virtualSize = buffer.readUInt32LE(base + 8);
    const virtualAddress = buffer.readUInt32LE(base + 12);
    const sizeOfRawData = buffer.readUInt32LE(base + 16);
    const pointerToRawData = buffer.readUInt32LE(base + 20);
    sections.push({
      virtualAddress,
      span: Math.max(virtualSize, sizeOfRawData),
      sizeOfRawData,
      pointerToRawData,
    });
  }

  function rvaToOffset(rva) {
    for (const sec of sections) {
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + sec.span) {
        const delta = rva - sec.virtualAddress;
        if (delta >= sec.sizeOfRawData) return undefined;
        const fileOffset = sec.pointerToRawData + delta;
        return fileOffset < buffer.length ? fileOffset : undefined;
      }
    }
    return undefined;
  }

  let descOffset = rvaToOffset(importRva);
  if (descOffset === undefined) return [];
  const names = [];
  while (descOffset + 20 <= buffer.length) {
    const nameRva = buffer.readUInt32LE(descOffset + 12);
    const firstThunk = buffer.readUInt32LE(descOffset + 16);
    if (nameRva === 0 && firstThunk === 0) break;
    if (nameRva !== 0) {
      const nameOffset = rvaToOffset(nameRva);
      if (nameOffset !== undefined) {
        let end = nameOffset;
        while (end < buffer.length && end - nameOffset < 256 && buffer[end] !== 0) end += 1;
        const dllName = buffer.subarray(nameOffset, end).toString("ascii");
        if (dllName) names.push(dllName);
      }
    }
    descOffset += 20;
  }
  return names;
}

export async function verifyWindowsPeQtImports(stageDir) {
  const availableLower = new Set();
  for (const entry of await readdir(stageDir)) {
    if (entry.toLowerCase().endsWith(".dll")) availableLower.add(entry.toLowerCase());
  }

  const binaries = [];
  async function walk(dir, isRoot) {
    for (const name of await readdir(dir)) {
      if (isRoot && name.toLowerCase() === "runtime") continue;
      const full = join(dir, name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await walk(full, false);
      else if (info.isFile() && /\.(?:exe|dll)$/iu.test(name)) binaries.push(full);
    }
  }
  await walk(stageDir, true);

  const unresolved = [];
  for (const bin of binaries) {
    const imports = parsePeImportedDllNames(await readFile(bin));
    for (const dll of imports) {
      if (!/^qt6.*\.dll$/iu.test(dll)) continue;
      const lower = dll.toLowerCase();
      if (!availableLower.has(lower) && !(await pathExists(join(dirname(bin), dll)))) {
        unresolved.push(`${bin} -> ${dll}`);
      }
    }
  }
  if (unresolved.length > 0) {
    throw new Error(`Unresolved PE Qt6 DLL imports found after Qt pruning:\n${unresolved.join("\n")}`);
  }
}

function stemToWindowsDll(stem) {
  return `${stem.replace(/^Qt/u, "Qt6")}.dll`;
}

export async function pruneDeployedQt(
  targetPath,
  {
    qmlSourceDir = join(defaultRoot, "packages/windows-host/src/qml"),
    otoolPath = "/usr/bin/otool",
  } = {},
) {
  const resolvedTarget = resolve(targetPath);
  await verifyQmlImportsAllowPruning(resolve(qmlSourceDir));

  const isMacApp = await pathExists(join(resolvedTarget, "Contents"));
  const isWindowsStage = !isMacApp && (
    (await pathExists(join(resolvedTarget, "OrbisHost.exe"))) ||
    (await pathExists(join(resolvedTarget, "qml")))
  );
  if (!isMacApp && !isWindowsStage) {
    throw new Error(`Unrecognized deployed Qt bundle layout at ${resolvedTarget}`);
  }

  const candidates = [];
  const allFrameworkStems = [...UNUSED_STYLE_FRAMEWORK_STEMS, ...UNUSED_NON_STYLE_FRAMEWORK_STEMS];
  if (isMacApp) {
    const contents = join(resolvedTarget, "Contents");
    for (const stem of allFrameworkStems) {
      candidates.push(join(contents, "Frameworks", `${stem}.framework`));
    }
    for (const plugin of UNUSED_MACOS_QUICK_PLUGINS) {
      candidates.push(join(contents, "PlugIns", "quick", plugin));
    }
    candidates.push(join(contents, "PlugIns", "sqldrivers"));
    candidates.push(join(contents, "PlugIns", "qmltooling"));
    for (const sub of UNUSED_QML_SUBPATHS) {
      candidates.push(join(contents, "Resources", "qml", ...sub.split("/")));
    }
  } else {
    for (const stem of allFrameworkStems) {
      candidates.push(join(resolvedTarget, stemToWindowsDll(stem)));
    }
    candidates.push(join(resolvedTarget, "sqldrivers"));
    candidates.push(join(resolvedTarget, "qmltooling"));
    for (const sub of UNUSED_QML_SUBPATHS) {
      candidates.push(join(resolvedTarget, "qml", ...sub.split("/")));
    }
  }

  let removedEntries = 0;
  let reclaimedBytes = 0;
  for (const candidate of candidates) {
    const bytes = await measureEntryBytes(candidate);
    if (bytes === 0 && !(await pathExists(candidate))) continue;
    await rm(candidate, { recursive: true, force: true });
    removedEntries += 1;
    reclaimedBytes += bytes;
  }

  if (isMacApp) {
    await verifyNoDanglingSymlinks(join(resolvedTarget, "Contents"), { ignoreNames: new Set() });
    await verifyMacOsMachOLinkage(resolvedTarget, { otoolPath });
  } else {
    await verifyNoDanglingSymlinks(resolvedTarget, { ignoreNames: new Set(["runtime"]) });
    await verifyWindowsPeQtImports(resolvedTarget);
  }

  return {
    layout: isMacApp ? "macos" : "windows",
    removedEntries,
    reclaimedBytes,
  };
}

export function parsePruneCliArgs(argv) {
  let target;
  let qmlSourceDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--qml-source") {
      qmlSourceDir = argv[i + 1];
      if (!qmlSourceDir) throw new Error("--qml-source requires a directory path");
      i += 1;
    } else if (!target && arg && !arg.startsWith("-")) {
      target = arg;
    } else {
      throw new Error(`Unexpected argument to prune-deployed-qt.mjs: ${arg}`);
    }
  }
  if (!target) throw new Error("Usage: node scripts/prune-deployed-qt.mjs <app-or-stage-dir> [--qml-source <dir>]");
  return { target, ...(qmlSourceDir ? { qmlSourceDir } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { target, qmlSourceDir } = parsePruneCliArgs(process.argv.slice(2));
  const summary = await pruneDeployedQt(target, qmlSourceDir ? { qmlSourceDir } : {});
  const mb = (summary.reclaimedBytes / (1024 * 1024)).toFixed(2);
  console.log(`Pruned ${summary.removedEntries} unused Qt entries (${mb} MiB) from ${summary.layout} bundle ${resolve(target)}`);
}
