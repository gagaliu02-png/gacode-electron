// =========================================================================
// machine-notice —— 「机器回报信」的来源分类 + 渲染决策（T-288 · 2026-12-01）
// -------------------------------------------------------------------------
// 契约权威源：`docs/design/machine-notice-render-contract-2026-12-01.md`
// 服务端真相源：`unified-api/src/modules/yinian/machine-notice.js`（`NOTICE_KIND` / `NOTICE_LABEL`）
// 安卓参考实现：`yinian-android/.../ui/chat/SupplementBoundary.kt`（SystemNoteRules）
//                `yinian-android/.../ui/chat/NoticeRender.kt`（NoticeRender.plan）
//
// =========================================================================
// 它解决什么（用户原话）
// -------------------------------------------------------------------------
//   「我们 inbox 入口进来的消息，现在有很多不同的机器语言，但是渲染气泡统一都是
//     Claude Code 的协作信息 XXX，这个渲染气泡需要根据不同来源进行渲染。」
//
//   病根：服务端把**所有** inbox 机器信都写成同一句说明 + 同一个 `metadata.source`
//   ⇒ 端侧只看到一个值 ⇒ 只能全渲染成「Claude Code」。
//
//   ⇒ 服务端 T-287 起在 user 行 metadata 里写**两个新键**：
//       · `notice_kind`  —— 机器可读的来源分类（七档枚举）
//       · `notice_label` —— 服务端写好的中文抬头
//   ⇒ 端侧**只按 kind 选图标 / 配色**，**按 label 原样显示抬头**。
//
// =========================================================================
// ⛔ 契约 §4.2：**端侧一个字都不合成**（服务端写的文案，端侧只显示）
// -------------------------------------------------------------------------
//   · 抬头的**唯一来源**是服务端的 `notice_label`；
//   · 服务端没给（老消息 / 老服务端）⇒ 退回**原有的裸机器信封判据**
//     （那是从**机器信封**里解析出的类别标识，**不是**端侧编造的正文）；
//   · ⛔ 本文件**故意没有**「按 kind 查文案」的兜底表 —— 曾经有，被删了：
//     那正是「端侧合成文案」⇒ 两端说法不一致时用户看到两套说法。
//
// =========================================================================
// ⛔ 本文件**零 import** ⇒ 断言脚本（node --test）能直接跑，渲染层也能直接用。
// =========================================================================

/** metadata 里标「这条机器信来自哪儿」的键（服务端 T-287 起写）。 */
export const METADATA_NOTICE_KIND_KEY = "notice_kind";

/** metadata 里标「这条机器信的中文抬头」的键（服务端写好，端侧原样显示）。 */
export const METADATA_NOTICE_LABEL_KEY = "notice_label";

/** metadata 里标「这条消息是一张转交的 Cody 卡片」的键（服务端 T-199 起写）。 */
export const METADATA_CARD_REF_KEY = "card_ref";

// -------------------------------------------------------------------------
// 七档来源分类（**跨端协议** —— 与服务端 `NOTICE_KIND` 逐字一致，改名即破坏兼容）
//
// ⚠️ [PC-20261207-09] 本来是**六档**，服务端 T-300 加了第七档 `pc_question`，
//   安卓同步加了，PC **漏了** ⇒ 这一档被 `readNoticeKind` 的「不认识就降级」判成
//   `machine_event` ⇒ 电脑端代点的选择题在 PC 上显示成「系统事件」+ ⚡ 图标。
// -------------------------------------------------------------------------

