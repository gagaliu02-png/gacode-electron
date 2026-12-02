/**
 * lib/cody-api.ts — Cody 聚合页（T-148 / T-170-cody）**用户端 HTTP 包装层**
 *
 * ============================================================================
 * 权威源
 * ============================================================================
 *
 *   · 事件形状：`D:/gaga/gaclaw-project/contracts/cody/events.schema.json`
 *     （四仓共用同一份 —— unified-api / gaclaw / yinian-android / gacode-electron）
 *   · 服务端路由：`unified-api/src/modules/assistant/assistant.routes.js`
 *     （Path prefix = `/api/v1/assistant`，在 `src/server.js:355` 注册）
 *   · 安卓参考：`yinian-android/app/src/main/java/com/yinian/app/data/api/YinianApi.kt`
 *     第 340-500 行（assistant 段）+ `data/api/dto/CodyEventDtos.kt`
 *
 * ⚠️ **本文件只做 HTTP 包装 + 类型**。派生逻辑（筛选 / 路由 / 文案 / 时间）
 *   一律在 `lib/cody-events.ts` —— 那是纯函数层（零 React、零运行时 import），
 *   这样 .mjs 断言脚本能直接加载它跑断言。
 *
 * ============================================================================
 * ⛔ 两条硬规矩
 * ============================================================================
 *
 * ① **不许新造 HTTP 栈** —— 一律走 `lib/api.ts` 的 `request<T>()`。
 *    （PC AGENTS.md 红线：日程域曾因另起 `schedule-http.ts` 而漏改 base 地址。）
 *    `request()` 已经处理了：access token 注入、`X-Client-Id: pc` 端标识、
 *    端侧能力头、401 自动 refresh + 重发（单飞）、v2 响应解包（`{ok,data}` → `data`）。
 *
 * ② **`scope` 是服务端过滤，不是端上过滤** ——
 *    `pending`（默认）只收 `kind='card' && state ∈ {pending, handed_off}`；
 *    `all` 收全部卡 + reply 事件。
 *    ⇒ 「会话回复」tab 必须用 `all`（reply 只在 `all` 里出现，契约 README §关键契约）。
 *
 * ============================================================================
 * ⚠️ 路径参数里的冒号必须 encode
 * ============================================================================
 *
 *   卡片 id 形如 `n:9001` / `ml:<accountId>:<uid>` / `wk:` / `sl:` / `st:` / `db:`
 *   （服务端 `assistant.dismissed.js:35` 的 `ALLOWED_PREFIXES` 白名单）。
 *   冒号在 path 里虽合法，但**必须** `encodeURIComponent` —— 否则某些
 *   中间层/代理会把 `ml:a:1` 里的第二个冒号当分隔符。
 *
 *   ✅ 已验证服务端能正确解码：Fastify 5 走 `find-my-way` 的
 *   `safeDecodeURIComponent`，其 `decodeComponentChar` 表里显式含
 *   `%3A → ':'`（`highCharCode===51 && lowCharCode===65/97`）。
 *   实测（生产 `https://www.gaga.sale`）：
 *     `DELETE /api/v1/assistant/events/n%3A9001` ⇒ 401 UNAUTHORIZED
 *     （**不是** 404 Route not found ⇒ 路由匹配上了、只是没鉴权）
 *   ⇒ 编码后服务端拿到的就是 `n:9001`。
 */

// ⛔ 复用 api.ts 的 request<T>() —— **不许新造 HTTP 栈**（PC AGENTS.md 红线）。
//   它已经处理：access token / X-Client-Id / 端侧能力头 / 401 自动 refresh（单飞）/
//   v2 响应解包（`{ok,data}` → `data`）。
import { request } from "./api";

