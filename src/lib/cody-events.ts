/**
 * lib/cody-events.ts — Cody 聚合页：类型 + 纯函数（无 React / 无 IO）
 *
 * ## 权威源
 *   契约：`<repo-root>/contracts/cody/events.schema.json`（四仓共用）。
 *   本文件**只做翻译**，不新增/改名任何字段 —— 契约加字段要四端同步。
 *
 * ## 为什么纯函数单独一个文件
 *   筛选 / 跳转目标 / 详情路由这三条是**产品口径**（用户逐条拍板过），
 *   把它们写成不依赖 React 的纯函数 ⇒ 可以像安卓 `CodyEventFilterTest` 那样
 *   用 node --test 直接覆盖，不用拉起整个渲染树。
 *
 * ## 与安卓的对应关系（移植，不是重新设计）
 *   - `applyEventFilter`   ← Kotlin `CodyEventFilter.apply`
 *   - `parseCardTarget`    ← Kotlin `CodyCardTarget.parse`
 *   - `detailTypeFor`      ← Kotlin `CodyDetailRouter.typeFor`
 *   - `canShowHandoff`     ← Kotlin `CodyEventFilter.canShowHandoff`
 */

// ── 契约类型（与 events.schema.json 逐字段对应）────────────────────────

export type CodyEventKind = "card" | "reply";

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
  | "daily_brief"
  | "system"
  | "reply";

export type CodyEventState = "pending" | "handed_off" | "done" | "ignored";

export interface CodyEventAction {
  type: "deep_link" | "url" | "none";
  value?: string;
}

export interface CodyEvent {
  id: string;
  kind: CodyEventKind;
  source: CodyEventSource;
  title: string;
  summary: string;
  createdAt: string;
  state?: CodyEventState | null;
  isRead?: boolean | null;
  handoffSessionId?: string | null;
  resultSummary?: string | null;
  action?: CodyEventAction | null;
  canHandoff?: boolean;
  sessionId?: string | null;
  messageId?: string | null;
}

/** GET /assistant/events 的 data 部分（契约 $defs.CodyEventListResponse.data）。 */
export interface CodyEventPage {
  items: CodyEvent[];
  nextCursor: string | null;
}

export type CodyEventScope = "pending" | "all";

// ── 常量口径（逐条对应安卓实现里的注释理由）────────────────────────────

/** scope=pending 只收这两个 state（契约 §5.1 / PM #1）。 */
const PENDING_STATES = new Set<CodyEventState>(["pending", "handed_off"]);

/**
 * 告知类信源 —— 它们是「我收到了什么」，不是「我要做什么」。
 *
 * ⚠️ 服务端对这类卡**不写 state**（契约：缺省 = 普通告知卡）⇒
 *    若按 pending 口径过滤会被全部滤掉 ⇒ 用户在「全部」里看不到邮件/运动/睡眠。
 *    ★ 这是安卓 T-191 修过的真 bug，PC 移植时必须一并带上。
 */
const INFORMATIONAL_SOURCES = new Set<CodyEventSource>([
  "email",
  "health_workout",
  "health_sleep",
  "stock",
  "morning",
  "daily_brief",
]);

/**
 * 反馈#19：筛选 tab 的 `cron` 是**分组键**，同时匹配正常完成与异常。
 * 否则用户要在两个 tab 之间来回切，且默认看不到正常完成的 cron。
 */
const SOURCE_GROUPS: Record<string, Set<CodyEventSource>> = {
  cron: new Set<CodyEventSource>(["cron", "cron_failed"]),
};

/** 有独立详情页的五类（用户拍板 A 方案：只有这五种需要新建详情页）。 */
export const DETAIL_TYPES = [
  "email",
  "morning",
  "stock",
  "health_workout",
  "health_sleep",
] as const;

export type CodyDetailType = (typeof DETAIL_TYPES)[number];

const DETAIL_TYPE_SET = new Set<string>(DETAIL_TYPES);

const DETAIL_TITLES: Record<CodyDetailType, string> = {
  email: "邮件",
  morning: "晨报",
  stock: "股票",
  health_workout: "运动健康",
  health_sleep: "睡眠",
};

// ── 纯函数 ────────────────────────────────────────────────────────────

export interface CodyFilterInput {
  scope: CodyEventScope;
  query: string;
  /** 选中的分类 tab；null = 「全部」。 */
  sourceFilter: string | null;
  events: CodyEvent[];
  /** 端侧已交接的 id（本地状态流转，服务端 handoff 成功后也进这里）。 */
  handedOffIds?: ReadonlySet<string>;
  /** 反馈#16：已完成（从待处理视图移除，但数据保留）。 */
  completedIds?: ReadonlySet<string>;
}

