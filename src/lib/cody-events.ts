/**
 * lib/cody-events.ts — Cody 聚合页的**纯逻辑层**（零 React / 零运行时 import）
 *
 * ============================================================================
 * 为什么单独抽一个文件
 * ============================================================================
 *
 *   ① **可单测** —— 这层是「决策」（哪些卡可见 / 点卡片干什么 / 显示什么文案），
 *      纯函数 ⇒ .mjs 断言脚本能直接加载它跑断言（不用起 React、不用起 Electron）。
 *   ② **跟安卓逐字对齐** —— 安卓 `ui/assistant/CodyEventModels.kt` 把同样的决策
 *      写成 `CodyEventFilter` / `CodyCardTarget` / `CodyDetailRouter` 三个 object。
 *      PC 这边是同一套决策的 TS 版 ⇒ 两端口径一致。
 *   ③ **不让 if 散落在渲染层** —— 改一处两边都看得懂。
 *
 * ============================================================================
 * 权威源
 * ============================================================================
 *
 *   · 契约：`D:/gaga/gaclaw-project/contracts/cody/events.schema.json` + README
 *   · 安卓：`yinian-android/app/src/main/java/com/yinian/app/ui/assistant/CodyEventModels.kt`
 *     （`CodyEventFilter` / `CodyCardTarget` / `CodyDetailRouter`）
 *   · 安卓时间口径：`.../ui/assistant/CodyTime.kt`
 *   · 安卓 tab 定义：`.../ui/assistant/CodyAssistantScreen.kt`（tabs 列表）
 *
 * ============================================================================
 * ⚠️ 本文件**零 import**（连 `import type` 都没有）—— .mjs 断言脚本要直接加载它。
 * ============================================================================
 */

// ───────────────────────────────────────────────────────────────────────────
// 类型 —— 重新声明一份（与 cody-api.ts 同形），避免本文件产生 import
// ───────────────────────────────────────────────────────────────────────────

/**
 * 一条 Cody 事件的**最小结构**（本层只需要这几个字段）。
 *
 * ⚠️ 用结构化类型而不是 `import type { CodyEvent }` —— 因为本文件要能被
 *   .mjs 断言脚本**直接加载**（零 import 是硬约束）。
 *   `CodyEvent`（cody-api.ts 的完整定义）天然满足这个最小结构 ⇒ 可直接传进来。
 */
export interface CodyEventLike {
  id: string;
  kind: string;
  source: string;
  title: string;
  summary: string;
  createdAt: string;
  state?: string | null;
  isRead?: boolean | null;
  handoffSessionId?: string | null;
  resultSummary?: string | null;
  action?: { type: string; value?: string | null } | null;
  canHandoff?: boolean;
  sessionId?: string | null;
  messageId?: string | null;
}

/** 服务端过滤口径。 */
export type CodyEventScope = "pending" | "all";

// ───────────────────────────────────────────────────────────────────────────
// 分类 tab
// ───────────────────────────────────────────────────────────────────────────

/**
 * tab 的图标分类 —— 渲染层据此选图标（本层只给标识，不绑死具体 SVG）。
 *
 * ⚠️ 与安卓 `CodyAssistantScreen.kt` 的 `FilterTabDef(..., Icons.XXX)` 一一对应。
 */
export type CodyTabIcon =
  | "check-circle" // 全部
  | "schedule" // 定时任务 / 日程
  | "notifications" // cron异常 / 系统
  | "description" // 晨报 / 会话回复
  | "email" // 邮箱
  | "chart" // 股票
  | "run" // 运动
  | "bedtime"; // 睡眠

/** 一个分类 tab 的定义。 */
export interface CodyTabDef {
  /** tab key（同时是 sourceFilter 的值；`"all"` 表示不筛）。 */
  key: string;
  /** 显示名（逐字对齐安卓）。 */
  label: string;
  /** 图标分类。 */
  icon: CodyTabIcon;
}

/**
 * ★ Cody Today 的 **11 个分类 tab** —— 逐字对齐安卓
 *   `CodyAssistantScreen.kt:130-146` 的 `tabs` 列表。
 *
 * ⚠️ 顺序也是契约的一部分（用户能记住「定时任务在第二个」）。
 */