// ★ **例外：审批端点走 Cody 域自己的传输层**（`cody-http.ts`）。
//   原因只有一个 —— `request<T>()` 抛错时把 `error.details` **整个丢掉**
//   （api.ts:213-219 `throw new Error(msg)`，且 `V2Response.error` 类型里
//   连 `details` 字段都没有）⇒ 拿不到服务端给的 `reason`。
//   而契约 `docs/design/machine-notice-render-contract-2026-12-01.md` §5.1 要求
//   **审批失败必须区分四类原因**（过期 / 不是你的 / 已不存在 / 上游故障），
//   判据就是 `error.details.reason`（服务端 assistant.routes.js:406-418）。
//   ⇒ 只有这两个端点走 `codyFetch`（同 `schedule-http.ts` / `mail-http.ts` 的域内做法）。
import { codyFetch } from "./cody-http";

// ───────────────────────────────────────────────────────────────────────────
// 类型 —— CodyEvent（契约 `events.schema.json` 逐字对应）
// ───────────────────────────────────────────────────────────────────────────

/**
 * 卡片来源（契约 `source` 枚举）。
 *
 * ⚠️ 契约原文注：
 *   「本轮只产 cron_failed/schedule/cron/morning/system/reply 六类；
 *     todo/email/health 系/stock/decision 保留枚举但不产数据。」
 *   `health_workout` / `health_sleep` 是端上 A1 阶段落地的两个细分来源
 *   （小米手环 get_workouts / get_sleep），`health` 泛枚举保留兼容旧数据。
 *
 * ⚠️ 服务端实际还会产 `daily_brief`（日报，T-192）与 `body`（体脂秤，T-225）
 *   —— 这两个**不在契约枚举里**，但服务端 DTO（`assistant.dto.js`）确实会发出来。
 *   ⇒ 这里用 `string` 兜住（而不是收窄成字面量联合），
 *     否则端上遇到这两个 source 就 TS 报错。
 *     判定「有没有详情页」交给 `cody-events.ts` 的 `detailTypeFor()`。
 */
export type CodyEventSource =
  | "todo"
  | "cron_failed"
  | "email"
  | "health"
  | "health_workout"
  | "health_sleep"
  | "stock"
  | "decision"
  | "schedule"
  | "cron"
  | "morning"
  | "system"
  | "reply"
  // 服务端已实际产出、但契约枚举未收录的两个（日报 / 体脂秤）
  | "daily_brief"
  | "body";

/** 卡片事件 / 会话回复事件（契约 `kind` 枚举，**只有这两个值**）。 */
export type CodyEventKind = "card" | "reply";

/**
 * 卡片处置状态（契约 `state` 枚举）。
 *
 * ⚠️ **null ≠ "pending"** ——
 *   契约明文：「null/缺失 = 普通告知卡」。
 *   服务端 `assistant.dto.js` 的 `deriveState()`：cron ⇒ `done`、
 *   cron_failed ⇒ `pending`、schedule ⇒ 按 isRead 判 done/pending、
 *   system/morning ⇒ **不写这个字段**（`undefined`）。
 *   ⇒ 端上判断「要不要显示为待处理」必须用 `state === "pending"`，
 *     **不能**用 `state !== "done"`（那会把所有普通告知卡都当成待办）。
 */
export type CodyEventState = "pending" | "handed_off" | "done" | "ignored";

/** 点卡片的下钻动作（契约 `action`）。 */
export interface CodyEventAction {
  /** `deep_link` / `url` / `none` */
  type: "deep_link" | "url" | "none";
  /** deep_link/url 的目标；`type=none` 时可省略。 */
  value?: string;
}

/**
 * 一条 Cody 事件（卡片或会话回复）—— 契约权威源
 * `contracts/cody/events.schema.json`。
 *
 * ⚠️ 契约 `additionalProperties: false` ⇒ 字段严格对应，**不加**派生字段。
 */
