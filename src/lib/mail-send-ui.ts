/**
 * lib/mail-send-ui.ts — 邮件详情页「发送」的**纯逻辑**（零 import）
 *
 * ## 为什么单开一个零依赖文件（本仓规矩）
 *   本仓的 `node --test` 跑 `.test.mjs`，Node 的类型剥离**不做模块解析补全**
 *   （源码里是 extensionless import，只有 bundler 能解析）⇒ 被测模块一旦
 *   import 别的模块，`node --test` 就报 "Cannot find module"。
 *   ⇒ 「要能单测的纯逻辑」一律放零依赖文件里
 *     （同 `src/lib/rich-events.ts` / `src/lib/mail-error.ts` / `src/lib/mail-draft-ui.ts`）。
 *
 * ## 这里管什么
 *   只管三件事：
 *     ① 邮件卡 id（`ml:<accountId>:<uid>`）怎么拆；
 *     ② 「能不能点发送」的判据；
 *     ③ 发信请求体怎么拼 + 发信失败怎么说人话。
 *   **不碰** React / fetch / 任何 UI 状态。
 *
 * ## 契约（服务端 `POST /api/v1/mail/accounts/:id/send`）
 *   body schema（`unified-api/src/modules/mail/mail.routes.js:355` 起，**additionalProperties: false**）：
 *     · `to`      **必填**，string(3..320) 或 string[]（1..20）
 *     · `cc`      可选，同上
 *     · `subject` 可选，≤500
 *     · `text`    可选，≤200000
 *   ⚠️ **没有 `inReplyTo` / `from` 字段** —— 服务端 schema 会直接 400（`additionalProperties:false`），
 *      且发件人恒为账号自己的地址（服务端注释：「不允许传 from：冒用别人地址会被拒且是伪造」）。
 *      ⇒ 端侧**不许**发明这两个字段（早期实现 `origin/main` 里传过 `inReplyTo`，那是错的）。
 *
 *   出参（业务失败也走 **HTTP 200** + `success:false`，见 `toTestResult`）：
 *     `{ success, code, category, message, hint, retryable, accepted, ... }`
 *   ⇒ 「发信失败」有两种形态，端侧**都要处理**：
 *     ⓐ `success:false` 的**业务失败**（授权码错 / 收件人被拒 / 限流 / 权限未开）；
 *     ⓑ `mailFetch` 抛出的 **HTTP 层错误**（401 / 400 schema / 网络）。
 */

/** 邮件卡 event id 的拆解结果。 */
export interface MailEventIdParts {
  /** 邮箱账号 id（`ml:` 之后、最后一个 `:` 之前）。 */
  accountId: string;
  /** 邮件 uid（最后一个 `:` 之后），必须是正整数。 */
  uid: number;
}

/**
 * 拆邮件卡 id（`ml:<accountId>:<uid>`）。
 *
 * ⚠️ **用最后一个冒号切分**，不是 `split(":")[1]` ——
 *   别的卡片 id 形态里冒号是分隔符（`n:9001`），但 accountId 本身**不含冒号**
 *   （实测是 UUID 形态 `232b5f97-…`），用最后一个冒号切最稳：
 *   即使将来 accountId 里出现冒号，也能正确切出 uid。
 *
 * @returns 拆不出来（前缀不对 / uid 不是正整数）⇒ `null`
 *   （调用方据此**禁用发送按钮**，而不是发一个注定 400 的请求）。
 */
export function parseMailEventId(eventId: string | null | undefined): MailEventIdParts | null {
  const raw = typeof eventId === "string" ? eventId.trim() : "";
  if (!raw.startsWith("ml:")) return null;
  const rest = raw.slice(3);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return null;
  const accountId = rest.slice(0, sep).trim();
  const uidText = rest.slice(sep + 1).trim();
  if (accountId === "" || uidText === "") return null;
  // uid 必须是纯数字的正整数（服务端 path 参数就是 uid）。
  if (!/^\d+$/.test(uidText)) return null;
  const uid = Number(uidText);
  if (!Number.isFinite(uid) || uid < 1) return null;
  return { accountId, uid };
}

