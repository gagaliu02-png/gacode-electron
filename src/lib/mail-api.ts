/**
 * lib/mail-api.ts — 邮箱信源域的 API 封装 + 类型 (T-186-emailfd)
 *
 * ⚠️ **本文件是端侧契约的 TS 镜像** —— 字段名/形状必须跟
 *    unified-api/src/modules/mail/mail.routes.js 的出参**逐字对齐**。
 *    契约全文: unified-api/docs/mail-source-contract.md
 *
 * 定位: **做信源, 不做邮件客户端**。第一版只开放「收信」(IMAP 只读);
 *       代发 (SMTP) 单独授权、单独建模, 第一版恒不开。
 *
 * 出参里的 **alias** (version / ssl / imap_enabled / hasSecret) 是服务端
 * 「只增不删 + 旧名保留 alias」约定的落地 —— 端侧**只读规范名**,
 * alias 只是给还没升级的老端兜底, 所以本文件里不额外定义 alias 字段。
 */

import { mailFetch } from "./mail-http";
import type { MailErrorCategory } from "./mail-error";

export type { MailErrorCategory };

// ───────────────────────────────────────────────────────────────────────────
// 类型
// ───────────────────────────────────────────────────────────────────────────

/** 常见邮箱预设 (服务端下发, 端上**不硬编码**第二份)。 */
export interface MailProviderPreset {
  id: string;
  label: string;
  imapHost: string;
  imapPort: number;
  useSsl: boolean;
  /**
   * ★ [T-190] 发信服务器 —— 服务端下发, 端上**只读展示**。
   *
   * ⚠️ **不发**给服务端: 服务端 `createAccountBody` / `patchAccountBody` 都是
   *    `additionalProperties: false` 且**没有**声明 smtpHost/smtpPort/smtpUseSsl
   *    ⇒ 端上多传这三个字段会被 ajv 直接拒 (400 「body must NOT have additional
   *    properties」)。服务端 service 层自己从 provider 预设取 (mail.service.js:363-371)。
   *    ⇒ 端上只读展示, **不参与写请求**。
   */
  smtpHost: string | null;
  smtpPort: number | null;
  accountHint: string;
  authCodeLabel: string;
  /** 授权码获取指引 (文字版; 端上画成图示) */
  authCodeGuide: string;
  /** 官方设置页链接 */
  guideUrl: string;
  /** ★ [T-190] 这个邮箱类型**支不支持**代发 (服务端逐个 provider 下发)。 */
  sendSupported: boolean;
}

export interface MailProvidersData {
  providers: MailProviderPreset[];
  maxAccounts: number;
  sourceVersion: string;
  /** 服务端是否具备存储授权码的能力 (密钥没配 ⇒ 写接口会 500) */
  secretStorageReady: boolean;
  /** 服务端开放的权限 scope (T-190 起 = ["imap.read", "smtp.send"]) */
  supportedScopes: string[];
  /** ★ [T-190] 服务端**是否支持**代发 (端上据此决定要不要显示发信开关)。 */
  sendSupported: boolean;
}

/**
 * 测试连接的错误分类 (四类 + 技术兜底) —— 端侧按 **category** 选文案,
 * 按 **code** 做埋点。**不要**按 code 硬编码文案 (code 会增, category 稳定)。
 *
 * ⚠️ 类型定义在 src/lib/mail-error.ts (零依赖文件) —— 本文件只是转出去。
 */

export interface MailTestError {
  code: string;
  category: MailErrorCategory;
  message: string;
  hint: string;
  retryable: boolean;
  /** 服务端原始文案 (排障用; 分类可能错, 原文不会) */
  serverMessage: string;
  stage: string;
}

export interface MailTestResult {
  success: boolean;
  code: string | null;
  category: MailErrorCategory | null;
  message: string;
  hint: string;
  retryable: boolean;
  serverMessage: string;
  stage: string;
  latencyMs: number | null;
  server: string | null;
  ssl: boolean | null;
  capabilities: string[];
  provider?: string;
  /** POST /accounts/:id/test 时会带回落库后的账号 */
  account?: MailAccount;
}

/** 连接状态 —— 「失败态必须可见」 */
export type MailConnectionStatus = "unknown" | "ok" | "failed";

