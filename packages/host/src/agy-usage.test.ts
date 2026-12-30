import { chmod, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SubscriptionQuotaSchema } from "@orbis/protocol";
import { agyProfile, DEFAULT_AGY_AUTH, type AgyAuthConfig } from "./agy-auth.js";
import {
  clearAgyCliVersionCacheForTests,
  decodeAgyKeyringSecret,
  decodeMacosSecuritySecret,
  isAgyVersionAtLeast,
  isNativeExecutableHeader,
  parseAgyCliUsageJson,
  parseAgyCliVersion,
  queryAgySubscriptionQuota,
} from "./agy-usage.js";

const personal: AgyAuthConfig = { ...DEFAULT_AGY_AUTH };
const business: AgyAuthConfig = { ...DEFAULT_AGY_AUTH, authMethod: "oauth-business", gcpProject: "fixture", gcpLocation: "global" };

async function tokenFixture(root: string, auth: AgyAuthConfig, expiry = "2099-01-01T00:00:00Z") {
  const profile = agyProfile(root, auth.authMethod);
  const path = join(profile.geminiDir, profile.appDataDir, "antigravity-oauth-token");
  await mkdir(join(profile.geminiDir, profile.appDataDir), { recursive: true });
  await writeFile(path, JSON.stringify({ token: { access_token: "oauth-access-secret", refresh_token: "refresh-secret", expiry } }));
  return path;
}

const fetchResult = (body: unknown, status = 200) => vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
  expect(init?.redirect).toBe("manual");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oauth-access-secret");
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
});