export const CODY_TABS: readonly CodyTabDef[] = [
  { key: "all", label: "全部", icon: "check-circle" },
  // ★ [安卓反馈#19] cron 聚合扩到「正常完成 + 异常」——
  //   「定时任务」= 全部 cron（完成 + 异常，走 SOURCE_GROUPS 分组匹配）；
  //   「cron异常」= 只看异常（细分入口，便于排查）。
  { key: "cron", label: "定时任务", icon: "schedule" },
  { key: "cron_failed", label: "cron异常", icon: "notifications" },
  { key: "schedule", label: "日程", icon: "schedule" },
  { key: "morning", label: "晨报", icon: "description" },
  { key: "system", label: "系统", icon: "notifications" },
  { key: "reply", label: "会话回复", icon: "description" },
  { key: "email", label: "邮箱", icon: "email" },
  // ★ [安卓反馈#20] 运动健康 / 睡眠 两类卡片（小米手环数据）。
  { key: "stock", label: "股票", icon: "chart" },
  { key: "health_workout", label: "运动", icon: "run" },
  { key: "health_sleep", label: "睡眠", icon: "bedtime" },
] as const;

/** 所有 tab key（不含 `all`）—— 用于校验深链传来的 `?tab=` 是不是已知分类。 */
export const CODY_TAB_KEYS: readonly string[] = CODY_TABS.map((t) => t.key);

/**
 * ★ 「定时任务」是一个**分组键**，同时匹配 `cron`（正常完成）与 `cron_failed`（异常）。
 *
 *   安卓同款（`CodyEventModels.kt:197-199` 的 `SOURCE_GROUPS`）。
 *   其余 source 仍是 1:1 匹配。
 */
export const SOURCE_GROUPS: Readonly<Record<string, readonly string[]>> = {
  cron: ["cron", "cron_failed"],
};

/**
 * ★ **告知类信源** —— 它们是「我收到了什么」，不是「我要做什么」。
 *
 *   服务端不写 state（缺省 = 普通告知卡，契约明文）⇒ 不该被 scope=PENDING 过滤掉。
 *
 *   ⚠️ 安卓 T-246 踩过的坑（同一个白名单漏一个 source 就复发）：
 *     审批卡（source='system'、服务端不写 state）在「全部」tab 被待处理口径滤掉
 *     ⇒ 用户报「审批这个通知为啥没出现在全部这个tab里」。
 *   ⇒ `system` **必须**在这个集合里。
 *
 *   安卓 `CodyEventModels.kt:162-179` 同款。
 */
export const INFORMATIONAL_SOURCES: readonly string[] = [
  "email", // 邮件（T-191）
  "health_workout", // 运动
  "health_sleep", // 睡眠
  "stock", // 股票
  "morning", // 晨报
  // ★ [T-246] 系统卡（T-231：工具审批卡 / 系统告警卡）—— 审批/告警是「等用户处置」
  //   的告知卡 ⇒ 跟邮件/运动同族（不是"我要做什么"）⇒ 不受 scope=PENDING 约束。
  "system",
];

/** 待处理状态集合（契约：`scope=pending` 只收 state ∈ {pending, handed_off}）。 */
export const PENDING_STATES: readonly string[] = ["pending", "handed_off"];

// ───────────────────────────────────────────────────────────────────────────
// 可见性过滤
// ───────────────────────────────────────────────────────────────────────────

/** `applyEvents` 的入参。 */
export interface ApplyEventsInput {
  /** 当前选中的分类 tab（`null` / `"all"` = 「全部」）。 */
  sourceFilter?: string | null;
  /** 搜索词（匹配 title / summary）。 */
  query?: string;
  /** 服务端 scope 口径。 */
  scope?: CodyEventScope;
  /** 端侧本地「已交给 Cody」的 id 集合（Android 的 `handedOffIds`）。 */
  handedOffIds?: ReadonlySet<string>;
  /** 端侧本地「右滑完成」的 id 集合（Android 的 `completedIds`）。 */
  completedIds?: ReadonlySet<string>;
  /** 只看某个会话（`sessionFilter`）。 */
  sessionFilter?: string | null;
}

