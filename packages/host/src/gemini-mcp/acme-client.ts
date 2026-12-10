import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  createSign,
  type JsonWebKey,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  buildCsrDer,
  buildTlsAlpn01Certificate,
  certificateRemainingMs,
  computeSpkiSha256,
  generateEcKeyPairPem,
} from "./x509-alpn.js";

export interface AcmeDirectory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  renewalInfo?: string;
}

export interface AcmeExternalBinding {
  id: string;
  secret: string;
  directoryUrl?: string;
}

export interface PersistedAcmeState {
  version: 1;
  directoryUrl: string;
  hostname: string;
  accountKeyPem: string;
  accountUrl?: string;
  certKeyPem: string;
  certChainPem?: string;
  /** Local SPKI SHA-256 fingerprints owned by this Host (used by CT monitor to allow renewal/CA-migration overlap). */
  knownSpkiHashes: string[];
  updatedAt: number;
}

export interface AcmeClientOptions {
  directoryUrl: string;
  hostname: string;
  stateFile: string;
  /** Installs temporary RFC 8737 validation cert on the local TLS server for `acme-tls/1`. */
  installAlpnChallenge: (hostname: string, certPem: string, keyPem: string) => void;
  /** Removes the temporary validation cert after CA verification finishes. */
  clearAlpnChallenge: (hostname: string) => void;
  /** Optional EAB credential provider (e.g. Google Trust Services Public CA / ZeroSSL). */
  requestExternalBinding?: () => Promise<AcmeExternalBinding | null>;
  /** Minimum remaining validity before triggering renewal (default 30 days). */
  renewBeforeMs?: number;
  /** Injectable fetch for testing. */
  fetchFn?: typeof fetch;
}

const DEFAULT_RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return buf.toString("base64url");
}

function ecJwkFromPrivateKeyPem(privateKeyPem: string): { crv: string; kty: string; x: string; y: string } {
  const pub = createPublicKey(createPrivateKey(privateKeyPem));
  const jwk = pub.export({ format: "jwk" }) as JsonWebKey;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
    throw new Error("Expected EC P-256 account key");
  }
  // Canonical RFC 7638 key order: crv, kty, x, y
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

function jwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

/**
 * Converts a DER-encoded ECDSA signature to raw IEEE P1363 (r || s, 64 bytes for P-256)
 * as required by JWS ES256 (RFC 7515).
 */
function derSigToP1363(der: Buffer): Buffer {
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error("Invalid DER ECDSA signature");
  const seqLen = der[offset++]!;
  if (seqLen & 0x80) offset += seqLen & 0x7f;

  const readInt = (): Buffer => {
    if (der[offset++] !== 0x02) throw new Error("Invalid DER integer in ECDSA signature");
    const len = der[offset++]!;
    const raw = der.subarray(offset, offset + len);
    offset += len;
    const out = Buffer.alloc(32);
    if (raw.length >= 32) {
      raw.subarray(raw.length - 32).copy(out);
    } else {
      raw.copy(out, 32 - raw.length);
    }
    return out;
  };
  return Buffer.concat([readInt(), readInt()]);
}

function signJwsEs256(
  protectedHeader: Record<string, unknown>,
  payload: unknown,
  privateKeyPem: string,
): string {
  const protectedB64 = b64url(JSON.stringify(protectedHeader));
  const payloadB64 = payload === "" ? "" : b64url(JSON.stringify(payload));
  const signingInput = `${protectedB64}.${payloadB64}`;
  const signer = createSign("SHA256");
  signer.update(signingInput);
  const derSig = signer.sign(createPrivateKey(privateKeyPem));
  const rawSig = derSigToP1363(derSig);
  return JSON.stringify({
    protected: protectedB64,
    payload: payloadB64,
    signature: rawSig.toString("base64url"),
  });
}

function buildExternalAccountBindingJws(
  accountJwk: { crv: string; kty: string; x: string; y: string },
  newAccountUrl: string,
  binding: AcmeExternalBinding,
): Record<string, string> {
  const protectedB64 = b64url(JSON.stringify({
    alg: "HS256",
    kid: binding.id,
    url: newAccountUrl,
  }));
  const payloadB64 = b64url(JSON.stringify(accountJwk));
  const macKey = Buffer.from(binding.secret, "base64url");
  const sig = createHmac("sha256", macKey).update(`${protectedB64}.${payloadB64}`).digest("base64url");
  return {
    protected: protectedB64,
    payload: payloadB64,
    signature: sig,
  };
}

export class LocalAcmeClient {
  private readonly options: AcmeClientOptions;
  private readonly fetchFn: typeof fetch;
  private directory: AcmeDirectory | undefined;
  private nonce: string | undefined;
  private state: PersistedAcmeState | undefined;

