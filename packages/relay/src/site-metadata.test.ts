import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWebHandler } from "./web.js";

describe("Relay /v1/site release metadata", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function requestSite(handler: Awaited<ReturnType<typeof createWebHandler>>): Promise<{ status: number; body: Record<string, unknown> }> {
    let status = 200;
    let payload = "";
    const req = { method: "GET", headers: {} } as IncomingMessage;
    const res = {
      writeHead(code: number) { status = code; return this; },
      setHeader() { return this; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) payload += String(chunk);
        return this;
      },
    } as unknown as ServerResponse;
    const handled = await handler(req, res, "/v1/site");
    expect(handled).toBe(true);
    return { status, body: JSON.parse(payload) as Record<string, unknown> };
  }

  it("publishes optional iOS TestFlight metadata alongside Android and desktop releases", async () => {
    const downloadsDir = await mkdtemp(join(tmpdir(), "orbis-site-dl-"));
    const mobileDir = await mkdtemp(join(tmpdir(), "orbis-site-mobile-"));
    dirs.push(downloadsDir, mobileDir);

    const macDmg = "OrbisHost-0.1.30-macos-arm64.dmg";
    await writeFile(join(downloadsDir, macDmg), "dmg-bytes");
    await writeFile(join(downloadsDir, `${macDmg}.sha256`), `${"a".repeat(64)}  ${macDmg}\n`);
    await writeFile(join(mobileDir, "orbis.apk.version.json"), JSON.stringify({
      version: "0.1.63",
      versionCode: 64,
      sha256: "b".repeat(64),
      universalSha256: "c".repeat(64),
    }));

    const handler = await createWebHandler(downloadsDir, mobileDir);
    const withoutIosFile = await requestSite(handler);
    expect(withoutIosFile.status).toBe(200);
    expect(withoutIosFile.body).toMatchObject({
      androidVersion: "0.1.63",
      androidVersionCode: 64,
      ios: "https://testflight.apple.com/join/9zGP1NZX",
      iosVersion: null,
      iosBuild: null,
    });

    const iosMetaPath = join(mobileDir, "orbis-ios.version.json");
    await writeFile(iosMetaPath, JSON.stringify({ version: "0.1.4", build: 18 }));
    const withIosFile = await requestSite(handler);
    expect(withIosFile.body).toMatchObject({
      ios: "https://testflight.apple.com/join/9zGP1NZX",
      iosVersion: "0.1.4",
      iosBuild: "18",
    });

    for (const invalid of [{ version: "invalid" }, { version: "0.1.4", url: "http://example.com/app" }, { version: "0.1.4", unknown: 1 }]) {
      await writeFile(iosMetaPath, JSON.stringify(invalid));
      const rejected = await requestSite(handler);
      expect(rejected.body).toMatchObject({
        ios: "https://testflight.apple.com/join/9zGP1NZX",
        iosVersion: null,
        iosBuild: null,
      });
    }
  });
});