/**
 * ★ **可见性口径** —— 逐字对齐安卓 `CodyEventFilter.apply()`。
 *
 * 三条口径（缺一不可）：
 *
 *   ① **reply 卡（会话回复）任何 tab 都可见** —— 它不是"待办"，是"某会话里回了我一句"。
 *      （安卓修过的真 bug：老实现第一个过滤是 `scope==PENDING ⇒ kind=="card" && ...`
 *      ⇒ reply 卡在任何 tab 都被先滤掉 ⇒「会话回复」tab 恒为空。）
 *
 *   ② **选了具体分类 ⇒ 该分类全部可见**（含已完成的）——
 *      「定时任务」tab 要能看到**正常完成**的 cron（用户原话：「正常的定时任务点进去
 *      是能看到任务执行的 session 里的」）；「日程」tab 要能看到全部日程提醒。
 *
 *   ③ **「全部」tab 以待处理为主**（state ∈ {pending, handed_off}）——
 *      不含一堆已完成的 cron/system，避免列表被历史淹没。
 *      **例外**：告知类 source（`INFORMATIONAL_SOURCES`）在任何 tab 都可见
 *      （安卓 T-191 真 bug：邮件/健康/运动/睡眠/股票/晨报 全被 pending 口径滤掉
 *      ⇒ 用户报「邮件卡片没推出来」）。
 *
 * 排序：`createdAt` 倒序（新上旧下）。
 *
 * ⚠️ **泛型**：返回类型跟着入参走（`T[]` 而不是 `CodyEventLike[]`）——
 *   这样调用方传 `CodyEvent`（`kind` 是字面量联合 `"card" | "reply"`）
 *   拿回去的仍是 `CodyEvent` ⇒ 不必在调用点做一次类型断言。
 *   ⚠️ 只影响类型，运行时行为逐字不变。
 */
export function applyEvents<T extends CodyEventLike>(
  events: readonly T[],
  input: ApplyEventsInput = {},
): T[] {
  const q = (input.query ?? "").trim();
  const sourceFilter = input.sourceFilter ?? null;
  const scope: CodyEventScope = input.scope ?? "pending";
  const handedOffIds = input.handedOffIds ?? new Set<string>();
  const completedIds = input.completedIds ?? new Set<string>();
  const sessionFilter = input.sessionFilter ?? null;
  // 「选了具体分类」= 不是「全部」也不是空。
  const specificSourcePicked = sourceFilter != null && sourceFilter !== "all";

  return events
    .filter((ev) => {
      // ① reply 卡：任何 tab 都可见
      if (ev.kind === "reply") return true;
      // ② 选了具体分类 ⇒ 该分类全部可见
      if (specificSourcePicked) return true;
      // ③ 告知类卡片在任何 tab 都可见
      if (INFORMATIONAL_SOURCES.indexOf(ev.source) >= 0) return true;
      // ④「全部」⇒ 维持待处理口径
      if (scope === "pending") {
        return (
          ev.kind === "card" &&
          (PENDING_STATES.indexOf(ev.state ?? "") >= 0 ||
            handedOffIds.has(ev.id))
        );
      }
      return true;
    })
    .filter((ev) => matchesSource(ev, sourceFilter))
    .filter((ev) => sessionFilter == null || ev.sessionId === sessionFilter)
    .filter((ev) => !completedIds.has(ev.id))
    .filter(
      (ev) =>
        q === "" ||
        ev.title.indexOf(q) >= 0 ||
        ev.summary.indexOf(q) >= 0,
    )
    .sort((a, b) => compareCreatedAtDesc(a.createdAt, b.createdAt));
}

/**
 * source 匹配（考虑分组键）。
 *
 * ⚠️ `filter == null` 或 `"all"` ⇒ 全过。
 */
export function matchesSource(
  ev: CodyEventLike,
  filter: string | null | undefined,
): boolean {
  if (filter == null || filter === "all") return true;
  const group = SOURCE_GROUPS[filter];
  if (group) return group.indexOf(ev.source) >= 0;
  return ev.source === filter;
}

/**
 * `createdAt` 倒序比较。
 *
 * ⚠️ 服务端的 `createdAt` 是 ISO8601（`toIso()` 产物，UTC，带 `Z`）⇒
 *   **同一格式下字典序 == 时间序** ⇒ 直接字符串比较即可（安卓 `sortedByDescending`
 *   也是这个口径）。
 *
 * ⚠️ 兜底：解析不出时间 ⇒ 当成「最旧」排最后（不让坏数据顶到最上面）。
 */
export function compareCreatedAtDesc(a: string, b: string): number {
  const ta = parseInstantMs(a);
  const tb = parseInstantMs(b);
  if (ta == null && tb == null) return b.localeCompare(a);
  if (ta == null) return 1;
  if (tb == null) return -1;
  return tb - ta;
}