export interface CodyEvent {
  /** 事件唯一 id；卡片 = `"n:<notificationId>"`，回复 = `"m:<messageId>"`。 */
  id: string;
  /** 卡片事件 / 会话回复事件。 */
  kind: CodyEventKind;
  /** 事件来源（见 `CodyEventSource`）。 */
  source: CodyEventSource;
  /** 事件标题 = 端上卡片标题。 */
  title: string;
  /** 摘要，≤200 字，端上两行截断。 */
  summary: string;
  /** ISO8601 时间；统一时间线倒序锚点。 */
  createdAt: string;
  /** card 专属；**缺失/null = 普通告知卡**（≠ "pending"）。 */
  state?: CodyEventState | null;
  /** card 专属；与 state 是两个维度：是否已看过（加粗/红点）。 */
  isRead?: boolean | null;
  /** card 专属；交给 Cody 后指向总 Cody session id。 */
  handoffSessionId?: string | null;
  /** card 专属；Cody 处理结果首段摘要。 */
  resultSummary?: string | null;
  /** card 专属；点卡片下钻动作。 */
  action?: CodyEventAction | null;
  /** card 专属；是否显示「交给 Cody」按钮（服务端给的权威值，端上不记规则表）。 */
  canHandoff?: boolean;
  /** reply 专属；点回复事件跳到这条消息所在 session。 */
  sessionId?: string | null;
  /** reply 专属；消息 id。 */
  messageId?: string | null;
}

/** `GET /assistant/events` 的 `data`。 */
export interface CodyEventListData {
  items: CodyEvent[];
  /** 复合游标 (createdAt,id) 编码；null = 无下一页。 */
  nextCursor: string | null;
}

/** `GET /assistant/cody/session` 的 `data`。 */
export interface CodySessionInfo {
  id: string;
  /** 服务端 title **只作文档用途** —— 端上显示名是本地常量「我的 Cody」（契约 §5.4）。 */
  title: string;
  pinned: boolean;
  /** 恒为 `"cody"`（服务端 `codySessionService.KIND_CODY`）。 */
  kind: string;
}

/** `POST /assistant/events/:id/handoff` 的 `data`（契约 `$defs.HandoffResponse`）。 */
export interface CodyHandoffResult {
  sessionId: string;
  state: "handed_off";
  handoffSessionId: string;
  queued: boolean;
}

/** `DELETE /assistant/events/:id` 与 `POST /assistant/events/dismiss` 的 `data`。 */
export interface CodyDismissResult {
  /** 已删除的 id 列表。 */
  dismissed: string[];
  /** 被服务端拒绝的 id（形状不合法 / 超上限）—— UI 可据此提示「部分未删除」。 */
  skipped: string[];
}

/** `POST /assistant/events/restore` 的 `data`。 */
export interface CodyRestoreResult {
  restored: number;
}

/** `POST /assistant/mail-draft` 的 `data`。 */
export interface CodyMailDraftResult {
  /** 永远有 draft（LLM 不可用时服务端给模板兜底并置 `fallback=true`）。 */
  draft: string;
  /** 回信要用的收件人（服务端从原邮件解出来的）。 */
  to?: string | null;
  /** 回信主题。 */
  subject?: string | null;
  /** true = 这是模板兜底（让端上能提示「这是模板，请自己改一下」）。 */
  fallback?: boolean;
  /** 用了哪个模型。 */
  model?: string | null;
}

/** `POST /assistant/approvals/:pendingId/approve` / `reject` 的 `data`。 */
export interface CodyApprovalResult {
  approved?: boolean;
  rejected?: boolean;
  pendingId: string;
}

/** `GET /assistant/health/:kind` 的 `data`（健康记录列表）。 */
export interface CodyHealthListData {
  items: CodyHealthRecord[];
}

/**
 * 一条健康记录（运动 / 睡眠 / 体脂）。
 *
 * ⚠️ 服务端 `assistant.data.service.js` 的出参形状比较松（不同 kind 的字段集不同）
 *   ⇒ 这里用**宽松**类型（`Record<string, unknown>` 兜底），字段明细由 UI 侧
 *   按 kind 逐个读（详情页是 B5 批次的事）。
 */
export interface CodyHealthRecord {
  /** 主键（小米手环的 `workout_id` / `sleep_id`）。 */
  sourceKey?: string;
  /** `yyyy-MM-dd`（无则 null）。 */
  day?: string | null;
  /** 原始 payload（**snake_case**；字段集随 kind 变）。 */
  data?: Record<string, unknown>;
  /** 入库时间（ISO）。 */
  ingestedAt?: string | null;
  [key: string]: unknown;
}