function matchesSource(ev: CodyEvent, filter: string | null): boolean {
  if (filter === null) return true;
  const group = SOURCE_GROUPS[filter];
  return group ? group.has(ev.source) : ev.source === filter;
}

/**
 * 按契约 §5.1 + 用户口径过滤与排序。
 *
 * 可见性口径（三条真 bug 的修复，逐条对应安卓注释）：
 *  1. reply 卡**任何 tab 都可见** —— 不是待办，是「某会话回了我一句」。
 *     老实现把它当 pending 过滤 ⇒ 「会话回复」tab 恒空。
 *  2. 选了具体分类 ⇒ 该分类**全部可见**（含已完成的 cron）。
 *  3. 告知类卡（邮件/运动/睡眠/股票/晨报/日报）**任何 tab 都可见**。
 *  4. 「全部」tab 维持待处理口径。
 *
 * 排序：createdAt 倒序（新上旧下，反馈#12）。
 */
export function applyEventFilter(input: CodyFilterInput): CodyEvent[] {
  const q = input.query.trim().toLowerCase();
  const handedOff = input.handedOffIds ?? new Set<string>();
  const completed = input.completedIds ?? new Set<string>();
  const allSourcePicked = input.sourceFilter !== null;

  return input.events
    .filter((ev) => {
      if (ev.kind === "reply") return true;
      if (allSourcePicked) return true;
      if (INFORMATIONAL_SOURCES.has(ev.source)) return true;
      if (input.scope === "pending") {
        return (
          ev.kind === "card" &&
          ((ev.state != null && PENDING_STATES.has(ev.state)) || handedOff.has(ev.id))
        );
      }
      return true;
    })
    .filter((ev) => matchesSource(ev, input.sourceFilter))
    .filter((ev) => !completed.has(ev.id))
    .filter(
      (ev) =>
        q === "" ||
        ev.title.toLowerCase().includes(q) ||
        ev.summary.toLowerCase().includes(q),
    )
    .sort((a, b) => {
      const at = Date.parse(a.createdAt) || 0;
      const bt = Date.parse(b.createdAt) || 0;
      if (bt !== at) return bt - at;
      return b.createdAt.localeCompare(a.createdAt);
    });
}

/** 「交给我的 Cody」按钮显不显示：**只看服务端给的 canHandoff**，不叠 state。 */
export function canShowHandoff(
  ev: CodyEvent,
  handedOffIds: ReadonlySet<string> = new Set(),
): boolean {
  return ev.kind === "card" && ev.canHandoff === true && !handedOffIds.has(ev.id);
}

/** 反选：只翻转当前可见的，不在筛选结果里的保持原状。 */
export function invertSelection(
  selected: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  const visible = new Set(visibleIds);
  const next = new Set<string>();
  for (const id of visible) if (!selected.has(id)) next.add(id);
  for (const id of selected) if (!visible.has(id)) next.add(id);
  return next;
}

/** 真删（多选批量）：从列表移除。 */
export function removeEvents(events: CodyEvent[], ids: ReadonlySet<string>): CodyEvent[] {
  return events.filter((ev) => !ids.has(ev.id));
}

// ── 跳转目标（用户三条原话钉死的口径）──────────────────────────────────

export type CodyCardTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "handoff" }
  | { kind: "detail"; detailType: CodyDetailType }
  | { kind: "url"; url: string };

/** source → 详情类型；没有详情页的源返回 null（复用现有页面）。 */
export function detailTypeFor(source: string | null | undefined): CodyDetailType | null {
  if (!source) return null;
  return DETAIL_TYPE_SET.has(source) ? (source as CodyDetailType) : null;
}

/** 详情页标题 = 卡片类型名（五个详情页共用同一个标题栏）。 */
export function detailTitleFor(type: CodyDetailType): string {
  return DETAIL_TITLES[type];
}

/**
 * 一张卡点下去该干什么。
 *
 * 口径（用户三条原话）：
 *  - 正常完成的定时任务 / 会话回复 ⇒ 跳对应 **session**
 *  - 日程提醒 ⇒ 跳**日程详情页**
 *  - **异常**的定时任务 ⇒ 交给我的 Cody
 *  - 邮件/晨报/股票/运动/睡眠 ⇒ 走各自详情页
 *  - `action.type = "url"` ⇒ 外链
 *  - 解析不出来 ⇒ null（不猜、不乱跳）
 *
 * 优先看 `action.value` 前缀（服务端/契约的权威意图），
 * 再回退到详情页路由，最后回退到事件自带 sessionId。
 */