// ───────────────────────────────────────────────────────────────────────────
// 卡片目标路由
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ 一张卡片点下去该干什么 —— 逐字对齐安卓 `CodyCardTarget`。
 *
 *   · `session`   ⇒ 跳那个会话（正常完成的定时任务 / 会话回复）
 *   · `schedule` ⇒ 跳**日程详情页**
 *   · `handoff`   ⇒ **异常**的定时任务 ⇒ 交给我的 Cody 去查
 *   · `detail`    ⇒ 走卡片自己的详情页（邮件/晨报/股票/运动/睡眠/体脂）
 *   · `approval`  ⇒ 工具审批卡 ⇒ **原地**调批准/拒绝（**不跳页面**）
 *   · `none`      ⇒ 解析不出来 ⇒ **不猜、不乱跳**
 */
export type CodyCardTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "handoff" }
  | { kind: "detail"; detailType: string }
  | { kind: "approval"; pendingId: string }
  | { kind: "none" };

/**
 * 解析一张卡片的跳转目标。
 *
 * 优先看 `action.value` 的前缀（那是服务端/契约定义的**权威意图**）；
 * 没有 action 时回退到 `detailTypeFor(ev.source)`（有详情页的走详情页）；
 * 仍不知道 ⇒ 若事件自带 `sessionId`，跳那个会话；再不知道 ⇒ `none`。
 */
export function parseCardTarget(ev: CodyEventLike): CodyCardTarget {
  const value = (ev.action?.value ?? "").trim();
  if (value) {
    const sep = value.indexOf(":");
    if (sep > 0) {
      const prefix = value.slice(0, sep);
      const id = value.slice(sep + 1).trim();
      if (id) {
        switch (prefix) {
          case "session":
            return { kind: "session", sessionId: id };
          case "schedule":
            return { kind: "schedule", scheduleId: id };
          // 异常的定时任务 ⇒ 交给 Cody（用户口径：「异常的任务才交给 Cody」）
          case "cron":
            return { kind: "handoff" };
          // ★ [T-232 · F1] 工具审批卡 ⇒ 原地批准/拒绝（**不跳页面**）
          case "approval":
            return { kind: "approval", pendingId: id };
          default:
            break;
        }
      }
    }
  }
  // 无 action 或前缀不认识 ⇒ 回退到「有详情页的走详情页」
  const detailType = detailTypeFor(ev.source);
  if (detailType != null) return { kind: "detail", detailType };
  // 仍不知道 ⇒ 若事件自带 sessionId，跳那个会话
  if (ev.sessionId && ev.sessionId.trim() !== "") {
    return { kind: "session", sessionId: ev.sessionId };
  }
  return { kind: "none" };
}

// ───────────────────────────────────────────────────────────────────────────
// 详情页路由
// ───────────────────────────────────────────────────────────────────────────

/** 详情类型常量（**直接等于卡片 source**，不做第二套映射 —— 安卓同款）。 */
export const DETAIL_TYPE_EMAIL = "email";
export const DETAIL_TYPE_MORNING = "morning";
export const DETAIL_TYPE_STOCK = "stock";
export const DETAIL_TYPE_WORKOUT = "health_workout";
export const DETAIL_TYPE_SLEEP = "health_sleep";
export const DETAIL_TYPE_BODY = "body";

/**
 * 有详情页的类型 —— 逐字对齐安卓 `CodyDetailRouter.ALL`。
 *
 * ⚠️ 安卓 T-185 用户拍板：「**后端没有前端就不渲染**」⇒
 *   邮件 / 晨报的服务端数据源还没接上，但前端**保留**这两类路由与页面
 *   （不删代码）⇒ 后端哪天接上，端侧不用再改就自动能渲染。
 *   ⇒ **数据不来 ≠ 代码要删**。
 */
export const DETAIL_TYPES: readonly string[] = [
  DETAIL_TYPE_EMAIL,
  DETAIL_TYPE_MORNING,
  DETAIL_TYPE_STOCK,
  DETAIL_TYPE_WORKOUT,
  DETAIL_TYPE_SLEEP,
  DETAIL_TYPE_BODY,
];

/** source → 详情类型；没有详情页的源返回 `null`（复用现有页面）。 */
export function detailTypeFor(source: string | null | undefined): string | null {
  if (source != null && DETAIL_TYPES.indexOf(source) >= 0) return source;
  return null;
}