/** `GET /assistant/stock/holdings` 的 `data`（股票持仓快照）。 */
export interface CodyStockSnapshot {
  /** 持仓明细（⚠️ 服务端键名是 **`items`**，不是 `holdings`）。 */
  items?: Array<Record<string, unknown>>;
  /** 数据时刻（live ⇒ 行情时刻；否则文件修改时刻）。 */
  asOf?: string | null;
  /** 数据陈旧（源是 holdings.json，端上要标注陈旧）。 */
  stale?: boolean;
  /** 是否取到实时行情（live=true ⇒ 一定不陈旧）。 */
  live?: boolean;
  [key: string]: unknown;
}

/** `GET /assistant/body/:sourceKey` 的 `data`（体脂秤详情）。 */
export interface CodyBodyDetail {
  id?: string;
  sourceKey?: string;
  measuredAt?: string | null;
  /** 完整指标（骨骼肌/水分/蛋白质/骨量/身体年龄/BMI/内脏脂肪/基础代谢 …）。 */
  metrics?: Record<string, unknown>;
  title?: string;
  summary?: string;
  [key: string]: unknown;
}

/** `GET /assistant/daily-brief` 的 `data`（日报：未读邮件 / 今日待办 / 天气）。 */
export interface CodyDailyBrief {
  generatedAt?: string;
  mail?: { unread?: number; accountCount?: number; failedAccounts?: number } | null;
  today?: { total?: number; items?: unknown[] } | null;
  weather?: {
    mock?: boolean;
    city?: string;
    condition?: string;
    tempMin?: number | null;
    tempMax?: number | null;
    available?: boolean;
    note?: string;
  } | null;
  [key: string]: unknown;
}

// ───────────────────────────────────────────────────────────────────────────
// 路径编码
// ───────────────────────────────────────────────────────────────────────────

/**
 * 卡片 id / path 参数编码。
 *
 * ⚠️ 必须 encode 的原因：id 形如 `ml:<accountId>:<uid>`，**含多个冒号**。
 *   encodeURIComponent 把冒号编成 `%3A`（`encodeURI` **不会**）。
 *   服务端（Fastify 5 / find-my-way）能正确解码回 `:` —— 已实测生产环境验证
 *   （见本文件头「⚠️ 路径参数里的冒号必须 encode」段）。
 */
function enc(pathParam: string): string {
  return encodeURIComponent(pathParam);
}

// ───────────────────────────────────────────────────────────────────────────
// 端点
// ───────────────────────────────────────────────────────────────────────────

/** `GET /assistant/events` 的入参。 */
export interface ListCodyEventsParams {
  /** 1..50（服务端上限 50），默认 20。 */
  limit?: number;
  /** 上一页的 `nextCursor`，**原样回传**，端上不许解析（服务端格式会演进）。 */
  cursor?: string;
  /** 服务端过滤：`"pending"`（默认，只收待处置卡）| `"all"`（全部卡 + reply 事件）。 */
  scope?: "pending" | "all";
  /** ISO8601，只取此刻之后的（切回前台做增量刷新用）。 */
  since?: string;
  /**
   * `1` ⇒ **等待**邮件卡（慢，~3s）。
   *
   * 服务端 T-227 起默认**不阻塞**邮件卡（缓存冷时后台预热、本次不返回）
   * ⇒ 首屏 ~0.2s。代价是「首次请求可能没有邮件卡」。
   *
   * 端侧策略（对齐安卓 `CodyEventsViewModel.refresh`）：
   *   · 进页面 / 下拉刷新 ⇒ 不传（快，邮件位置用骨架占位）；
   *   · 用户在**邮箱 tab** ⇒ 传 `mail=1` 明确等邮件卡。
   */
  mail?: 0 | 1;
}

/**
 * 拉事件列表。
 *
 * ⚠️ `cursor` 是**不透明串**（服务端 base64url 的 `(createdAt,id)` 复合键）
 *   ⇒ 端上**原样回传**，不许解析、不许自己拼。
 */
