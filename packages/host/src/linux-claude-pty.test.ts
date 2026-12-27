import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildLinuxClaudeTmuxArgs,
  findTmuxExecutable,
  linuxClaudeTmuxEnv,
  linuxClaudeTmuxSessionName,
  resolveLinuxClaudeTmuxSocket,
} from "./linux-claude-pty.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "orbis-linux-pty-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Linux Claude tmux PTY helpers", () => {
  it("resolves tmux via ORBIS_TMUX_ENTRY or PATH while honoring ORBIS_QA_HOME isolation", async () => {
    const root = await makeTempDir();
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    const fakeTmux = join(bin, "tmux");
    await writeFile(fakeTmux, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await chmod(fakeTmux, 0o755);

    await expect(findTmuxExecutable({ PATH: "/nonexistent", ORBIS_QA_HOME: "1" }, root)).resolves.toBeUndefined();
    await expect(findTmuxExecutable({ PATH: bin, ORBIS_QA_HOME: "1" }, root)).resolves.toBe(fakeTmux);
    await expect(findTmuxExecutable({ PATH: bin, ORBIS_TMUX_ENTRY: "", ORBIS_QA_HOME: "1" }, root)).resolves.toBeUndefined();
    await expect(findTmuxExecutable({ PATH: "/nonexistent", ORBIS_TMUX_ENTRY: fakeTmux }, root)).resolves.toBe(fakeTmux);
  });

  it("keeps tmux sockets inside stateDir/tmp when short and falls back safely near UNIX_PATH_MAX", async () => {
    const shortRoot = await makeTempDir("orbis-s-");
    const inline = await resolveLinuxClaudeTmuxSocket(shortRoot);
    expect(inline.socketPath).toBe(join(shortRoot, "tmp", "claude-tmux.sock"));
    expect(inline.ownedTempDir).toBeUndefined();

    const longStateDir = join(shortRoot, "nested-segment-".repeat(8), "state");
    const fallback = await resolveLinuxClaudeTmuxSocket(longStateDir);
    try {
      expect(Buffer.byteLength(fallback.socketPath)).toBeLessThan(104);
      expect(fallback.ownedTempDir).toBeDefined();
      if (process.platform !== "win32") {
        const info = await stat(fallback.ownedTempDir!);
        expect(info.mode & 0o077).toBe(0);
      }
    } finally {
      if (fallback.ownedTempDir) {
        await rm(fallback.ownedTempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it("sanitizes tmux session names without collisions and prepares UTF-8 256-color PTY env", () => {
    const first = linuxClaudeTmuxSessionName("launch:a.1");
    const second = linuxClaudeTmuxSessionName("launch_a_1");
    expect(first).not.toBe(second);
    expect(first).toMatch(/^claude-[a-zA-Z0-9_-]+$/u);

    const args = buildLinuxClaudeTmuxArgs({
      socketPath: "/tmp/s.sock",
      sessionName: first,
      cwd: "/srv/project",
      scriptPath: "/srv/state/tmp/claude-1.sh",
    });
    expect(args).toEqual([
      "-S",
      "/tmp/s.sock",
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-x",
      "120",
      "-y",
      "40",
      "-s",
      first,
      "-c",
      "/srv/project",
      "/bin/sh",
      "/srv/state/tmp/claude-1.sh",
    ]);

    const env = linuxClaudeTmuxEnv({ TMUX: "/tmp/outer,1,0", TMUX_PANE: "%1", TERM: "dumb" });
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.LANG).toBe("C.UTF-8");
  });
});