export function parseCardTarget(ev: CodyEvent): CodyCardTarget | null {
  const value = (ev.action?.value ?? "").trim();
  if (value) {
    const sep = value.indexOf(":");
    if (sep > 0) {
      const prefix = value.slice(0, sep);
      const id = value.slice(sep + 1).trim();
      if (id) {
        if (prefix === "session") return { kind: "session", sessionId: id };
        if (prefix === "schedule") return { kind: "schedule", scheduleId: id };
        if (prefix === "cron") return { kind: "handoff" };
      }
    }
    // 契约里 action.type=url 的 value 就是完整 URL（没有 `prefix:` 结构）
    if (ev.action?.type === "url" && /^https?:\/\//i.test(value)) {
      return { kind: "url", url: value };
    }
  }

  const detailType = detailTypeFor(ev.source);
  if (detailType) return { kind: "detail", detailType };

  const sid = (ev.sessionId ?? "").trim();
  if (sid) return { kind: "session", sessionId: sid };

  return null;
}

// ── 运行时归一化（服务端出参 → 端上类型）────────────────────────────────

/**
 * 逐行容错：坏行跳过，不让一行脏数据毁掉整页。
 * 对应安卓 `toUi()` 的口径。
 */
export function normalizeEvent(raw: unknown): CodyEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const kind = r.kind === "card" || r.kind === "reply" ? r.kind : null;
  if (!id || !kind) return null;
  const source = typeof r.source === "string" ? r.source : "system";
  const createdAt = typeof r.createdAt === "string" ? r.createdAt : "";
  if (!createdAt) return null;

  const action =
    r.action && typeof r.action === "object"
      ? (() => {
          const a = r.action as Record<string, unknown>;
          const type =
            a.type === "deep_link" || a.type === "url" || a.type === "none"
              ? a.type
              : "none";
          return {
            type,
            value: typeof a.value === "string" ? a.value : undefined,
          } as CodyEventAction;
        })()
      : null;

  return {
    id,
    kind,
    source: source as CodyEventSource,
    title: typeof r.title === "string" ? r.title : "",
    summary: typeof r.summary === "string" ? r.summary : "",
    createdAt,
    state: typeof r.state === "string" ? (r.state as CodyEventState) : null,
    isRead: typeof r.isRead === "boolean" ? r.isRead : null,
    handoffSessionId:
      typeof r.handoffSessionId === "string" ? r.handoffSessionId : null,
    resultSummary: typeof r.resultSummary === "string" ? r.resultSummary : null,
    action,
    canHandoff: r.canHandoff === true,
    sessionId: typeof r.sessionId === "string" ? r.sessionId : null,
    messageId: typeof r.messageId === "string" ? r.messageId : null,
  };
}

/** 归一化一页；坏行丢弃（不抛）。 */
export function normalizeEventPage(raw: unknown): CodyEventPage {
  const r = (raw ?? {}) as Record<string, unknown>;
  const items = Array.isArray(r.items) ? r.items : [];
  const events: CodyEvent[] = [];
  for (const it of items) {
    const ev = normalizeEvent(it);
    if (ev) events.push(ev);
  }
  return {
    items: events,
    nextCursor: typeof r.nextCursor === "string" ? r.nextCursor : null,
  };
}

// ── 展示辅助 ──────────────────────────────────────────────────────────

/** 分类 tab 清单（顺序即 UI 顺序）。`cron` 是分组键，同时含正常/异常。 */
export const SOURCE_TABS: { key: string; label: string }[] = [
  { key: "cron", label: "定时任务" },
  { key: "schedule", label: "日程" },
  { key: "email", label: "邮件" },
  { key: "morning", label: "晨报" },
  { key: "daily_brief", label: "日报" },
  { key: "stock", label: "股票" },
  { key: "health_workout", label: "运动" },
  { key: "health_sleep", label: "睡眠" },
  { key: "reply", label: "会话回复" },
  { key: "system", label: "系统" },
];

