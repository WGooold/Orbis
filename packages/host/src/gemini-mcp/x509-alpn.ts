import {
  X509Certificate,
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import { domainToASCII } from "node:url";

// Minimal ASN.1 DER primitives for X.509 v3 (RFC 8737 tls-alpn-01) and PKCS#10 CSR.

function encodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let rem = len;
  while (rem > 0) {
    bytes.unshift(rem & 0xff);
    rem >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(value: Buffer | number): Buffer {
  let buf = typeof value === "number"
    ? (() => {
        if (value === 0) return Buffer.from([0]);
        const arr: number[] = [];
        let v = value;
        while (v > 0) { arr.unshift(v & 0xff); v = Math.floor(v / 256); }
        return Buffer.from(arr);
      })()
    : Buffer.from(value);
  // Strip leading zeros while keeping positive sign bit clear
  while (buf.length > 1 && buf[0] === 0 && (buf[1]! & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if (buf[0]! & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(content: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content);
}

function derBool(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  if (parts.length < 2) throw new Error(`Invalid OID: ${oid}`);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    const sub: number[] = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      sub.unshift((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    out.push(...sub);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, "utf8"));
}

/**
 * RFC 5280 §4.1.2.5: UTCTime (0x17) for years < 2050, GeneralizedTime (0x18) for years >= 2050.
 */
function derTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = date.getUTCFullYear();
  if (year >= 2050) {
    const s = `${year}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
      `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
    return derTag(0x18, Buffer.from(s, "ascii"));
  }
  const s = `${pad(year % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, "ascii"));
}

function derContext(tagNum: number, content: Buffer, constructed = true): Buffer {
  const tag = (constructed ? 0xa0 : 0x80) | tagNum;
  return derTag(tag, content);
}

function derToPem(der: Buffer, label: string): string {
  const b64 = der.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

// OIDs
const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const OID_CN = "2.5.4.3";
const OID_SAN = "2.5.29.17";
const OID_ACME_IDENTIFIER = "1.3.6.1.5.5.7.1.31";
const OID_EXTENSION_REQUEST = "1.2.840.113549.1.9.14";

function normalizeAsciiHostname(hostname: string): string {
  const ascii = domainToASCII(hostname.trim());
  if (!ascii) throw new Error(`Invalid hostname for X.509 SAN: ${hostname}`);
  return ascii.toLowerCase();
}

function buildName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid(OID_CN), derUtf8(cn))));
}

function buildSanExtension(hostname: string): Buffer {
  // GeneralNames ::= SEQUENCE OF GeneralName; dNSName = [2] IMPLICIT IA5String (0x82)
  const asciiHost = normalizeAsciiHostname(hostname);
  const generalNames = derSeq(derTag(0x82, Buffer.from(asciiHost, "ascii")));
  return derSeq(derOid(OID_SAN), derOctetString(generalNames));
}

function buildAcmeIdentifierExtension(keyAuthDigest: Buffer): Buffer {
  // RFC 8737: id-pe-acmeIdentifier (critical = TRUE), extnValue = OCTET STRING containing DER OCTET STRING(32B)
  const innerOctet = derOctetString(keyAuthDigest);
  return derSeq(derOid(OID_ACME_IDENTIFIER), derBool(true), derOctetString(innerOctet));
}

export function generateEcKeyPairPem(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}

/**
 * Generates an RFC 8737 self-signed X.509 v3 certificate for ACME TLS-ALPN-01 validation
 * (served exclusively when the client negotiates ALPN `acme-tls/1`).
 */
export function buildTlsAlpn01Certificate(
  hostname: string,
  keyAuthorization: string,
): { certPem: string; keyPem: string } {
  return buildSelfSignedCertificate(hostname, createHash("sha256").update(keyAuthorization, "utf8").digest());
}

/** Ephemeral Host identity for one local admin channel. Never reuse the public MCP endpoint key. */
export function buildLocalIpcCertificate(): { certPem: string; keyPem: string } {
  return buildSelfSignedCertificate("localhost");
}

function buildSelfSignedCertificate(hostname: string, keyAuthDigest?: Buffer) {
  const asciiHost = normalizeAsciiHostname(hostname);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const sigAlg = derSeq(derOid(OID_ECDSA_WITH_SHA256));
  const name = buildName(asciiHost);
  const extensions = derSeq(
    buildSanExtension(asciiHost),
    ...(keyAuthDigest ? [buildAcmeIdentifierExtension(keyAuthDigest)] : []),
  );

  const tbsCertificate = derSeq(
    derContext(0, derInt(2)), // version v3 (2)
    derInt(serial),
    sigAlg,
    name,
    derSeq(derTime(notBefore), derTime(notAfter)),
    name,
    spkiDer,
    derContext(3, extensions),
  );

  const signer = createSign("SHA256");
  signer.update(tbsCertificate);
  const signature = signer.sign(privateKey);

  const certDer = derSeq(tbsCertificate, sigAlg, derBitString(signature));
  return {
    certPem: derToPem(certDer, "CERTIFICATE"),
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

/**
 * Builds a PKCS#10 Certificate Signing Request (DER) for the given hostname using the
 * local ECDSA P-256 private key.
 */
export function buildCsrDer(hostname: string, privateKeyPem: string): Buffer {
  const asciiHost = normalizeAsciiHostname(hostname);
  const privateKey = createPrivateKey(privateKeyPem);
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const extensions = derSeq(buildSanExtension(asciiHost));
  const extReqAttr = derSeq(derOid(OID_EXTENSION_REQUEST), derSet(extensions));
  const attributes = derContext(0, extReqAttr);

  const certificationRequestInfo = derSeq(
    derInt(0), // version v1 (0)
    buildName(asciiHost),
    spkiDer,
    attributes,
  );

  const signer = createSign("SHA256");
  signer.update(certificationRequestInfo);
  const signature = signer.sign(privateKey);

  const sigAlg = derSeq(derOid(OID_ECDSA_WITH_SHA256));
  return derSeq(certificationRequestInfo, sigAlg, derBitString(signature));
}

/**
 * Computes the SHA-256 hex fingerprint of the SubjectPublicKeyInfo (SPKI)
 * from a PEM certificate, public key, or private key.
 */
export function computeSpkiSha256(pemOrKey: string | KeyObject): string {
  let pubKey: KeyObject;
  if (typeof pemOrKey !== "string") {
    pubKey = pemOrKey.type === "public" ? pemOrKey : createPublicKey(pemOrKey);
  } else if (pemOrKey.includes("BEGIN CERTIFICATE")) {
    pubKey = new X509Certificate(pemOrKey).publicKey;
  } else if (pemOrKey.includes("BEGIN PUBLIC KEY")) {
    pubKey = createPublicKey(pemOrKey);
  } else {
    pubKey = createPublicKey(createPrivateKey(pemOrKey));
  }
  const spki = pubKey.export({ type: "spki", format: "der" }) as Buffer;
  return createHash("sha256").update(spki).digest("hex");
}

/**
 * Returns remaining validity in milliseconds for the leaf certificate in a PEM chain.
 */
export function certificateRemainingMs(certChainPem: string, nowMs = Date.now()): number {
  const cert = new X509Certificate(certChainPem);
  const validTo = Date.parse(cert.validTo);
  if (Number.isNaN(validTo)) return 0;
  return validTo - nowMs;
}
