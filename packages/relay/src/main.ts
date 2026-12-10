import { createRelayServer } from "./index.js";
import { RegistrationAuthority } from "./registration.js";
import { verificationMailer } from "./verification-mail.js";
import { orbisEnvironment } from "@orbis/protocol";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { qaRelayOptions } from "./qa-config.js";

async function productionRelay() {
const port = Number(process.env.PORT ?? 8787);
const runtimeCredential = orbisEnvironment(process.env, "RUNTIME_CREDENTIAL");
const adminToken = orbisEnvironment(process.env, "ADMIN_TOKEN");
const stateFile = orbisEnvironment(process.env, "STATE_FILE") ?? process.env.ORBIS_DEFAULT_STATE_FILE ?? "./data/relay-state.json";
const sendMail = verificationMailer();
const apnsKeyPath = orbisEnvironment(process.env, "APNS_PRIVATE_KEY_FILE");
const apns = apnsKeyPath ? {
  keyId: orbisEnvironment(process.env, "APNS_KEY_ID") ?? "",
  teamId: orbisEnvironment(process.env, "APNS_TEAM_ID") ?? "",
  bundleId: orbisEnvironment(process.env, "APNS_BUNDLE_ID") ?? "",
  privateKey: await readFile(apnsKeyPath, "utf8"),
  environment: (orbisEnvironment(process.env, "APNS_ENVIRONMENT") ?? "production") as "sandbox" | "production",
} : undefined;
const apnsAdditional = [];
for (const environment of ["sandbox", "production"] as const) {
  const prefix = `APNS_${environment.toUpperCase()}_`;
  const keyPath = orbisEnvironment(process.env, prefix + "PRIVATE_KEY_FILE");
  if (!keyPath) continue;
  apnsAdditional.push({
    keyId: orbisEnvironment(process.env, prefix + "KEY_ID") ?? "",
    teamId: orbisEnvironment(process.env, prefix + "TEAM_ID") ?? apns?.teamId ?? "",
    bundleId: orbisEnvironment(process.env, prefix + "BUNDLE_ID") ?? apns?.bundleId ?? "",
    privateKey: await readFile(keyPath, "utf8"), environment,
  });
}
const registration = await RegistrationAuthority.create({
  stateFile: process.env.ORBIS_REGISTRATION_STATE_FILE ?? `${stateFile}.registration.json`,
  ...(sendMail === undefined ? {} : { sendMail }),
});

const mcpDomainsRaw = (process.env.ORBIS_MCP_DOMAINS ?? "").split(",").map((d) => d.trim()).filter(Boolean);
const mcpSniPort = process.env.ORBIS_MCP_SNI_PORT ? Number(process.env.ORBIS_MCP_SNI_PORT) : 8444;
const mcpPublicPort = process.env.ORBIS_MCP_PUBLIC_PORT ? Number(process.env.ORBIS_MCP_PUBLIC_PORT) : 443;
const mcpAcmeDirectory = process.env.ORBIS_MCP_ACME_DIRECTORY || undefined;
const mcpAuthVerifyUrl = process.env.ORBIS_MCP_AUTH_VERIFY_URL?.trim() || undefined;

return createRelayServer({
  ...(process.env.ORBIS_RELAY_BULK_BYTES_PER_SECOND === undefined ? {} : { bulkBytesPerSecond: Number(process.env.ORBIS_RELAY_BULK_BYTES_PER_SECOND) }),
  // 隔离 QA 环境希望配对码长期有效；默认仍是 5 分钟。
  ...(process.env.ORBIS_PAIRING_TTL_MS === undefined ? {} : { pairingTtlMs: Number(process.env.ORBIS_PAIRING_TTL_MS) }),
  port,
  host: process.env.HOST ?? "0.0.0.0",
  runtimeCredentials: runtimeCredential ? [runtimeCredential] : [],
  ...(adminToken === undefined ? {} : { adminToken }),
  ...(apns === undefined ? {} : { apns }),
  ...(apnsAdditional.length === 0 ? {} : { apnsAdditional }),
  registration,
  trustProxy: process.env.ORBIS_TRUST_PROXY === "1",
  adminStateFile: process.env.ORBIS_ADMIN_STATE_FILE ?? `${stateFile}.admin.json`,
  bandwidthStateFile: process.env.ORBIS_BANDWIDTH_STATE_FILE ?? `${stateFile}.bandwidth.json`,
  ...(process.env.ORBIS_DOWNLOADS_DIR ? { downloadsDir: process.env.ORBIS_DOWNLOADS_DIR } : {}),
  // nginx 把 /var/www/orbis-downloads 挂在 /downloads/ 下；Android 的版本元数据写在那里，
  // 与 CI 归档的 Windows 下载不是同一个目录。
  ...(process.env.ORBIS_ANDROID_DOWNLOADS_DIR ? { androidDownloadsDir: process.env.ORBIS_ANDROID_DOWNLOADS_DIR } : {}),
  ...(process.env.ORBIS_RELEASE_COMMIT ? { buildCommit: process.env.ORBIS_RELEASE_COMMIT } : {}),
  ...(mcpDomainsRaw.length > 0 ? {
    mcp: {
      domains: mcpDomainsRaw,
      sniPort: mcpSniPort,
      sniHost: process.env.ORBIS_MCP_SNI_HOST ?? "0.0.0.0",
      publicPort: mcpPublicPort,
      ...(mcpAcmeDirectory ? { acmeDirectoryUrl: mcpAcmeDirectory } : {}),
    },
  } : {}),
  ...(mcpAuthVerifyUrl ? { mcpAuthVerifyUrl } : {}),
  stateFile,
});
}

const qa = await qaRelayOptions(process.argv.slice(2), process.env, fileURLToPath(new URL("../../../", import.meta.url)));
const relay = qa ? await createRelayServer(qa) : await productionRelay();
console.log(`Orbis Relay${qa ? " QA" : ""} listening at ${relay.url}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void relay.close().then(() => process.exit(0)));
}