/**
 * 收件人地址是否**看起来可用**。
 *
 * ⚠️ 故意只做**宽松**校验（有 `@`、两侧非空、无空白）——
 *   真正的合法性由服务端 SMTP 判定（它会回明确的四类错误）；
 *   端侧校验太严会把合法地址（含 `+` / 子域 / IDN）误拒。
 *   ⇒ 这里只拦「明显是空 / 明显不是邮箱」的那一档。
 */
export function isUsableRecipient(to: string | null | undefined): boolean {
  const s = typeof to === "string" ? to.trim() : "";
  if (s === "") return false;
  if (/\s/.test(s)) return false;
  const at = s.indexOf("@");
  if (at <= 0) return false;
  if (at !== s.lastIndexOf("@")) return false; // 多个 @ ⇒ 不是单个地址
  if (at === s.length - 1) return false; // @ 在末尾
  return true;
}

/**
 * 能不能点「发送」。
 *
 * 三条同时满足才允许：① 邮件 id 拆得出账号；② 收件人可用；③ 回复正文非空。
 * ⛔ 不满足就**禁用按钮** —— 绝不发一个注定失败或发到空地址的请求。
 */
export function canSend(input: {
  eventId: string | null | undefined;
  to: string | null | undefined;
  reply: string | null | undefined;
}): boolean {
  if (!parseMailEventId(input.eventId)) return false;
  if (!isUsableRecipient(input.to)) return false;
  const text = typeof input.reply === "string" ? input.reply.trim() : "";
  return text !== "";
}

/** `MailSendInput` 的结构子集（零 import ⇒ 本地定义，与 mail-api.ts 的形状一致）。 */
export interface MailSendInputLike {
  to: string;
  subject?: string;
  text: string;
}

/**
 * 拼 `POST /mail/accounts/:id/send` 的请求体。
 *
 * 规则（对齐服务端 schema `additionalProperties: false`）：
 *   - **只放 schema 认得的键**：`to` / `subject` / `text`（本端不用 cc）。
 *   - ⛔ **不放 `inReplyTo` / `from`** —— 服务端 schema 没有这两个键，传了直接 400；
 *     发件人恒为账号自己（见文件头）。
 *   - `subject` 空白 ⇒ 省掉（不传 subject 服务端会用默认）。
 *   - `text` / `to` 空白 ⇒ **仍然照传**（调用方应在此之前用 `canSend` 拦住；
 *     这里不静默改参数，避免「用户以为发了、其实内容被端侧吞了」）。
 */
export function buildSendInput(input: {
  to: string;
  reply: string;
  subject?: string | null;
}): MailSendInputLike {
  const body: MailSendInputLike = {
    to: typeof input.to === "string" ? input.to.trim() : "",
    text: typeof input.reply === "string" ? input.reply : "",
  };
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  if (subject !== "") body.subject = subject;
  return body;
}

/**
 * 回复主题怎么定。
 *
 * ⚠️ 服务端**不会**自动加 `Re:` 前缀（它只是把 subject 原样交给 SMTP）⇒
 *   端侧自己拼。规则与邮件客户端惯例一致：
 *     · 原主题已有 `Re:` / `RE:` / `回复:` 前缀 ⇒ 不重复加（避免 `Re: Re: Re:`）；
 *     · 原主题为空 ⇒ 给「回复」二字（不能是空串，否则用户看不出是回信）。
 */
export function replySubject(originalSubject: string | null | undefined): string {
  const s = typeof originalSubject === "string" ? originalSubject.trim() : "";
  if (s === "") return "回复";
  if (/^(re|回复)\s*[:：]/i.test(s)) return s;
  return `Re: ${s}`;
}