/** PC 上的 Claude Code 自报。 */
export const NOTICE_KIND_CLAUDE_CODE = "claude_code";
/** 后台任务 / 子 agent 回报。 */
export const NOTICE_KIND_BACKGROUND_TASK = "background_task";
/** 「我的 Cody」（固定会话 / `cody_ask` 回投）。 */
export const NOTICE_KIND_MY_CODY = "my_cody";
/** 另一个 Cody 会话 / 其它 agent 的协作信。 */
export const NOTICE_KIND_OTHER_CODY_SESSION = "other_cody_session";
/** 定时任务触发的一轮。 */
export const NOTICE_KIND_CRON = "cron";
/** 认不出来源的机器事件（**降级档**，不猜）。 */
export const NOTICE_KIND_MACHINE_EVENT = "machine_event";
/**
 * ★ [T-300] **电脑端代点的选择题**（Claude Code 弹 AskUserQuestion 卡片 → 桥转给 Cody）。
 *
 * ⚠️ 枚举值是**跨端协议** —— 与服务端 `machine-notice.js::NOTICE_KIND`、
 *   安卓 `SystemNoteRules.NOTICE_KIND_PC_QUESTION` 逐字一致。
 *
 * ⚠️ 它跟 `my_cody` 是**两回事**：`my_cody` 是 Cody 自己说的话，这里只是「电脑端在等用户点」。
 *   ⇒ 图标用机器人（跟 Cody 系一致），但**不给品牌橙**（配色只在 `my_cody` 时才橙）。
 */
export const NOTICE_KIND_PC_QUESTION = "pc_question";

/** 全部合法的来源分类（**枚举**，不是开放集合）。 */
export const NOTICE_KINDS: ReadonlySet<string> = new Set([
  NOTICE_KIND_CLAUDE_CODE,
  NOTICE_KIND_BACKGROUND_TASK,
  NOTICE_KIND_MY_CODY,
  NOTICE_KIND_OTHER_CODY_SESSION,
  NOTICE_KIND_CRON,
  NOTICE_KIND_MACHINE_EVENT,
  NOTICE_KIND_PC_QUESTION,
]);

// -------------------------------------------------------------------------
// 图标分类（渲染层据此选图标 —— 端侧只选图标，不造文案）
// -------------------------------------------------------------------------

/** ⚡ 机器 / 自动投递（claude_code / background_task / machine_event）。 */
export const ICON_BOLT = "bolt";
/** 🤖 Cody 系（my_cody / other_cody_session）。 */
export const ICON_ROBOT = "robot";
/** ⏰ 定时任务（cron）。 */
export const ICON_CLOCK = "clock";
// -------------------------------------------------------------------------
// 裸机器信封（老消息的兜底判据）—— 与安卓 `SystemNoteRules` 同口径
// -------------------------------------------------------------------------

/** metadata.source = 机器来源（老服务端那一档）。 */
export const MACHINE_SOURCE_WORK_UNIT_RESULT = "work_unit_result";
/** metadata.source = agent 协作信（服务端 T-287 起细分来源仍写这个）。 */
export const MACHINE_SOURCE_AGENT_MESSAGE = "agent_message";
/** metadata.source = Claude Code 自报。 */
export const MACHINE_SOURCE_CLAUDE_CODE = "claude_code";
/**
 * ★ [PC-20261207-09] metadata.source = 定时任务（服务端 `cronRef` 分支写 `source: 'cron'`）。
 *
 * ⚠️ 安卓 `SystemNoteRules.MACHINE_SOURCES` **一直有这个值**，PC 漏了 ⇒
 *   「只有 `[source=cron]` 一行」的裸信封认不出来 ⇒ 抬头退化成整段正文。
 *   （`isSystemNoticeMetadata` 那条判据里本来就有 `cron` ⇒ 两条判据口径不一致。）
 */
export const MACHINE_SOURCE_CRON = "cron";

/** 全部机器来源值（信封里 `source=` 命中其一即认为是机器信）。 */
export const MACHINE_SOURCE_VALUES: ReadonlySet<string> = new Set([
  MACHINE_SOURCE_WORK_UNIT_RESULT,
  MACHINE_SOURCE_AGENT_MESSAGE,
  MACHINE_SOURCE_CLAUDE_CODE,
  MACHINE_SOURCE_CRON,
]);

/** 信封里的 `senderRole` = 外部 agent。 */
export const MACHINE_SENDER_ROLE = "external_agent";

