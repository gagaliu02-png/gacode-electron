/**
 * lib/mail-error.ts — 邮箱信源的错误类型 + 文案映射 (纯逻辑, **零 import**)
 *
 * ⚠️ **为什么零 import**: 跟 src/lib/rich-events.ts 同一个理由 ——
 *    本仓的 node --test 跑 .test.mjs, Node 的类型剥离**不做模块解析补全**
 *    (源码里是 extensionless import, 只有 bundler 能解析) ⇒ 被测模块一旦
 *    import 别的模块, node --test 就报 "Cannot find module"。
 *    ⇒ 「要能单测的纯逻辑」一律放零依赖文件里 (rich-events.ts 的文件头写了同一条)。
 *    本文件要 import 的东西只有**类型**, 类型在编译期擦掉 ⇒ 自己定义一份结构类型即可。
 *
 * ⚠️ 规格 §1.2 硬要求: **区分「网络不可达」「授权码错误」「未开启 IMAP 服务」
 *    「服务器限流」四类, 不要只报「连接失败」**。
 *    这四类的**处置方式完全不同**:
 *      - 网络不可达 → 重试 / 换网络
 *      - 授权码错误 → 回设置页重新取授权码 (重试没用)
 *      - 没开 IMAP → 去邮箱网页版开开关 (重试没用)
 *      - 服务器限流 → 等几分钟 (重试有用, 但要等)
 *    ⇒ 文案必须说清「下一步做什么」, 而不是「失败了」。
 *
 * 口径:
 *   - 按 **category** 选主文案 (category 稳定, code 会增)
 *   - 后端给的 `hint` 追加在后面 (它是服务端针对具体 provider 的补充)
 *   - 服务端原文 (`serverMessage`) 只在「详情」里给, 不进主文案
 *     —— 原始英文报错给普通用户看没有意义, 但排障时要看得到。
 */

// ───────────────────────────────────────────────────────────────────────────
// 类型 (本地定义 —— 零 import)
// ───────────────────────────────────────────────────────────────────────────

/**
 * 测试连接的错误分类 (四类 + 技术兜底) —— 端侧按 **category** 选文案,
 * 按 **code** 做埋点。**不要**按 code 硬编码文案 (code 会增, category 稳定)。
 *
 * ⚠️ 与服务端 `unified-api/src/modules/mail/mail.constants.js` 的
 *    IMAP_ERROR_CATEGORIES **逐字一致**。
 */
export type MailErrorCategory =
  | "network"
  | "auth"
  | "imap_disabled"
  | "rate_limited"
  | "protocol"
  | "unknown";

/** 测试连接结果的结构子集 (只要文案要用的那几项)。 */
export interface MailTestResultLike {
  success: boolean;
  code?: string | null;
  category?: MailErrorCategory | null;
  message?: string;
  hint?: string;
}

/** 账号行上的错误结构子集。 */
export interface MailAccountErrorLike {
  code?: string | null;
  category?: MailErrorCategory | null;
  message?: string | null;
}

/**
 * MailApiError — 保留后端错误码的错误类型。
 *   UI 必须用 `describeMailApiError` 转文案, 不要直接 String(err.message)。
 *
 * ⚠️ 定义在**零依赖**文件里 (本文件) ⇒ `src/lib/mail-http.ts` 从这里 import。
 */
export class MailApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MailApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * 判断是不是本模块抛出的错误。
 * ⚠️ 跨 bundle / 跨 realm 时 `instanceof` 不可靠 ⇒ duck typing (跟 schedule-http.ts 同款)。
 */
export function isMailApiError(err: unknown): err is MailApiError {
  return (
    err instanceof MailApiError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: string }).name === "MailApiError")
  );
}

// ───────────────────────────────────────────────────────────────────────────
// 文案
// ───────────────────────────────────────────────────────────────────────────

export interface MailErrorText {
  /** 短标题 (一行) */
  title: string;
  /** 处置说明 (说清下一步做什么) */
  description: string;
  /** 严重级别 —— 决定端侧用哪种色 */
  tone: "danger" | "warning";
}

/**
 * category → 文案。
 * ⚠️ **这是规格里那四类的唯一文案表** —— 端上任何地方报邮箱连接问题都必须走它,
 *    不许在组件里现写字符串 (写了就漂)。
 */
const CATEGORY_TEXT: Record<MailErrorCategory, MailErrorText> = {
  network: {
    title: "网络不可达",
    description: "连不上邮箱服务器。请检查网络 / 代理 / 防火墙, 或确认服务器地址和端口是否正确。",
    tone: "danger",
  },
  auth: {
    title: "授权码错误",
    description: "授权码不对或已过期。请重新去邮箱设置里取一串授权码 —— 注意不是邮箱登录密码。",
    tone: "danger",
  },
  imap_disabled: {
    title: "未开启 IMAP 服务",
    description: "这个邮箱还没打开 IMAP 服务。请登录邮箱网页版, 在设置里开启「IMAP/SMTP 服务」后再试。",
    tone: "danger",
  },
  rate_limited: {
    title: "服务器限流",
    description: "邮箱服务器暂时限制了这个账号的连接请求。稍等几分钟再试。",
    tone: "warning",
  },
  protocol: {
    title: "协议异常",
    description: "服务端没有按 IMAP 协议应答。请确认端口与 SSL 开关是否匹配 (IMAPS 一般是 993)。",
    tone: "danger",
  },
  unknown: {
    title: "连接失败",
    description: "没能连上邮箱服务器, 原因暂时无法判定。可以稍后再试一次。",
    tone: "danger",
  },
};