const SOURCE_LABELS: Record<string, string> = {
  cron: "定时任务",
  cron_failed: "定时任务异常",
  schedule: "日程",
  email: "邮件",
  morning: "晨报",
  daily_brief: "日报",
  stock: "股票",
  health_workout: "运动",
  health_sleep: "睡眠",
  health: "健康",
  reply: "会话回复",
  system: "系统",
  todo: "待办",
  decision: "决策",
};

export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

// ── eventId 反解（详情页要拿它去查当次记录）──────────────────────────────

/**
 * 从卡片 eventId 里取出「数据源键」。
 *
 * 服务端造 id 的口径（`assistant.healthcards.js` / `assistant.mailcards.js`）：
 *   - 运动：`wk:<sourceKey>`      例 `wk:coros:w:481299493329863256`
 *   - 睡眠：`sl:<sourceKey>`      例 `sl:xiaomi:s:2026-11-09`
 *   - 股票：`st:holdings`         （整个持仓合成一张卡，无 sourceKey）
 *   - 邮件：`ml:<accountId>:<uid>`
 *   - 通知：`n:<notificationId>`
 *   - 回复：`m:<messageId>`
 *
 * ⚠️ sourceKey 自己可能含冒号（`coros:w:481…`）⇒ 只能按**第一个**冒号切，
 *    不能 split(':') 取 [1]。
 */
export function workoutSourceKey(eventId: string): string | null {
  if (!eventId.startsWith("wk:")) return null;
  const rest = eventId.slice(3).trim();
  return rest || null;
}

export function sleepSourceKey(eventId: string): string | null {
  if (!eventId.startsWith("sl:")) return null;
  const rest = eventId.slice(3).trim();
  return rest || null;
}

/** 邮件卡 id → { accountId, uid }（`ml:<accountId>:<uid>`）。 */
export function parseMailEventId(eventId: string): { accountId: string; uid: string } | null {
  if (!eventId.startsWith("ml:")) return null;
  const rest = eventId.slice(3);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const accountId = rest.slice(0, sep).trim();
  const uid = rest.slice(sep + 1).trim();
  if (!accountId || !uid) return null;
  return { accountId, uid };
}

// ── 展示格式化（详情页共用，避免各处各写一套）────────────────────────────

/**
 * provider 人话 —— **全项目唯一口径**。
 *
 * ⚠️ 服务端 `providerLabel()` 用的正则是 `^coros[-:]`（横杠或冒号都算 COROS），
 *    因为 sourceKey 有 `coros:w:…`（冒号）和 `coros-s:…`（横杠）两种历史形态。
 *    端上必须同口径，否则卡片写 COROS、详情页写小米（用户实测报过这个 bug）。
 */
export function providerLabel(sourceKey: string | null | undefined): string {
  return /^coros[-:]/i.test(String(sourceKey ?? "")) ? "高驰 COROS" : "小米手环";
}

/** 分钟 → 「1 小时 23 分」；0/非法 ⇒ "—"。 */
export function fmtDuration(minutes: number | null | undefined): string {
  const m = Number(minutes);
  if (!Number.isFinite(m) || m <= 0) return "—";
  const total = Math.round(m);
  const h = Math.floor(total / 60);
  const mm = total % 60;
  if (h <= 0) return `${mm} 分钟`;
  return mm > 0 ? `${h} 小时 ${mm} 分` : `${h} 小时`;
}

/** 米 → 公里（两位小数）；0/非法 ⇒ "—"。 */
export function fmtKm(meters: number | null | undefined): string {
  const m = Number(meters);
  if (!Number.isFinite(m) || m <= 0) return "—";
  return `${(m / 1000).toFixed(2)} km`;
}

/** 数值兜底显示：拿不到就是 "—"（**不省略整行**，用户明确要求缺字段也要显示）。 */
export function fmtOrDash(v: unknown, suffix = ""): string {
  if (v === null || v === undefined || v === "") return "—";
  const n = Number(v);
  if (Number.isFinite(n)) return `${Math.round(n * 100) / 100}${suffix}`;
  const s = String(v).trim();
  return s || "—";
}

/** 时间戳 → 本地 YYYY-MM-DD HH:mm（**不带 T、不带 +0800** —— 用户 P2/P3 明确要求）。 */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 只要日期部分 YYYY-MM-DD。 */
export function fmtDate(iso: string | null | undefined): string {
  const full = fmtDateTime(iso);
  return full === "—" ? "—" : full.slice(0, 10);
}

/** 只要时分 HH:mm。 */
export function fmtTime(iso: string | null | undefined): string {
  const full = fmtDateTime(iso);
  return full === "—" ? "—" : full.slice(11);
}