  constructor(options: AcmeClientOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async loadState(): Promise<PersistedAcmeState | undefined> {
    if (this.state) return this.state;
    try {
      const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as PersistedAcmeState;
      if (parsed.version === 1 && parsed.hostname === this.options.hostname && parsed.certKeyPem && parsed.accountKeyPem) {
        this.state = parsed;
        return parsed;
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return undefined;
  }

  private async saveState(state: PersistedAcmeState): Promise<void> {
    this.state = state;
    const tmp = `${this.options.stateFile}.${process.pid}.tmp`;
    await mkdir(dirname(this.options.stateFile), { recursive: true, mode: 0o700 });
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, this.options.stateFile);
  }

  private async getDirectory(): Promise<AcmeDirectory> {
    if (this.directory) return this.directory;
    const resp = await this.fetchFn(this.options.directoryUrl);
    if (!resp.ok) throw new Error(`ACME directory fetch failed: HTTP ${resp.status}`);
    const dir = await resp.json() as AcmeDirectory;
    if (!dir.newNonce || !dir.newAccount || !dir.newOrder) {
      throw new Error("ACME directory missing required endpoints");
    }
    this.directory = dir;
    return dir;
  }

  private async getNonce(): Promise<string> {
    if (this.nonce) {
      const current = this.nonce;
      this.nonce = undefined;
      return current;
    }
    const dir = await this.getDirectory();
    const resp = await this.fetchFn(dir.newNonce, { method: "HEAD" });
    const fresh = resp.headers.get("replay-nonce");
    if (!fresh) throw new Error("ACME newNonce response missing Replay-Nonce");
    return fresh;
  }

  private async postAsJws(
    url: string,
    payload: unknown,
    accountKeyPem: string,
    accountUrl?: string,
  ): Promise<Response> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const nonce = await this.getNonce();
      const header: Record<string, unknown> = accountUrl
        ? { alg: "ES256", kid: accountUrl, nonce, url }
        : { alg: "ES256", jwk: ecJwkFromPrivateKeyPem(accountKeyPem), nonce, url };
      const body = signJwsEs256(header, payload, accountKeyPem);
      const resp = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/jose+json" },
        body,
      });
      const nextNonce = resp.headers.get("replay-nonce");
      if (nextNonce) this.nonce = nextNonce;
      if (resp.status === 400) {
        const text = await resp.clone().text();
        if (text.includes("badNonce")) continue;
      }
      return resp;
    }
    throw new Error("ACME request failed after badNonce retries");
  }

  /**
   * Ensures a valid TLS certificate exists locally for `hostname`.
   * Reuses persisted certificate when still within validity window; otherwise
   * runs RFC 8555 + RFC 8737 `tls-alpn-01` issuance with private key kept strictly local.
   */
  async ensureCertificate(forceRenew = false): Promise<{
    certChainPem: string;
    certKeyPem: string;
    spkiSha256: string;
    knownSpkiHashes: string[];
    renewed: boolean;
  }> {
    let state = await this.loadState();
    const renewBeforeMs = this.options.renewBeforeMs ?? DEFAULT_RENEW_BEFORE_MS;

    if (
      !forceRenew &&
      state?.certChainPem &&
      state.directoryUrl === this.options.directoryUrl &&
      certificateRemainingMs(state.certChainPem) > renewBeforeMs
    ) {
      const spkiSha256 = computeSpkiSha256(state.certKeyPem);
      const mergedKnown = [...new Set([...(state.knownSpkiHashes ?? []), spkiSha256])];
      return {
        certChainPem: state.certChainPem,
        certKeyPem: state.certKeyPem,
        spkiSha256,
        knownSpkiHashes: mergedKnown,
        renewed: false,
      };
    }

    if (!state || state.directoryUrl !== this.options.directoryUrl) {
      const previousKnownSpkis = state?.knownSpkiHashes ?? [];
      const accountKey = generateEcKeyPairPem();
      // Preserve existing certKeyPem across CA migrations so previously issued CT entries remain recognized,
      // while also retaining all historical local SPKI hashes.
      const certKeyPem = state?.certKeyPem ?? generateEcKeyPairPem().privateKeyPem;
      const spki = computeSpkiSha256(certKeyPem);
      state = {
        version: 1,
        directoryUrl: this.options.directoryUrl,
        hostname: this.options.hostname,
        accountKeyPem: accountKey.privateKeyPem,
        certKeyPem,
        knownSpkiHashes: [...new Set([...previousKnownSpkis, spki])],
        updatedAt: Date.now(),
      };
      await this.saveState(state);
    }

    const dir = await this.getDirectory();

    // 1. Register ACME account (with optional EAB if provided by Relay)
    if (!state.accountUrl) {
      const accountPayload: Record<string, unknown> = { termsOfServiceAgreed: true };
      if (this.options.requestExternalBinding) {
        const binding = await this.options.requestExternalBinding();
        if (binding) {
          accountPayload.externalAccountBinding = buildExternalAccountBindingJws(
            ecJwkFromPrivateKeyPem(state.accountKeyPem),
            dir.newAccount,
            binding,
          );
        }
      }
      const acctResp = await this.postAsJws(dir.newAccount, accountPayload, state.accountKeyPem);
      if (!acctResp.ok) {
        throw new Error(`ACME newAccount failed (${acctResp.status}): ${await acctResp.text()}`);
      }
      const accountUrl = acctResp.headers.get("location");
      if (!accountUrl) throw new Error("ACME newAccount missing Location header");
      state = { ...state, accountUrl, updatedAt: Date.now() };
      await this.saveState(state);
    }

    // 2. Create order for the single hostname
    const orderResp = await this.postAsJws(
      dir.newOrder,
      { identifiers: [{ type: "dns", value: this.options.hostname }] },
      state.accountKeyPem,
      state.accountUrl,
    );
    if (!orderResp.ok) {
      throw new Error(`ACME newOrder failed (${orderResp.status}): ${await orderResp.text()}`);
    }
    const orderUrl = orderResp.headers.get("location") ?? "";
    let order = await orderResp.json() as {
      status: string;
      authorizations: string[];
      finalize: string;
      certificate?: string;
    };

    // 3. Complete TLS-ALPN-01 authorization
    const thumbprint = jwkThumbprint(ecJwkFromPrivateKeyPem(state.accountKeyPem));
    for (const authzUrl of order.authorizations) {
      const authzResp = await this.postAsJws(authzUrl, "", state.accountKeyPem, state.accountUrl);
      if (!authzResp.ok) throw new Error(`ACME authz fetch failed (${authzResp.status})`);
      const authz = await authzResp.json() as {
        status: string;
        challenges: Array<{ type: string; status: string; url: string; token: string }>;
      };
      if (authz.status === "valid") continue;

      const alpnChallenge = authz.challenges.find((c) => c.type === "tls-alpn-01");
      if (!alpnChallenge) {
        throw new Error("ACME CA does not offer tls-alpn-01 challenge");
      }

      const keyAuthorization = `${alpnChallenge.token}.${thumbprint}`;
      const { certPem, keyPem } = buildTlsAlpn01Certificate(this.options.hostname, keyAuthorization);
      this.options.installAlpnChallenge(this.options.hostname, certPem, keyPem);

      try {
        const triggerResp = await this.postAsJws(alpnChallenge.url, {}, state.accountKeyPem, state.accountUrl);
        if (!triggerResp.ok) {
          throw new Error(`ACME challenge trigger failed (${triggerResp.status}): ${await triggerResp.text()}`);
        }

        // Poll authorization status
        let authzValid = false;
        for (let i = 0; i < 30; i++) {
          const pollResp = await this.postAsJws(authzUrl, "", state.accountKeyPem, state.accountUrl);
          const pollData = await pollResp.json() as { status: string; challenges?: Array<{ error?: unknown }> };
          if (pollData.status === "valid") {
            authzValid = true;
            break;
          }
          if (pollData.status === "invalid") {
            throw new Error(`ACME TLS-ALPN-01 validation failed: ${JSON.stringify(pollData.challenges)}`);
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (!authzValid) {
          throw new Error("ACME TLS-ALPN-01 authorization timed out waiting for CA validation");
        }
      } finally {
        this.options.clearAlpnChallenge(this.options.hostname);
      }
    }

    // 4. Finalize order with local PKCS#10 CSR (private key never leaves device)
    const csrDer = buildCsrDer(this.options.hostname, state.certKeyPem);
    const finalizeResp = await this.postAsJws(
      order.finalize,
      { csr: csrDer.toString("base64url") },
      state.accountKeyPem,
      state.accountUrl,
    );
    if (!finalizeResp.ok) {
      throw new Error(`ACME finalize failed (${finalizeResp.status}): ${await finalizeResp.text()}`);
    }
    order = await finalizeResp.json() as typeof order;

    for (let i = 0; i < 30 && order.status !== "valid"; i++) {
      if (order.status === "invalid") throw new Error("ACME order became invalid");
      if (!orderUrl) break;
      await new Promise((r) => setTimeout(r, 1000));
      const pollOrder = await this.postAsJws(orderUrl, "", state.accountKeyPem, state.accountUrl);
      order = await pollOrder.json() as typeof order;
    }
    if (order.status !== "valid") {
      throw new Error(`ACME order did not reach valid state (status: ${order.status})`);
    }
    if (!order.certificate) throw new Error("ACME order valid but missing certificate URL");

    // 5. Download fullchain PEM
    const certResp = await this.postAsJws(order.certificate, "", state.accountKeyPem, state.accountUrl);
    if (!certResp.ok) throw new Error(`ACME certificate download failed (${certResp.status})`);
    const certChainPem = await certResp.text();

    const spkiSha256 = computeSpkiSha256(state.certKeyPem);
    const knownSpkiHashes = [...new Set([...state.knownSpkiHashes, spkiSha256])];
    state = {
      ...state,
      certChainPem,
      knownSpkiHashes,
      updatedAt: Date.now(),
    };
    await this.saveState(state);

    return {
      certChainPem,
      certKeyPem: state.certKeyPem,
      spkiSha256,
      knownSpkiHashes,
      renewed: true,
    };
  }
}
