import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parsePeImportedDllNames,
  pruneDeployedQt,
  verifyQmlImportsAllowPruning,
} from "./prune-deployed-qt.mjs";

const realQmlSourceDir = fileURLToPath(new URL("../packages/windows-host/src/qml", import.meta.url));

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function buildSyntheticPe64WithImports(dllNames) {
  // Minimal valid PE32+ image with 1 section (.idata at RVA 0x1000, file offset 0x200).
  const buf = Buffer.alloc(0x600, 0);
  buf.writeUInt16LE(0x5a4d, 0); // "MZ"
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  buf.writeUInt32LE(0x00004550, 0x80); // "PE\0\0"
  const coff = 0x84;
  buf.writeUInt16LE(0x8664, coff); // Machine AMD64
  buf.writeUInt16LE(1, coff + 2); // NumberOfSections = 1
  buf.writeUInt16LE(0xf0, coff + 16); // SizeOfOptionalHeader = 240 (PE32+)
  const opt = coff + 20;
  buf.writeUInt16LE(0x20b, opt); // PE32+ magic
  buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes = 16
  buf.writeUInt32LE(0x1000, opt + 120); // DataDirectory[1].VirtualAddress (Import Table)
  buf.writeUInt32LE(0x200, opt + 124); // DataDirectory[1].Size

  const sec = opt + 0xf0;
  buf.write(".idata", sec, "ascii");
  buf.writeUInt32LE(0x400, sec + 8); // VirtualSize
  buf.writeUInt32LE(0x1000, sec + 12); // VirtualAddress
  buf.writeUInt32LE(0x400, sec + 16); // SizeOfRawData
  buf.writeUInt32LE(0x200, sec + 20); // PointerToRawData

  let stringCursor = 0x200 + (dllNames.length + 1) * 20;
  dllNames.forEach((name, index) => {
    const desc = 0x200 + index * 20;
    const nameRva = 0x1000 + (stringCursor - 0x200);
    buf.writeUInt32LE(nameRva, desc + 12); // Name RVA
    buf.writeUInt32LE(0x1300, desc + 16); // FirstThunk non-zero
    stringCursor += buf.write(name, stringCursor, "ascii") + 1;
  });
  return buf;
}