/** 详情页标题 = 卡片类型名（六个详情页共用同一个标题栏）。 */
export function detailTitleFor(type: string): string {
  switch (type) {
    case DETAIL_TYPE_EMAIL:
      return "邮件";
    case DETAIL_TYPE_MORNING:
      return "晨报";
    case DETAIL_TYPE_STOCK:
      return "股票";
    case DETAIL_TYPE_WORKOUT:
      return "运动健康";
    case DETAIL_TYPE_SLEEP:
      return "睡眠";
    case DETAIL_TYPE_BODY:
      return "体脂";
    default:
      return type;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 按钮显隐
// ───────────────────────────────────────────────────────────────────────────

/**
 * 「交给我的 Cody」按钮显不显示。
 *
 * ⚠️ **不能要求 `state === "pending"`**（安卓 T-199 修过的真 bug）：
 *   邮件 / 健康 / 股票是**告知卡**（服务端不写 state ⇒ 缺省 = 普通告知卡），
 *   老判据要求 `state === "pending"` ⇒ 它们的按钮**永远不显示**
 *   （用户实测「邮件卡片 运动卡片 睡眠卡片 上面的交给Cody按钮怎么都不见了」）。
 *
 *   判据改成：**只要服务端说这张卡可以交（`canHandoff`）就显示**。
 *   `canHandoff` 本身就是服务端按 source 算出来的权威值 ⇒ 用这一个判据就够。
 */
export function canShowHandoff(
  ev: CodyEventLike,
  handedOffIds: ReadonlySet<string>,
): boolean {
  return ev.kind === "card" && !!ev.canHandoff && !handedOffIds.has(ev.id);
}

/**
 * ★ 这张卡是不是**工具审批卡**（决定要不要画「批准 / 拒绝」按钮）。
 *
 * 判据**只认** `action.value = "approval:<pendingId>"` —— 这是服务端放进 `action` 的
 * **唯一权威来源**（契约 `additionalProperties:false` 没有 `payload`，端侧读不到）。
 *
 * ⚠️ 不能用 `source == "system"` 判：系统卡有两种（告警 / 审批），
 *   还有过期提醒卡 —— 那两类**没有 action，不该出按钮**。
 *
 * @return pendingId（`null` = 不是审批卡 ⇒ 不画按钮）
 */
export function approvalPendingIdOf(ev: CodyEventLike): string | null {
  const v = (ev.action?.value ?? "").trim();
  if (!v.startsWith("approval:")) return null;
  const id = v.slice("approval:".length).trim();
  return id || null;
}

// ───────────────────────────────────────────────────────────────────────────
// 显示文案
// ───────────────────────────────────────────────────────────────────────────

/** 卡片来源的显示名 —— 逐字对齐安卓 `sourceLabel()`。 */
export function sourceLabel(source: string): string {
  switch (source) {
    // ★ [安卓反馈#19] cron 完成/异常 文案明确区分。
    case "cron_failed":
      return "cron 异常";
    case "cron":
      return "定时任务 · 已完成";
    case "schedule":
      return "日程提醒";
    case "morning":
      return "晨报";
    case "system":
      return "系统通知";
    case "reply":
      return "会话回复";
    case "email":
      return "邮箱";
    // ★ [安卓反馈#20] 运动健康 / 睡眠 两类卡片。
    case "stock":
      return "股票";
    case "health_workout":
      return "运动健康";
    case "health_sleep":
      return "睡眠";
    case "daily_brief":
      return "日报";
    case "body":
      return "体脂";
    default:
      return source;
  }
}

/** 卡片状态的显示名 —— 逐字对齐安卓 `stateLabel()`。 */
export function stateLabel(state: string): string {
  switch (state) {
    case "pending":
      return "待处理";
    case "handed_off":
      return "已交给我的 Cody";
    case "done":
      return "已完成";
    case "ignored":
      return "已忽略";
    default:
      return state;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 时间口径
// ───────────────────────────────────────────────────────────────────────────

/** 显示时区：项目所有「人话时间」都是北京时间（UTC+8，无夏令时）。 */
export const CODY_DISPLAY_TZ_OFFSET_MINUTES = 8 * 60;

/**
 * ★ Cody Today 的**唯一**时间显示口径 —— 逐字对齐安卓 `CodyTime`。
 *
 *   · 显示时区恒为**北京时间**；
 *   · 格式 `yyyy-MM-dd HH:mm`（`2026-11-29 08:05`）——
 *     **不带 `T`、不带 `+0800`、不带秒**；
 *   · 拿不到 / 解析失败 ⇒ `"—"`（**绝不**把原始串甩给用户）。
 *
 * ## 输入可能长什么样（都见过，必须全认）
 *
 *   · `2026-11-28T23:55:00.000Z`          服务端 `toIso()` 产物（UTC）
 *   · `2026-11-28T23:55:00+08:00`         带偏移
 *   · `2026-11-28 23:55:00`               gaclaw 侧 PG 里 payload 的形态
 *                                        （**无时区 ⇒ 按北京时间理解**）
 *   · `2026-11-28 23:55`                  同上（截到分钟）
 *   · `Mon, 25 Nov 2026 22:10:00 +0800`   IMAP ENVELOPE 的 RFC 2822 日期
 *   · 空 / null / `"null"`                ⇒ `—`
 */
export function cardTime(raw: string | null | undefined): string {
  const ms = parseInstantMs(raw);
  if (ms == null) return "—";
  return formatBeijing(ms);
}

/** `MM-dd HH:mm` —— 空间紧张处（如睡眠趋势行）。 */
export function shortTime(raw: string | null | undefined): string {
  const ms = parseInstantMs(raw);
  if (ms == null) return "—";
  const s = formatBeijing(ms);
  return s.slice(5);
}

/**
 * 把时间串解析成 Unix 毫秒。
 *
 * ⚠️ **无时区的串按北京时间理解**（+08:00），不是 UTC ——
 *   上游 gaclaw / IMAP 给的都是本地时间，按 UTC 解会整整差 8 小时。
 */
export function parseInstantMs(
  raw: string | null | undefined,
): number | null {
  const s = (raw ?? "").trim();
  if (
    s === "" ||
    s === "null" ||
    s === "undefined" ||
    s === "-" ||
    s === "—"
  ) {
    return null;
  }

  // ① 无时区的 `yyyy-MM-dd HH:mm[:ss]` ⇒ 本地（北京）
  const localNoTz = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    s,
  );
  if (localNoTz) {
    const y = Number(localNoTz[1]);
    const mo = Number(localNoTz[2]);
    const d = Number(localNoTz[3]);
    const h = Number(localNoTz[4]);
    const mi = Number(localNoTz[5]);
    const se = localNoTz[6] ? Number(localNoTz[6]) : 0;
    if (Number.isNaN(y) || Number.isNaN(mo) || Number.isNaN(d)) return null;
    return (
      Date.UTC(y, mo - 1, d, h, mi, se) -
      CODY_DISPLAY_TZ_OFFSET_MINUTES * 60_000
    );
  }

  // ② ISO8601（带 Z 或偏移）
  const iso = parseIsoWithOffset(s);
  if (iso != null) return iso;

  // ③ RFC 2822（邮件 Date 头：`Mon, 25 Nov 2026 22:10:00 +0800`）
  const rfc = Date.parse(s);
  if (!Number.isNaN(rfc)) return rfc;

  return null;
}

/**
 * 解析 ISO8601（`Z` / `±HH:MM` / `±HHMM` / 无偏移）。
 *
 * ⚠️ 无偏移的 ISO（`2026-11-28T23:55:00`）**按北京时间**理解
 *   （与上面「无时区」的分支同口径）。
 */
function parseIsoWithOffset(s: string): number | null {
  // 带 Z / 带偏移 ⇒ 直接交给 Date（JS 能正确处理 `+08:00` / `Z`）
  if (/[Zz]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  // 无偏移的 ISO ⇒ 换算成「北京时间」再按 UTC 解析
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?$/.exec(
      s,
    );
  if (!m) return null;
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    m[6] ? Number(m[6]) : 0,
    m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0,
  );
  return ms - CODY_DISPLAY_TZ_OFFSET_MINUTES * 60_000;
}

/** Unix 毫秒 → `yyyy-MM-dd HH:mm`（北京时间）。 */
function formatBeijing(ms: number): string {
  const shifted = new Date(ms + CODY_DISPLAY_TZ_OFFSET_MINUTES * 60_000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const h = String(shifted.getUTCHours()).padStart(2, "0");
  const mi = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${mo}-${d} ${h}:${mi}`;
}