/** 裸字段块解析结果：把开头那几行 key=value 变成可展示对象 + 干净正文。 */
export interface MachineEnvelope {
  /** 信封里的 `source=`（可能是任何值 —— 判据只看它在不在 {@link MACHINE_SOURCE_VALUES}）。 */
  source: string | null;
  /** 信封里的 `senderRole=`。 */
  senderRole: string | null;
  /** 信封里的 `fromKind=`。 */
  fromKind: string | null;
  /** 信封里的 `fromId=`。 */
  fromId: string | null;
  /** 信封里的 `isUserMessage=`（true/false/没有 ⇒ null）。 */
  isUserMessage: boolean | null;
  /** 信封里的 `isAuthorization=`（true/false/没有 ⇒ null）。 */
  isAuthorization: boolean | null;
  /** 去掉信封后的**干净正文**。 */
  cleanText: string;
  /** 信封原文（裸字段块那一段）。 */
  rawHeader: string;
}

/**
 * parseMachineEnvelope —— 从正文开头解析机器裸字段块；解析不到 ⇒ null（老数据原样渲染）。
 *
 * ## 判据（与安卓 `SystemNoteRules.parseMachineEnvelope` 逐字对齐）
 *
 *   · 只看**前 12 行**（防止把长正文整段当信封解析）；
 *   · 首行必须是 `[key=value]` 形态 —— 普通用户文本里出现 key=value **不算**机器信；
 *   · 首个**空行**是信封的结束（其后的行 = 干净正文）；
 *   · 必须命中「机器信号」才算数：
 *       · `source` ∈ {@link MACHINE_SOURCE_VALUES}，**或**
 *       · `senderRole` = {@link MACHINE_SENDER_ROLE}，**或**
 *       · `isUserMessage=false` **且** `isAuthorization=false`。
 */
export function parseMachineEnvelope(text: string | null | undefined): MachineEnvelope | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/).slice(0, 12);
  const kv = new Map<string, string>();
  let end = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim();
    if (line === "") {
      // 首行就是空 ⇒ 不是信封（普通用户消息）。
      if (idx === 0) return null;
      end = idx + 1;
      break;
    }
    // 首行必须是服务端固定格式 `[source=...]`；普通用户文本里出现 key=value 不算机器信。
    if (idx === 0 && !line.startsWith("[") && !line.endsWith("]")) return null;
    const normalized = line.replace(/^\[/, "").replace(/\]$/, "");
    const eq = normalized.indexOf("=");
    if (eq <= 0) {
      if (idx === 0) return null;
      end = idx;
      break;
    }
    kv.set(normalized.slice(0, eq).trim(), normalized.slice(eq + 1).trim());
  }
  const source = kv.get("source") ?? null;
  const senderRole = kv.get("senderRole") ?? null;
  const hasMachineSignal =
    (source !== null && MACHINE_SOURCE_VALUES.has(source)) ||
    senderRole === MACHINE_SENDER_ROLE ||
    (kv.get("isUserMessage") === "false" && kv.get("isAuthorization") === "false");
  if (!hasMachineSignal) return null;
  const body = end > 0 && end <= lines.length ? lines.slice(end).join("\n") : "";
  return {
    source,
    senderRole,
    fromKind: kv.get("fromKind") ?? null,
    fromId: kv.get("fromId") ?? null,
    isUserMessage: parseBoolFlag(kv.get("isUserMessage")),
    isAuthorization: parseBoolFlag(kv.get("isAuthorization")),
    cleanText: body,
    rawHeader: lines.slice(0, Math.min(end, lines.length)).join("\n"),
  };
}

/** `true` / `false`（大小写不敏感）；其它一律 null。 */
function parseBoolFlag(v: string | undefined): boolean | null {
  if (v === undefined) return null;
  const s = v.trim().toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return null;
}

/**
 * isMachineNoticeText —— 正文裸字段块是否应判为机器信（信封判据）。
 */
export function isMachineNoticeText(text: string | null | undefined): boolean {
  return parseMachineEnvelope(text) !== null;
}