export function listCodyEvents(
  params: ListCodyEventsParams = {},
): Promise<CodyEventListData> {
  const qs = new URLSearchParams();
  if (params.limit != null) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.scope) qs.set("scope", params.scope);
  if (params.since) qs.set("since", params.since);
  if (params.mail != null) qs.set("mail", String(params.mail));
  const q = qs.toString();
  return request<CodyEventListData>(
    `/assistant/events${q ? `?${q}` : ""}`,
  );
}

/**
 * 拉日报（未读邮件数 / 今日待办 / 天气）。
 *
 * ⚠️ 天气**暂无数据源**，服务端返回带 `weather.mock=true` ⇒ 端上要标注。
 * ⚠️ 未读邮件要连 IMAP（每邮箱 3~10s）⇒ 服务端有 60s 缓存。
 */
export function getCodyDailyBrief(force = false): Promise<CodyDailyBrief> {
  return request<CodyDailyBrief>(
    `/assistant/daily-brief${force ? "?force=1" : ""}`,
  );
}

/**
 * 删掉一张卡（持久化）。
 *
 * ⚠️ 传**完整** id（`n:9001` / `ml:<acct>:<uid>` / `wk:` / `sl:` / `st:` / `db:`），
 *   不是纯数字。服务端白名单见 `assistant.dismissed.js:35`。
 * ⚠️ 幂等（重复删返回 200）。
 */
export function dismissCodyEvent(
  eventId: string,
  origin?: string,
): Promise<CodyDismissResult> {
  const qs = origin ? `?origin=${encodeURIComponent(origin)}` : "";
  return request<CodyDismissResult>(
    `/assistant/events/${enc(eventId)}${qs}`,
    { method: "DELETE" },
  );
}

/**
 * 批量删（多选一次往返，不逐个打接口）。上限 100（服务端 `MAX_BATCH`）。
 */
export function dismissCodyEvents(
  eventIds: string[],
  origin?: string,
): Promise<CodyDismissResult> {
  return request<CodyDismissResult>("/assistant/events/dismiss", {
    method: "POST",
    body: JSON.stringify({
      eventIds,
      ...(origin ? { origin } : {}),
    }),
  });
}

/** 撤销删除（后悔药）。 */
export function restoreCodyEvents(eventIds: string[]): Promise<CodyRestoreResult> {
  return request<CodyRestoreResult>("/assistant/events/restore", {
    method: "POST",
    body: JSON.stringify({ eventIds }),
  });
}

/**
 * 把一张卡交给「我的 Cody」。
 *
 * 服务端会：往 Cody 会话投一封机器信 + 起一轮真轮次 + 把卡片状态改成 handed_off。
 * 幂等：同一个 event 重复点返回**同一个** sessionId，不起第二轮。
 *
 * @param note 可选附言 ≤200 字（超了服务端 400，**不静默截断**）。
 */
export function handoffCodyEvent(
  eventId: string,
  note?: string,
): Promise<CodyHandoffResult> {
  return request<CodyHandoffResult>(
    `/assistant/events/${enc(eventId)}/handoff`,
    {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    },
  );
}

/**
 * 让 AI 起草一封邮件回复。
 *
 * ⚠️ 这一步**不发信** —— 只产文本；发送是用户点「发送」的显式动作。
 *
 * @param eventId 详情页手里就是 `ml:<accountId>:<uid>`（服务端优先用它）。
 * @param accountId + uid 显式分传的备选形态（两者都支持，服务端优先 eventId）。
 * @param intent 用户意图（"婉拒" / "约周三下午"），≤200 字。
 */