/** 拿到某个 category 的文案 (未知 category 落 unknown)。 */
export function mailCategoryText(category: MailErrorCategory | null | undefined): MailErrorText {
  if (!category) return CATEGORY_TEXT.unknown;
  return CATEGORY_TEXT[category] || CATEGORY_TEXT.unknown;
}

/**
 * 把「测试连接」的结果转成可展示的文案。
 * 成功 ⇒ 返回 null (调用方直接显示成功态)。
 */
export function describeMailTestResult(
  result: MailTestResultLike,
): MailErrorText | null {
  if (result.success) return null;
  const base = mailCategoryText(result.category);
  const hint = (result.hint || "").trim();
  return {
    title: base.title,
    description: hint ? `${base.description}\n${hint}` : base.description,
    tone: base.tone,
  };
}

/**
 * 账号列表里「已断开」状态条上的短提示。
 * ⚠️ 规格 §1.2: 「连接断开 / 授权码过期要主动提示, 否则用户以为『只是没新邮件』」——
 *    所以这里给的是**原因**, 不是「连接失败」四个字。
 */
export function describeMailAccountStatus(
  status: string,
  error: MailAccountErrorLike | null,
): MailErrorText | null {
  if (status !== "failed") return null;
  const base = mailCategoryText(error?.category);
  return {
    title: base.title,
    description: error?.message || base.description,
    tone: base.tone,
  };
}

/**
 * 把 API 层抛出的错转成文案。
 * ⚠️ 这里只覆盖**有专门处置方式**的错误码; 其余统一走 `fallback`。
 *    「什么错都弹同一句」= 规格明令禁止的「只报连接失败」。
 */
const API_CODE_TEXT: Record<string, MailErrorText> = {
  /**
   * ★ [T-190] 服务端 `assertScopes()` 不再抛 `MAIL_SMTP_SCOPE_UNSUPPORTED`
   *   (smtp.send 已是合法 scope)。现在发信时若账号没开发信权限, 服务端抛的是
   *   **MAIL_SMTP_SCOPE_REQUIRED** (mail.service.js:249-254, HTTP 400)。
   */
  MAIL_SMTP_SCOPE_REQUIRED: {
    title: "这个邮箱没开发信权限",
    description: "发信需要单独授权。请编辑这个邮箱, 勾选「发信 (smtp.send)」后再试。",
    tone: "warning",
  },
  /**
   * 旧错误码 (T-190 之前) —— 服务端不再抛, 但保留映射
   * (万一线上还是旧版本, 至少给个说得清的文案, 而不是「操作失败」)。
   */
  MAIL_SMTP_SCOPE_UNSUPPORTED: {
    title: "代发权限未开放",
    description: "这个版本还没有开放代发。代发需要单独授权, 后续版本再开。",
    tone: "warning",
  },
  MAIL_ACCOUNT_DUPLICATE: {
    title: "已经绑定过了",
    description: "这个邮箱已经在列表里了。",
    tone: "warning",
  },
  MAIL_ACCOUNT_LIMIT_REACHED: {
    title: "绑太多了",
    description: "已达到邮箱数量上限。删掉一个再试。",
    tone: "warning",
  },
  MAIL_ACCOUNT_NOT_FOUND: {
    title: "账号不存在",
    description: "这个邮箱已被删除, 刷新一下列表。",
    tone: "warning",
  },
  MAIL_PROVIDER_UNSUPPORTED: {
    title: "不支持的邮箱类型",
    description: "换一个邮箱类型试试。",
    tone: "warning",
  },
  MAIL_SECRET_KEY_MISCONFIGURED: {
    title: "服务端还没配好",
    description: "授权码存储还没配置好, 稍后再试。这不是你的操作问题。",
    tone: "warning",
  },
  MAIL_SECRET_DECRYPT_FAILED: {
    title: "授权码解不开",
    description: "服务端解不开这个邮箱的授权码 (密钥可能换过)。请删掉这个邮箱重新绑定一次。",
    tone: "danger",
  },
  MAIL_FETCH_FAILED: {
    title: "取邮件失败",
    description: "没能从邮箱服务器取到这封邮件。稍后再试, 或先「测试连接」看看凭据是否还有效。",
    tone: "danger",
  },
  UNAUTHORIZED: {
    title: "登录已过期",
    description: "请重新登录后再试。",
    tone: "warning",
  },
};

/** API 层错误 → 文案 (认得 code 就给专门文案, 不认得就走 fallback)。 */
export function describeMailApiError(
  err: unknown,
  fallback: MailErrorText = { title: "操作失败", description: "请稍后再试。", tone: "danger" },
): MailErrorText {
  if (isMailApiError(err)) {
    const hit = API_CODE_TEXT[err.code];
    if (hit) return hit;
    return { title: fallback.title, description: err.message || fallback.description, tone: fallback.tone };
  }
  if (err instanceof Error) {
    return { title: fallback.title, description: err.message || fallback.description, tone: fallback.tone };
  }
  return fallback;
}

/** 拿 MailApiError 的错误码 (非本模块错误 ⇒ null)。 */
export function mailErrorCode(err: unknown): string | null {
  return isMailApiError(err) ? err.code : null;
}