export interface MailAccount {
  id: string;
  provider: string;
  providerLabel: string;
  account: string;
  label: string | null;
  imapHost: string;
  imapPort: number;
  useSsl: boolean;
  /** ★ [T-190] 发信服务器 —— 服务端从 provider 预设落库 (端上**只读**)。 */
  smtpHost: string | null;
  smtpPort: number | null;
  smtpUseSsl: boolean | null;
  /** 授权码只回布尔 —— 服务端绝不下发明文 */
  secretSet: boolean;
  /** 收发权限分开建模 */
  permissions: { receive: boolean; send: boolean };
  scopes: string[];
  status: MailConnectionStatus;
  lastTestAt: string | null;
  lastSuccessAt: string | null;
  error: {
    code: string;
    category: MailErrorCategory | null;
    message: string | null;
    serverMessage: string | null;
  } | null;
  /** 这个邮箱自己的版本号 */
  configVersion: number;
  sourceVersion: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface MailAccountsData {
  accounts: MailAccount[];
  count: number;
  maxAccounts: number;
}

export interface MailHealthData {
  accounts: MailAccount[];
  healthy: boolean;
  brokenCount: number;
  total: number;
}

// ───────────────────────────────────────────────────────────────────────────
// API
// ───────────────────────────────────────────────────────────────────────────

/** 拉常见邮箱预设 (server/port/SSL + 授权码获取指引)。 */
export function fetchMailProviders(): Promise<MailProvidersData> {
  return mailFetch<MailProvidersData>("/mail/providers");
}

/** 拉我的邮箱列表 (多账号 + 每个账号自己的版本号 + 连接状态)。 */
export function fetchMailAccounts(): Promise<MailAccountsData> {
  return mailFetch<MailAccountsData>("/mail/accounts");
}

/** 拉连接状态摘要 (不重连, 只读上次结果)。 */
export function fetchMailHealth(): Promise<MailHealthData> {
  return mailFetch<MailHealthData>("/mail/accounts/health");
}

/**
 * scope 常量 —— 与服务端 `mail.constants.js` 的 `SCOPE_*` **逐字一致**。
 *
 * ⚠️ **必须显式传 scopes**: 服务端 `assertScopes()` 在「不传 / 传空数组」时
 *    **默认给收发两个** (mail.service.js:146-151) ⇒ 端上不传 = 用户**没同意**
 *    的发信权限被静默授予。⇒ 端上永远显式传 (只收信就传 `["imap.read"]`)。
 */
export const MAIL_SCOPE_RECEIVE = "imap.read";
export const MAIL_SCOPE_SEND = "smtp.send";

export interface CreateMailAccountInput {
  provider: string;
  account: string;
  secret: string;
  imapHost?: string;
  imapPort?: number;
  useSsl?: boolean;
  label?: string | null;
  /** ★ [T-190] 权限 scope —— 端上**显式**传, 不靠服务端默认。 */
  scopes?: string[];
  /**
   * ⚠️ **不要传** smtpHost / smtpPort / smtpUseSsl ——
   *    服务端 body schema 是 `additionalProperties: false` 且未声明这三个字段
   *    ⇒ 传了会被 ajv 拒 (400)。服务端自己从 provider 预设取。
   */
}

export interface UpdateMailAccountInput {
  account?: string;
  secret?: string;
  imapHost?: string;
  imapPort?: number;
  useSsl?: boolean;
  label?: string | null;
  provider?: string;
  scopes?: string[];
  /** ⚠️ 同上: 不传 smtp* 字段 (服务端 schema 不接受)。 */
}

export interface MailTestInput {
  provider?: string;
  account: string;
  secret: string;
  imapHost?: string;
  imapPort?: number;
  useSsl?: boolean;
}

/** ★ [T-190] 发信入参 —— 服务端 `POST /accounts/:id/send` 的 body。 */
export interface MailSendInput {
  /** 收件人。服务端接受**字符串或数组** (anyOf), 数组上限 20。 */
  to: string | string[];
  cc?: string | string[];
  subject?: string;
  text?: string;
}

/**
 * ★ [T-190] 发信结果 —— 与「测试连接」**同一形状**
 * (业务失败也走 HTTP 200 + `success:false`, 见 mail.routes.js `toTestResult`)。
 */
export interface MailSendResult {
  success: boolean;
  code: string | null;
  category: MailErrorCategory | null;
  message: string;
  hint: string;
  retryable: boolean;
  serverMessage: string;
  stage: string;
  latencyMs: number | null;
  server: string | null;
  ssl: boolean | null;
  capabilities: string[];
  /** SMTP 接受了的收件人 (成功时 = to + cc)。 */
  accepted: string[];
  /** 服务端回落库后的账号 (前端可就地刷新列表)。 */
  account?: MailAccount;
}

/** 新增邮箱账号。 */
export async function createMailAccount(input: CreateMailAccountInput): Promise<MailAccount> {
  const data = await mailFetch<{ account: MailAccount }>("/mail/accounts", {
    method: "POST",
    body: input,
  });
  return data.account;
}

/** 改邮箱账号 (稀疏语义: 没出现的字段 = 不改)。 */
export async function updateMailAccount(id: string, input: UpdateMailAccountInput): Promise<MailAccount> {
  const data = await mailFetch<{ account: MailAccount }>(`/mail/accounts/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: input,
  });
  return data.account;
}

/** 删邮箱账号 (服务端软删)。 */
export async function deleteMailAccount(id: string): Promise<{ id: string; deleted: boolean }> {
  return mailFetch<{ id: string; deleted: boolean }>(
    `/mail/accounts/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/**
 * 测试连接 (**不入库**) —— 用还没保存的参数测。
 * ⚠️ 业务失败**不是** HTTP 错误: 返回 200 + `success:false` + 四类分类之一。
 */
export function testMailConnection(input: MailTestInput): Promise<MailTestResult> {
  return mailFetch<MailTestResult>("/mail/accounts/test", {
    method: "POST",
    body: input,
  });
}

/**
 * 测试连接 (用已存的配置) —— 服务端会把结果落库,
 * 所以端侧下一次拉列表就能看到「已断开 / 授权码过期」。
 */
export function testSavedMailAccount(id: string): Promise<MailTestResult> {
  return mailFetch<MailTestResult>(`/mail/accounts/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

/**
 * ★ [T-190] 用已绑定账号**发一封信** (SMTP)。
 *
 * ⚠️ 业务失败**不是** HTTP 错误: 返回 200 + `success:false` + 四类分类之一
 *    (跟「测试连接」同一形状, 端上复用同一套文案)。
 *
 * ⛔ 前置条件: 该账号的 `scopes` 必须含 `smtp.send`
 *    ⇒ 服务端 service 层会拒 (mail.service.js:248-249), 返回 `MAIL_SMTP_SCOPE_UNSUPPORTED`。
 */
export function sendMail(id: string, input: MailSendInput): Promise<MailSendResult> {
  return mailFetch<MailSendResult>(`/mail/accounts/${encodeURIComponent(id)}/send`, {
    method: "POST",
    body: input,
  });
}

/**
 * ★ [T-191] 取**单封邮件**的完整正文 (详情页用)。
 *
 * ⚠️ 这条是 Cody 详情页「邮件卡片点进去看正文」用的 —— 卡片 id 形如
 *    `ml:<accountId>:<uid>` ⇒ 拆出 accountId + uid 再调这里。
 *
 * ⚠️ 字段与服务端出参**逐字对应** (mail.routes.js `GET /accounts/:id/mails/:uid`):
 *    服务端只回**纯文本**正文 (`bodyText`), 没有 html / 附件 / MIME 源码字段。
 */
export interface MailDetail {
  uid: number;
  subject: string;
  /** 发件人 —— 服务端可能给 null。 */
  from: string | null;
  date: string | null;
  /** 摘要 (列表里那段)。 */
  preview: string;
  /** 正文 (纯文本; 服务端优先 bodyText, 回落 preview)。 */
  bodyText: string;
  accountId: string;
  /** 账号地址。 */
  account: string;
  accountLabel: string | null;
}

export interface MailDetailWrap {
  mail: MailDetail;
}

export async function fetchMailDetail(accountId: string, uid: number): Promise<MailDetail> {
  const data = await mailFetch<MailDetailWrap>(
    `/mail/accounts/${encodeURIComponent(accountId)}/mails/${uid}`,
  );
  return data.mail;
}