// -------------------------------------------------------------------------
// metadata 读取
// -------------------------------------------------------------------------

/**
 * readMetadataObject —— 把 metadata 读成对象（对象 / JSON 字符串 / null 三种形态）。
 *
 * ⚠️ 解析失败 ⇒ null（端侧**不猜、不编**）⇒ 判据自然判成「没有」。
 */
export function readMetadataObject(metadata: unknown): Record<string, unknown> | null {
  if (!metadata) return null;
  if (typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>;
  }
  if (typeof metadata !== "string") return null;
  try {
    const parsed = JSON.parse(metadata);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * readNoticeKind —— 从 metadata 里取**来源分类**。
 *
 * @returns
 *   · `null` = 老消息（服务端没写这个键）⇒ 端侧走原有兜底逻辑（**不突变**）；
 *   · 七档之一 = 服务端给的权威分类；
 *   · 其它任意值 ⇒ **`machine_event`**（降级，**不猜**成 claude_code）。
 */
export function readNoticeKind(metadata: unknown): string | null {
  const obj = readMetadataObject(metadata);
  if (!obj) return null;
  const raw = obj[METADATA_NOTICE_KIND_KEY];
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  // ⛔ 不认识的分类不许瞎显示 ⇒ 落回「系统事件」（降级，不猜）。
  return NOTICE_KINDS.has(s) ? s : NOTICE_KIND_MACHINE_EVENT;
}

/**
 * readNoticeLabel —— 从 metadata 里取**服务端写好的抬头**（端侧原样显示）。
 *
 * @returns `null` = 服务端没给（端侧退回裸信封判据，**不合成**）。
 */
export function readNoticeLabel(metadata: unknown): string | null {
  const obj = readMetadataObject(metadata);
  if (!obj) return null;
  const raw = obj[METADATA_NOTICE_LABEL_KEY];
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s ? s : null;
}

/**
 * readCardRef —— 从 metadata 里取**卡片引用 id**（`交给 Cody` 转交的卡片）。
 *
 * 服务端在 inbox 投递时把 `card_ref` 写进 user 行 metadata（如 `ml:<acc>:<uid>`）。
 *
 * @returns `null` = 这条消息不是卡片转交。
 */
export function readCardRef(metadata: unknown): string | null {
  const obj = readMetadataObject(metadata);
  if (!obj) return null;
  const raw = obj[METADATA_CARD_REF_KEY];
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s ? s : null;
}

// -------------------------------------------------------------------------
// 渲染决策
// -------------------------------------------------------------------------

/**
 * 一条系统注记的**渲染决策**。
 */
export interface NoticePlan {
  /** 胶囊里的抬头（必填）。 */
  headline: string;
  /** 副文本（可空）—— 服务端写的正文，与抬头重复时为 null。 */
  body: string | null;
  /** 图标分类（见 `ICON_*`）。 */
  iconKind: string;
  /** 能不能展开详情（只有正文含机器信封时才能）。 */
  expandable: boolean;
  /** 展开后显示的内容（机器信封的裸字段块）。 */
  detail: string | null;
}

/**
 * planNotice —— 算出这条系统注记该怎么渲染。
 *
 * ## 决策表（与安卓 `NoticeRender.plan` 逐字对齐）
 *
 *   · **抬头**：服务端给的 `notice_label` 优先（不合成）
 *     ⇒ 没有 ⇒ 走裸信封判据（`CC 后台任务` / `Agent 消息` / `后台任务`）
 *     ⇒ 再没有 ⇒ 直接用正文；
 *   · **图标**：`my_cody` / `other_cody_session` ⇒ robot；`cron` ⇒ clock；其余 ⇒ bolt；
 *   · **副文本**：与抬头重复 ⇒ 不显示；**比抬头多出信息** ⇒ 显示
 *     （那是安全语义，如「非你本人、非授权」，丢了用户就不知道这条不是自己说的）；
 *   · **可展开**：只有正文含裸信封时才有东西可展开。
 *
 * @param text        服务端写的 user 行正文（**端侧不合成**它）。
 * @param noticeKind  服务端给的来源分类（null = 老消息 ⇒ 走原有兜底）。
 * @param noticeLabel 服务端给的抬头（null = 服务端没给）。
 */
export function planNotice(
  text: string | null | undefined,
  noticeKind: string | null | undefined,
  noticeLabel: string | null | undefined,
): NoticePlan {
  const body = (text ?? "").trim();
  const envelope = parseMachineEnvelope(body);

  // ── 抬头：服务端给的优先（不合成）⇒ 没有才走裸信封判据 ⇒ 再没有才显示正文 ──
  const label = typeof noticeLabel === "string" ? noticeLabel.trim() : "";
  let headline: string;
  if (label) {
    headline = label;
  } else if (
    envelope?.senderRole === MACHINE_SENDER_ROLE ||
    envelope?.source === MACHINE_SOURCE_CLAUDE_CODE
  ) {
    headline = "CC 后台任务";
  } else if (envelope?.source === MACHINE_SOURCE_AGENT_MESSAGE) {
    headline = "Agent 消息";
  } else if (envelope?.source === MACHINE_SOURCE_WORK_UNIT_RESULT) {
    headline = "后台任务";
  } else {
    headline = body;
  }

  // ── 图标：按来源分类选（老消息没有 kind ⇒ ⚡）──
  const iconKind = iconKindFor(noticeKind);

  // ── 副文本 ──
  //
  // ⚠️ 服务端正文与抬头重复时（几乎总是重复：抬头是「来自另一个 Cody 会话」，
  //    正文是「（来自另一个 Cody 会话的消息）」）⇒ 不重复显示。
  //    但**正文比抬头多出信息**时（老机器信封那一档：`非你本人、非授权`）
  //    ⇒ 必须显示出来 —— 那是**安全语义**。
  const rawBody = envelope?.cleanText.trim() ? envelope.cleanText.trim() : null;
  let showBody: string | null;
  if (rawBody) {
    showBody = rawBody;
  } else if (body && !body.includes(headline) && body !== headline) {
    showBody = body;
  } else {
    showBody = null;
  }

  // ── 展开详情：只有正文含机器信封（裸字段块）时才有东西可展开 ──
  const detail = envelope?.rawHeader.trim() ? envelope.rawHeader.trim() : null;
  const expandable = envelope !== null && (rawBody !== null || detail !== null);

  return { headline, body: showBody, iconKind, expandable, detail };
}

/**
 * iconKindFor —— 按来源分类选图标分类。
 *
 * ⚠️ 老消息（`noticeKind` 为 null）⇒ `bolt`（⚡）—— 与改动前的渲染一致。
 */
export function iconKindFor(noticeKind: string | null | undefined): string {
  switch (noticeKind) {
    case NOTICE_KIND_MY_CODY:
    case NOTICE_KIND_OTHER_CODY_SESSION:
      return ICON_ROBOT;
    case NOTICE_KIND_CRON:
      return ICON_CLOCK;
    // ★ [PC-20261207-09 · T-300] 电脑端代点的选择题 —— 🤖 机器人（跟 Cody 系一致），
    //   但**不是**品牌橙：它不是 Cody 自己说的话，是电脑端转来的题。
    //   配色在渲染层按 kind 判（只有 my_cody 才橙），这里只管图标。
    case NOTICE_KIND_PC_QUESTION:
      return ICON_ROBOT;
    default:
      return ICON_BOLT;
  }
}

/**
 * isCodyCardNotice —— 这一行是不是「交给 Cody」转交的卡片（`metadata.card_ref` 有值）。
 *
 * ⚠️ **必须先于系统注记判据**（契约 §4.2）：卡片转交走 `agent_message`
 *   ⇒ 会被系统注记分支先拦掉（T-201 踩过这个坑）。
 */
export function isCodyCardNotice(metadata: unknown): boolean {
  return readCardRef(metadata) !== null;
}
