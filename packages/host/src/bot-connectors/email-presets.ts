import type { BotEmailConnectorConfig, BotEmailPreset } from "@orbis/protocol";

export interface EmailPresetDefaults {
  readonly preset: Exclude<BotEmailPreset, "custom">;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: boolean;
  readonly draftsMailbox: string;
  readonly requiresImapId: boolean;
}

export interface ResolvedEmailServerConfig {
  readonly preset: BotEmailPreset;
  readonly address: string;
  readonly username: string;
  readonly displayName?: string;
  readonly authMethod: "password" | "xoauth2";
  readonly imapHost: string;
  readonly imapPort: number;
  readonly imapTls: boolean;
  readonly smtpHost: string;
  readonly smtpPort: number;
  readonly smtpTls: boolean;
  readonly mailbox: string;
  readonly draftsMailbox: string;
  readonly explicitDraftsMailbox?: string;
  readonly requiresImapId: boolean;
}

export const EMAIL_PRESET_DEFAULTS: Readonly<
  Record<Exclude<BotEmailPreset, "custom">, EmailPresetDefaults>
> = {
  qq: {
    preset: "qq",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "Drafts",
    requiresImapId: false,
  },
  "163": {
    preset: "163",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "草稿箱",
    requiresImapId: true,
  },
  "126": {
    preset: "126",
    imapHost: "imap.126.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.126.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "草稿箱",
    requiresImapId: true,
  },
  tencent_exmail: {
    preset: "tencent_exmail",
    imapHost: "imap.exmail.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.exmail.qq.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "Drafts",
    requiresImapId: false,
  },
  aliyun_qiye: {
    preset: "aliyun_qiye",
    imapHost: "imap.qiye.aliyun.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.qiye.aliyun.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "草稿箱",
    requiresImapId: false,
  },
  feishu_mail: {
    preset: "feishu_mail",
    imapHost: "imap.feishu.cn",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.feishu.cn",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "Drafts",
    requiresImapId: false,
  },
  gmail: {
    preset: "gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    draftsMailbox: "[Gmail]/Drafts",
    requiresImapId: false,
  },
  outlook: {
    preset: "outlook",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpTls: false,
    draftsMailbox: "Drafts",
    requiresImapId: false,
  },
};

export function resolveEmailServerConfig(
  config: BotEmailConnectorConfig,
): ResolvedEmailServerConfig {
  const address = config.address.trim();
  if (!address) {
    throw new Error("Email address is required");
  }
  const username = (config.username?.trim() || address);
  const displayName = config.displayName?.trim();
  const authMethod = config.authMethod ?? "password";
  const mailbox = config.mailbox?.trim() || "INBOX";
  const explicitDrafts = config.draftsMailbox?.trim();

  if (config.preset === "custom") {
    const imapHost = config.imapHost?.trim();
    const smtpHost = config.smtpHost?.trim();
    if (!imapHost || !smtpHost) {
      throw new Error(
        "Custom email preset requires explicit imapHost and smtpHost",
      );
    }
    const imapTls = config.imapTls ?? true;
    const imapPort = config.imapPort ?? (imapTls ? 993 : 143);
    const smtpTls = config.smtpTls ?? true;
    const smtpPort = config.smtpPort ?? (smtpTls ? 465 : 587);
    const draftsMailbox = explicitDrafts || "Drafts";

    return {
      preset: "custom",
      address,
      username,
      ...(displayName ? { displayName } : {}),
      authMethod,
      imapHost,
      imapPort,
      imapTls,
      smtpHost,
      smtpPort,
      smtpTls,
      mailbox,
      draftsMailbox,
      ...(explicitDrafts ? { explicitDraftsMailbox: explicitDrafts } : {}),
      requiresImapId: false,
    };
  }

  const preset = EMAIL_PRESET_DEFAULTS[config.preset];
  const imapHost = config.imapHost?.trim() || preset.imapHost;
  const imapTls = config.imapTls ?? preset.imapTls;
  const imapPort =
    config.imapPort ??
    (config.imapTls !== undefined && config.imapTls !== preset.imapTls
      ? imapTls
        ? 993
        : 143
      : preset.imapPort);

  const smtpHost = config.smtpHost?.trim() || preset.smtpHost;
  const smtpTls = config.smtpTls ?? preset.smtpTls;
  const smtpPort =
    config.smtpPort ??
    (config.smtpTls !== undefined && config.smtpTls !== preset.smtpTls
      ? smtpTls
        ? 465
        : 587
      : preset.smtpPort);

  const draftsMailbox = explicitDrafts || preset.draftsMailbox;

  return {
    preset: config.preset,
    address,
    username,
    ...(displayName ? { displayName } : {}),
    authMethod,
    imapHost,
    imapPort,
    imapTls,
    smtpHost,
    smtpPort,
    smtpTls,
    mailbox,
    draftsMailbox,
    ...(explicitDrafts ? { explicitDraftsMailbox: explicitDrafts } : {}),
    requiresImapId: preset.requiresImapId,
  };
}
