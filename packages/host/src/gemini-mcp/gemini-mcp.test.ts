import { spawn } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startAdminWorker } from "./admin-channel.js";
import { AdminError, launchAdminWorker } from "./admin-launch.js";
import { connectWorker } from "./admin-worker.js";
import { createRelayServer } from "../../../relay/src/index.js";
import {
  MCP_FRAME_DATA,
  MCP_FRAME_OPEN,
  MCP_FRAME_RESET,
  createMcpSniRouter,
  decodeTunnelFrame,
  type ActiveMcpTunnel,
} from "../../../relay/src/mcp-sni-router.js";
import { LocalAcmeClient, type PersistedAcmeState } from "./acme-client.js";
import { LocalGeminiMcpServer } from "./http-handler.js";
import { LocalMcpTools } from "./mcp-tools.js";
import { GeminiMcpService } from "./service.js";
import { buildLocalIpcCertificate, buildTlsAlpn01Certificate, computeSpkiSha256 } from "./x509-alpn.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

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

/** Builds a valid TLS ClientHello payload for SNI framing tests and splits it across N TLS records. */
function buildSyntheticClientHelloHandshake(hostname: string, extraPaddingBytes = 64): Buffer {
  const hostBytes = Buffer.from(hostname, "ascii");
  // server_name extension (0x0000)
  const sniListEntry = Buffer.concat([
    Buffer.from([0x00]),
    Buffer.from([(hostBytes.length >> 8) & 0xff, hostBytes.length & 0xff]),
    hostBytes,
  ]);
  const sniExtData = Buffer.concat([
    Buffer.from([(sniListEntry.length >> 8) & 0xff, sniListEntry.length & 0xff]),
    sniListEntry,
  ]);
  const sniExt = Buffer.concat([
    Buffer.from([0x00, 0x00]),
    Buffer.from([(sniExtData.length >> 8) & 0xff, sniExtData.length & 0xff]),
    sniExtData,
  ]);
  // padding extension (0x0015) BEFORE server_name so SNI sits past record 1 boundary
  const padData = Buffer.alloc(extraPaddingBytes, 0);
  const padExt = Buffer.concat([
    Buffer.from([0x00, 0x15]),
    Buffer.from([(padData.length >> 8) & 0xff, padData.length & 0xff]),
    padData,
  ]);
  const extensions = Buffer.concat([padExt, sniExt]);

  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), // legacy_version TLS 1.2
    randomBytes(32), // random
    Buffer.from([0x00]), // session_id len 0
    Buffer.from([0x00, 0x02, 0x13, 0x01]), // cipher_suites: TLS_AES_128_GCM_SHA256
    Buffer.from([0x01, 0x00]), // compression_methods: null
    Buffer.from([(extensions.length >> 8) & 0xff, extensions.length & 0xff]),
    extensions,
  ]);

  const handshakeHeader = Buffer.from([
    0x01, // ClientHello
    (body.length >> 16) & 0xff,
    (body.length >> 8) & 0xff,
    body.length & 0xff,
  ]);
  return Buffer.concat([handshakeHeader, body]);
}

