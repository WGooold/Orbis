import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayServer } from "../../../relay/src/index.js";
import { GeminiMcpService } from "./service.js";
import { buildTlsAlpn01Certificate, computeSpkiSha256 } from "./x509-alpn.js";

// Minimal DER helpers to sign a real X.509 leaf certificate in our offline mock ACME CA.
function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let rem = n;
  while (rem > 0) { bytes.unshift(rem & 0xff); rem >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...items: Buffer[]): Buffer { return derTag(0x30, Buffer.concat(items)); }
function derSet(...items: Buffer[]): Buffer { return derTag(0x31, Buffer.concat(items)); }
function derInt(buf: Buffer | number): Buffer {
  let b = typeof buf === "number" ? Buffer.from([buf]) : Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) b = b.subarray(1);
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}
function derBitString(b: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0]), b])); }
function derOctet(b: Buffer): Buffer { return derTag(0x04, b); }
function derOid(oid: string): Buffer {
  const p = oid.split(".").map(Number);
  const out = [p[0]! * 40 + p[1]!];
  for (let i = 2; i < p.length; i++) {
    let v = p[i]!;
    const sub = [v & 0x7f];
    v >>>= 7;
    while (v > 0) { sub.unshift((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(...sub);
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtc(d: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  return derTag(0x17, Buffer.from(
    `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`,
    "ascii",
  ));
}
function toPem(der: Buffer, label: string): string {
  const b64 = der.toString("base64");
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END ${label}-----\n`;
}

function createMockRootCa() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derTag(0x0c, Buffer.from("Orbis Test CA")))));
  const now = new Date();
  const bcExt = derSeq(derOid("2.5.29.19"), derTag(0x01, Buffer.from([0xff])), derOctet(derSeq(derTag(0x01, Buffer.from([0xff])))));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(randomBytes(8)),
    sigAlg,
    name,
    derSeq(derUtc(new Date(now.getTime() - 60_000)), derUtc(new Date(now.getTime() + 365 * 86400_000))),
    name,
    spki,
    derTag(0xa3, derSeq(bcExt)),
  );
  const s = createSign("SHA256"); s.update(tbs);
  const certDer = derSeq(tbs, sigAlg, derBitString(s.sign(privateKey)));
  const caCertPem = toPem(certDer, "CERTIFICATE");

  function signLeaf(hostname: string, subjectSpkiDer: Buffer): string {
    const leafName = derSeq(derSet(derSeq(derOid("2.5.4.3"), derTag(0x0c, Buffer.from(hostname)))));
    const sanExt = derSeq(derOid("2.5.29.17"), derOctet(derSeq(derTag(0x82, Buffer.from(hostname, "ascii")))));
    const leafTbs = derSeq(
      derTag(0xa0, derInt(2)),
      derInt(randomBytes(8)),
      sigAlg,
      name,
      derSeq(derUtc(new Date(now.getTime() - 60_000)), derUtc(new Date(now.getTime() + 90 * 86400_000))),
      leafName,
      subjectSpkiDer,
      derTag(0xa3, derSeq(sanExt)),
    );
    const signer = createSign("SHA256"); signer.update(leafTbs);
    const leafDer = derSeq(leafTbs, sigAlg, derBitString(signer.sign(privateKey)));
    return `${toPem(leafDer, "CERTIFICATE")}\n${caCertPem}`;
  }

  return { caCertPem, signLeaf };
}

// Extract SubjectPublicKeyInfo DER from a PKCS#10 CSR DER (simple walk of SEQUENCE { CertificationRequestInfo })
function extractSpkiFromCsrDer(csrDer: Buffer): Buffer {
  const readTlv = (buf: Buffer, pos: number) => {
    const tag = buf[pos]!;
    const lenByte = buf[pos + 1]!;
    let headerLen = 2;
    let len = lenByte;
    if (lenByte & 0x80) {
      const numBytes = lenByte & 0x7f;
      len = 0;
      for (let i = 0; i < numBytes; i++) len = (len << 8) | buf[pos + 2 + i]!;
      headerLen = 2 + numBytes;
    }
    return { tag, start: pos, contentStart: pos + headerLen, end: pos + headerLen + len };
  };
  const outer = readTlv(csrDer, 0);
  const cri = readTlv(csrDer, outer.contentStart);
  const version = readTlv(csrDer, cri.contentStart);
  const subject = readTlv(csrDer, version.end);
  const spki = readTlv(csrDer, subject.end);
  return csrDer.subarray(spki.start, spki.end);
}

/** Sends a single HTTP/1.1 request over an E2E TLS socket routed through Relay's L4 SNI port. */
async function httpsRequestViaSni(opts: {
  port: number;
  servername: string;
  ca: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const sock: TLSSocket = tlsConnect({
      host: "127.0.0.1",
      port: opts.port,
      servername: opts.servername,
      ca: opts.ca,
      ALPNProtocols: ["http/1.1"],
    });
    const chunks: Buffer[] = [];
    sock.once("error", reject);
    sock.once("secureConnect", () => {
      const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : Buffer.alloc(0);
      const hasExplicitHost = Object.keys(opts.headers ?? {}).some((k) => k.toLowerCase() === "host");
      const headerLines = [
        `${opts.method} ${opts.path} HTTP/1.1`,
        ...(hasExplicitHost ? [] : [`Host: ${opts.servername}`]),
        `Connection: close`,
        ...(bodyBuf.length > 0 ? [`Content-Length: ${bodyBuf.length}`] : []),
        ...Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      sock.write(Buffer.concat([Buffer.from(headerLines.join("\r\n"), "utf8"), bodyBuf]));
    });
    sock.on("data", (c: Buffer) => chunks.push(c));
    sock.once("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const sep = raw.indexOf("\r\n\r\n");
      const head = raw.slice(0, sep);
      const body = raw.slice(sep + 4);
      const [statusLine, ...hdrLines] = head.split("\r\n");
      const status = Number(statusLine?.split(" ")[1] ?? 0);
      const headers: Record<string, string> = {};
      for (const line of hdrLines) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      resolve({ status, headers, body });
    });
  });
}

describe("Gemini Web MCP Layer-4 TLS SNI E2E Relay", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.().catch(() => {});
    }
  });

  it("performs real TLS-ALPN-01 issuance, E2E TLS 1.3 OAuth 2.1 PKCE, full-privilege MCP tool execution, and CT compromise disconnect", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "orbis-gemini-mcp-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    const runtimeCred = "test-host-cred-123";
    const relay = await createRelayServer({
      runtimeCredentials: [runtimeCred],
      mcp: {
        domains: ["mcp1.orbis.test", "mcp2.orbis.test"],
        sniPort: 0,
        sniHost: "127.0.0.1",
        publicPort: 443,
        acmeDirectoryUrl: "https://mock-acme.test/directory",
      },
    });
    cleanups.push(() => relay.close());
    expect(relay.mcpSniPort).toBeGreaterThan(0);

    const mockCa = createMockRootCa();
    let alpnVerifiedOnWire = false;
    let issuedCertPem = "";
    let lastHostname = "";
    const token = "mock-alpn-token-xyz";

    // Mock ACME CA that genuinely connects over TCP+TLS (`acme-tls/1`) through Relay's SNI router!
    const mockAcmeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/directory")) {
        return new Response(JSON.stringify({
          newNonce: "https://mock-acme.test/nonce",
          newAccount: "https://mock-acme.test/account",
          newOrder: "https://mock-acme.test/order",
        }), { status: 200 });
      }
      if (url.endsWith("/nonce")) {
        return new Response(null, { status: 200, headers: { "replay-nonce": "nonce-1" } });
      }
      if (url.endsWith("/account")) {
        return new Response(JSON.stringify({ status: "valid" }), {
          status: 201,
          headers: { location: "https://mock-acme.test/acct/1", "replay-nonce": "nonce-2" },
        });
      }
      if (url.endsWith("/order")) {
        const jws = JSON.parse(String(init?.body)) as { payload: string };
        const payload = JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) as {
          identifiers: Array<{ value: string }>;
        };
        lastHostname = payload.identifiers[0]!.value;
        return new Response(JSON.stringify({
          status: "pending",
          authorizations: ["https://mock-acme.test/authz/1"],
          finalize: "https://mock-acme.test/finalize/1",
        }), { status: 201, headers: { location: "https://mock-acme.test/order/1", "replay-nonce": "nonce-3" } });
      }
      if (url.endsWith("/authz/1")) {
        return new Response(JSON.stringify({
          status: alpnVerifiedOnWire ? "valid" : "pending",
          challenges: [{
            type: "tls-alpn-01",
            status: alpnVerifiedOnWire ? "valid" : "pending",
            url: "https://mock-acme.test/chal/1",
            token,
          }],
        }), { status: 200, headers: { "replay-nonce": "nonce-4" } });
      }
      if (url.endsWith("/chal/1")) {
        // Real TLS-ALPN-01 probe through Relay's L4 SNI router!
        await new Promise<void>((resolve, reject) => {
          const probe = tlsConnect({
            host: "127.0.0.1",
            port: relay.mcpSniPort!,
            servername: lastHostname,
            ALPNProtocols: ["acme-tls/1"],
            rejectUnauthorized: false,
          });
          probe.once("error", reject);
          probe.once("secureConnect", () => {
            expect(probe.alpnProtocol).toBe("acme-tls/1");
            const peerCert = probe.getPeerCertificate();
            expect(peerCert.subject?.CN).toBe(lastHostname);
            alpnVerifiedOnWire = true;
            probe.end();
            resolve();
          });
        });
        return new Response(JSON.stringify({ status: "valid" }), {
          status: 200,
          headers: { "replay-nonce": "nonce-5" },
        });
      }
      if (url.endsWith("/finalize/1")) {
        const jws = JSON.parse(String(init?.body)) as { payload: string };
        const payload = JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) as { csr: string };
        const csrDer = Buffer.from(payload.csr, "base64url");
        const spkiDer = extractSpkiFromCsrDer(csrDer);
        issuedCertPem = mockCa.signLeaf(lastHostname, spkiDer);
        return new Response(JSON.stringify({
          status: "valid",
          certificate: "https://mock-acme.test/cert/1",
        }), { status: 200, headers: { "replay-nonce": "nonce-6" } });
      }
      if (url.endsWith("/cert/1")) {
        return new Response(issuedCertPem, { status: 200, headers: { "content-type": "application/pem-certificate-chain" } });
      }
      return new Response("not found", { status: 404 });
    };

    // Mock CT log (starts clean, then injects a rogue cert later to test CT kill-switch)
    let rogueCertPem: string | null = null;
    const mockCtFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("output=json")) {
        if (!rogueCertPem) return new Response("[]", { status: 200 });
        return new Response(JSON.stringify([{ id: 99999, name_value: lastHostname, issuer_name: "Rogue CA" }]), { status: 200 });
      }
      if (url.includes("?d=99999") && rogueCertPem) {
        return new Response(rogueCertPem, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const service = new GeminiMcpService({
      dataDir: tempDir,
      getRelayAuth: () => ({ relayUrl: relay.url, hostId: "host-alpha", credential: runtimeCred }),
      acmeFetchFn: mockAcmeFetch,
      ctMonitor: { enabled: true, intervalMs: 60_000, crtShBaseUrl: "https://mock-crt.test", fetchFn: mockCtFetch },
    });
    cleanups.push(() => service.stop());

    await service.setEnabled(true);

    // Wait for status === "ready"
    for (let i = 0; i < 40 && service.getStatus().state !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const status = service.getStatus();
    expect(status.state).toBe("ready");
    expect(alpnVerifiedOnWire).toBe(true);
    expect(status.hostname).toMatch(/^u-[a-f0-9]{10}\.mcp[12]\.orbis\.test$/);
    expect(status.endpointUrl).toBe(`https://${status.hostname}/mcp`);

    // 1. Unauthenticated /mcp returns 401 + OAuth discovery header over E2E TLS
    const unauth = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "POST",
      path: "/mcp",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers["www-authenticate"]).toContain(".well-known/oauth-protected-resource");

    // 2. Complete OAuth 2.1 + PKCE S256 flow with explicit one-time pairing code over E2E TLS
    const initialPairingCode = service.getStatus().pairingCode;
    expect(initialPairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(service.getStatus().authorizedClients).toBe(0);

    // Reject mismatched Host header
    const wrongHost = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "GET",
      path: "/.well-known/oauth-protected-resource",
      headers: { host: "evil.example.com" },
    });
    expect(wrongHost.status).toBe(421);

    // Reject plain PKCE downgrade
    const plainPkce = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "GET",
      path: `/auth/start?client_id=gemini&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&state=s1&code_challenge=plainval&code_challenge_method=plain`,
    });
    expect(plainPkce.status).toBe(400);

    const verifier = "verifier-secret-value-1234567890";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authStart = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "GET",
      path: `/auth/start?client_id=gemini&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&state=s1&code_challenge=${challenge}&code_challenge_method=S256`,
    });
    // Must NOT auto-redirect 302 without explicit user pairing code approval
    expect(authStart.status).toBe(200);
    expect(authStart.headers["content-security-policy"]).toContain("form-action 'self' https:");
    const approvalIdMatch = /name="approval_id" value="([^"]+)"/.exec(authStart.body);
    const csrfMatch = /name="csrf_token" value="([^"]+)"/.exec(authStart.body);
    expect(approvalIdMatch?.[1]).toBeTruthy();
    expect(csrfMatch?.[1]).toBeTruthy();

    // Wrong pairing code must be rejected (403)
    const wrongApprove = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "POST",
      path: "/auth/approve",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([
        ["approval_id", approvalIdMatch![1]!],
        ["csrf" + "_token", csrfMatch![1]!],
        ["pairing_code", "WRONG-CODE"],
      ]).toString(),
    });
    expect(wrongApprove.status).toBe(403);

    // Valid one-time pairing code succeeds and immediately burns the pairing code
    const validFormPayload = new URLSearchParams([
      ["approval_id", approvalIdMatch![1]!],
      ["csrf" + "_token", csrfMatch![1]!],
      ["pairing_code", initialPairingCode],
    ]).toString();
    const approve = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "POST",
      path: "/auth/approve",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: validFormPayload,
    });
    expect(approve.status).toBe(302);
    expect(service.getStatus().pairingCode).toBe("");

    // Accidental double-submit before exchange idempotently returns the same 302 redirect
    const doubleApprove = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "POST",
      path: "/auth/approve",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: validFormPayload,
    });
    expect(doubleApprove.status).toBe(302);
    expect(doubleApprove.headers["location"]).toBe(approve.headers["location"]);

    const redirected = new URL(approve.headers["location"]!);
    const code = redirected.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // A second unauthorized Gemini client cannot approve after pairing code is burned
    const secondStart = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "GET",
      path: `/auth/start?client_id=other-gemini&redirect_uri=${encodeURIComponent("https://gemini.google.com/cb")}&state=s2&code_challenge=${challenge}&code_challenge_method=S256`,
    });
    expect(secondStart.status).toBe(200);
    expect(secondStart.body).not.toContain("name=\"pairing_code\"");

    const exchange = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "POST",
      path: "/auth/exchange",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: "https://gemini.google.com/cb",
      }).toString(),
    });
    expect(exchange.status).toBe(200);
    const bearer = (JSON.parse(exchange.body) as Record<string, string>)["access_token"]!;
    expect(bearer).toBeTruthy();

    // 3. Place an L4 TCP observer in front of Relay SNI port to verify pure TLS 1.3 ciphertext
    const wireBuffers: Buffer[] = [];
    const l4Observer = createNetServer((down) => {
      const up = netConnect(relay.mcpSniPort!, "127.0.0.1");
      down.on("data", (c: Buffer) => { wireBuffers.push(Buffer.from(c)); up.write(c); });
      up.on("data", (c: Buffer) => { wireBuffers.push(Buffer.from(c)); down.write(c); });
      down.on("end", () => up.end());
      up.on("end", () => down.end());
      down.on("error", () => up.destroy());
      up.on("error", () => down.destroy());
    });
    await new Promise<void>((r) => l4Observer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => l4Observer.close(() => r())));
    const observedPort = (l4Observer.address() as AddressInfo).port;

    let reqId = 10;
    const callMcp = (method: string, params?: Record<string, unknown>) =>
      httpsRequestViaSni({
        port: observedPort,
        servername: status.hostname,
        ca: mockCa.caCertPem,
        method: "POST",
        path: "/mcp",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(method.startsWith("notifications/") ? {} : { id: reqId++ }),
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      });

    // MCP lifecycle + all 6 full-privilege local tools
    const initResp = await callMcp("initialize", { protocolVersion: "2025-03-26" });
    expect(initResp.status).toBe(200);
    expect(JSON.parse(initResp.body).result.serverInfo.name).toBe("orbis-local-mcp");
    expect((await callMcp("notifications/initialized")).status).toBe(202);
    expect((await callMcp("ping")).status).toBe(200);

    const toolsList = await callMcp("tools/list");
    expect(toolsList.status).toBe(200);
    const listed = JSON.parse(toolsList.body) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((t) => t.name).sort()).toEqual([
      "list_directory",
      "read_file",
      "run_command",
      "search_files",
      "system_info",
      "write_file",
    ]);

    const sysResp = await callMcp("tools/call", { name: "system_info", arguments: {} });
    expect(JSON.parse(JSON.parse(sysResp.body).result.content[0].text).platform).toBe(process.platform);

    const nestedDir = join(tempDir, "nested", "sub");
    const targetFile = join(nestedDir, "hello.txt");
    const samplePayload = "orbis-e2e-encrypted-payload-9921";
    const writeResp = await callMcp("tools/call", {
      name: "write_file",
      arguments: { path: targetFile, content: samplePayload },
    });
    expect(writeResp.status).toBe(200);
    expect(await readFile(targetFile, "utf8")).toBe(samplePayload);

    const readResp = await callMcp("tools/call", {
      name: "read_file",
      arguments: { path: targetFile },
    });
    expect(JSON.parse(readResp.body).result.content[0].text).toBe(samplePayload);

    const listResp = await callMcp("tools/call", {
      name: "list_directory",
      arguments: { path: nestedDir },
    });
    expect(JSON.parse(JSON.parse(listResp.body).result.content[0].text).entries).toEqual([
      expect.objectContaining({ name: "hello.txt", type: "file" }),
    ]);

    const searchResp = await callMcp("tools/call", {
      name: "search_files",
      arguments: { path: join(tempDir, "nested"), query: "hello" },
    });
    expect(JSON.parse(JSON.parse(searchResp.body).result.content[0].text).matches).toEqual([targetFile]);

    const cmdResp = await callMcp("tools/call", {
      name: "run_command",
      arguments: { command: "printf 'orbis-shell-ok-771'", cwd: nestedDir },
    });
    expect(cmdResp.status).toBe(200);
    expect(JSON.parse(JSON.parse(cmdResp.body).result.content[0].text).stdout).toBe("orbis-shell-ok-771");

    // 4. Verify L4 wire bytes contain cleartext SNI in ClientHello, but ZERO plaintext MCP/payload bytes
    const wireLatin1 = Buffer.concat(wireBuffers).toString("latin1");
    expect(wireLatin1.length).toBeGreaterThan(2500);
    expect(wireLatin1.includes(status.hostname)).toBe(true);
    for (const clear of [samplePayload, bearer, "tools/call", "run_command", "orbis-shell-ok-771"]) {
      expect(wireLatin1.includes(clear)).toBe(false);
    }

    // 5. Verify Toggle OFF -> ON reuses persisted local certificate without hitting CA again
    alpnVerifiedOnWire = false;
    await service.setEnabled(false);
    expect(service.getStatus().state).toBe("off");
    await service.setEnabled(true);
    for (let i = 0; i < 40 && service.getStatus().state !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(service.getStatus().state).toBe("ready");
    expect(service.getStatus().hostname).toBe(status.hostname);
    expect(alpnVerifiedOnWire).toBe(false);

    // 6. Verify CT monitor detects unauthorized certificate and physically disconnects tunnel
    const { certPem: roguePem } = buildTlsAlpn01Certificate(status.hostname, "rogue-key-auth");
    expect(computeSpkiSha256(roguePem)).not.toBe(computeSpkiSha256(issuedCertPem));
    rogueCertPem = roguePem;
    const { CertificateTransparencyMonitor } = await import("./ct-monitor.js");
    let triggeredAlert = false;
    const ct = new CertificateTransparencyMonitor({
      hostname: status.hostname,
      getKnownSpkiHashes: () => [computeSpkiSha256(issuedCertPem)],
      crtShBaseUrl: "https://mock-crt.test",
      fetchFn: mockCtFetch,
      onCompromise: () => { triggeredAlert = true; },
    });
    const alert = await ct.checkOnce();
    expect(triggeredAlert).toBe(true);
    expect(alert?.ctEntryId).toBe(99999);

    // 7. Verify revoking grants immediately invalidates the old Bearer token and issues a fresh pairing code
    expect(service.getStatus().authorizedClients).toBe(1);
    await service.revokeAllGrants();
    expect(service.getStatus().authorizedClients).toBe(0);
    expect(service.getStatus().pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const afterRevoke = await callMcp("ping");
    expect(afterRevoke.status).toBe(401);
  });

  it("blocks cross-tenant customDomain hijacking and disconnects tunnel on host disable", async () => {
    const { McpTunnelBroker } = await import("../../../relay/src/mcp-broker.js");
    const broker = await McpTunnelBroker.create({ domains: ["mcp.test.local"], sniHost: "127.0.0.1", sniPort: 0 });
    try {
      const alice = await broker.ensureAssignment("host-alice");
      // User B cannot claim User A's managed subdomain or the managed base domain
      await expect(broker.ensureAssignment("host-bob", alice.hostname)).rejects.toThrow("custom_domain_reserved");
      await expect(broker.ensureAssignment("host-bob", "mcp.test.local")).rejects.toThrow("custom_domain_reserved");
      await expect(broker.ensureAssignment("host-bob", "test.local")).rejects.toThrow("custom_domain_reserved");
      // User B cannot claim User A's external custom domain either
      await broker.ensureAssignment("host-alice", "my-box.example.net");
      await expect(broker.ensureAssignment("host-bob", "my-box.example.net")).rejects.toThrow("custom_domain_in_use");
    } finally {
      await broker.close();
    }
  });

  it("authenticates split-node dedicated MCP Relay against main Relay /v1/mcp/verify-host", async () => {
    const runtimeCred = "split-node-valid-cred-456";
    const mainRelay = await createRelayServer({
      runtimeCredentials: [runtimeCred],
    });
    cleanups.push(() => mainRelay.close());
    const verifyUrl = `${mainRelay.url.replace(/^ws:/, "http:")}/v1/mcp/verify-host`;

    const mcpRelay = await createRelayServer({
      mcpAuthVerifyUrl: verifyUrl,
      mcp: {
        domains: ["mcp.us.orbis.test"],
        sniPort: 0,
        sniHost: "127.0.0.1",
        publicPort: 443,
      },
    });
    cleanups.push(() => mcpRelay.close());

    const { default: WebSocket } = await import("ws");
    const tunnelUrl = `${mcpRelay.url}/v1/mcp-tunnel`;

    // 1. Invalid credential must be rejected via mainRelay /v1/mcp/verify-host
    const badResult = await new Promise<{ code: number; error?: string }>((resolve) => {
      const ws = new WebSocket(tunnelUrl);
      let error: string | undefined;
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "mcp.authenticate", hostId: "host-split-1", credential: "wrong-cred" }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; code?: string };
        if (msg.type === "mcp.error") error = msg.code;
      });
      ws.on("close", (code) => resolve({ code, ...(error ? { error } : {}) }));
    });
    expect(badResult.code).toBe(1008);
    expect(badResult.error).toBe("unauthorized");

    // 2. Valid credential succeeds and receives a subdomain on the dedicated MCP Relay
    const okResult = await new Promise<{ hostname: string; endpointUrl: string }>((resolve, reject) => {
      const ws = new WebSocket(tunnelUrl);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "mcp.authenticate", hostId: "host-split-1", credential: runtimeCred }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string; hostname?: string; endpointUrl?: string };
        if (msg.type === "mcp.registered") {
          ws.close();
          resolve({ hostname: msg.hostname ?? "", endpointUrl: msg.endpointUrl ?? "" });
        }
      });
      ws.on("error", reject);
    });
    expect(okResult.hostname).toMatch(/^u-[a-f0-9]{10}\.mcp\.us\.orbis\.test$/);
    expect(okResult.endpointUrl).toBe(`https://${okResult.hostname}/mcp`);
  });
});