/**
 * 发信失败怎么说人话。
 *
 * 三种输入形态都要覆盖：
 *   ① `result.success === false` 的**业务失败**（服务端 HTTP 200 + code/category/message/hint）
 *   ② `mailFetch` 抛的 **HTTP 错误**（调用方把 `MailApiError.code` 传进来）
 *   ③ 纯网络错误（没有 code，只有 message）
 *
 * ⚠️ 规格要求「不许只报『失败了』」—— 每种失败都要说清**下一步做什么**。
 *   特别是「没开发信权限」必须**引导去邮箱配置页**（用户不知道去哪开）。
 *
 * @param code          错误码（业务失败取 `result.code`；抛错取 `MailApiError.code`）
 * @param serverMessage 服务端原文（业务失败的 `message` / `hint`，或 Error.message）
 * @param category      四类分类（业务失败时有；抛错时通常没有）
 * @returns `{ text, action }` —— `action` 非空时 UI 应给一个「去邮箱配置」之类的按钮
 */
export interface MailSendErrorInfo {
  text: string;
  /** 需要引导用户去别处处理时的落点（如 `/mail-accounts`）。 */
  action: { label: string; to: string } | null;
}

export function mailSendErrorText(
  code: string | null | undefined,
  serverMessage?: string | null,
  category?: string | null,
): MailSendErrorInfo {
  const c = typeof code === "string" ? code.trim() : "";
  const msg = typeof serverMessage === "string" ? serverMessage.trim() : "";
  const cat = typeof category === "string" ? category.trim() : "";

  /**
   * 分类文案 + 服务端原文的**组合规则**（对齐本仓 `mail-error.ts` 的
   * `describeMailTestResult`：**分类文案为主，服务端原文作补充**）。
   *
   * 为什么不直接用服务端原文顶替：SMTP 的原文多是英文（`535 auth failed`），
   * 对普通用户没有信息量，而「下一步做什么」只有端侧知道（去配置页 / 开 IMAP / 等几分钟）
   * ⇒ 两边都要有：**主文案 = 处置指引，补充 = 服务端原话（排障用）**。
   */
  const compose = (primary: string, hint?: string): string => {
    const extra = (hint ?? "").trim();
    if (extra === "" || extra === primary) return primary;
    return `${primary}（服务器说：${extra}）`;
  };

  // ── ① 没开发信权限 —— 必须引导去配置页（用户不知道去哪开）──
  if (c === "MAIL_SMTP_SCOPE_REQUIRED" || c === "MAIL_SMTP_SCOPE_UNSUPPORTED") {
    return {
      text: compose("这个邮箱还没开通发信权限。去邮箱配置页勾选「发信」后再试。", msg),
      action: { label: "去邮箱配置", to: "/mail-accounts" },
    };
  }

  // ── ② 登录过期 —— 让用户重新登录，别重试 ──
  if (c === "UNAUTHORIZED") {
    return { text: compose("登录已过期，请重新登录后再试。", msg), action: null };
  }

  // ── ③ 四类连接类失败（按 category，比 code 稳定）──
  if (cat === "auth") {
    return {
      text: compose("邮箱授权码好像失效了。去邮箱配置页更新授权码后再试。", msg),
      action: { label: "去邮箱配置", to: "/mail-accounts" },
    };
  }
  if (cat === "imap_disabled") {
    return {
      text: compose("这个邮箱没开启 IMAP/SMTP 服务。去邮箱网页版打开后再试。", msg),
      action: null,
    };
  }
  if (cat === "rate_limited") {
    return { text: compose("邮箱服务器在限流，等几分钟再试。", msg), action: null };
  }
  if (cat === "network") {
    return { text: compose("网络不通，检查网络后重试。", msg), action: null };
  }

  // ── ④ 没有分类可依 ⇒ 服务端原文是唯一信息源 ──
  if (msg !== "") return { text: msg, action: null };

  // ── ⑤ 兜底 ──
  if (c !== "") return { text: `发送失败（${c}），请稍后重试。`, action: null };
  return { text: "发送失败，请稍后重试。", action: null };
}

/**
 * 发送成功后回复框该变成什么。
 *
 * 发出去之后**不能再让用户点一次**（会重复寄信）⇒ 清空正文 + 记一笔「已发送」。
 * @returns 新的正文（恒为空串）+ 提示文案
 */
export function afterSendSuccess(): { reply: string; notice: string } {
  return { reply: "", notice: "已发送" };
}
