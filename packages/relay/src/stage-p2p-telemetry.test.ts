import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createRelayServer, type RelayServer } from "./index.js";
import { RegistrationAuthority } from "./registration.js";
import { RelayTelemetry } from "./telemetry.js";

describe("Stage & P2P hole-punching telemetry", () => {
  const servers: RelayServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  const login = async (base: string): Promise<{ cookie: string; csrf: string }> => {
    const response = await fetch(`${base}/v1/admin/login`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ token: "admin-secret" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { csrf: string };
    return {
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,
      csrf: body.csrf,
    };
  };

  it("enforces Host auth & device ownership, aggregates Stage/P2P metrics, preserves opt-out privacy, and renders console UI", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orbis-stage-p2p-telemetry-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const stateFile = join(directory, "relay.json");
    const registration = await RegistrationAuthority.create({
      stateFile: `${stateFile}.registration.json`,
    });
    const hostAlpha = await registration.activate({ hostId: "host-alpha" }, "test", () => false);
    const hostBeta = await registration.activate({ hostId: "host-beta" }, "test", () => false);

    const relay = await createRelayServer({
      stateFile,
      registration,
      adminToken: "admin-secret",
      deviceCredentials: [
        {
          deviceId: "phone_alpha_1",
          credential: "cred-alpha-1",
          name: '<img src=x onerror=alert(1)>',
          hostId: "host-alpha",
        },
        {
          deviceId: "phone_alpha_optout",
          credential: "cred-alpha-2",
          name: "OptOut Phone",
          hostId: "host-alpha",
        },
        {
          deviceId: "phone_beta_1",
          credential: "cred-beta-1",
          name: "Beta Phone",
          hostId: "host-beta",
        },
      ],
    });
    servers.push(relay);
    const base = relay.url.replace("ws:", "http:");
    const { cookie, csrf } = await login(base);

    // 1. Rejects unauthenticated, wrong-host credential, and malformed payloads.
    expect((await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostId: "host-alpha", devices: [{ deviceId: "phone_alpha_1", stageSessions: 1 }] }),
    })).status).toBe(401);

    expect((await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostBeta.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hostId: "host-alpha", devices: [{ deviceId: "phone_alpha_1", stageSessions: 1 }] }),
    })).status).toBe(401);

    expect((await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostAlpha.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        hostId: "host-alpha",
        devices: [{ deviceId: "phone_alpha_1", stageSessions: -1 }],
      }),
    })).status).toBe(400);

    expect((await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostAlpha.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        hostId: "host-alpha",
        devices: [{ deviceId: "phone_alpha_1", stageSessions: 1, unexpectedField: 1 }],
      }),
    })).status).toBe(400);

    // 2. Opt out `phone_alpha_optout` before reporting.
    const optOutRes = await fetch(`${base}/v1/device/telemetry-consent`, {
      method: "PUT",
      headers: {
        authorization: "Bearer cred-alpha-2",
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(optOutRes.status).toBe(200);

    // 3. Host Alpha submits telemetry (with explicit `reportId`) for its own consented device,
    //    its opted-out device, AND tries to spoof foreign `phone_beta_1` (owned by Host Beta).
    const reportBody = {
      hostId: "host-alpha",
      reportId: "batch-alpha-0001",
      devices: [
        {
          deviceId: "phone_alpha_1",
          stageSessions: 2,
          stageConnectedMs: 125_000,
          p2pSessionSuccesses: 3,
          p2pDesktopSuccesses: 2,
        },
        {
          deviceId: "phone_alpha_optout",
          stageSessions: 1,
          stageConnectedMs: 35_000,
          p2pSessionSuccesses: 4,
          p2pDesktopSuccesses: 0,
        },
        {
          deviceId: "phone_beta_1",
          stageSessions: 99,
          stageConnectedMs: 99_000,
          p2pSessionSuccesses: 99,
          p2pDesktopSuccesses: 99,
        },
      ],
    };
    const postRes = await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostAlpha.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(reportBody),
    });
    expect(postRes.status).toBe(200);

    // Retrying the exact same `reportId` (e.g., lost HTTP response) must be 100% idempotent!
    const retryRes = await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostAlpha.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(reportBody),
    });
    expect(retryRes.status).toBe(200);

    // 4. Disabled Host is rejected with 403.
    expect((await fetch(`${base}/v1/admin/hosts/host-beta`, {
      method: "POST",
      headers: { origin: base, cookie, "x-orbis-csrf": csrf, "content-type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    })).status).toBe(204);
    expect((await fetch(`${base}/v1/runtime/telemetry`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hostBeta.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hostId: "host-beta", devices: [{ deviceId: "phone_beta_1", p2pSessionSuccesses: 1 }] }),
    })).status).toBe(403);

    // 5. Inspect `/v1/admin/usage`:
    //    - Service aggregate includes `phone_alpha_1` + anonymous `phone_alpha_optout`, excluding foreign `phone_beta_1`.
    //    - Per-device `users` includes ONLY consented `phone_alpha_1`!
    const usage = await fetch(`${base}/v1/admin/usage?granularity=day`, {
      headers: { cookie },
    }).then(r => r.json()) as {
      aggregate: Array<{
        stage: { activeUsers: number; sessions: number; connectedSeconds: number };
        p2p: { activeUsers: number; successes: number; sessionSuccesses: number; desktopSuccesses: number };
      }>;
      users: Array<{
        deviceId: string;
        name: string;
        metrics: {
          stage: { sessions: number; connectedSeconds: number };
          p2p: { successes: number; sessionSuccesses: number; desktopSuccesses: number };
        };
        totals: {
          stageSessions: number;
          stageConnectedSeconds: number;
          p2pSuccesses: number;
          p2pSessionSuccesses: number;
          p2pDesktopSuccesses: number;
        };
      }>;
    };

    const latest = usage.aggregate.at(-1)!;
    expect(latest.stage).toEqual({
      activeUsers: 2,
      sessions: 3,
      connectedSeconds: 160,
    });
    expect(latest.p2p).toEqual({
      activeUsers: 2,
      successes: 9,
      sessionSuccesses: 7,
      desktopSuccesses: 2,
    });

    expect(usage.users.map(u => u.deviceId)).toEqual(["phone_alpha_1"]);
    expect(usage.users[0]!.metrics.stage).toEqual({ sessions: 2, connectedSeconds: 125 });
    expect(usage.users[0]!.metrics.p2p).toEqual({
      successes: 5,
      sessionSuccesses: 3,
      desktopSuccesses: 2,
    });
    expect(usage.users[0]!.totals).toMatchObject({
      stageSessions: 2,
      stageConnectedSeconds: 125,
      p2pSuccesses: 5,
      p2pSessionSuccesses: 3,
      p2pDesktopSuccesses: 2,
    });

    const history = await fetch(
      `${base}/v1/admin/usage?granularity=day&deviceId=phone_alpha_1`,
      { headers: { cookie } },
    ).then(r => r.json()) as {
      deviceHistory: Array<{
        stage: { sessions: number; connectedSeconds: number };
        p2p: { successes: number; sessionSuccesses: number; desktopSuccesses: number };
      }>;
    };
    expect(history.deviceHistory).toHaveLength(1);
    expect(history.deviceHistory[0]!.p2p.successes).toBe(5);
    expect(history.deviceHistory[0]!.stage.sessions).toBe(2);

    // 6. Verify admin console (`web/admin.js`) renders Stage & P2P panels and escapes device names.
    const nodes = new Map<string, { innerHTML: string; value: string; querySelectorAll: () => never[] }>();
    const node = (id: string) => {
      if (!nodes.has(id)) nodes.set(id, { innerHTML: "", value: "", querySelectorAll: () => [] });
      return nodes.get(id)!;
    };
    const context = createContext({
      usageFixture: usage,
      historyFixture: history.deviceHistory,
      URL,
      AbortController,
      location: { href: "http://127.0.0.1:8787/relay/admin/" },
      document: { getElementById: node, querySelector: () => null, querySelectorAll: () => [], hidden: false },
      window: { addEventListener: () => {} },
      fetch: () => new Promise(() => {}),
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
    });
    const adminJs = await readFile(new URL("./web/admin.js", import.meta.url), "utf8");
    runInContext(adminJs, context);
    runInContext(
      'usageData = usageFixture; usageHistory = historyFixture; data = { registration: {} }; view = "usage"; draw();',
      context,
    );
    const rendered = node("view-content").innerHTML;
    expect(rendered).toContain("原生模式与 P2P 打洞");
    expect(rendered).toContain("P2P 打洞成功次数");
    expect(rendered).toContain("会话 3 / 远控 2");
    expect(rendered).toContain("累计 5 次（会话 3 / 远控 2）");
    expect(rendered).toContain("2 次 / 2.1 分钟");
    expect(rendered).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(rendered).not.toContain("<img src=x");

    // 7. Ensure opted-out device ID is never stored anywhere outside `device_telemetry_opt_out`.
    await relay.close();
    servers.pop();
    const db = new DatabaseSync(`${stateFile}.telemetry.sqlite`);
    const leakCheck = JSON.stringify([
      db.prepare("SELECT * FROM user_profiles").all(),
      db.prepare("SELECT * FROM user_periods").all(),
      db.prepare("SELECT * FROM stage_device_periods").all(),
      db.prepare("SELECT * FROM p2p_device_periods").all(),
    ]);
    db.close();
    expect(leakCheck).not.toContain("phone_alpha_optout");
    expect(leakCheck).not.toContain("phone_beta_1");
  });

  it("splits cross-day Stage duration, keeps cumulative user totals after UTC midnight, and migrates legacy DBs", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orbis-stage-p2p-migrate-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const dbPath = join(directory, "legacy.telemetry.sqlite");

    // Seed a pre-Stage/P2P SQLite schema lacking `stage_*`, `p2p_*`, and `total_*` columns.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE telemetry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE device_telemetry_consent (device_id TEXT PRIMARY KEY, enabled_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE device_telemetry_opt_out (device_id TEXT PRIMARY KEY, disabled_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE user_profiles (
        user_id TEXT PRIMARY KEY,
        first_active_at INTEGER,
        last_active_at INTEGER,
        first_paired_at INTEGER,
        retention_offsets TEXT NOT NULL DEFAULT '[]'
      ) WITHOUT ROWID;
      CREATE TABLE host_profiles (host_hash TEXT PRIMARY KEY, first_registered_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE period_totals (
        granularity TEXT NOT NULL,
        bucket_start INTEGER NOT NULL,
        active_users INTEGER NOT NULL DEFAULT 0,
        new_users INTEGER NOT NULL DEFAULT 0,
        returning_users INTEGER NOT NULL DEFAULT 0,
        paired_devices INTEGER NOT NULL DEFAULT 0,
        new_host_registrations INTEGER NOT NULL DEFAULT 0,
        registration_starts INTEGER NOT NULL DEFAULT 0,
        pairing_codes INTEGER NOT NULL DEFAULT 0,
        sessions INTEGER NOT NULL DEFAULT 0,
        connected_ms INTEGER NOT NULL DEFAULT 0,
        messages INTEGER NOT NULL DEFAULT 0,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        active_message_seconds INTEGER NOT NULL DEFAULT 0,
        upload_rate_histogram TEXT NOT NULL DEFAULT '{}',
        download_rate_histogram TEXT NOT NULL DEFAULT '{}',
        combined_rate_histogram TEXT NOT NULL DEFAULT '{}',
        upload_peak_bytes INTEGER NOT NULL DEFAULT 0,
        download_peak_bytes INTEGER NOT NULL DEFAULT 0,
        combined_peak_bytes INTEGER NOT NULL DEFAULT 0,
        website_page_views INTEGER NOT NULL DEFAULT 0,
        download_requests INTEGER NOT NULL DEFAULT 0,
        download_bytes_served INTEGER NOT NULL DEFAULT 0,
        downloads_windows INTEGER NOT NULL DEFAULT 0,
        downloads_macos INTEGER NOT NULL DEFAULT 0,
        downloads_android INTEGER NOT NULL DEFAULT 0,
        downloads_ios INTEGER NOT NULL DEFAULT 0,
        downloads_other INTEGER NOT NULL DEFAULT 0,
        resource_samples INTEGER NOT NULL DEFAULT 0,
        cpu_percent_sum REAL NOT NULL DEFAULT 0,
        cpu_percent_peak REAL NOT NULL DEFAULT 0,
        rss_bytes_sum INTEGER NOT NULL DEFAULT 0,
        rss_bytes_peak INTEGER NOT NULL DEFAULT 0,
        heap_used_bytes_sum INTEGER NOT NULL DEFAULT 0,
        heap_used_bytes_peak INTEGER NOT NULL DEFAULT 0,
        connected_devices_peak INTEGER NOT NULL DEFAULT 0,
        connected_hosts_peak INTEGER NOT NULL DEFAULT 0,
        event_loop_p95_ms_peak REAL NOT NULL DEFAULT 0,
        event_loop_max_ms_peak REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (granularity, bucket_start)
      ) WITHOUT ROWID;
      CREATE TABLE user_periods (
        granularity TEXT NOT NULL,
        bucket_start INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        new_user INTEGER NOT NULL DEFAULT 0,
        returning_user INTEGER NOT NULL DEFAULT 0,
        paired_devices INTEGER NOT NULL DEFAULT 0,
        sessions INTEGER NOT NULL DEFAULT 0,
        connected_ms INTEGER NOT NULL DEFAULT 0,
        messages INTEGER NOT NULL DEFAULT 0,
        upload_bytes INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        active_message_seconds INTEGER NOT NULL DEFAULT 0,
        upload_rate_histogram TEXT NOT NULL DEFAULT '{}',
        download_rate_histogram TEXT NOT NULL DEFAULT '{}',
        combined_rate_histogram TEXT NOT NULL DEFAULT '{}',
        upload_peak_bytes INTEGER NOT NULL DEFAULT 0,
        download_peak_bytes INTEGER NOT NULL DEFAULT 0,
        combined_peak_bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (granularity, bucket_start, user_id)
      ) WITHOUT ROWID;
      CREATE TABLE daily_cohorts (
        cohort_date TEXT PRIMARY KEY,
        cohort_users INTEGER NOT NULL DEFAULT 0,
        day1_retained INTEGER NOT NULL DEFAULT 0,
        day7_retained INTEGER NOT NULL DEFAULT 0,
        day30_retained INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      INSERT INTO telemetry_meta(key, value) VALUES ('coverage_started_at', '1735603200');
    `);
    legacy.close();

    const telemetry = new RelayTelemetry(dbPath);
    try {
      // Report a 90s Stage session ending 30s after UTC midnight on yesterday/today boundary.
      const midnight = Date.UTC(2026, 11, 30, 0, 0, 0);
      telemetry.recordRuntimeDeviceTelemetry(
        [
          {
            deviceId: "yesterday_user",
            consented: true,
            stageSessions: 1,
            stageConnectedMs: 90_000,
            p2pSessionSuccesses: 4,
            p2pDesktopSuccesses: 1,
          },
        ],
        midnight + 30_000,
      );

      const snap = await telemetry.snapshot("day") as {
        aggregate: Array<{
          bucketStart: number;
          stage: { activeUsers: number; sessions: number; connectedSeconds: number };
          p2p: { activeUsers: number; successes: number };
        }>;
        users: Array<{
          deviceId: string;
          stage: { sessions: number; connectedSeconds: number };
          p2p: { successes: number };
          totals: {
            stageSessions: number;
            stageConnectedSeconds: number;
            p2pSuccesses: number;
            p2pSessionSuccesses: number;
            p2pDesktopSuccesses: number;
          };
        }>;
      };

      const dec29 = snap.aggregate.find(r => r.bucketStart === Date.UTC(2026, 11, 29, 0, 0, 0))!;
      const dec30 = snap.aggregate.find(r => r.bucketStart === Date.UTC(2026, 11, 30, 0, 0, 0))!;
      // First snapshot() call after UTC rollover initializes today's bucket BEFORE querying `aggregate`!
      const todayBucket = Math.floor(Date.now() / 86_400_000) * 86_400_000;
      expect(snap.aggregate.at(-1)!.bucketStart).toBe(todayBucket);
      expect(dec29.stage).toEqual({ activeUsers: 1, sessions: 0, connectedSeconds: 60 });
      expect(dec30.stage).toEqual({ activeUsers: 1, sessions: 1, connectedSeconds: 30 });
      expect(dec30.p2p).toEqual({
        activeUsers: 1,
        successes: 5,
        sessionSuccesses: 4,
        desktopSuccesses: 1,
      });

      // Even though `snapshot("day")` runs on a later day (Dec 31), `yesterday_user` remains listed
      // with 0 for today's period and full cumulative `totals` preserved!
      const user = snap.users.find(u => u.deviceId === "yesterday_user")!;
      expect(user.stage).toEqual({ sessions: 0, connectedSeconds: 0 });
      expect(user.p2p.successes).toBe(0);
      expect(user.totals).toMatchObject({
        stageSessions: 1,
        stageConnectedSeconds: 90,
        p2pSuccesses: 5,
        p2pSessionSuccesses: 4,
        p2pDesktopSuccesses: 1,
      });

      // Opt-out -> offline usage -> re-enable sharing: backlog with `occurredAt < enabled_at`
      // contributes ONLY to anonymous service aggregate, never retroactively to identifiable user profile!
      await telemetry.setDeviceConsent("reconsented_user", false);
      await telemetry.setDeviceConsent("reconsented_user", true);
      const beforeConsentAt = Date.now() - 60_000;
      telemetry.recordRuntimeDeviceTelemetry(
        [
          {
            deviceId: "reconsented_user",
            consented: true,
            occurredAt: beforeConsentAt,
            stageSessions: 1,
            stageConnectedMs: 45_000,
            p2pSessionSuccesses: 2,
            p2pDesktopSuccesses: 1,
          },
        ],
        Date.now(),
      );
      const postConsentSnap = await telemetry.snapshot("day") as {
        aggregate: Array<{
          bucketStart: number;
          stage: { sessions: number; connectedSeconds: number };
          p2p: { successes: number };
        }>;
        users: Array<{ deviceId: string }>;
      };
      expect(postConsentSnap.users.some(u => u.deviceId === "reconsented_user")).toBe(false);
      const todayAgg = postConsentSnap.aggregate.find(r => r.bucketStart === todayBucket)!;
      expect(todayAgg.stage.sessions).toBe(1);
      expect(todayAgg.stage.connectedSeconds).toBe(45);
      expect(todayAgg.p2p.successes).toBe(3);
    } finally {
      await telemetry.close();
    }
  });
});
