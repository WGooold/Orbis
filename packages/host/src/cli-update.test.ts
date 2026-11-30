import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkCliUpdate, compareSemver, performCliUpdate } from "./cli-update.js";

describe("CLI Host version check and upgrade logic", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("compares semantic versions accurately", () => {
    expect(compareSemver("0.1.31", "0.1.30")).toBe(1);
    expect(compareSemver("v0.2.0", "0.1.99")).toBe(1);
    expect(compareSemver("0.1.30", "0.1.30")).toBe(0);
    expect(compareSemver("0.1.29", "0.1.30")).toBe(-1);
  });

  it("detects newer Linux CLI releases from site manifest", async () => {
    const root = await makeTempDir("orbis-cli-check-");
    const siteEndpoint = "https://updates.example.invalid/v1/site";
    const mockFetch: typeof fetch = async input => {
      if (String(input) === siteEndpoint) {
        return new Response(JSON.stringify({
          version: "0.1.30",
          linux: [
            {
              name: "OrbisHost-0.1.30-linux-x64-cli.tar.gz",
              url: "/downloads/OrbisHost-0.1.30-linux-x64-cli.tar.gz",
              checksumUrl: "/downloads/OrbisHost-0.1.30-linux-x64-cli.tar.gz.sha256",
            },
            {
              name: "OrbisHost-0.1.32-linux-x64-cli.tar.gz",
              url: "/downloads/OrbisHost-0.1.32-linux-x64-cli.tar.gz",
              checksumUrl: "/downloads/OrbisHost-0.1.32-linux-x64-cli.tar.gz.sha256",
            },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 404 });
    };

    const check = await checkCliUpdate({
      siteUrl: siteEndpoint,
      platform: "linux",
      arch: "x64",
      currentVersion: "0.1.30",
      bundleDir: root,
      fetchImpl: mockFetch,
    });
    expect(check.updateAvailable).toBe(true);
    expect(check.latestVersion).toBe("0.1.32");
    expect(check.artifactUrl).toBe("https://updates.example.invalid/downloads/OrbisHost-0.1.32-linux-x64-cli.tar.gz");
    expect(check.checksumUrl).toBe("https://updates.example.invalid/downloads/OrbisHost-0.1.32-linux-x64-cli.tar.gz.sha256");
  });

  it("rejects mismatched checksum and leaves installed bundle untouched", async () => {
    const work = await makeTempDir("orbis-cli-verify-");
    const bundleDir = join(work, "installed");
    await mkdir(join(bundleDir, "runtime"), { recursive: true });
    await writeFile(join(bundleDir, "VERSION"), "0.1.30\n");
    await writeFile(join(bundleDir, "orbis"), "fixture\n");

    const archiveName = "OrbisHost-0.1.31-linux-arm64-cli.tar.gz";
    const archiveBytes = Buffer.from("fixture-archive-bytes");
    const wrongSha = createHash("sha256").update("different").digest("hex");
    const siteEndpoint = "https://updates.example.invalid/v1/site";

    const mockFetch: typeof fetch = async input => {
      const url = String(input);
      if (url === siteEndpoint) {
        return new Response(JSON.stringify({
          version: "0.1.31",
          linux: [{
            name: archiveName,
            url: `/downloads/${archiveName}`,
            checksumUrl: `/downloads/${archiveName}.sha256`,
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith(".sha256")) {
        return new Response(`${wrongSha}  ${archiveName}\n`, { status: 200 });
      }
      return new Response(new Uint8Array(archiveBytes), { status: 200 });
    };

    await expect(performCliUpdate({
      siteUrl: siteEndpoint,
      platform: "linux",
      arch: "arm64",
      currentVersion: "0.1.30",
      bundleDir,
      fetchImpl: mockFetch,
      log: () => {},
    })).rejects.toThrow("SHA-256");
    expect((await readFile(join(bundleDir, "VERSION"), "utf8")).trim()).toBe("0.1.30");
  });
});
