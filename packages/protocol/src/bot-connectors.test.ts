import { describe, expect, it } from "vitest";
import {
  BOT_CONNECTOR_KINDS,
  BOT_EMAIL_PRESETS,
  BotConnectorAccessPolicySchema,
  BotConnectorIdSchema,
  BotConnectorPublicConfigSchema,
  BotConnectorSecretPatchSchema,
  BotConnectorSummarySchema,
  DeviceE2ePayloadSchema,
  HOST_FEATURE_BOT,
  HOST_FEATURE_BOT_CONNECTORS,
  HostBotConnectorRemoveSchema,
  HostBotConnectorTestSchema,
  HostBotConnectorUpsertSchema,
  HostBotResultMessageSchema,
  HostBotSnapshotSchema,
  ORBIS_BOT_RUNTIME_ID,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
  type BotConnectorPublicConfig,
  type BotConnectorSummary,
  type HostBotSnapshot,
} from "./index.js";

function makeBaseSnapshot(): HostBotSnapshot {
  return {
    revision: 7,
    enabled: true,
    name: "Orbis Bot",
    availableAgents: ["codex", "claude"],
    homeDir: "/Users/wgooold/.orbis/bot",
    worktreeRoot: "/Volumes/WD1TB/Orbis/worktrees",
    sessionId: "orbis-bot:main",
    runtimeId: ORBIS_BOT_RUNTIME_ID,
    status: "idle",
    soul: "Worktree isolation required.",
    memory: "Primary repo: /Volumes/WD1TB/Orbis/orbis",
    runningCount: 0,
    needsYouCount: 0,
    items: [],
  };
}

function makeConnectorSummary(
  overrides?: Partial<BotConnectorSummary>,
): BotConnectorSummary {
  return {
    id: "feishu-main",
    kind: "feishu",
    label: "研发飞书机器人",
    enabled: true,
    status: "connected",
    statusMessage: null,
    howToAsk: "飞书私聊机器人，或在已授权群聊中 @机器人",
    hasSecrets: true,
    configuredSecretKeys: ["appSecret"],
    config: {
      kind: "feishu",
      domain: "feishu",
      appId: "cli_a61234567890",
      botOpenId: "ou_bot_123",
      requireGroupMention: true,
    },
    access: {
      ownerIds: ["ou_owner_1"],
      whoCanAsk: ["ou_collab_1"],
      allowedChatIds: ["oc_group_eng"],
      nonOwnerDecisionMode: "manual",
    },
    lastConnectedAt: 1_766_050_000_000,
    lastEventAt: 1_766_050_100_000,
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_050_100_000,
    ...overrides,
  };
}

