import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { findWindowsKimiDesktop } from "./kimi-desktop-owner.js";

it.runIf(process.platform === "win32")("prefers the registered Kimi EXE and checks the Start menu for a missing or stale entry", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orbis-kimi-desktop-")));
  try {
    const exe = join(dir, "Kimi Code.exe");
    await writeFile(exe, "");
    const registered = vi.fn().mockResolvedValue(`"${exe}",0`);
    expect(await findWindowsKimiDesktop(registered)).toBe(exe);
    expect(registered).toHaveBeenCalledTimes(1);
    for (const stale of ["", join(dir, "old", "Kimi Code.exe")]) {
      const probe = vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(exe);
      expect(await findWindowsKimiDesktop(probe)).toBe(exe);
      expect(probe).toHaveBeenLastCalledWith(expect.stringContaining("Kimi Code.lnk"));
    }
    const other = join(dir, "Other.exe");
    await writeFile(other, "");
    expect(await findWindowsKimiDesktop(vi.fn().mockResolvedValueOnce("").mockResolvedValueOnce(other))).toBeUndefined();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