function wrapInTlsHandshakeRecords(handshakeMessage: Buffer, chunkSizes: number[]): Buffer {
  const records: Buffer[] = [];
  let offset = 0;
  for (const size of chunkSizes) {
    if (offset >= handshakeMessage.length) break;
    const slice = handshakeMessage.subarray(offset, Math.min(offset + size, handshakeMessage.length));
    offset += slice.length;
    records.push(Buffer.concat([
      Buffer.from([0x16, 0x03, 0x01, (slice.length >> 8) & 0xff, slice.length & 0xff]),
      slice,
    ]));
  }
  if (offset < handshakeMessage.length) {
    const rest = handshakeMessage.subarray(offset);
    records.push(Buffer.concat([
      Buffer.from([0x16, 0x03, 0x01, (rest.length >> 8) & 0xff, rest.length & 0xff]),
      rest,
    ]));
  }
  return Buffer.concat(records);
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

  it.each(["darwin", "win32"] as const)("launches only the fixed worker and recognizes cancellation on %s without a real prompt", async platform => {
    const endpoint = { port: 53218, ticketPath: "/path with ' quotes/ticket", cert: "public-certificate" };
    const run = vi.fn<NonNullable<Parameters<typeof launchAdminWorker>[3]>>().mockRejectedValue(
      platform === "darwin" ? { stderr: "cancelled (-128)" } : { code: 1223 },
    );
    await expect(launchAdminWorker(endpoint, new AbortController().signal, platform, run)).rejects.toThrow("已取消系统管理员授权");
    expect(run).toHaveBeenCalledOnce();
    const [binary, args, options] = run.mock.calls[0]!;
    const descriptor = Buffer.from(JSON.stringify(endpoint)).toString("base64url");
    if (platform === "darwin") {
      expect(binary).toBe("/usr/bin/osascript");
      expect(args.join(" ")).toContain("with administrator privileges");
      expect(args.slice(-3)).toEqual([process.execPath, expect.stringMatching(/admin-worker\.js$/), descriptor]);
    } else {
      expect(binary).toMatch(/powershell\.exe$/i);
      expect(args.join(" ")).toContain("-Verb RunAs");
      expect(options.env).toMatchObject({ ORBIS_NODE: process.execPath, ORBIS_WORKER: expect.stringMatching(/admin-worker\.js$/), ORBIS_ENDPOINT: descriptor });
    }
    expect(args.join(" ")).not.toContain(endpoint.ticketPath);
  });

  it("rejects an invalid IPC ticket and an unpinned Host; removes the bootstrap before tool use", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-ipc-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    let ticket = "";
    let workerDone: Promise<void> | undefined;
    const worker = await startAdminWorker(root, AbortSignal.timeout(4_000), async endpoint => {
      ticket = await readFile(endpoint.ticketPath, "utf8");
      expect(ticket).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(endpoint)).not.toContain(ticket);
      if (process.platform !== "win32") expect((await stat(endpoint.ticketPath)).mode & 0o777).toBe(0o600);
      const options = { ca: endpoint.cert, servername: "localhost", headers: { authorization: `Bearer ${"0".repeat(64)}` } };
      const denied = new WebSocket(`wss://127.0.0.1:${endpoint.port}`, options);
      const error = await new Promise<Error>(resolve => denied.once("error", resolve));
      expect(error.message).toContain("401");
      await connectWorker({ ...endpoint, cert: buildLocalIpcCertificate().certPem });
      workerDone = connectWorker(endpoint);
    });
    cleanups.push(() => worker.stop());
    expect(await readdir(root)).toEqual([]);
    const [info, read] = await Promise.all([worker.execute("system_info", {}), worker.execute("list_directory", { path: root })]);
    expect(JSON.parse((info.content[0] as { text: string }).text).elevated).toBe(true);
    expect(JSON.stringify([info, read])).not.toContain(ticket);
    expect(JSON.parse((read.content[0] as { text: string }).text).entries).toEqual([]);
    await worker.stop();
    await workerDone;
    await expect(worker.execute("system_info", {})).rejects.toThrow(/断开/);
  });

  it("expires the worker lease without a Host heartbeat and kills outstanding command jobs", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-lease-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const worker = await startAdminWorker(root, AbortSignal.timeout(4_000), async endpoint => {
      // Use a lease shorter than the Host's ping interval to simulate an orphan.
      void connectWorker(endpoint, 1_200);
    });
    cleanups.push(() => worker.stop());
    const job = await worker.execute("run_command", {
      command: `${JSON.stringify(process.execPath)} -e "console.log(process.pid);setTimeout(()=>{},30000)"`,
      cwd: root, yield_ms: 500,
    });
    const { jobId, running, stdout } = JSON.parse((job.content[0] as { text: string }).text);
    expect(running).toBe(true);
    expect(stdout.trim()).toMatch(/^\d+$/);
    await expect(worker.execute("command_job", { job_id: jobId, action: "wait", wait_ms: 4_000 })).rejects.toThrow(/断开/);
    await worker.closed;
    await vi.waitFor(() => expect(() => process.kill(Number(stdout), 0)).toThrow());
  });

  it.each(["host stop", "lease expiry", "broken transport"] as const)(
    "reaps a separate worker and its nested command tree on %s", async reason => {
      const root = await mkdtemp(join(tmpdir(), "orbis-admin-process-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      // Run the built module in a separate, unprivileged Node. No CLI bypass, OS prompt,
      // shared command map, or forced process.exit to mask a leaked handle.
      const workerUrl = new URL("../../dist/gemini-mcp/admin-worker.js", import.meta.url).href;
      let workerPid!: number;
      let exited!: Promise<number | null>;
      const worker = await startAdminWorker(root, AbortSignal.timeout(6_000), async endpoint => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", `
          import { readFileSync } from 'node:fs';
          import { connectWorker } from ${JSON.stringify(workerUrl)};
          await connectWorker(JSON.parse(readFileSync(0, 'utf8')), ${reason === "lease expiry" ? 2_500 : 20_000});
        `], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root }, stdio: ["pipe", "ignore", "inherit"] });
        workerPid = child.pid!;
        exited = new Promise(resolve => child.once("exit", resolve));
        child.stdin.end(JSON.stringify(endpoint));
      });
      cleanups.push(() => worker.stop());
      expect(workerPid).not.toBe(process.pid);
      const service = new GeminiMcpService({ dataDir: root, getRelayAuth: () => null, createAdminWorker: async () => worker });
      cleanups.push(() => service.stop());
      await service.setEnabled(true);
      const standard = service["toolSession"]();
      const info = JSON.parse(((await standard.execute("system_info", {})).content[0] as { text: string }).text);
      expect((await service.setAdminEnabled(true)).elevated).toBe(true);
      const { execute } = service["toolSession"]();
      if (reason === "host stop") {
        // Both the worker's home and working directory differ from the Host's.
        expect(JSON.parse(((await execute("system_info", { paths: { homeDir: root, cwd: root } })).content[0] as { text: string }).text))
          .toMatchObject({ homedir: info.homedir, cwd: info.cwd, elevated: true });
        const target = join(root, "relative.txt");
        const fromHome = `~/${relative(info.homedir, target)}`;
        const fromCwd = relative(info.cwd, target);
        expect((await execute("write_file", { path: fromCwd, content: "before", expected_sha256: "new" })).isError).toBeFalsy();
        expect((await execute("edit_file", { path: fromHome, edits: [{ old_text: "before", new_text: "after" }] })).isError).toBeFalsy();
        expect(await readFile(target, "utf8")).toBe("after");
        expect(((await execute("read_file", { path: fromCwd })).content[0] as { text: string }).text).toContain("after");
        for (const name of ["list_directory", "search_files"]) {
          const found = await execute(name, { path: `~/${relative(info.homedir, root)}`, query: "relative.txt" });
          expect((found.content[0] as { text: string }).text).toContain("relative.txt");
        }
        const pwd = await execute("run_command", { command: `${JSON.stringify(process.execPath)} -p "process.cwd()"` });
        expect(JSON.parse((pwd.content[0] as { text: string }).text).stdout.trim()).toBe(info.homedir);
      }
      const fixture = join(root, "nested.cjs");
      await writeFile(fixture, `require('node:child_process').spawn(process.execPath, ['-e',
        'process.on("SIGTERM",()=>{});console.log(JSON.stringify([process.ppid,process.pid]));setTimeout(()=>{},30000)'
      ], {stdio: 'inherit'});`);
      const send = vi.spyOn(WebSocket.prototype, "send");
      const job = await execute("run_command", {
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}`, cwd: root, yield_ms: 650,
      });
      const transport = send.mock.contexts[0] as WebSocket;
      send.mockRestore();
      const snapshot = JSON.parse((job.content[0] as { text: string }).text);
      expect(snapshot.running).toBe(true);
      const pids: number[] = JSON.parse(snapshot.stdout);
      expect(new Set([workerPid, ...pids]).size).toBe(3);
      for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
      const poll = await execute("command_job", { job_id: snapshot.jobId, action: "poll" });
      expect(JSON.parse((poll.content[0] as { text: string }).text).running).toBe(true);
      if (reason === "host stop") {
        await service.stop();
        expect(service.getStatus().adminState).toBe("off");
        await worker.stop(); // idempotent, and only resolves with a positive cleanup receipt
      } else {
        if (reason === "broken transport") transport.terminate();
        await worker.closed;
        await expect(worker.stop()).rejects.toThrow(/未确认/);
        expect(service.getStatus()).toMatchObject({ elevated: false, adminState: "error" });
        const fallback = await service["toolSession"]().execute("system_info", {});
        expect(fallback.isError).toBeFalsy();
        expect(fallback._meta).toMatchObject({ elevated: false, adminState: "error" });
        const fallbackBlock = fallback.content[0]!;
        expect(fallbackBlock.type === "text" ? JSON.parse(fallbackBlock.text) : null).toMatchObject({ elevated: false });
      }
      expect(await exited).toBe(0);
      await vi.waitFor(() => {
        for (const pid of [workerPid, ...pids]) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      });
    }, 15_000,
  );

  it.each(["missing", "failed", "timeout"])("rejects a %s cleanup receipt even on a normal WebSocket close", async outcome => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-ack-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const worker = await startAdminWorker(root, AbortSignal.timeout(4_000), async endpoint => {
      const ticket = await readFile(endpoint.ticketPath, "utf8");
      const options = { ca: endpoint.cert, servername: "localhost", headers: { authorization: `Bearer ${ticket}` } };
      const peer = new WebSocket(`wss://127.0.0.1:${endpoint.port}`, options);
      peer.once("message", () => {
        if (outcome !== "missing") peer.send(JSON.stringify({ stopped: outcome }));
        peer.close(1000);
      });
    });
    await expect(worker.stop()).rejects.toThrow(outcome === "timeout" ? /超时/ : outcome === "failed" ? /失败/ : /未确认/);
  });

  it.each(["complete", "failed", "timeout"])("reports %s when worker stop overlaps an atomic rename", async outcome => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-write-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const worker = await startAdminWorker(root, AbortSignal.timeout(4_000), async endpoint => {
      void connectWorker(endpoint);
    });
    cleanups.push(() => worker.stop());
    const path = join(root, "result.txt");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const renaming = vi.fn(async (...args: Parameters<typeof rename>) => {
      await gate;
      if (outcome !== "complete") throw new Error("rename failed");
      await fs.rename(...args);
    });
    vi.mocked(rename).mockImplementationOnce(renaming);
    const drain = vi.spyOn(LocalMcpTools.prototype, "drain");
    try {
      const write = worker.execute("write_file", { path, content: "finished" }).catch(() => undefined);
      await vi.waitFor(() => expect(renaming).toHaveBeenCalledOnce());
      const settled = vi.fn();
      const stopping = worker.stop().then(() => settled("complete"), (error: Error) => settled(error.message));
      await vi.waitFor(() => expect(drain).toHaveBeenCalledOnce());
      expect(settled).not.toHaveBeenCalled();
      if (outcome !== "timeout") release();
      await stopping;
      await write;
      if (outcome === "complete") {
        expect(settled).toHaveBeenCalledWith("complete");
        expect(await readFile(path, "utf8")).toBe("finished");
      } else {
        expect(settled).toHaveBeenCalledWith(expect.stringContaining(outcome === "timeout" ? "超时" : "失败"));
      }
    } finally {
      release();
      await Promise.allSettled(drain.mock.results.map(result => result.value));
      drain.mockRestore();
    }
    expect((await readdir(root)).some(file => file.endsWith(".orbis-mcp.tmp"))).toBe(false);
  }, 10_000);

  it("pauses only while requesting/stopping, revokes a late grant on cancellation, and falls back to standard permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-withdraw-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const stop = vi.fn(async () => {});
    const createAdminWorker = vi.fn(async (_directory: string, signal: AbortSignal) => {
      await gate;
      expect(signal.aborted).toBe(true);
      return { stop, execute: vi.fn(), closed: new Promise<void>(() => {}) };
    });
    const service = new GeminiMcpService({ dataDir: root, createAdminWorker, getRelayAuth: () => null });
    cleanups.push(() => service.stop());
    service.restoreAdminPreference();
    expect(service.getStatus()).toMatchObject({ elevated: false, adminState: "reauthorize" });
    await service.setEnabled(true);
    const onStartupReauth = await service["toolSession"]().execute("system_info", {});
    expect(onStartupReauth.isError).toBeFalsy();
    expect(onStartupReauth._meta).toMatchObject({ elevated: false, adminState: "reauthorize" });

    const before = service["toolSession"]();
    const pending = service.setAdminEnabled(true);
    await vi.waitFor(() => expect(createAdminWorker).toHaveBeenCalledOnce());
    const duringRequest = service["toolSession"]();
    expect((await duringRequest.execute("system_info", {})).isError).toBe(true);
    const cancel = service.cancelAdminAuthorization();
    finish();
    await pending;
    expect(await cancel).toMatchObject({ elevated: false, adminState: "error", adminError: expect.stringContaining("取消") });
    expect(stop).toHaveBeenCalledOnce();
    for (const stale of [before, duringRequest]) expect((await stale.execute("system_info", {})).isError).toBe(true);
    const fallbackAfterCancel = await service["toolSession"]().execute("system_info", {});
    expect(fallbackAfterCancel.isError).toBeFalsy();
    expect(fallbackAfterCancel._meta).toMatchObject({ elevated: false, adminState: "error" });
    expect((await service.setAdminEnabled(false)).adminState).toBe("off");
    expect((await service["toolSession"]().execute("system_info", {})).isError).toBeFalsy();
  });

  it("falls back to standard permissions and can reauthorize after a rejected worker stop", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-failed-stop-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const stop = vi.fn(async () => {}).mockRejectedValueOnce(new Error("private-worker-detail"));
    const createAdminWorker = vi.fn(async () => ({ stop, execute: vi.fn(), closed: new Promise<void>(() => {}) }));
    const service = new GeminiMcpService({ dataDir: root, getRelayAuth: () => null, createAdminWorker });
    cleanups.push(() => service.stop());
    await service.setEnabled(true);
    await service.setAdminEnabled(true);
    const elevatedSession = service["toolSession"]();
    const result = await service.setAdminEnabled(false);
    expect(result).toMatchObject({ adminState: "error", elevated: false, adminError: expect.stringContaining("清理") });
    expect(JSON.stringify(result)).not.toContain("private-worker-detail");
    expect((await elevatedSession.execute("system_info", {})).isError).toBe(true);
    const standardFallback = await service["toolSession"]().execute("system_info", {});
    expect(standardFallback.isError).toBeFalsy();
    expect(standardFallback._meta).toMatchObject({ elevated: false, adminState: "error" });
    expect((await service.setAdminEnabled(true)).adminState).toBe("active");
    expect((await service.setAdminEnabled(false)).adminState).toBe("off");
    expect(stop).toHaveBeenCalledTimes(2);
    expect((await service["toolSession"]().execute("system_info", {})).isError).toBeFalsy();
  });

  it.each(["write_file", "edit_file"])("waits for the in-flight standard %s rename before authorizing", async name => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-drain-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const createAdminWorker = vi.fn(async () => ({ stop: async () => {}, execute: vi.fn(), closed: new Promise<void>(() => {}) }));
    const service = new GeminiMcpService({ dataDir: root, getRelayAuth: () => null, createAdminWorker });
    cleanups.push(() => service.stop());
    await service.setEnabled(true);
    const path = join(root, "drain.txt");
    await writeFile(path, "before");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const renaming = vi.fn(async (...args: Parameters<typeof rename>) => { await gate; await fs.rename(...args); });
    vi.mocked(rename).mockImplementationOnce(renaming);
    const write = service["toolSession"]().execute(name, { path, content: "after", edits: [{ old_text: "before", new_text: "after" }] });
    await vi.waitFor(() => expect(renaming).toHaveBeenCalledOnce());
    const change = service.setAdminEnabled(true);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(createAdminWorker).not.toHaveBeenCalled();
      expect(await readFile(path, "utf8")).toBe("before");
    } finally { release(); }
    expect((await change).adminState).toBe("active");
    expect((await write).isError).toBe(true); // Old session cannot deliver into the new one.
    expect(await readFile(path, "utf8")).toBe("after");
  });

  it("rolls back a denied request, redacts launch failures, and closes a late worker on disable", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-cancel-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const stop = vi.fn(async () => {});
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const createAdminWorker = vi.fn(async (_directory: string, signal: AbortSignal) => {
      await gate;
      expect(signal.aborted).toBe(true);
      return { stop, closed: new Promise<void>(() => {}), execute: vi.fn() };
    }).mockRejectedValueOnce(new AdminError("已取消系统管理员授权"))
      .mockRejectedValueOnce(new Error("sensitive-launch-arguments"));
    const service = new GeminiMcpService({ dataDir: root, createAdminWorker, getRelayAuth: () => null });
    cleanups.push(() => service.stop());
    expect(service.getStatus()).toMatchObject({ elevated: false, adminState: "off", adminError: "" });
    await service.setAdminEnabled(true);
    expect(createAdminWorker).not.toHaveBeenCalled();
    await service.setEnabled(true);
    expect(await service.setAdminEnabled(true)).toMatchObject({ elevated: false, adminState: "error", adminError: expect.stringContaining("取消") });
    expect(await service.setAdminEnabled(true)).toMatchObject({ elevated: false, adminState: "error" });
    expect(JSON.stringify(service.getStatus())).not.toContain("sensitive-launch-arguments");
    const pending = service.setAdminEnabled(true);
    const duplicate = service.setAdminEnabled(true);
    await vi.waitFor(() => expect(createAdminWorker).toHaveBeenCalledTimes(3));
    expect(service.getStatus()).toMatchObject({ adminState: "requesting", elevated: false });
    const disabled = service.setEnabled(false);
    finish();
    await Promise.all([disabled, pending, duplicate]);
    expect(stop).toHaveBeenCalledOnce();
    expect(service.getStatus()).toMatchObject({ enabled: false, elevated: false, adminState: "off", adminError: "" });
  });

  it("cleans a pending IPC listener and ticket when the desktop cancels the prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-admin-abort-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const controller = new AbortController();
    const pending = startAdminWorker(root, controller.signal, async endpoint => {
      expect((await stat(endpoint.ticketPath)).isFile()).toBe(true);
      controller.abort();
    });
    await expect(pending).rejects.toThrow();
    expect(controller.signal.aborted).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it.each([false, true])("performs TLS-ALPN-01 issuance, E2E TLS 1.3 OAuth 2.1 PKCE, all 9 tools (elevated=%s), and CT checks", async elevated => {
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

    const routed = new Set<string>();
    const workerStopped = vi.fn();
    const prompt = vi.fn(async () => {
      const worker = await startAdminWorker(tempDir, AbortSignal.timeout(4_000), async endpoint => {
        void connectWorker(endpoint).then(workerStopped);
      });
      return { ...worker, execute: (name: string, args: Record<string, unknown>) => {
        routed.add(name);
        return worker.execute(name, args);
      } };
    });
    const service = new GeminiMcpService({
      createAdminWorker: prompt,
      dataDir: tempDir,
      getRelayAuth: () => ({ relayUrl: relay.url, hostId: "host-alpha", credential: runtimeCred }),
      acmeFetchFn: mockAcmeFetch,
      ctMonitor: { enabled: true, intervalMs: 150, crtShBaseUrl: "https://mock-crt.test", fetchFn: mockCtFetch },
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

    // Unauthenticated OPTIONS preflight on /mcp succeeds with 204 CORS headers
    const preflight = await httpsRequestViaSni({
      port: relay.mcpSniPort!,
      servername: status.hostname,
      ca: mockCa.caCertPem,
      method: "OPTIONS",
      path: "/mcp",
      headers: { Origin: "https://gemini.google.com" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("https://gemini.google.com");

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
    expect(redirected.searchParams.get("iss")).toBe(`https://${status.hostname}`);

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
    const exchangeJson = JSON.parse(exchange.body) as Record<string, string>;
    const bearer = exchangeJson["access_token"]!;
    expect(bearer).toBeTruthy();
    expect(exchangeJson["refresh_token"]).toBeTruthy();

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

    // MCP lifecycle + all 9 full-privilege local File + Shell tools
    const initResp = await callMcp("initialize", { protocolVersion: "2025-11-25" });
    expect(initResp.status).toBe(200);
    const initResult = JSON.parse(initResp.body).result as {
      protocolVersion: string;
      serverInfo: { name: string };
      instructions?: string;
    };
    expect(initResult.serverInfo.name).toBe("orbis-local-mcp");
    expect(initResult.serverInfo).toMatchObject({ elevated: false });
    expect(prompt).not.toHaveBeenCalled();
    if (elevated) {
      // The same OAuth client falls back to standard permissions if OS prompt is cancelled, and sees elevated=true once authorized.
      prompt.mockRejectedValueOnce(new AdminError("已取消系统管理员授权"));
      expect((await service.setAdminEnabled(true)).adminState).toBe("error");
      const fallbackCall = await callMcp("tools/call", { name: "system_info", arguments: {} });
      const fallbackResult = JSON.parse(fallbackCall.body).result;
      expect(fallbackResult.isError).toBeFalsy();
      expect(fallbackResult._meta).toMatchObject({ elevated: false, adminState: "error" });
      expect(JSON.parse(fallbackResult.content[0].text)).toMatchObject({ elevated: false });
      expect(await service.setAdminEnabled(true)).toMatchObject({ adminState: "active", elevated: true, authorizedClients: 1 });
      const repeated = await callMcp("initialize");
      expect(JSON.parse(repeated.body).result.serverInfo.elevated).toBe(true);
      expect(repeated.body).not.toMatch(/ticketPath|PRIVATE KEY|Bearer/);
    }
    expect(initResult.protocolVersion).toBe("2025-11-25");
    expect(initResult.instructions).toContain("local computer");
    expect((await callMcp("notifications/initialized")).status).toBe(202);
    expect((await callMcp("ping")).status).toBe(200);

    const toolsList = await callMcp("tools/list");
    expect(toolsList.status).toBe(200);
    const listed = JSON.parse(toolsList.body) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      };
    };
    expect(listed.result.tools.map((t) => t.name).sort()).toEqual([
      "command_job",
      "desktop_annotate",
      "desktop_batch",
      "desktop_clipboard",
      "desktop_inspect",
      "desktop_keyboard",
      "desktop_list_displays",
      "desktop_mouse",
      "desktop_screenshot",
      "desktop_stop",
      "desktop_wait",
      "desktop_windows",
      "edit_file",
      "list_directory",
      "read_document",
      "read_file",
      "read_image",
      "run_command",
      "search_files",
      "system_info",
      "write_file",
    ]);
    const readOnlyNames = listed.result.tools
      .filter((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)
      .map((t) => t.name)
      .sort();
    expect(readOnlyNames).toEqual([
      "desktop_list_displays",
      "desktop_screenshot",
      "desktop_wait",
      "list_directory",
      "read_document",
      "read_file",
      "read_image",
      "search_files",
      "system_info",
    ]);
    for (const tool of listed.result.tools) {
      expect(typeof tool.annotations?.title).toBe("string");
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
    }

    const sysResp = await callMcp("tools/call", { name: "system_info", arguments: {} });
    expect(JSON.parse(JSON.parse(sysResp.body).result.content[0].text)).toMatchObject({ platform: process.platform, elevated });
    expect(JSON.parse(sysResp.body).result._meta.elevated).toBe(elevated);

    const nestedDir = join(tempDir, "nested", "sub");
    const targetFile = join(nestedDir, "hello.txt");
    const samplePayload = "orbis-e2e-encrypted-payload-9921";
    const writeResp = await callMcp("tools/call", {
      name: "write_file",
      arguments: { path: targetFile, content: samplePayload, expected_sha256: "new" },
    });
    expect(writeResp.status).toBe(200);
    expect(await readFile(targetFile, "utf8")).toBe(samplePayload);

    // Reject accidental overwrite when expected_sha256 === "new" on existing file
    const conflictNew = await callMcp("tools/call", {
      name: "write_file",
      arguments: { path: targetFile, content: "overwrite", expected_sha256: "new" },
    });
    expect(JSON.parse(conflictNew.body).result.isError).toBe(true);

    const readResp = await callMcp("tools/call", {
      name: "read_file",
      arguments: { path: targetFile, include_metadata: true },
    });
    const readJson = JSON.parse(readResp.body).result as {
      content: Array<{ text: string }>;
      _meta: { sha256: string };
    };
    const readMetaPayload = JSON.parse(readJson.content[0]!.text) as { content: string; sha256: string };
    expect(readMetaPayload.content).toBe(samplePayload);
    expect(readJson._meta.sha256).toBe(createHash("sha256").update(samplePayload).digest("hex"));

    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const imageFile = join(nestedDir, "pixel.png");
    await writeFile(imageFile, tinyPng);
    const imgResp = await callMcp("tools/call", {
      name: "read_image",
      arguments: { path: imageFile },
    });
    const imgJson = JSON.parse(imgResp.body).result as {
      content: Array<{ type: string; mimeType?: string; data?: string; text?: string }>;
      isError?: boolean;
    };
    expect(imgJson.isError).toBeFalsy();
    expect(imgJson.content[0]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: tinyPng.toString("base64"),
    });

    const rtfFile = join(nestedDir, "sample.rtf");
    await writeFile(rtfFile, "{\\rtf1\\ansi\\deff0 {\\b Orbis Document Guard}\\par Ready for E2E.}", "utf8");
    const blockedRtfRead = await callMcp("tools/call", {
      name: "read_file",
      arguments: { path: rtfFile },
    });
    expect(JSON.parse(blockedRtfRead.body).result.isError).toBe(true);
    expect(JSON.parse(blockedRtfRead.body).result.content[0].text).toContain("read_document");

    const docResp = await callMcp("tools/call", {
      name: "read_document",
      arguments: { path: rtfFile },
    });
    const docJson = JSON.parse(docResp.body).result as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
      _meta?: { format: string };
    };
    expect(docJson.isError).toBeFalsy();
    expect(docJson._meta?.format).toBe("rtf");
    expect(docJson.content[0]?.text).toContain("Orbis Document Guard");

    // Surgical edit_file with SHA-256 verification and CRLF preservation
    const crlfFile = join(nestedDir, "crlf.ts");
    const initialCrlf = "const a = 1;\r\nconst b = 2;\r\n";
    await writeFile(crlfFile, initialCrlf, "utf8");
    const initialCrlfSha = createHash("sha256").update(initialCrlf).digest("hex");

    const badShaEdit = await callMcp("tools/call", {
      name: "edit_file",
      arguments: {
        path: crlfFile,
        expected_sha256: "0".repeat(64),
        edits: [{ old_text: "const b = 2;", new_text: "const b = 42;" }],
      },
    });
    expect(JSON.parse(badShaEdit.body).result.isError).toBe(true);

    const goodEdit = await callMcp("tools/call", {
      name: "edit_file",
      arguments: {
        path: crlfFile,
        expected_sha256: initialCrlfSha,
        edits: [{ old_text: "const b = 2;\n", new_text: "const b = 42;\nconst c = 3;\n" }],
      },
    });
    expect(JSON.parse(goodEdit.body).result.isError).toBeUndefined();
    expect(await readFile(crlfFile, "utf8")).toBe("const a = 1;\r\nconst b = 42;\r\nconst c = 3;\r\n");

    const listResp = await callMcp("tools/call", {
      name: "list_directory",
      arguments: { path: nestedDir },
    });
    expect(JSON.parse(JSON.parse(listResp.body).result.content[0].text).entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "hello.txt", type: "file" }),
        expect.objectContaining({ name: "crlf.ts", type: "file" }),
      ]),
    );

    // search_files skips ignored build directories (dist/target) and supports content_pattern grep
    await mkdir(join(nestedDir, "dist"), { recursive: true });
    await writeFile(join(nestedDir, "dist", "hello-ignored.js"), "const b = 42;\n", "utf8");

    const searchResp = await callMcp("tools/call", {
      name: "search_files",
      arguments: { path: join(tempDir, "nested"), query: "hello" },
    });
    expect(JSON.parse(JSON.parse(searchResp.body).result.content[0].text).matches).toEqual([targetFile]);

    const grepResp = await callMcp("tools/call", {
      name: "search_files",
      arguments: { path: join(tempDir, "nested"), content_pattern: "const b = 42" },
    });
    const grepData = JSON.parse(JSON.parse(grepResp.body).result.content[0].text) as {
      matches: string[];
      contentMatches: Array<{ path: string; line: number }>;
    };
    expect(grepData.matches).toEqual([crlfFile]);
    expect(grepData.contentMatches[0]).toMatchObject({ path: crlfFile, line: 2 });

    const cmdResp = await callMcp("tools/call", {
      name: "run_command",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('orbis-shell-ok-771')"`,
        cwd: nestedDir,
      },
    });
    expect(cmdResp.status).toBe(200);
    expect(JSON.parse(JSON.parse(cmdResp.body).result.content[0].text).stdout).toBe("orbis-shell-ok-771");

    // Async command_job yield, wait, and cancel
    const asyncStartResp = await callMcp("tools/call", {
      name: "run_command",
      arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log('tick-1'); setTimeout(() => console.log('tick-2'), 3000);"`,
        cwd: nestedDir,
        yield_ms: 150,
        idempotency_key: "idem-async-1",
      },
    });
    const asyncSnap = JSON.parse(JSON.parse(asyncStartResp.body).result.content[0].text) as {
      jobId: string;
      running: boolean;
      stdout: string;
    };
    expect(asyncSnap.running).toBe(true);
    expect(asyncSnap.jobId).toMatch(/^job_[a-f0-9]{16}$/);

    // Replaying same idempotency_key returns the same in-flight jobId without spawning duplicate process
    const replayResp = await callMcp("tools/call", {
      name: "run_command",
      arguments: {
        command: "echo should-not-run",
        cwd: nestedDir,
        yield_ms: 50,
        idempotency_key: "idem-async-1",
      },
    });
    expect(JSON.parse(JSON.parse(replayResp.body).result.content[0].text).jobId).toBe(asyncSnap.jobId);

    const cancelResp = await callMcp("tools/call", {
      name: "command_job",
      arguments: { job_id: asyncSnap.jobId, action: "cancel" },
    });
    const cancelSnap = JSON.parse(JSON.parse(cancelResp.body).result.content[0].text) as {
      running: boolean;
      cancelled: boolean;
      status: string;
    };
    expect(cancelSnap.running).toBe(false);
    expect(cancelSnap.cancelled).toBe(true);
    expect(cancelSnap.status).toBe("cancelled");

    expect([...routed].sort()).toEqual(
      elevated ? listed.result.tools.map(tool => tool.name).filter(n => !n.startsWith("desktop_")).sort() : [],
    );
    expect(prompt).toHaveBeenCalledTimes(elevated ? 2 : 0); // one cancellation, one successful authorization, no per-call prompts
    if (elevated) {
      const activeJob = await callMcp("tools/call", { name: "run_command", arguments: {
        command: `${JSON.stringify(process.execPath)} -e "console.log(process.pid); setTimeout(()=>{},30000)"`,
        cwd: tempDir, yield_ms: 500,
      } });
      const beforeSwitch = JSON.parse(JSON.parse(activeJob.body).result.content[0].text);
      expect(beforeSwitch.running).toBe(true);
      expect(beforeSwitch.stdout.trim()).toMatch(/^\d+$/);
      expect(await service.setAdminEnabled(false)).toMatchObject({ elevated: false, adminState: "off", authorizedClients: 1 });
      await vi.waitFor(() => expect(() => process.kill(Number(beforeSwitch.stdout), 0)).toThrow());
      const expired = await callMcp("tools/call", { name: "command_job", arguments: { job_id: beforeSwitch.jobId, action: "poll" } });
      expect(JSON.parse(expired.body).result.isError).toBe(true);
      expect(workerStopped).toHaveBeenCalledOnce();
      expect(JSON.parse((await callMcp("initialize")).body).result.serverInfo.elevated).toBe(false);
      const normal = await callMcp("tools/call", { name: "system_info", arguments: {} });
      expect(JSON.parse(JSON.parse(normal.body).result.content[0].text).elevated).toBe(false);
      await service.setAdminEnabled(true);
    }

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
    expect(service.getStatus()).toMatchObject({ state: "off", elevated: false });
    expect(workerStopped).toHaveBeenCalledTimes(elevated ? 2 : 0);
    await service.setEnabled(true);
    for (let i = 0; i < 40 && service.getStatus().state !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(service.getStatus().state).toBe("ready");
    expect(service.getStatus().hostname).toBe(status.hostname);
    expect(alpnVerifiedOnWire).toBe(false);

    // 6. Revoking grants immediately invalidates the old Bearer and issues a fresh pairing code.
    expect(service.getStatus().authorizedClients).toBe(1);
    await service.revokeAllGrants();
    expect(service.getStatus().authorizedClients).toBe(0);
    expect(service.getStatus().pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const afterRevoke = await callMcp("ping");
    expect(afterRevoke.status).toBe(401);

    // 7. Exercise the actual service CT kill-switch, including the privileged worker.
    if (elevated) await service.setAdminEnabled(true);
    const { certPem: roguePem } = buildTlsAlpn01Certificate(status.hostname, "rogue-key-auth");
    expect(computeSpkiSha256(roguePem)).not.toBe(computeSpkiSha256(issuedCertPem));
    rogueCertPem = roguePem;
    await vi.waitFor(() => {
      expect(service.getStatus()).toMatchObject({ state: "ct_alert", ctAlert: { ctEntryId: 99999 }, elevated: false, adminState: "off" });
      expect(workerStopped).toHaveBeenCalledTimes(elevated ? 3 : 0);
    }, { timeout: 3_000 });
  });

  it("blocks cross-tenant customDomain hijacking, clears customDomain on null/empty, and disconnects tunnel on host disable", async () => {
    const { McpTunnelBroker } = await import("../../../relay/src/mcp-broker.js");
    const broker = await McpTunnelBroker.create({ domains: ["mcp.test.local"], sniHost: "127.0.0.1", sniPort: 0 });
    try {
      const alice = await broker.ensureAssignment("host-alice");
      expect(alice.hostname).toMatch(/^u-[a-f0-9]{10}\.mcp\.test\.local$/);
      // User B cannot claim User A's managed subdomain or the managed base domain
      await expect(broker.ensureAssignment("host-bob", alice.hostname)).rejects.toThrow("custom_domain_reserved");
      await expect(broker.ensureAssignment("host-bob", "mcp.test.local")).rejects.toThrow("custom_domain_reserved");
      await expect(broker.ensureAssignment("host-bob", "test.local")).rejects.toThrow("custom_domain_reserved");
      // User B cannot claim User A's external custom domain either
      const aliceCustom = await broker.ensureAssignment("host-alice", "my-box.example.net");
      expect(aliceCustom.customDomain).toBe("my-box.example.net");
      await expect(broker.ensureAssignment("host-bob", "my-box.example.net")).rejects.toThrow("custom_domain_in_use");

      // Clearing customDomain via null restores Alice's managed subdomain and frees my-box.example.net
      const aliceRestored = await broker.ensureAssignment("host-alice", null);
      expect(aliceRestored.hostname).toBe(alice.hostname);
      expect(aliceRestored.customDomain).toBeUndefined();
      const bobCustom = await broker.ensureAssignment("host-bob", "my-box.example.net");
      expect(bobCustom.customDomain).toBe("my-box.example.net");
    } finally {
      await broker.close();
    }
  });

  it("authenticates split-node dedicated MCP Relay against main Relay /v1/mcp/verify-host with shared secret and rate limit", async () => {
    const runtimeCred = "split-node-valid-cred-456";
    const verifySecret = "verify-shared-secret-xyz";
    const mainRelay = await createRelayServer({
      runtimeCredentials: [runtimeCred],
      mcpVerifySecret: verifySecret,
    });
    cleanups.push(() => mainRelay.close());
    const verifyUrl = `${mainRelay.url.replace(/^ws:/, "http:")}/v1/mcp/verify-host`;

    // Direct call without x-orbis-mcp-verify-secret must be rejected with 401
    const unauthVerify = await fetch(verifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId: "host-split-1", credential: runtimeCred }),
    });
    expect(unauthVerify.status).toBe(401);

    const mcpRelay = await createRelayServer({
      mcpAuthVerifyUrl: verifyUrl,
      mcpVerifySecret: verifySecret,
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

  it("reassembles multi-record TLS ClientHello, strips PROXY protocol v1 headers, and emits MCP_FRAME_RESET on client disconnect", async () => {
    const frames: Array<{ type: number; streamId: number; payload: Buffer }> = [];
    let resetResolve!: () => void;
    const resetReceived = new Promise<void>((r) => { resetResolve = r; });

    const targetHost = "u-fragtest.mcp.orbis.test";
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      bufferedAmount: 0,
      send(buf: Buffer) {
        const decoded = decodeTunnelFrame(buf);
        if (!decoded) return;
        frames.push({ type: decoded.type, streamId: decoded.streamId, payload: Buffer.from(decoded.payload) });
        if (decoded.type === MCP_FRAME_RESET) resetResolve();
      },
    };

    const activeTunnel: ActiveMcpTunnel = {
      hostId: "host-frag",
      socket: fakeWs as unknown as import("ws").WebSocket,
      hostnames: new Set([targetHost]),
      streams: new Map(),
      nextStreamId: 1,
    };

    // Default router (trustProxyProtocol=false) must reject spoofed PROXY headers over loopback
    const strictRouter = await createMcpSniRouter({
      host: "127.0.0.1",
      port: 0,
      lookupTunnel: (hostname) => (hostname === targetHost ? activeTunnel : undefined),
    });
    cleanups.push(() => strictRouter.close());
    await new Promise<void>((resolve) => {
      const spoofed = netConnect(strictRouter.port, "127.0.0.1", () => {
        spoofed.write(Buffer.from("PROXY TCP4 203.0.113.77 127.0.0.1 51234 443\r\n", "ascii"));
        spoofed.write(buildSyntheticClientHelloHandshake(targetHost, 16));
      });
      spoofed.once("close", () => resolve());
    });
    expect(frames).toHaveLength(0);

    const router = await createMcpSniRouter({
      host: "127.0.0.1",
      port: 0,
      maxConnectionsPerIp: 2,
      trustProxyProtocol: true,
      lookupTunnel: (hostname) => (hostname === targetHost ? activeTunnel : undefined),
    });
    cleanups.push(() => router.close());

    const handshake = buildSyntheticClientHelloHandshake(targetHost, 120);
    const multiRecordTls = wrapInTlsHandshakeRecords(handshake, [18, 25, 40]);
    const proxyHeader = Buffer.from("PROXY TCP4 203.0.113.77 127.0.0.1 51234 443\r\n", "ascii");

    await new Promise<void>((resolve, reject) => {
      const client = netConnect(router.port, "127.0.0.1", () => {
        // Send PROXY header + fragmented TLS records across multiple TCP writes
        client.write(proxyHeader);
        client.write(multiRecordTls.subarray(0, 14));
        setTimeout(() => {
          client.write(multiRecordTls.subarray(14));
          setTimeout(() => {
            client.destroy();
            resolve();
          }, 40);
        }, 15);
      });
      client.once("error", reject);
    });

    await resetReceived;
    expect(frames[0]?.type).toBe(MCP_FRAME_OPEN);
    const forwardedTls = Buffer.concat(frames.filter((f) => f.type === MCP_FRAME_DATA).map((f) => f.payload));
    expect(forwardedTls.equals(multiRecordTls)).toBe(true);
    expect(frames.some((f) => f.type === MCP_FRAME_RESET)).toBe(true);
  });

  it("supports confidential DCR clients (client_secret_basic), refresh_token rotation, and blocks untrusted unregistered redirects", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "orbis-mcp-oauth-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    let origin = "";
    const mcpServer = new LocalGeminiMcpServer({
      getOrigin: () => origin,
      getHostName: () => "Studio Mac",
      stateFile: join(tempDir, "grants.json"),
    });
    const httpServer = createHttpServer((req, res) => {
      void mcpServer.handleHttpRequest(req, res);
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => httpServer.close(() => r())));
    const port = (httpServer.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;

    const initialState = await mcpServer.ensureLoadedAndReady();
    expect(initialState.pairingCode).toBeTruthy();

    // 1. Unregistered arbitrary third-party redirect_uri is rejected
    const untrustedStart = await fetch(
      `${origin}/auth/start?client_id=unregistered&redirect_uri=${encodeURIComponent("https://evil.example.org/cb")}&code_challenge=abc&code_challenge_method=S256`,
    );
    expect(untrustedStart.status).toBe(400);

    // 2. Register a confidential DCR client with client_secret_basic
    const regResp = await fetch(`${origin}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Enterprise Connector",
        redirect_uris: ["https://connector.example.org/oauth/cb"],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    });
    expect(regResp.status).toBe(201);
    const reg = (await regResp.json()) as { client_id: string; client_secret: string };
    expect(reg.client_id).toMatch(/^orbis_mcp_/);
    expect(reg.client_secret.length).toBeGreaterThan(24);

    // 3. Complete PKCE authorization for registered confidential client
    const verifier = "confidential-pkce-verifier-987654321";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const startResp = await fetch(
      `${origin}/auth/start?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("https://connector.example.org/oauth/cb")}&state=xyz&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect(startResp.status).toBe(200);
    const startHtml = await startResp.text();
    const approvalId = /name="approval_id" value="([^"]+)"/.exec(startHtml)![1]!;
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(startHtml)![1]!;

    const approveResp = await fetch(`${origin}/auth/approve`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: approvalId,
        csrf_token: csrfToken,
        pairing_code: initialState.pairingCode,
      }).toString(),
    });
    expect(approveResp.status).toBe(302);
    const callbackLocation = new URL(approveResp.headers.get("location")!);
    const authCode = callbackLocation.searchParams.get("code")!;
    expect(callbackLocation.searchParams.get("iss")).toBe(origin);

    // 4. Missing client_secret for confidential client must fail with 401 invalid_client
    const noSecretExchange = await fetch(`${origin}/auth/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        code_verifier: verifier,
        redirect_uri: "https://connector.example.org/oauth/cb",
        client_id: reg.client_id,
      }).toString(),
    });
    expect(noSecretExchange.status).toBe(401);

    // Issue a fresh code to test valid Basic authentication + refresh_token rotation
    const secondPairing = await mcpServer.generatePairingCode();
    const startResp2 = await fetch(
      `${origin}/auth/start?client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("https://connector.example.org/oauth/cb")}&state=xyz2&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    const startHtml2 = await startResp2.text();
    const approveResp2 = await fetch(`${origin}/auth/approve`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        approval_id: /name="approval_id" value="([^"]+)"/.exec(startHtml2)![1]!,
        csrf_token: /name="csrf_token" value="([^"]+)"/.exec(startHtml2)![1]!,
        pairing_code: secondPairing,
      }).toString(),
    });
    const code2 = new URL(approveResp2.headers.get("location")!).searchParams.get("code")!;

    const basicAuth = Buffer.from(`${encodeURIComponent(reg.client_id)}:${encodeURIComponent(reg.client_secret)}`).toString("base64");
    const validExchange = await fetch(`${origin}/auth/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code2,
        code_verifier: verifier,
        redirect_uri: "https://connector.example.org/oauth/cb",
      }).toString(),
    });
    expect(validExchange.status).toBe(200);
    const tokens1 = (await validExchange.json()) as { access_token: string; refresh_token: string };
    expect(tokens1.access_token).toBeTruthy();
    expect(tokens1.refresh_token).toBeTruthy();

    expect(mcpServer.getAuthState().authorizedClients).toBe(1);

    // Reject authMethod downgrade (client registered client_secret_basic, must not accept body client_secret_post)
    const downgradedRefresh = await fetch(`${origin}/auth/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens1.refresh_token,
        client_id: reg.client_id,
        client_secret: reg.client_secret,
      }).toString(),
    });
    expect(downgradedRefresh.status).toBe(401);

    // Untrusted browser Origin must not receive reflected Access-Control-Allow-Origin
    const evilPreflight = await fetch(`${origin}/auth/register`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.org" },
    });
    expect(evilPreflight.headers.get("access-control-allow-origin")).toBeNull();

    // 5. Rotate refresh_token, verify authorizedClients stays 1 and old access_token + refresh_token are invalidated
    const refreshResp = await fetch(`${origin}/auth/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens1.refresh_token,
      }).toString(),
    });
    expect(refreshResp.status).toBe(200);
    const tokens2 = (await refreshResp.json()) as { access_token: string; refresh_token: string };
    expect(tokens2.refresh_token).not.toBe(tokens1.refresh_token);
    expect(mcpServer.getAuthState().authorizedClients).toBe(1);

    const oldAccessPing = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens1.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(oldAccessPing.status).toBe(401);

    const newAccessInit = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens2.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    expect(newAccessInit.status).toBe(200);
    const newInitJson = (await newAccessInit.json()) as {
      result: { serverInfo: { name: string; title?: string; version: string }; instructions?: string };
    };
    expect(newInitJson.result.serverInfo).toEqual({
      name: "Orbis · Studio Mac",
      title: "Orbis · Studio Mac",
      elevated: false,
      version: "1.1.0",
    });
    expect(newInitJson.result.instructions).toContain("(Studio Mac)");

    const replayRefresh = await fetch(`${origin}/auth/exchange`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicAuth}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens1.refresh_token,
      }).toString(),
    });
    expect(replayRefresh.status).toBe(400);

    // 6. Verify per-client metadata (name, redirectHost, lastUsedAt) and individual revokeClient()
    const authState = mcpServer.getAuthState();
    expect(authState.clients).toHaveLength(1);
    expect(authState.clients[0]).toMatchObject({
      id: reg.client_id,
      name: "Enterprise Connector",
      redirectHost: "connector.example.org",
    });
    expect(typeof authState.clients[0]?.lastUsedAt).toBe("number");

    const afterRevoke = await mcpServer.revokeClient(reg.client_id);
    expect(afterRevoke.authorizedClients).toBe(0);
    expect(afterRevoke.clients).toHaveLength(0);
    expect(afterRevoke.pairingCode.length).toBeGreaterThan(0);

    const revokedAccess = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens2.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    expect(revokedAccess.status).toBe(401);
  });

  it("preserves multi-byte UTF-8 across 64 KiB read_file chunks and keeps independent stdout/stderr offsets in command_job", async () => {
    const { executeLocalMcpTool } = await import("./mcp-tools.js");
    const tempDir = await mkdtemp(join(tmpdir(), "orbis-mcp-utf8-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    // Build a >70 KiB file of multi-byte Chinese lines so 3-byte UTF-8 sequences straddle the 65536-byte chunk boundary
    const lineUnit = "第0001行：端到端加密本地文件流式分块读取边界测试——汉字不会出现乱码替换符。";
    const lines = Array.from({ length: 800 }, (_, idx) => `${idx + 1}:${lineUnit}`);
    const utf8Path = join(tempDir, "multibyte.txt");
    const fullContent = lines.join("\n");
    expect(Buffer.byteLength(fullContent, "utf8")).toBeGreaterThan(70_000);
    await writeFile(utf8Path, fullContent, "utf8");

    const sliced = await executeLocalMcpTool("read_file", {
      path: utf8Path,
      start_line: 1,
      end_line: 800,
    });
    expect(sliced.isError).toBeUndefined();
    expect((sliced.content[0] as { text: string }).text).not.toContain("\ufffd");
    expect((sliced.content[0] as { text: string }).text).toBe(fullContent);

    // Verify command_job incremental polling never drops short stderr output after long stdout output
    const started = await executeLocalMcpTool("run_command", {
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('A'.repeat(4000)); setTimeout(() => { process.stderr.write('ERR_TAIL_99'); }, 120);"`,
      cwd: tempDir,
      yield_ms: 50,
    });
    const firstSnap = JSON.parse((started.content[0] as { text: string }).text) as {
      jobId: string;
      nextStdoutOffset: number;
      nextStderrOffset: number;
    };
    const finished = await executeLocalMcpTool("command_job", {
      job_id: firstSnap.jobId,
      action: "wait",
      wait_ms: 5_000,
      stdout_offset: firstSnap.nextStdoutOffset,
      stderr_offset: firstSnap.nextStderrOffset,
    });
    const finalSnap = JSON.parse((finished.content[0] as { text: string }).text) as {
      running: boolean;
      stderr: string;
    };
    expect(finalSnap.running).toBe(false);
    expect(finalSnap.stderr).toBe("ERR_TAIL_99");
  });

  it("enforces 0o600 acme-state.json permissions, preserves knownSpkiHashes across CA switch, and supports post-2050 GeneralizedTime", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "orbis-acme-state-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    // Verify RFC 5280 GeneralizedTime encoding for years >= 2050
    const alpn2055 = buildTlsAlpn01Certificate("u-future.mcp.orbis.test", "key-auth-future");
    expect(computeSpkiSha256(alpn2055.certPem)).toHaveLength(64);

    const mockCa1 = createMockRootCa();
    const mockCa2 = createMockRootCa();
    const stateFile = join(tempDir, "acme-state.json");

    const makeMockCaFetch = (base: string, ca: ReturnType<typeof createMockRootCa>): typeof fetch => {
      let currentCert = "";
      return async (input, init) => {
        const url = String(input);
        if (url === `${base}/directory`) {
          return new Response(JSON.stringify({
            newNonce: `${base}/nonce`,
            newAccount: `${base}/account`,
            newOrder: `${base}/order`,
          }), { status: 200 });
        }
        if (url === `${base}/nonce`) {
          return new Response(null, { status: 200, headers: { "replay-nonce": "n1" } });
        }
        if (url === `${base}/account`) {
          return new Response(JSON.stringify({ status: "valid" }), {
            status: 201,
            headers: { location: `${base}/acct/1`, "replay-nonce": "n2" },
          });
        }
        if (url === `${base}/order`) {
          return new Response(JSON.stringify({
            status: "pending",
            authorizations: [`${base}/authz/1`],
            finalize: `${base}/finalize/1`,
          }), { status: 201, headers: { location: `${base}/order/1`, "replay-nonce": "n3" } });
        }
        if (url === `${base}/authz/1` || url === `${base}/chal/1`) {
          return new Response(JSON.stringify({
            status: "valid",
            challenges: [{ type: "tls-alpn-01", status: "valid", url: `${base}/chal/1`, token: "tok1" }],
          }), { status: 200, headers: { "replay-nonce": "n4" } });
        }
        if (url === `${base}/finalize/1`) {
          const jws = JSON.parse(String(init?.body)) as { payload: string };
          const payload = JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) as { csr: string };
          const spkiDer = extractSpkiFromCsrDer(Buffer.from(payload.csr, "base64url"));
          currentCert = ca.signLeaf("u-ca-switch.mcp.orbis.test", spkiDer);
          return new Response(JSON.stringify({ status: "valid", certificate: `${base}/cert/1` }), {
            status: 200,
            headers: { "replay-nonce": "n5" },
          });
        }
        if (url === `${base}/cert/1`) {
          return new Response(currentCert, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
    };

    const client1 = new LocalAcmeClient({
      directoryUrl: "https://ca1.test/directory",
      hostname: "u-ca-switch.mcp.orbis.test",
      stateFile,
      installAlpnChallenge: () => {},
      clearAlpnChallenge: () => {},
      fetchFn: makeMockCaFetch("https://ca1.test", mockCa1),
    });
    const issued1 = await client1.ensureCertificate();
    const spki1 = computeSpkiSha256(issued1.certChainPem);

    if (process.platform !== "win32") {
      const st = await stat(stateFile);
      expect(st.mode & 0o777).toBe(0o600);
    }

    // Inject an older historical SPKI hash on disk and switch directoryUrl to ca2.test
    const historicalSpki = "a".repeat(64);
    const persisted = JSON.parse(await readFile(stateFile, "utf8")) as PersistedAcmeState;
    persisted.knownSpkiHashes = [historicalSpki, spki1];
    await writeFile(stateFile, JSON.stringify(persisted, null, 2), { mode: 0o600 });

    const client2 = new LocalAcmeClient({
      directoryUrl: "https://ca2.test/directory",
      hostname: "u-ca-switch.mcp.orbis.test",
      stateFile,
      installAlpnChallenge: () => {},
      clearAlpnChallenge: () => {},
      fetchFn: makeMockCaFetch("https://ca2.test", mockCa2),
    });
    const issued2 = await client2.ensureCertificate();
    const spki2 = computeSpkiSha256(issued2.certChainPem);
    expect(issued2.renewed).toBe(true);
    expect(issued2.knownSpkiHashes).toContain(historicalSpki);
    expect(issued2.knownSpkiHashes).toContain(spki1);
    expect(issued2.knownSpkiHashes).toContain(spki2);
  });
});