describe("bot-connectors protocol schemas (ADR-0116)", () => {
  it("exposes capability constant and negotiates via device.features & device.ready", () => {
    expect(HOST_FEATURE_BOT_CONNECTORS).toBe("host.bot.connectors.v1");
    expect(BOT_CONNECTOR_KINDS).toEqual([
      "feishu",
      "wecom",
      "dingtalk",
      "email",
      "slack",
      "webhook",
    ]);
    expect(BOT_EMAIL_PRESETS).toEqual([
      "qq",
      "163",
      "126",
      "tencent_exmail",
      "aliyun_qiye",
      "feishu_mail",
      "gmail",
      "outlook",
      "custom",
    ]);

    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "device.features",
        protocolVersion: PROTOCOL_VERSION,
        features: [HOST_FEATURE_BOT, HOST_FEATURE_BOT_CONNECTORS],
      }).success,
    ).toBe(true);

    expect(
      RelayToDeviceMessageSchema.safeParse({
        type: "device.ready",
        protocolVersion: PROTOCOL_VERSION,
        deviceId: "dev-iphone",
        notificationEpoch: "epoch-1",
        runtimes: [],
        agents: ["codex", "claude"],
        hostFeatures: [HOST_FEATURE_BOT, HOST_FEATURE_BOT_CONNECTORS],
      }).success,
    ).toBe(true);
  });

  it("validates connector IDs, access policies, and secret patches strictly", () => {
    expect(BotConnectorIdSchema.safeParse("feishu_main-01").success).toBe(true);
    expect(BotConnectorIdSchema.safeParse("-leading-dash").success).toBe(false);
    expect(BotConnectorIdSchema.safeParse("../escape").success).toBe(false);
    expect(BotConnectorIdSchema.safeParse("").success).toBe(false);

    expect(
      BotConnectorAccessPolicySchema.safeParse({
        ownerIds: ["ou_owner"],
        whoCanAsk: ["*"],
        allowedChatIds: ["oc_chat_1"],
        nonOwnerDecisionMode: "smart",
      }).success,
    ).toBe(true);
    expect(
      BotConnectorAccessPolicySchema.safeParse({
        ownerIds: ["   "],
      }).success,
    ).toBe(false);
    expect(
      BotConnectorAccessPolicySchema.safeParse({
        ownerIds: ["ou_owner"],
        unknownFlag: true,
      }).success,
    ).toBe(false);

    expect(
      BotConnectorSecretPatchSchema.safeParse({
        appSecret: "sec_123",
        password: null,
      }).success,
    ).toBe(true);
    expect(
      BotConnectorSecretPatchSchema.safeParse({
        leakedKey: "abc",
      }).success,
    ).toBe(false);
  });

  it("validates all 6 BotConnectorPublicConfigSchema variants and rejects leaked secret fields", () => {
    const validVariants: BotConnectorPublicConfig[] = [
      {
        kind: "feishu",
        domain: "lark",
        appId: "cli_abc123",
        botOpenId: "ou_bot",
        apiBaseUrl: "https://open.larksuite.com",
        requireGroupMention: true,
      },
      {
        kind: "wecom",
        botId: "aibot_corp_01",
        wsUrl: "wss://openws.work.weixin.qq.com",
        welcomeText: "你好，我是 Orbis 总管",
        requireGroupMention: true,
      },
      {
        kind: "dingtalk",
        clientId: "ding_client_01",
        robotCode: "ding_robot_01",
        apiBaseUrl: "https://api.dingtalk.com",
        requireGroupMention: false,
      },
      {
        kind: "email",
        preset: "163",
        address: "foreman@163.com",
        username: "foreman@163.com",
        displayName: "Orbis Bot",
        imapHost: "imap.163.com",
        imapPort: 993,
        imapTls: true,
        smtpHost: "smtp.163.com",
        smtpPort: 465,
        smtpTls: true,
        authMethod: "password",
        mailbox: "INBOX",
        draftsMailbox: "草稿箱",
        pollIntervalMinutes: 5,
        useIdle: true,
        triggerOnUnread: true,
        allowDirectSend: false,
        allowedSenders: ["cto@company.com"],
      },
      {
        kind: "slack",
        botUserId: "U0123BOT",
        apiBaseUrl: "https://slack.com/api",
        requireChannelMention: true,
      },
      {
        kind: "webhook",
        hookTokenId: "hook_ci_01",
        signatureHeader: "X-Orbis-Signature-256",
        requireSignature: true,
        replayWindowSeconds: 300,
        eventSummaryHint: "GitHub Actions CI failure webhook",
      },
    ];

    for (const variant of validVariants) {
      expect(BotConnectorPublicConfigSchema.parse(variant)).toEqual(variant);
    }

    // Secrets must NEVER be accepted inside public config objects (strictObject enforcement)
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "feishu",
        appId: "cli_1",
        appSecret: "leaked_secret",
      }).success,
    ).toBe(false);
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "wecom",
        botId: "aibot_1",
        botSecret: "leaked_secret",
      }).success,
    ).toBe(false);
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "dingtalk",
        clientId: "ding_1",
        clientSecret: "leaked_secret",
      }).success,
    ).toBe(false);
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "email",
        preset: "qq",
        address: "bot@qq.com",
        password: "leaked_password",
      }).success,
    ).toBe(false);
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "slack",
        botToken: "xoxb-leaked",
      }).success,
    ).toBe(false);
    expect(
      BotConnectorPublicConfigSchema.safeParse({
        kind: "webhook",
        replayWindowSeconds: 5,
      }).success,
    ).toBe(false);
  });

  it("validates HostBotConnectorUpsertSchema, RemoveSchema, and TestSchema (.refine)", () => {
    const upsertPayload = {
      type: "host.bot.connector.upsert" as const,
      requestId: "req-upsert-1",
      botId: "default",
      expectedRevision: 3,
      connectorId: "feishu-main",
      label: "研发飞书",
      enabled: true,
      config: {
        kind: "feishu" as const,
        appId: "cli_12345",
        requireGroupMention: true,
      },
      access: {
        ownerIds: ["ou_owner"],
        whoCanAsk: ["ou_alice"],
      },
      secrets: {
        appSecret: "secret_xyz",
      },
    };
    expect(HostBotConnectorUpsertSchema.parse(upsertPayload)).toEqual(upsertPayload);
    expect(
      HostBotConnectorUpsertSchema.safeParse({
        ...upsertPayload,
        expectedRevision: -1,
      }).success,
    ).toBe(false);

    const removePayload = {
      type: "host.bot.connector.remove" as const,
      requestId: "req-rm-1",
      botId: "backend-bot",
      expectedRevision: 4,
      connectorId: "feishu-main",
    };
    expect(HostBotConnectorRemoveSchema.parse(removePayload)).toEqual(removePayload);
    expect(
      HostBotConnectorRemoveSchema.safeParse({
        type: "host.bot.connector.remove",
        requestId: "req-rm-bad",
        expectedRevision: 4,
      }).success,
    ).toBe(false);

    // HostBotConnectorTestSchema: valid with connectorId only, config only, or both
    expect(
      HostBotConnectorTestSchema.safeParse({
        type: "host.bot.connector.test",
        requestId: "req-test-saved",
        connectorId: "feishu-main",
      }).success,
    ).toBe(true);

    expect(
      HostBotConnectorTestSchema.safeParse({
        type: "host.bot.connector.test",
        requestId: "req-test-draft",
        config: {
          kind: "email",
          preset: "qq",
          address: "user@qq.com",
        },
        secrets: {
          password: "app_auth_code",
        },
      }).success,
    ).toBe(true);

    // Fails .refine when neither connectorId nor config is supplied
    const emptyTestResult = HostBotConnectorTestSchema.safeParse({
      type: "host.bot.connector.test",
      requestId: "req-test-invalid",
      botId: "default",
    });
    expect(emptyTestResult.success).toBe(false);
    if (!emptyTestResult.success) {
      expect(emptyTestResult.error.issues[0]?.message).toContain(
        "connectorId or config is required",
      );
    }
  });

  it("accepts connector commands in DeviceE2ePayloadSchema client union", () => {
    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.connector.upsert",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "e2e-upsert-1",
        expectedRevision: 0,
        config: { kind: "wecom", botId: "aibot_99" },
        secrets: { botSecret: "wecom_sec" },
      }).success,
    ).toBe(true);

    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.connector.remove",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "e2e-rm-1",
        expectedRevision: 1,
        connectorId: "wecom-main",
      }).success,
    ).toBe(true);

    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.connector.test",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "e2e-test-1",
        connectorId: "wecom-main",
      }).success,
    ).toBe(true);

    // Refine rejection propagates inside DeviceE2ePayloadSchema
    expect(
      DeviceE2ePayloadSchema.safeParse({
        type: "host.bot.connector.test",
        protocolVersion: PROTOCOL_VERSION,
        requestId: "e2e-test-empty",
      }).success,
    ).toBe(false);
  });

  it("validates HostBotSnapshotSchema (with and without connectors), HostBotResultMessageSchema (connectorTest), and RelayToDeviceMessageSchema", () => {
    const legacySnapshot = makeBaseSnapshot();
    expect(HostBotSnapshotSchema.safeParse(legacySnapshot).success).toBe(true);

    const summary = makeConnectorSummary();
    expect(
      BotConnectorSummarySchema.safeParse({
        ...summary,
        secrets: { appSecret: "never_on_wire" },
      }).success,
    ).toBe(false);

    const connectorAwareSnapshot: HostBotSnapshot = {
      ...legacySnapshot,
      connectors: [
        summary,
        makeConnectorSummary({
          id: "email-work",
          kind: "email",
          label: "腾讯企业邮",
          status: "idle",
          configuredSecretKeys: ["password"],
          config: {
            kind: "email",
            preset: "tencent_exmail",
            address: "eng@company.cn",
            allowDirectSend: false,
          },
        }),
      ],
      bots: [
        {
          id: "default",
          name: "Orbis Bot",
          enabled: true,
          status: "idle",
          runtimeId: ORBIS_BOT_RUNTIME_ID,
          runningCount: 0,
          needsYouCount: 0,
          connectorCount: 2,
          updatedAt: 1_766_050_100_000,
          isDefault: true,
        },
      ],
    };
    expect(HostBotSnapshotSchema.parse(connectorAwareSnapshot)).toEqual(
      connectorAwareSnapshot,
    );

    expect(
      RelayToDeviceMessageSchema.safeParse({
        type: "host.bot.snapshot",
        requestId: "req-snap-legacy",
        snapshot: legacySnapshot,
      }).success,
    ).toBe(true);

    expect(
      RelayToDeviceMessageSchema.safeParse({
        type: "host.bot.snapshot",
        requestId: "req-snap-connectors",
        snapshot: connectorAwareSnapshot,
      }).success,
    ).toBe(true);

    const resultWithConnectorTest = {
      type: "host.bot.result" as const,
      requestId: "req-test-1",
      status: "applied" as const,
      message: "飞书长连接探测成功",
      connectorTest: {
        connectorId: "feishu-main",
        kind: "feishu" as const,
        ok: true,
        latencyMs: 68,
        detail: "Endpoint negotiated (pingInterval=120s)",
      },
      snapshot: connectorAwareSnapshot,
    };

    expect(HostBotResultMessageSchema.parse(resultWithConnectorTest)).toEqual(
      resultWithConnectorTest,
    );
    expect(RelayToDeviceMessageSchema.parse(resultWithConnectorTest)).toEqual(
      resultWithConnectorTest,
    );
  });
});
