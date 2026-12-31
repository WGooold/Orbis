import { testDirectory } from "../../../scripts/test-fixtures/temp-directory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayServer, type RelayServer } from "./index.js";
import { RegistrationAuthority } from "./registration.js";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION } from "@orbis/protocol";
import { RelayAdmin } from "./admin.js";
import type { IncomingMessage, ServerResponse } from "node:http";

describe("Relay web console", () => {
  let relay: RelayServer | undefined;
  const sockets: WebSocket[] = [];

  afterEach(async () => { for (const socket of sockets.splice(0)) socket.terminate(); await relay?.close(); relay = undefined; });

  async function authenticate(path: string, message: unknown): Promise<{ socket: WebSocket; message: Record<string, unknown> }> {
    const socket = new WebSocket(`${relay!.url}${path}`); sockets.push(socket);
    await once(socket, "open"); const reply = once(socket, "message"); socket.send(JSON.stringify(message));
    return { socket, message: JSON.parse(String((await reply)[0])) as Record<string, unknown> };
  }
  async function login(base: string): Promise<Record<string, string>> {
    const response = await fetch(`${base}/v1/admin/login`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ token: "admin-secret" }) });
    expect(response.status).toBe(200);
    const body = await response.json() as { csrf: string };
    return { origin: base, cookie: response.headers.get("set-cookie")!.split(";")[0]!, "x-orbis-csrf": body.csrf };
  }

  it("serves the Orbis site and protects the admin overview behind a session", async () => {
    relay = await createRelayServer({ port: 0, adminToken: "admin-secret", buildCommit: "test-commit" });
    const base = relay.url.replace("ws://", "http://");
    const site = await fetch(`${base}/`);
    expect(site.status).toBe(200);
    expect(await site.text()).toContain("Nothing But the Remote");
    await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({ windows: [], macos: [] });
    expect((await fetch(`${base}/admin/`)).status).toBe(200);
    expect((await fetch(`${base}/v1/admin/overview`)).status).toBe(401);

    const login = await fetch(`${base}/v1/admin/login`, {
      method: "POST", headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ token: "admin-secret" }),
    });
    expect(login.status).toBe(200);
    const cookieHeader = login.headers.get("set-cookie");
    expect(cookieHeader).toContain("HttpOnly");
    const cookie = cookieHeader!.split(";")[0]!;
    const session = await login.json() as { csrf: string };
    const overview = await fetch(`${base}/v1/admin/overview`, { headers: { cookie } });
    expect(overview.status).toBe(200);
    await expect(overview.json()).resolves.toMatchObject({ buildCommit: "test-commit", registration: { enabled: false } });

    const withoutCsrf = await fetch(`${base}/v1/admin/logout`, { method: "POST", headers: { origin: base, cookie } });
    expect(withoutCsrf.status).toBe(403);
    const logout = await fetch(`${base}/v1/admin/logout`, { method: "POST", headers: { origin: base, cookie, "x-orbis-csrf": session.csrf } });
    expect(logout.status).toBe(204);
    expect((await fetch(`${base}/v1/admin/overview`, { headers: { cookie } })).status).toBe(401);
  });

  it("does not accept admin login without a same-origin request", async () => {
    relay = await createRelayServer({ port: 0, adminToken: "admin-secret" });
    const base = relay.url.replace("ws://", "http://");
    const response = await fetch(`${base}/v1/admin/login`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "admin-secret" }),
    });
    expect(response.status).toBe(403);
  });

  it("rejects a Host token, foreign origins, missing CSRF and excessive login guesses", async () => {
    relay = await createRelayServer({ adminToken: "admin-secret" });
    const base = relay.url.replace("ws:", "http:");
    expect((await fetch(`${base}/v1/admin/overview`, { headers: { authorization: "Bearer admin-secret" } })).status).toBe(401);
    const headers = await login(base);
    const mutation = `${base}/v1/admin/hosts/unknown`;
    expect((await fetch(mutation, { method: "POST", headers: { cookie: headers.cookie!, origin: base }, body: '{}' })).status).toBe(403);
    expect((await fetch(mutation, { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body: '{}' })).status).toBe(403);
    for (let i = 0; i < 10; i++) expect((await fetch(`${base}/v1/admin/login`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ token: "wrong" }) })).status).toBe(401);
    expect((await fetch(`${base}/v1/admin/login`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ token: "admin-secret" }) })).status).toBe(429);
  });

  it("persists the QQ verification switch and limits direct registration to its optional state", async () => {
    const stateFile = join(await testDirectory(join(tmpdir(), "orbis-policy-")), "relay.json");
    const registration = await RegistrationAuthority.create({ stateFile: `${stateFile}.registration.json` });
    const options = { stateFile, registration, adminToken: "admin-secret" };
    relay = await createRelayServer(options);
    let base = relay.url.replace("ws:", "http:");
    let headers = await login(base);
    const activation = { hostId: "direct-host-one" };
    const activate = () => fetch(`${base}/v1/registration/activate`, { method: "POST", body: JSON.stringify(activation) });
    const policyUrl = `${base}/v1/admin/registration`;
    const setPolicy = (required: boolean, authorizedHeaders = headers) => fetch(policyUrl, { method: "POST", headers: authorizedHeaders, body: JSON.stringify({ qqEmailVerificationRequired: required }) });
    expect((await activate()).status).toBe(403);
    expect((await fetch(`${base}/v1/registration/status`)).status).toBe(200);
    expect((await setPolicy(false, { authorization: "Bearer admin-secret" })).status).toBe(401);
    expect((await setPolicy(false, { cookie: headers.cookie!, origin: base })).status).toBe(403);
    expect((await setPolicy(false, { ...headers, origin: "https://other.example" })).status).toBe(403);
    expect((await setPolicy(false)).status).toBe(200);
    expect(await (await fetch(`${base}/v1/registration/status`)).json()).toMatchObject({ enabled: true, qqEmailVerificationRequired: false, mailConfigured: false });
    const issued = await (await activate()).json() as { email: string | null; credential: string };
    expect(issued.email).toBeNull();
    expect(registration.hostForCredential(issued.credential)).toBe(activation.hostId);
    expect((await setPolicy(true)).status).toBe(200);
    expect((await fetch(`${base}/v1/registration/activate`, { method: "POST", body: JSON.stringify({ hostId: "direct-host-two" }) })).status).toBe(403);
    expect((await fetch(`${base}/v1/registration/status`)).status).toBe(200);
    expect(await (await fetch(`${base}/v1/registration/status`)).json()).toMatchObject({ enabled: false, qqEmailVerificationRequired: true });
    const overview = await (await fetch(`${base}/v1/admin/overview`, { headers })).json() as { registration: { hosts: number; verifiedHosts: number }; audit: Array<{ action: string }> };
    expect(overview.registration).toMatchObject({ hosts: 1, verifiedHosts: 0 });
    expect(overview.audit[0]?.action).toBe("registration.email_verification");
    await relay.close(); relay = await createRelayServer(options);
    base = relay.url.replace("ws:", "http:"); headers = await login(base);
    expect(await (await fetch(`${base}/v1/registration/status`)).json()).toMatchObject({ enabled: false, qqEmailVerificationRequired: true });
    expect((await authenticate("/v1/runtime", { type: "runtime.authenticate", role: "host", protocolVersion: PROTOCOL_VERSION, credential: issued.credential, runtime: { runtimeId: activation.hostId, name: "Direct Host", cwd: "/", status: "idle" } })).message.type).toBe("runtime.ready");
    expect(await readFile(`${stateFile}.admin.json`, "utf8")).toContain('"qqEmailVerificationRequired":true');
  });

  it("defaults old administrator state to required QQ verification", async () => {
    const stateFile = join(await testDirectory(join(tmpdir(), "orbis-old-admin-")), "admin.json");
    await writeFile(stateFile, JSON.stringify({ version: 1, disabledHosts: [], events: [] }));
    const admin = await RelayAdmin.create({ stateFile, token: "admin-secret" });
    expect(admin.qqEmailVerificationRequired).toBe(true);
    await admin.record("registration.email_verification", "optional", { qqEmailVerificationRequired: false });
    const restarted = await RelayAdmin.create({ stateFile, token: "admin-secret" });
    expect(restarted.qqEmailVerificationRequired).toBe(false);
  });

  it("disables Host routing immediately, persists it across restart, and restores access on enable", async () => {
    const directory = await testDirectory(join(tmpdir(), "orbis-admin-"));
    const stateFile = join(directory, "relay.json");
    let code = "";
    const registration = await RegistrationAuthority.create({ sendMail: async mail => { code = mail.code; } });
    const body = { email: "owner@qq.com", hostId: "host-registered" };
    const challenge = await registration.requestCode(body, "test");
    const activated = await registration.activate({ ...body, ...challenge, code });
    const options = { stateFile, registration, adminToken: "admin-secret", runtimeCredentials: ["legacy-secret"], deviceCredentials: [{ deviceId: "phone-1", credential: "phone-secret", name: '<img src=x onerror=alert(1)>', hostId: body.hostId }] };
    relay = await createRelayServer(options);
    let base = relay.url.replace("ws:", "http:"); let headers = await login(base);
    const hostMessage = { type: "runtime.authenticate", role: "host", protocolVersion: PROTOCOL_VERSION, credential: activated.credential, runtime: { runtimeId: body.hostId, name: "My Host", cwd: "PRIVATE_DIRECTORY", status: "idle" } };
    const host = await authenticate("/v1/runtime", hostMessage);
    const device = await authenticate("/v1/device", { type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-secret" });
    const overview = await (await fetch(`${base}/v1/admin/overview`, { headers })).text();
    expect(overview).toContain('"online":true'); expect(overview).toContain("My Host");
    for (const secret of [activated.credential, "phone-secret", "credentialHash", "PRIVATE_DIRECTORY"]) expect(overview).not.toContain(secret);
    const closed = Promise.all([once(host.socket, "close"), once(device.socket, "close")]);
    expect((await fetch(`${base}/v1/admin/hosts/${body.hostId}`, { method: "POST", headers, body: JSON.stringify({ disabled: true }) })).status).toBe(204);
    await closed;
    expect((await authenticate("/v1/runtime", hostMessage)).message.code).toBe("host_disabled");
    expect((await authenticate("/v1/device", { type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-secret" })).message.code).toBe("host_disabled");
    expect((await fetch(`${base}/v1/pairing-codes`, { method: "POST", headers: { authorization: `Bearer ${activated.credential}` } })).status).toBe(403);
    for (const socket of sockets.splice(0)) socket.terminate();
    await relay.close(); relay = await createRelayServer(options);
    base = relay.url.replace("ws:", "http:"); headers = await login(base);
    expect((await authenticate("/v1/runtime", hostMessage)).message.code).toBe("host_disabled");
    expect((await fetch(`${base}/v1/admin/hosts/${body.hostId}`, { method: "POST", headers, body: JSON.stringify({ disabled: false }) })).status).toBe(204);
    expect((await authenticate("/v1/runtime", hostMessage)).message.type).toBe("runtime.ready");
    const saved = await readFile(`${stateFile}.admin.json`, "utf8");
    expect(saved).toContain("host.enable"); expect(saved).not.toContain("admin-secret");
  });

  it("authorizes an activation reset only through an operator session and preserves phone credentials", async () => {
    // HOST-ACT-07: a direct-activation Host whose desktop token was lost can recover
    // only after operator authorization; unauthenticated callers cannot replace it.
    const stateFile = join(await testDirectory(join(tmpdir(), "orbis-reset-activation-")), "state.json");
    const registrationFile = `${stateFile}.registration.json`;
    let registration = await RegistrationAuthority.create({ stateFile: registrationFile });
    const hostId = "direct-computer";
    const issued = await registration.activate({ hostId }, "test", () => false);
    let options = { stateFile, registration, adminToken: "admin-secret", deviceCredentials: [
      { deviceId: "phone-1", credential: "phone-secret", name: "My Phone", hostId },
    ] };
    relay = await createRelayServer(options);
    let base = relay.url.replace("ws:", "http:");
    let headers = await login(base);
    await fetch(`${base}/v1/admin/registration`, { method: "POST", headers, body: JSON.stringify({ qqEmailVerificationRequired: false }) });
    const activation = () => fetch(`${base}/v1/registration/activate`, { method: "POST", body: JSON.stringify({ hostId }) });
    expect(await (await activation()).json()).toEqual({ error: "host_already_registered", recovery: "administrator" });
    expect(registration.hostForCredential(issued.credential)).toBe(hostId);
    const reset = () => fetch(`${base}/v1/admin/hosts/${hostId}/reset-activation`, { method: "POST", headers });
    expect((await fetch(`${base}/v1/admin/hosts/${hostId}/reset-activation`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${base}/v1/admin/hosts/${hostId}/reset-activation`, { method: "POST", headers: { ...headers, "x-orbis-csrf": "wrong" } })).status).toBe(403);
    expect(registration.hostForCredential(issued.credential)).toBe(hostId);
    const hostMessage = { type: "runtime.authenticate", role: "host", protocolVersion: PROTOCOL_VERSION, credential: issued.credential,
      runtime: { runtimeId: hostId, name: "My Host", cwd: "/", status: "idle" } };
    const host = await authenticate("/v1/runtime", hostMessage);
    const oldCode = await (await fetch(`${base}/v1/pairing-codes`, { method: "POST", headers: { authorization: `Bearer ${issued.credential}` } })).json() as { code: string };
    const closed = once(host.socket, "close");
    expect((await reset()).status).toBe(204);
    await closed;
    expect(registration.hostForCredential(issued.credential)).toBeUndefined();
    expect((await authenticate("/v1/runtime", hostMessage)).message.code).toBe("unauthorized");
    expect((await authenticate("/v1/device", { type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-secret" })).message.type).toBe("device.ready");
    const expiredPairing = await fetch(`${base}/v1/pairings`, { method: "POST", body: JSON.stringify({ code: oldCode.code, deviceName: "late phone" }) });
    expect(expiredPairing.status).toBe(401);
    expect(await expiredPairing.json()).toEqual({ error: "invalid_pairing_code" });
    for (const socket of sockets.splice(0)) socket.terminate();
    await relay.close();
    registration = await RegistrationAuthority.create({ stateFile: registrationFile });
    options = { ...options, registration };
    relay = await createRelayServer(options);
    base = relay.url.replace("ws:", "http:"); headers = await login(base);
    expect(registration.hasHost(hostId)).toBe(true);
    expect(registration.listHosts()).toContainEqual(expect.objectContaining({ hostId, activationResetAt: expect.any(Number) }));
    expect((await fetch(`${base}/v1/admin/hosts/not-existing-host/reset-activation`, { method: "POST", headers })).status).toBe(404);
    const replacementResponse = await activation();
    expect(replacementResponse.status).toBe(201);
    const replacement = await replacementResponse.json() as { credential: string };
    expect(registration.listHosts().find(host => host.hostId === hostId)).not.toHaveProperty("activationResetAt");
    expect((await authenticate("/v1/runtime", { ...hostMessage, credential: replacement.credential })).message.type).toBe("runtime.ready");
    expect((await authenticate("/v1/runtime", hostMessage)).message.code).toBe("unauthorized");
    const overview = await (await fetch(`${base}/v1/admin/overview`, { headers })).json() as { audit: Array<{ action: string; target: string }> };
    expect(overview.audit).toContainEqual(expect.objectContaining({ action: "host.reset_activation", target: hostId }));
    expect((await fetch(`${base}/v1/admin/hosts/${hostId}`, { method: "POST", headers, body: JSON.stringify({ disabled: true }) })).status).toBe(204);
    expect((await reset()).status).toBe(409);
    expect(registration.hostForCredential(replacement.credential)).toBe(hostId);
  });

  it("offers mailbox recovery without returning the registered address or replacing the credential", async () => {
    // HOST-ACT-06: optional email policy must still let a reinstalled verified Host
    // find its existing mailbox-recovery flow, without revealing the mailbox itself.
    let code = "";
    const registration = await RegistrationAuthority.create({ sendMail: async mail => { code = mail.code; } });
    const body = { hostId: "verified-computer", email: "owner@qq.com" };
    const challenge = await registration.requestCode(body, "test");
    const issued = await registration.activate({ ...body, ...challenge, code });
    relay = await createRelayServer({ registration, adminToken: "admin-secret" });
    const base = relay.url.replace("ws:", "http:"), headers = await login(base);
    await fetch(`${base}/v1/admin/registration`, { method: "POST", headers, body: JSON.stringify({ qqEmailVerificationRequired: false }) });
    const conflict = await fetch(`${base}/v1/registration/activate`, { method: "POST", body: JSON.stringify({ hostId: body.hostId }) });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "host_already_registered", recovery: "email" });
    expect(registration.hostForCredential(issued.credential)).toBe(body.hostId);
  });

  it("revokes a device using the protected browser route and prevents reconnection", async () => {
    const stateFile = join(await testDirectory(join(tmpdir(), "orbis-revoke-")), "state.json");
    relay = await createRelayServer({ stateFile, adminToken: "admin-secret", deviceCredentials: [{ deviceId: "phone-1", credential: "phone-secret", name: "My Phone" }] });
    const base = relay.url.replace("ws:", "http:"); const headers = await login(base);
    const device = await authenticate("/v1/device", { type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-secret" });
    const closed = once(device.socket, "close");
    expect((await fetch(`${base}/v1/admin/devices/phone-1`, { method: "DELETE", headers })).status).toBe(204);
    await closed;
    expect((await authenticate("/v1/device", { type: "device.authenticate", protocolVersion: PROTOCOL_VERSION, credential: "phone-secret" })).message.code).toBe("unauthorized");
    const summary = await (await fetch(`${base}/v1/admin/overview`, { headers })).json() as { devices: unknown[]; audit: Array<{ action: string }> };
    expect(summary.devices).toEqual([]); expect(summary.audit[0]?.action).toBe("device.revoke");
    expect(JSON.parse(await readFile(stateFile, "utf8")).devices).toEqual([]);
  });

  it("expires sessions and uses secure cookies on a public HTTPS origin", async () => {
    let now = 1_000;
    const admin = await RelayAdmin.create({ token: "admin-secret", now: () => now });
    let cookie = "";
    const response = { setHeader: (_: string, value: string) => { cookie = value; } } as unknown as ServerResponse;
    const request = { headers: { host: "relay.example", origin: "https://relay.example" }, socket: { remoteAddress: "test" } } as IncomingMessage;
    const session = admin.login(request, response, "admin-secret");
    expect(cookie).toContain("Secure"); expect(cookie).toContain("HttpOnly"); expect(cookie).toContain("SameSite=Strict");
    request.headers.cookie = cookie.split(";")[0]!;
    expect(admin.authenticate(request).csrf).toBe(session.csrf);
    now += 8 * 60 * 60_000 + 1;
    expect(() => admin.authenticate(request)).toThrow("unauthorized");
  });

  it("serves only allowlisted web assets and verified download names", async () => {
    const directory = await testDirectory(join(tmpdir(), "orbis-downloads-"));
    // Android 的 APK 和版本元数据由另一个目录服务（nginx 的 /var/www/orbis-downloads），
    // /v1/site 必须读那一份，而不是凑巧放在 Windows 下载目录里的同名文件。
    const androidDirectory = await testDirectory(join(tmpdir(), "orbis-android-downloads-"));
    const name = "OrbisHost-0.1.14-windows-x64-setup.exe";
    const macName = "OrbisHost-0.1.14-macos-arm64.dmg";
    const intelName = "OrbisHost-0.1.14-macos-x64.dmg";
    const linuxName = "OrbisHost-0.1.27-linux-arm64-cli.tar.gz";
    const linuxWithoutChecksum = "OrbisHost-0.1.27-linux-x64-cli.tar.gz";
    await writeFile(join(directory, name), "test artifact");
    await writeFile(join(directory, `${name}.sha256`), `${"a".repeat(64)}  ${name}`);
    await writeFile(join(directory, macName), "macOS artifact");
    await writeFile(join(directory, `${macName}.sha256`), `${"d".repeat(64)}  ${macName}`);
    await writeFile(join(directory, intelName), "Intel macOS artifact");
    await writeFile(join(directory, `${intelName}.sha256`), `${"f".repeat(64)}  ${intelName}`);
    await writeFile(join(directory, linuxName), "Linux CLI artifact");
    await writeFile(join(directory, `${linuxName}.sha256`), `${"1".repeat(64)}  ${linuxName}\n`);
    await writeFile(join(directory, linuxWithoutChecksum), "not published");
    const unlistedName = "OrbisHost-0.1.11-macos-universal.dmg";
    await writeFile(join(directory, unlistedName), "not released");
    await writeFile(join(directory, `${unlistedName}.sha256`), `${"e".repeat(64)}  ${unlistedName}`);
    await writeFile(join(directory, "orbis.apk.version.json"), JSON.stringify({ version: "0.1.48", versionCode: 49, sha256: "c".repeat(64) }));
    const androidMetadataPath = join(androidDirectory, "orbis.apk.version.json");
    const androidMetadata = { version: "0.1.63", versionCode: 64, sha256: "b".repeat(64) };
    await writeFile(androidMetadataPath, JSON.stringify({ ...androidMetadata, universalSha256: "2".repeat(64) }));
    await writeFile(join(directory, "secret.env"), "never served");
    relay = await createRelayServer({ downloadsDir: directory, androidDownloadsDir: androidDirectory });
    const base = relay.url.replace("ws:", "http:");
    const site = await fetch(base);
    expect(site.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(site.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({
      version: "0.1.14",
      linux: [{ name: linuxName, url: `./downloads/${linuxName}`, checksumUrl: `./downloads/${linuxName}.sha256` }],
      windows: [{ name, url: `downloads/${name}`, checksumUrl: `downloads/${name}.sha256` }],
      macos: [
        { name: macName, url: `downloads/${macName}`, checksumUrl: `downloads/${macName}.sha256` },
        { name: intelName, url: `downloads/${intelName}`, checksumUrl: `downloads/${intelName}.sha256` },
      ],
      // SITE-ANDROID-DUAL-01: both package URLs and digests come from the active Android release.
      android: "https://orbising.com/downloads/orbis.apk",
      androidUniversal: "https://orbising.com/downloads/orbis-universal.apk",
      androidVersion: "0.1.63",
      androidVersionCode: 64,
      androidSha256: "b".repeat(64),
      androidUniversalSha256: "2".repeat(64),
      // SITE-IOS-01: the public invitation is published through the same site API as other platforms.
      ios: "https://testflight.apple.com/join/9zGP1NZX",
      iosVersion: null,
      iosBuild: null,
    });
    const iosMetadataPath = join(androidDirectory, "orbis-ios.version.json");
    await writeFile(iosMetadataPath, JSON.stringify({ version: "0.1.4", build: 15 }));
    await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({
      ios: "https://testflight.apple.com/join/9zGP1NZX",
      iosVersion: "0.1.4",
      iosBuild: "15",
    });
    for (const invalidIos of [{ version: "bad" }, { version: "0.1.4", url: "http://insecure.example/app" }, { version: "0.1.4", extra: true }]) {
      await writeFile(iosMetadataPath, JSON.stringify(invalidIos));
      await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({
        ios: "https://testflight.apple.com/join/9zGP1NZX",
        iosVersion: null,
        iosBuild: null,
      });
    }
    const linuxFull = await fetch(`${base}/downloads/${linuxName}`);
    expect(linuxFull.headers.get("accept-ranges")).toBe("bytes");
    expect(linuxFull.headers.get("etag")).toBe(`"${"1".repeat(64)}"`);
    expect(await linuxFull.text()).toBe("Linux CLI artifact");
    const linuxBounded = await fetch(`${base}/downloads/${linuxName}`, { headers: { Range: "bytes=0-4" } });
    expect(linuxBounded.status).toBe(206);
    expect(linuxBounded.headers.get("content-range")).toBe("bytes 0-4/18");
    expect(linuxBounded.headers.get("content-length")).toBe("5");
    expect(await linuxBounded.text()).toBe("Linux");
    const linuxOpen = await fetch(`${base}/downloads/${linuxName}`, { headers: { Range: "bytes=10-" } });
    expect(linuxOpen.status).toBe(206);
    expect(linuxOpen.headers.get("content-range")).toBe("bytes 10-17/18");
    expect(await linuxOpen.text()).toBe("artifact");
    const linuxSuffix = await fetch(`${base}/downloads/${linuxName}`, { headers: { Range: "bytes=-8" } });
    expect(linuxSuffix.status).toBe(206);
    expect(linuxSuffix.headers.get("content-range")).toBe("bytes 10-17/18");
    expect(await linuxSuffix.text()).toBe("artifact");
    const linuxHeadRange = await fetch(`${base}/downloads/${linuxName}`, { method: "HEAD", headers: { Range: "bytes=0-4" } });
    expect(linuxHeadRange.status).toBe(206);
    expect(linuxHeadRange.headers.get("content-length")).toBe("5");
    const linuxInvalid = await fetch(`${base}/downloads/${linuxName}`, { headers: { Range: "bytes=99-120" } });
    expect(linuxInvalid.status).toBe(416);
    expect(linuxInvalid.headers.get("content-range")).toBe("bytes */18");
    const linuxStaleIfRange = await fetch(`${base}/downloads/${linuxName}`, {
      headers: { Range: "bytes=0-4", "If-Range": "\"stale\"" },
    });
    expect(linuxStaleIfRange.status).toBe(200);
    expect(await linuxStaleIfRange.text()).toBe("Linux CLI artifact");
    expect((await fetch(`${base}/downloads/${linuxWithoutChecksum}`)).status).toBe(404);
    // Rolling back to a legacy single-package release must not advertise a compatibility APK.
    const legacyMetadata = { version: "0.1.62", versionCode: 63, sha256: "3".repeat(64) };
    await writeFile(androidMetadataPath, JSON.stringify(legacyMetadata));
    await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({
      androidVersion: legacyMetadata.version,
      androidVersionCode: legacyMetadata.versionCode,
      androidSha256: legacyMetadata.sha256,
      androidUniversal: null,
      androidUniversalSha256: null,
    });
    for (const invalid of [{ universalSha256: "not-a-sha256" }, { untrusted: true }]) {
      await writeFile(androidMetadataPath, JSON.stringify({ ...androidMetadata, ...invalid }));
      await expect(fetch(`${base}/v1/site`).then(response => response.json())).resolves.toMatchObject({
        androidVersion: null,
        androidVersionCode: null,
        androidSha256: null,
        androidUniversal: null,
        androidUniversalSha256: null,
      });
    }
    expect((await fetch(`${base}/assets/admin.js`)).headers.get("content-type")).toContain("javascript");
    // The cinematic homepage must work under the same strict CSP and finite asset allowlist.
    const homepage = await fetch(base).then(response => response.text());
    expect(homepage).toContain("你只缺");
    expect(homepage).toContain('src="assets/cinema.js"');
    expect(homepage).not.toContain("feature-tour");
    for (const [path, type] of [
      ["cinema.js", "javascript"], ["cinema.css", "text/css"],
      ["tokens.css", "text/css"], ["design-system.css", "text/css"],
      ["design-demo.js", "javascript"], ["design-demo.css", "text/css"],
      ["promo/icons/material-palette.svg", "image/svg+xml"],
      ["phone3d.js", "javascript"], ["phone3d.css", "text/css"],
      ["promo/agents/lobe-claudecode-color.svg", "image/svg+xml"],
      // AGENT-MARK-01: the picker and film must load their product marks under the existing CSP.
      ["promo/agents/kimi-code.svg", "image/svg+xml"], ["promo/agents/antigravity.svg", "image/svg+xml"],
      ["promo/agents/opencode-light.svg", "image/svg+xml"], ["promo/agents/opencode-dark.svg", "image/svg+xml"],
      ["promo/agents/NOTICES.txt", "text/plain"],
      ["promo/orbis-symbol-2048.png", "image/png"],
    ]) {
      const asset = await fetch(`${base}/assets/${path}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain(type);
      expect(asset.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    }
    expect((await fetch(`${base}/assets/promo/unlisted.svg`)).status).toBe(404);
    const redirect = await fetch(`${base}/admin`, { redirect: "manual" });
    expect(redirect.headers.get("location")).toBe("admin/");
    expect((await fetch(`${base}/downloads/secret.env`)).status).toBe(404);
    expect((await fetch(`${base}/downloads/${unlistedName}`)).status).toBe(404);
    expect((await fetch(`${base}/assets/../main.js`)).status).toBe(404);
    const release = await fetch(`${base}/downloads/${name}`);
    expect(await release.text()).toBe("test artifact");
    expect(release.headers.get("content-disposition")).toContain(name);
    expect((await fetch(`${base}/downloads/${name}`, { method: "HEAD" })).headers.get("content-length")).toBe("13");
    const macRelease = await fetch(`${base}/downloads/${macName}`);
    expect(await macRelease.text()).toBe("macOS artifact");
    expect(macRelease.headers.get("content-disposition")).toContain(macName);
    expect((await fetch(`${base}/downloads/${macName}`, { method: "HEAD" })).headers.get("content-length")).toBe("14");
    expect(await fetch(`${base}/downloads/${macName}.sha256`).then(response => response.text())).toBe(`${"d".repeat(64)}  ${macName}\n`);
    expect(await fetch(`${base}/downloads/${intelName}`).then(response => response.text())).toBe("Intel macOS artifact");
    expect((await fetch(`${base}/downloads/${intelName}`, { method: "HEAD" })).headers.get("content-length")).toBe("20");
    expect(await fetch(`${base}/downloads/${intelName}.sha256`).then(response => response.text())).toBe(`${"f".repeat(64)}  ${intelName}\n`);
  });
});