export function draftCodyMailReply(input: {
  eventId?: string;
  accountId?: string;
  uid?: number;
  intent?: string;
}): Promise<CodyMailDraftResult> {
  const body: Record<string, unknown> = {};
  if (input.eventId) body.eventId = input.eventId;
  if (input.accountId) body.accountId = input.accountId;
  if (input.uid != null) body.uid = input.uid;
  if (input.intent) body.intent = input.intent;
  return request<CodyMailDraftResult>("/assistant/mail-draft", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/**
 * 拿（必要时创建）「我的 Cody」固定会话。
 *
 * 服务端保证每用户**恰好一条**（partial unique index），幂等。
 *
 * ⚠️ 端上显示名是**本地常量**「我的 Cody」—— `title` 只作文档用途、不渲染。
 */
export function getCodySession(): Promise<CodySessionInfo> {
  return request<CodySessionInfo>("/assistant/cody/session");
}

/**
 * 健康真数据（运动 / 睡眠）。
 *
 * ⚠️ 上游是**每小时 cron** 同步，不是实时 ⇒ 卡片延迟 0~60 分钟。
 * ⚠️ 服务端列表模式**按 provider 各取 N 条**（`perProvider: true`）
 *   ⇒ 端侧算「本周汇总 / 趋势」时要**按 provider 分组**算，
 *     否则一个 provider 会把名额占满、另一个 provider 一条历史都没有。
 *
 * @param kind `workout` | `sleep`（服务端 schema 枚举，只这两个）。
 * @param sourceKey 传了 ⇒ 只取那一条（详情页「只展示当次」）。
 */
export function listCodyHealth(
  kind: "workout" | "sleep",
  params: { limit?: number; sourceKey?: string } = {},
): Promise<CodyHealthListData> {
  const qs = new URLSearchParams();
  if (params.limit != null) qs.set("limit", String(params.limit));
  if (params.sourceKey) qs.set("sourceKey", params.sourceKey);
  const q = qs.toString();
  return request<CodyHealthListData>(
    `/assistant/health/${kind}${q ? `?${q}` : ""}`,
  );
}

/** 股票持仓快照（数据源 holdings.json ⇒ `stale=true` 时端上要标注陈旧）。 */
export function getCodyStockHoldings(): Promise<CodyStockSnapshot> {
  return request<CodyStockSnapshot>("/assistant/stock/holdings");
}

/**
 * 体脂秤**详情**数据。
 *
 * 用户原话：「卡片外层只显示 体重和体脂率肌肉量 打开卡片详情页才显示其他数据」
 * ⇒ 卡片 summary 只有三项，其余 8 项全走这个端点。
 *
 * @param sourceKey 卡片 `action.value` 里 `body:` 之后的**裸 key**
 *   （服务端也兼容带 `fitdays:` 前缀的完整 key）。
 */
export function getCodyBodyDetail(sourceKey: string): Promise<CodyBodyDetail> {
  return request<CodyBodyDetail>(`/assistant/body/${enc(sourceKey)}`);
}

/**
 * 批准一次工具调用（最小授权：默认 `scope="session"`，只放行本次会话）。
 *
 * ⚠️ 失败（已过期 / 不是自己的 / 上游已无）⇒ **HTTP 404** + `error.details.reason`。
 *   端上**优先用服务端自己的 message**，老服务端没给 `details` 才按 HTTP 码兜底。
 *
 * @param scope 端侧**不暴露** `once`（用户点「批准」应该是可预期的范围，多给选项只会让人犹豫）。
 */
export function approveCodyApproval(
  pendingId: string,
  scope?: "session" | "once",
): Promise<CodyApprovalResult> {
  // ⚠️ 走 Cody 域传输层（`codyFetch`）而不是 `request<T>()` ——
  //   `request` 会把 `error.details` 整个丢掉 ⇒ 拿不到 `reason` ⇒ 四类审批失败
  //   分不开（契约 §5.1 要求能区分「过期 / 不是你的 / 已不存在 / 上游故障」）。
  return codyFetch<CodyApprovalResult>(
    `/assistant/approvals/${enc(pendingId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify(scope ? { scope } : {}),
    },
  );
}

/** 拒绝一次工具调用。 */
export function rejectCodyApproval(
  pendingId: string,
): Promise<CodyApprovalResult> {
  // ⚠️ 同上：走 `codyFetch` 以保住 `error.details.reason`。
  return codyFetch<CodyApprovalResult>(
    `/assistant/approvals/${enc(pendingId)}/reject`,
    { method: "POST", body: JSON.stringify({}) },
  );
}