describe("AGY-23 subscription quota", () => {
  it("reads CLI-owned OAuth state and merges bounded windows into distinct model pools", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-usage-"));
    try {
      await tokenFixture(root, personal);
      const daily = { groups: [{ displayName: "Gemini", buckets: [
        { bucketId: "gemini-pro", window: "5h", remainingFraction: 0.25, resetTime: "2026-11-27T12:00:00Z" },
        { bucketId: "3p-claude-gpt", window: "weekly", remainingFraction: 0.8, resetTime: "2026-11-30T12:00:00Z" },
      ] }] };
      const prod = { groups: [{ displayName: "Gemini", buckets: [
        { bucketId: "gemini-pro", window: "weekly", remainingFraction: 0.5, resetTime: "2026-12-01T00:00:00Z" },
        { bucketId: "gemini-argon-pro", window: "5h", remainingFraction: 0.9, resetTime: "2026-11-27T12:30:00Z" },
      ] }] };
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oauth-access-secret");
        const primary = String(input).startsWith("https://daily-cloudcode-pa.googleapis.com/");
        return new Response(JSON.stringify(primary ? daily : prod), { status: 200, headers: { "content-type": "application/json" } });
      });
      const quota = await queryAgySubscriptionQuota(root, personal, fetcher, Date.parse("2026-11-27T00:00:00Z"));
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(quota.windows).toEqual([
        { name: "five_hour", remainingPercent: 25, resetsAt: Date.parse("2026-11-27T12:00:00Z") },
        { name: "seven_day", remainingPercent: 50, resetsAt: Date.parse("2026-12-01T00:00:00Z") },
      ]);
      expect(quota.pools).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "gemini-pro", label: "Gemini", windows: expect.arrayContaining([
          { name: "five_hour", remainingPercent: 25, resetsAt: Date.parse("2026-11-27T12:00:00Z") },
          { name: "seven_day", remainingPercent: 50, resetsAt: Date.parse("2026-12-01T00:00:00Z") },
        ]) }),
        expect.objectContaining({ id: "3p-claude-gpt", label: "Claude & GPT (shared)" }),
      ]));
      expect(SubscriptionQuotaSchema.safeParse(quota).success).toBe(true);
      expect(JSON.stringify(quota)).not.toContain("oauth-access-secret");
      expect(JSON.stringify(quota)).not.toContain("refresh-secret");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("merges window-suffixed bucket IDs such as gemini-5h/gemini-weekly and 3p-5h/3p-weekly into single pools", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-suffixed-"));
    try {
      await tokenFixture(root, personal);
      const summary = {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.50134015, resetTime: "2026-12-20T01:27:55Z" },
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75138813, resetTime: "2026-12-14T09:06:38Z" },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
              { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
            ],
          },
        ],
      };
      const fetcher = fetchResult(summary);
      const quota = await queryAgySubscriptionQuota(root, personal, fetcher, Date.parse("2026-12-14T04:56:00Z"));
      expect(quota.pools).toEqual([
        {
          id: "gemini",
          label: "Gemini",
          windows: [
            { name: "five_hour", remainingPercent: 75.14, resetsAt: Date.parse("2026-12-14T09:06:38Z") },
            { name: "seven_day", remainingPercent: 50.13, resetsAt: Date.parse("2026-12-20T01:27:55Z") },
          ],
        },
        {
          id: "3p",
          label: "Claude & GPT (shared)",
          windows: [
            { name: "five_hour", remainingPercent: 100, resetsAt: null },
            { name: "seven_day", remainingPercent: 100, resetsAt: null },
          ],
        },
      ]);
      expect(quota.windows).toEqual([
        { name: "five_hour", remainingPercent: 75.14, resetsAt: Date.parse("2026-12-14T09:06:38Z") },
        { name: "seven_day", remainingPercent: 50.13, resetsAt: Date.parse("2026-12-20T01:27:55Z") },
      ]);
      expect(SubscriptionQuotaSchema.safeParse(quota).success).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("uses the prod quota host first for Enterprise and never tries subscription for API billing", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-business-"));
    try {
      await tokenFixture(root, business);
      const fetcher = fetchResult({ buckets: [{ bucketId: "gemini-pro", window: "5h", remainingFraction: 0.5 }] });
      await queryAgySubscriptionQuota(root, business, fetcher, Date.parse("2026-11-27T00:00:00Z"));
      expect(String(fetcher.mock.calls[0]?.[0])).toContain("https://cloudcode-pa.googleapis.com/");
      expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ project: "fixture" });
      await expect(queryAgySubscriptionQuota(root, { ...business, authMethod: "gemini-api-key", apiKey: "not-for-subscriptions" }, fetcher))
        .rejects.toThrow("不提供 Google 账号订阅配额");
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("fails closed for expired or absent CLI OAuth without exposing token material", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-expired-"));
    const fetcher = fetchResult({ buckets: [] });
    try {
      await tokenFixture(root, personal, "2001-01-01T00:00:00Z");
      await expect(queryAgySubscriptionQuota(root, personal, fetcher)).rejects.toThrow("登录已过期");
      expect(fetcher).not.toHaveBeenCalled();
      await rm(join(agyProfile(root, "oauth-personal").geminiDir, "antigravity-acp", "antigravity-oauth-token"));
      await expect(queryAgySubscriptionQuota(root, personal, fetcher)).rejects.toThrow("未找到 Google 账号登录");
      expect(JSON.stringify(fetcher.mock.calls)).not.toContain("oauth-access-secret");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reads Enterprise OAuth tokens from non-default instanceId profiles", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-instance-"));
    try {
      const instanceId = "orbis:agy:account:ent-2";
      const profile = agyProfile(root, business.authMethod, instanceId);
      await mkdir(join(profile.geminiDir, profile.appDataDir), { recursive: true });
      await writeFile(
        join(profile.geminiDir, profile.appDataDir, "antigravity-oauth-token"),
        JSON.stringify({ token: { access_token: "oauth-access-secret", refresh_token: "refresh-secret", expiry: "2099-01-01T00:00:00Z" } }),
      );
      const fetcher = fetchResult({ buckets: [{ bucketId: "gemini-pro", window: "5h", remainingFraction: 0.6 }] });
      const quota = await queryAgySubscriptionQuota(root, business, fetcher, Date.parse("2026-11-27T00:00:00Z"), instanceId);
      expect(quota.windows[0]?.remainingPercent).toBe(60);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("decodes Go keyring's byte-preserving encodings and macOS security hex output", () => {
    expect(decodeAgyKeyringSecret(Buffer.from(`go-keyring-base64:${Buffer.from("secret").toString("base64")}`))).toBe("secret");
    expect(decodeAgyKeyringSecret(Buffer.from(`go-keyring-encoded:${Buffer.from("secret").toString("hex")}`))).toBe("secret");
    const json = '{"token":{"access_token":"abc"}}\n';
    expect(decodeMacosSecuritySecret(Buffer.from(json, "utf8").toString("hex"))).toBe(json);
    expect(decodeMacosSecuritySecret(`go-keyring-base64:${Buffer.from(json, "utf8").toString("base64")}`)).toBe(json);
  });

  it("checks minimum agy CLI version for Unified Google Session safety", () => {
    expect(parseAgyCliVersion("1.6.4\n")).toEqual([1, 6, 4]);
    expect(parseAgyCliVersion("agy v1.5.28")).toEqual([1, 5, 28]);
    expect(parseAgyCliVersion("unknown")).toBeUndefined();
    expect(isAgyVersionAtLeast([1, 5, 27])).toBe(false);
    expect(isAgyVersionAtLeast([1, 5, 28])).toBe(true);
    expect(isAgyVersionAtLeast([1, 6, 4])).toBe(true);
  });

  it("parses official `agy usage --json` output into normalized quota pools", () => {
    const sample = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9205, reset_time: "2027-01-03T05:13:32Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.9481, reset_time: "2026-12-29T17:00:45Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.822, reset_time: "2027-01-05T04:29:03Z" },
                { id: "3p-5h", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    const now = Date.parse("2026-12-29T13:15:00Z");
    const quota = parseAgyCliUsageJson(sample, now);
    expect(quota).toBeDefined();
    expect(SubscriptionQuotaSchema.safeParse(quota).success).toBe(true);
    expect(quota?.pools).toEqual([
      {
        id: "gemini",
        label: "Gemini",
        windows: [
          { name: "five_hour", remainingPercent: 94.81, resetsAt: Date.parse("2026-12-29T17:00:45Z") },
          { name: "seven_day", remainingPercent: 92.05, resetsAt: Date.parse("2027-01-03T05:13:32Z") },
        ],
      },
      {
        id: "3p",
        label: "Claude & GPT (shared)",
        windows: [
          { name: "five_hour", remainingPercent: 100, resetsAt: null },
          { name: "seven_day", remainingPercent: 82.2, resetsAt: Date.parse("2027-01-05T04:29:03Z") },
        ],
      },
    ]);
    expect(quota?.windows).toEqual([
      { name: "five_hour", remainingPercent: 94.81, resetsAt: Date.parse("2026-12-29T17:00:45Z") },
      { name: "seven_day", remainingPercent: 82.2, resetsAt: Date.parse("2027-01-05T04:29:03Z") },
    ]);
    expect(parseAgyCliUsageJson("not json", now)).toBeUndefined();
    expect(parseAgyCliUsageJson(JSON.stringify({ status: "ERROR" }), now)).toBeUndefined();
    expect(parseAgyCliUsageJson(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }), now)).toBeUndefined();
  });

  it("distinguishes compiled native binaries from wrapper scripts and Java class headers", () => {
    expect(isNativeExecutableHeader(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true); // Mach-O 64 LE
    expect(isNativeExecutableHeader(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]))).toBe(true); // Universal Mach-O BE
    expect(isNativeExecutableHeader(Buffer.from([0xbe, 0xba, 0xfe, 0xca, 2, 0, 0, 0]))).toBe(true); // Universal Mach-O LE
    expect(isNativeExecutableHeader(Buffer.from([0xbe, 0xba, 0xfe, 0xca]))).toBe(false); // Truncated fat header
    expect(isNativeExecutableHeader(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 65]))).toBe(false); // Java .class
    expect(isNativeExecutableHeader(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))).toBe(true); // ELF
    expect(isNativeExecutableHeader(Buffer.from([0x4d, 0x5a, 0x90, 0x00]))).toBe(true); // PE .exe
    expect(isNativeExecutableHeader(Buffer.from("#!/bin/sh\n", "utf8"))).toBe(false); // Shell wrapper
  });

  it.skipIf(process.platform === "win32")(
    "coalesces concurrent cold-start version probes and re-verifies fixed wrapper scripts when downstream CLI downgrades",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "orbis-agy-cli-cache-"));
      const previousEntry = process.env.ORBIS_AGY_ENTRY;
      clearAgyCliVersionCacheForTests();
      try {
        const logFile = join(root, "calls.log");
        const downstreamVersionFile = join(root, "downstream-version.txt");
        const cliPath = join(root, "fake-agy-wrapper");
        const usagePayload = JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.88 }],
                },
              ],
            },
          },
        });
        // Fixed wrapper script never changes its own bytes, size, or mtime; downstream version changes independently.
        const wrapperScript = [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
          'if [ "$1" = "--version" ]; then',
          "  sleep 0.05",
          `  printf 'agy %s\\n' "$(cat ${JSON.stringify(downstreamVersionFile)})"`,
          "  exit 0",
          "fi",
          `printf '%s\\n' ${JSON.stringify(usagePayload)}`,
        ].join("\n");
        await writeFile(downstreamVersionFile, "1.6.6", "utf8");
        await writeFile(cliPath, wrapperScript, "utf8");
        await chmod(cliPath, 0o755);
        const fixedStamp = new Date(1_700_000_100 * 1000);
        await utimes(cliPath, fixedStamp, fixedStamp);
        process.env.ORBIS_AGY_ENTRY = cliPath;

        // Concurrent cold-start queries coalesce `--version` into 1 spawn even for wrapper scripts.
        const [first, second] = await Promise.all([
          queryAgySubscriptionQuota(root, personal),
          queryAgySubscriptionQuota(root, personal),
        ]);
        expect(first.windows[0]?.remainingPercent).toBe(88);
        expect(second.windows[0]?.remainingPercent).toBe(88);
        const callsAfterTwo = (await readFile(logFile, "utf8")).trim().split("\n");
        expect(callsAfterTwo.filter((line) => line === "--version")).toHaveLength(1);
        expect(callsAfterTwo.filter((line) => line === "usage --json")).toHaveLength(2);

        // Downstream CLI downgrades to `< 1.5.28` WITHOUT touching the wrapper script at all -> still caught!
        await writeFile(downstreamVersionFile, "1.5.27", "utf8");
        await expect(queryAgySubscriptionQuota(root, personal)).rejects.toThrow();
        const callsAfterDowngrade = (await readFile(logFile, "utf8")).trim().split("\n");
        expect(callsAfterDowngrade.filter((line) => line === "--version")).toHaveLength(2);
        expect(callsAfterDowngrade.filter((line) => line === "usage --json")).toHaveLength(2);
      } finally {
        clearAgyCliVersionCacheForTests();
        if (previousEntry === undefined) delete process.env.ORBIS_AGY_ENTRY;
        else process.env.ORBIS_AGY_ENTRY = previousEntry;
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