describe("prune-deployed-qt", () => {
  it("passes the QML import and QQuickStyle guard against the repository QML sources", async () => {
    await expect(verifyQmlImportsAllowPruning(realQmlSourceDir)).resolves.toBeUndefined();
  });

  it("fails loud if a QML source file imports a pruned style or module", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-qml-guard-"));
    try {
      const qmlDir = join(root, "src", "qml");
      await mkdir(qmlDir, { recursive: true });
      await writeFile(join(qmlDir, "View.qml"), "// import QtQuick.Particles\nimport QtQuick\nimport QtQuick.Controls.Material\nItem {}\n");
      await expect(verifyQmlImportsAllowPruning(qmlDir)).rejects.toThrow("QtQuick.Controls.Material");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes unused macOS Qt styles/modules while keeping Basic/DBus/Widgets and verifying Mach-O + symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-qt-mac-"));
    try {
      const app = join(root, "OrbisHost.app");
      const contents = join(app, "Contents");
      await mkdir(join(contents, "MacOS"), { recursive: true });
      await writeFile(join(contents, "MacOS", "Orbis Host"), "bin");

      for (const kept of ["QtCore", "QtGui", "QtDBus", "QtWidgets", "QtQuickControls2Basic", "QtQuickControls2BasicStyleImpl"]) {
        const ver = join(contents, "Frameworks", `${kept}.framework`, "Versions", "A");
        await mkdir(ver, { recursive: true });
        await writeFile(join(ver, kept), "macho");
      }
      for (const pruned of ["QtQuickControls2Material", "QtQuickControls2Imagine", "QtSql", "QtQuickParticles", "QtQmlLocalStorage"]) {
        const ver = join(contents, "Frameworks", `${pruned}.framework`, "Versions", "A");
        await mkdir(ver, { recursive: true });
        await writeFile(join(ver, pruned), "unused-macho");
      }

      await mkdir(join(contents, "PlugIns", "quick"), { recursive: true });
      await mkdir(join(contents, "PlugIns", "sqldrivers"), { recursive: true });
      await mkdir(join(contents, "PlugIns", "styles"), { recursive: true });
      await writeFile(join(contents, "PlugIns", "styles", "libqmacstyle.dylib"), "kept");
      await writeFile(join(contents, "PlugIns", "quick", "libqtquickcontrols2basicstyleplugin.dylib"), "kept");
      await writeFile(join(contents, "PlugIns", "quick", "libqtquickcontrols2materialstyleplugin.dylib"), "pruned");
      await writeFile(join(contents, "PlugIns", "quick", "libparticlesplugin.dylib"), "pruned");
      await writeFile(join(contents, "PlugIns", "sqldrivers", "libqsqlite.dylib"), "pruned");

      await mkdir(join(contents, "Resources", "qml", "QtQuick", "Controls", "Basic"), { recursive: true });
      await mkdir(join(contents, "Resources", "qml", "QtQuick", "Controls", "Material"), { recursive: true });
      await mkdir(join(contents, "Resources", "qml", "QtQuick", "Particles"), { recursive: true });
      await symlink(
        "../../../../../PlugIns/quick/libqtquickcontrols2basicstyleplugin.dylib",
        join(contents, "Resources", "qml", "QtQuick", "Controls", "Basic", "libqtquickcontrols2basicstyleplugin.dylib"),
      );
      await symlink(
        "../../../../../PlugIns/quick/libqtquickcontrols2materialstyleplugin.dylib",
        join(contents, "Resources", "qml", "QtQuick", "Controls", "Material", "libqtquickcontrols2materialstyleplugin.dylib"),
      );

      const fakeOtool = join(root, "fake-otool.mjs");
      await writeFile(
        fakeOtool,
        [
          "for (const f of process.argv.slice(2)) {",
          "  if (f === '-L') continue;",
          "  process.stdout.write(`${f}:\\n`);",
          "  process.stdout.write('\\t@rpath/QtCore.framework/Versions/A/QtCore (compatibility version 6.0.0, current version 6.8.3)\\n');",
          "  process.stdout.write('\\t@rpath/QtDBus.framework/Versions/A/QtDBus (compatibility version 6.0.0, current version 6.8.3)\\n');",
          "}",
        ].join("\n"),
      );
      await chmod(fakeOtool, 0o755);

      const result = await pruneDeployedQt(app, { qmlSourceDir: realQmlSourceDir, otoolPath: fakeOtool });
      expect(result.layout).toBe("macos");
      expect(result.removedEntries).toBeGreaterThanOrEqual(8);

      expect(await exists(join(contents, "Frameworks", "QtDBus.framework"))).toBe(true);
      expect(await exists(join(contents, "Frameworks", "QtWidgets.framework"))).toBe(true);
      expect(await exists(join(contents, "Frameworks", "QtQuickControls2Basic.framework"))).toBe(true);
      expect(await exists(join(contents, "PlugIns", "styles", "libqmacstyle.dylib"))).toBe(true);

      expect(await exists(join(contents, "Frameworks", "QtQuickControls2Material.framework"))).toBe(false);
      expect(await exists(join(contents, "Frameworks", "QtSql.framework"))).toBe(false);
      expect(await exists(join(contents, "PlugIns", "sqldrivers"))).toBe(false);
      expect(await exists(join(contents, "Resources", "qml", "QtQuick", "Controls", "Material"))).toBe(false);
      expect(await exists(join(contents, "Resources", "qml", "QtQuick", "Particles"))).toBe(false);

      // Verify Mach-O linkage guard catches any unexpected dangling @rpath reference
      await writeFile(
        fakeOtool,
        [
          "for (const f of process.argv.slice(2)) {",
          "  if (f === '-L') continue;",
          "  process.stdout.write(`${f}:\\n`);",
          "  process.stdout.write('\\t@rpath/QtSql.framework/Versions/A/QtSql (compatibility version 6.0.0, current version 6.8.3)\\n');",
          "}",
        ].join("\n"),
      );
      await expect(pruneDeployedQt(app, { qmlSourceDir: realQmlSourceDir, otoolPath: fakeOtool }))
        .rejects.toThrow("Unresolved Mach-O dependencies");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prunes unused Windows Qt6 DLLs/dirs and verifies PE32+ Qt6 DLL import integrity", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-qt-win-"));
    try {
      const exeBytes = buildSyntheticPe64WithImports(["KERNEL32.dll", "Qt6Core.dll", "Qt6QuickControls2Basic.dll"]);
      expect(parsePeImportedDllNames(exeBytes)).toEqual(["KERNEL32.dll", "Qt6Core.dll", "Qt6QuickControls2Basic.dll"]);

      await writeFile(join(root, "OrbisHost.exe"), exeBytes);
      await writeFile(join(root, "Qt6Core.dll"), "dll");
      await writeFile(join(root, "Qt6Widgets.dll"), "dll");
      await writeFile(join(root, "Qt6QuickControls2Basic.dll"), "dll");
      await writeFile(join(root, "Qt6QuickControls2Material.dll"), "unused");
      await writeFile(join(root, "Qt6QuickControls2Imagine.dll"), "unused");
      await writeFile(join(root, "Qt6Sql.dll"), "unused");
      await writeFile(join(root, "Qt6QuickParticles.dll"), "unused");
      await mkdir(join(root, "sqldrivers"), { recursive: true });
      await mkdir(join(root, "qmltooling"), { recursive: true });
      await mkdir(join(root, "qml", "QtQuick", "Controls", "Basic"), { recursive: true });
      await mkdir(join(root, "qml", "QtQuick", "Controls", "Material"), { recursive: true });
      await mkdir(join(root, "qml", "QtQuick", "NativeStyle"), { recursive: true });

      const result = await pruneDeployedQt(root, { qmlSourceDir: realQmlSourceDir });
      expect(result.layout).toBe("windows");
      expect(await exists(join(root, "Qt6Core.dll"))).toBe(true);
      expect(await exists(join(root, "Qt6Widgets.dll"))).toBe(true);
      expect(await exists(join(root, "Qt6QuickControls2Basic.dll"))).toBe(true);
      expect(await exists(join(root, "Qt6QuickControls2Material.dll"))).toBe(false);
      expect(await exists(join(root, "Qt6Sql.dll"))).toBe(false);
      expect(await exists(join(root, "Qt6QuickParticles.dll"))).toBe(false);
      expect(await exists(join(root, "sqldrivers"))).toBe(false);
      expect(await exists(join(root, "qmltooling"))).toBe(false);
      expect(await exists(join(root, "qml", "QtQuick", "Controls", "Material"))).toBe(false);
      expect(await exists(join(root, "qml", "QtQuick", "NativeStyle"))).toBe(false);

      // Now inject a PE binary importing pruned Qt6Sql.dll and confirm PE integrity check throws
      await writeFile(join(root, "OrbisHost.exe"), buildSyntheticPe64WithImports(["Qt6Core.dll", "Qt6Sql.dll"]));
      await expect(pruneDeployedQt(root, { qmlSourceDir: realQmlSourceDir }))
        .rejects.toThrow("Unresolved PE Qt6 DLL imports");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
