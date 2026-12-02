/**
 * lib/cody-ui.ts — Cody Today 聚合页的**纯逻辑层**（零 React / 零运行时 import）
 *
 * ============================================================================
 * 为什么单独抽一个文件
 * ============================================================================
 *
 *   同 `lib/cody-events.ts` 的理由（数据层是 B2 批次交付的）：
 *   本文件放的是「**渲染决策**」—— 骨架要不要画、卡片用什么颜色、
 *   空态说什么话、审批失败怎么措辞、删除后弹什么提示。
 *   这些都是纯函数 ⇒ .mjs 断言脚本能直接加载它跑断言（不起 React、不起 Electron）。
 *
 *   安卓那边同样的决策散在 `CodyAssistantScreen.kt`（渲染层）与
 *   `CodyEventsViewModel.kt`（错误文案）里 —— PC 这边集中成一处，
 *   两端口径一致、且改一处两边都看得懂。
 *
 * ============================================================================
 * 权威源
 * ============================================================================
 *
 *   · 安卓 UI 真源：`yinian-android/.../ui/assistant/CodyAssistantScreen.kt`
 *     （三态 / 骨架 / 空态 / 多选 / 卡片配色全在这）
 *   · 安卓错误文案：`.../ui/assistant/CodyEventsViewModel.kt`（approvalErrorText）
 *   · 机器信契约：`docs/design/machine-notice-render-contract-2026-12-01.md` §5
 *     （审批失败的四类 reason）
 *   · 服务端：`unified-api/src/modules/assistant/assistant.routes.js`
 *     （`error.details.reason` 的取值）
 *
 * ============================================================================
 * ⚠️ 本文件**零 import**（连 `import type` 都没有）—— .mjs 断言脚本要直接加载它。
 * ============================================================================
 */

// ───────────────────────────────────────────────────────────────────────────
// 加载态
// ───────────────────────────────────────────────────────────────────────────

/** 聚合页的三态 —— 跟安卓 `CodyEventsViewModel.LoadState` 同名同义。 */
export type CodyLoadState = "loading" | "ready" | "error";

/**
 * ★ **邮件骨架位**的状态机 —— 逐字对齐安卓 `CodyEventsViewModel.MailSlot`。
 *
 *   · `pending` —— 请求刚发出，还不知道有没有邮件卡（首屏骨架位置）
 *   · `skeleton` —— 服务端**没给**邮件卡（缓存冷，后台预热中）⇒ 留一个骨架占位
 *   · `off`     —— 不画骨架（分类 tab / 失败态 / 已确认没有 / 超时退场）
 */
export type CodyMailSlot = "pending" | "skeleton" | "off";

/**
 * ★ **邮件骨架该不该画** —— 三条判据，缺一不可（安卓 `CodyAssistantScreen.kt:283-285`）。
 *
 * ## 为什么这三条一条都不能少
 *
 *   ① `mailSlot === "skeleton"`
 *      —— 只有「服务端说可能还有邮件卡」时才留位。
 *      `pending`（首屏第一次请求还没回来）交给上面的 Loading 骨架，不在这里插一条。
 *
 *   ② `sourceFilter === null`
 *      —— **只在「全部」tab 留位**。具体分类 tab 的语义是「只看这一类」，
 *      邮件插进去反而是噪音。
 *      ⚠️ 安卓 T-241b 的真 bug：老判据没按 tab 收敛 ⇒ 每个分类 tab 顶部
 *      都挂一条空白灰条（用户报「每个 page 都会出现一条空白的东西」）。
 *
 *   ③ 用**原始数据** `events`（未筛选）判有没有邮件卡
 *      —— ⛔ 绝不能用筛选后的 `visible`！否则「被分类筛掉」会被当成「本来就没有」
 *      ⇒ 回到同一个老坑（这正是安卓 T-241b 修的第二个 bug）。
 *
 * @param mailSlot       当前邮件位状态
 * @param sourceFilter   当前选中的分类 tab（`null` / `"all"` = 全部）
 * @param allEvents      **原始**事件列表（未经过筛选）
 * @param hasEmailEvent  原始列表里有没有 `source === "email"` 的卡（也可直接传布尔）
 */
export function shouldShowMailSkeleton(
  mailSlot: CodyMailSlot,
  sourceFilter: string | null | undefined,
  allEvents: ReadonlyArray<{ source: string }>,
): boolean {
  if (mailSlot !== "skeleton") return false;
  if (sourceFilter != null && sourceFilter !== "all") return false;
  return !allEvents.some((ev) => ev.source === "email");
}

/**
 * 邮件骨架的**自动退场**时长（毫秒）。
 *
 * ⚠️ 安卓 `MAIL_SKELETON_EXPIRY_MS = 8_000`。
 *   用户原话：「现在有一个正在收取邮件，稍后会自动出现…很奇怪，而且提示很久，
 *   这个后台默默操作就行了呗。」
 *   ⇒ 骨架**不留任何文案**，到点自动消失（完全不显示、不占位）。
 */
export const MAIL_SKELETON_EXPIRY_MS = 8_000;

// ───────────────────────────────────────────────────────────────────────────
// 空态文案
// ───────────────────────────────────────────────────────────────────────────

/** 空态的输入参数。 */
export interface CodyEmptyStateInput {
  /** 搜索词（非空 ⇒ 「没有匹配…」）。 */
  query?: string;
  /** 当前选中的分类 tab（`null` / `"all"` = 全部）。 */
  sourceFilter?: string | null;
  /** 服务端 scope 口径。 */
  scope?: "pending" | "all";
}

/**
 * ★ 空态标题 —— 逐字对齐安卓 `CodyAssistantScreen.kt:311-317`。
 *
 *   四种情况要给**不同**的话：用户要能一眼分清
 *   「搜错了」/「这个分类本来就没东西」/「没有待办」/「就是空的」。
 */
export function emptyStateTitle(input: CodyEmptyStateInput): string {
  const q = (input.query ?? "").trim();
  if (q) return `没有匹配「${q}」的卡片`;
  if (input.sourceFilter != null && input.sourceFilter !== "all") {
    return "这个分类暂时没有内容";
  }
  if ((input.scope ?? "pending") === "pending") return "没有待处理的事";
  return "暂时没有内容";
}

/**
 * 空态是否该给「清除筛选」按钮。
 *
 * ⚠️ 安卓同款：只有「有筛选条件」时才给（搜索词 / 选了分类）。
 *   「没有待处理的事」不该给「清除筛选」—— 没东西可清。
 */
export function emptyStateHasClearAction(input: CodyEmptyStateInput): boolean {
  const q = (input.query ?? "").trim();
  const hasFilter =
    input.sourceFilter != null && input.sourceFilter !== "all";
  return q !== "" || hasFilter;
}

// ───────────────────────────────────────────────────────────────────────────
// 卡片配色
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ 卡片的强调色**语义** —— 逐字对齐安卓 `CodyEventCard` 的 `accentColor`。
 *
 * ⚠️ **配色铁律**（记忆规则，两端通用）：
 *   `colorScheme.primary` / tailwind `brand` 深浅两套**都是品牌橙**
 *   ⇒ **不能当成功色/失败色用**。
 *   - cron（正常完成）⇒ **成功语义**（安卓用 `BrandGreen`）
 *   - cron_failed（异常）⇒ **危险语义**（安卓用 `colorScheme.error`）
 *   - 其余 ⇒ 品牌橙（强调色，不是语义色）
 */
export type CodyAccent = "success" | "danger" | "brand";

/**
 * 卡片强调色语义 —— 逐字对齐安卓 `CodyEventCard.kt:575-579`。
 */
export function cardAccent(source: string): CodyAccent {
  switch (source) {
    // cron 完成态用**绿**（语义「已完成」），异常态用**红**（语义「出错了」）。
    // ⚠️ 不能用品牌橙当成功色 —— 跟其它卡片的橙色强调完全撞在一起，看不出「这是好的结果」。
    case "cron":
      return "success";
    case "cron_failed":
      return "danger";
    default:
      return "brand";
  }
}

/** 语义 → tailwind class 名（渲染层用它取色；本层不引 tailwind）。 */
export function accentTextClass(accent: CodyAccent): string {
  switch (accent) {
    case "success":
      return "text-success";
    case "danger":
      return "text-danger";
    default:
      return "text-brand";
  }
}

/** 语义 → 按钮 class 名（品牌橙底 / 危险色底）。 */
export function accentButtonClass(accent: CodyAccent): string {
  switch (accent) {
    case "danger":
      return "bg-danger text-white hover:opacity-90";
    default:
      return "bg-brand text-brand-on hover:bg-brand/90";
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 审批失败文案
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ **审批失败**的原因分类 —— 与服务端 `error.details.reason` **逐字一致**。
 *
 *   契约：`docs/design/machine-notice-render-contract-2026-12-01.md` §5.1
 *   服务端：`unified-api/src/modules/assistant/assistant.routes.js:406-418`
 *           （`reason = r.reason || 'unknown'`）
 */
export type CodyApprovalReason =
  | "expired"
  | "not_owner"
  | "upstream_missing"
  | "upstream_failed"
  | "unknown";

/** 审批失败时服务端给的错误体（`error.details` + `error.message`）。 */
export interface CodyApprovalErrorLike {
  /** HTTP 状态码（服务端：expired/not_owner/upstream_missing ⇒ 404；upstream_failed ⇒ 503）。 */
  status?: number;
  /** 服务端错误码（`APPROVAL_UNAVAILABLE` / `UPSTREAM_UNAVAILABLE`）。 */
  code?: string;
  /** 服务端自己写的人话消息 —— **优先用它**（契约 §5.2）。 */
  message?: string;
  /** 服务端给的结构化原因。 */
  details?: { reason?: string; waitTimeoutMs?: number } | null;
}

/**
 * ★ **审批失败的用户可读文案** —— 逐字对齐安卓 `approvalErrorText` /
 *   `approvalReasonText`（`CodyEventsViewModel.kt:535-598`）。
 *
 * ## 病根（用户实测「刚出来点同意就提示过期」）
 *
 *   改前只有 HTTP 码这一条线索 ⇒ 404 一律显示「可能已过期或已被处理」
 *   ⇒ 用户分不清「我点晚了」「别人处理过了」「服务端挂了」「不是我的」。
 *
 * ## 现在的口径（三条，缺一不可）
 *
 *   ① 服务端带了 `reason` ⇒ **按 reason 精确说**：
 *      · `expired`          —— 说清窗口多长、工具已放弃
 *      · `not_owner`        —— 明说不是你的
 *      · `upstream_missing` —— 明说记录已不存在
 *      · `upstream_failed`  —— 明说服务端暂时不可用（**可重试**）
 *   ② 老服务端没给 `details` ⇒ **退回 HTTP 码口径**（与改动前逐字一致）。
 *   ③ 网络错误 ⇒ 网络文案。
 *
 * ⚠️ **优先用服务端自己的 `message`**（它写得准，且与别处口径一致）；
 *   只有 message 缺失/空洞时才用端侧的兜底句。
 *
 * @param verb 动作词（「批准」/「拒绝」）—— 只用于兜底句
 */
export function approvalErrorText(
  err: CodyApprovalErrorLike | null | undefined,
  verb: string,
): string {
  if (!err) return `${verb}失败，请重试`;

  const reason = err.details?.reason;
  const serverMessage = (err.message ?? "").trim();

  // ① 服务端带了 reason ⇒ 精确文案（优先用服务端自己的 message）
  if (reason) {
    const fallback = approvalReasonFallback(reason, err, verb);
    return serverMessage || fallback;
  }

  // ② 老服务端没给 details ⇒ 按 HTTP 码兜底
  const status = err.status ?? 0;
  if (status === 404) {
    return "这次审批已失效（可能已过期或已被处理），刷新后这张卡会消失";
  }
  if (status === 401) return "登录已过期，请重新登录";
  if (status >= 500 && status <= 599) {
    return "服务端暂时不可用，请稍后重试";
  }
  // 有 message 就用（老服务端也会给 message），否则给通用兜底
  return serverMessage || `${verb}失败，请重试`;
}

/** 按 reason 的精确兜底句（服务端没给 message 时用）。 */
function approvalReasonFallback(
  reason: string,
  err: CodyApprovalErrorLike,
  verb: string,
): string {
  switch (reason) {
    case "expired": {
      const ms = err.details?.waitTimeoutMs;
      if (typeof ms === "number" && Number.isFinite(ms)) {
        const sec = Math.max(1, Math.round(ms / 1000));
        return `这次审批已超过 ${sec} 秒有效窗口，工具已放弃执行；请重新发起请求`;
      }
      return "这次审批已过期，工具已放弃执行；请重新发起请求";
    }
    case "not_owner":
      return "这张审批不属于当前用户";
    case "upstream_missing":
      return "这条审批在服务端已不存在（可能已被处理或已超时）";
    case "upstream_failed":
      return "服务端暂时不可用，请稍后重试";
    default:
      return `${verb}失败，请刷新后重试`;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 删除反馈文案
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ 批量删除后的提示文案 —— 逐字对齐安卓 `CodyAssistantScreen.kt:238-240`。
 *
 *   服务端会返回 `skipped`（形状不合法 / 超上限）⇒ 要**如实**告诉用户
 *   「部分没删掉」，不能只说「已删除 N 张」假装全删了。
 *
 * @param dismissed 服务端确认删除的 id 数
 * @param skipped   服务端拒绝的 id 数
 */
export function batchDeleteToastText(dismissed: number, skipped: number): string {
  if (skipped > 0) {
    return `已删除 ${dismissed} 张卡片，${skipped} 张未能删除`;
  }
  return `已删除 ${dismissed} 张卡片`;
}

/** 单张删除后的提示文案。 */
export function singleDeleteToastText(ok: boolean): string {
  return ok ? "已删除" : "删除失败，卡片已恢复";
}

/**
 * 单张删除的**二次确认**文案 —— 逐字对齐安卓 `CodyAssistantScreen.kt:179-182`。
 *
 *   安卓理由：「即使有 450ms 驻留，划错一张卡就真删也是不可逆的」
 *   ⇒ 驻留触发后先弹这一层；用户点「删除」才真发请求。
 */
export function deleteConfirmMessage(title: string): string {
  const t = (title ?? "").trim();
  const head = t ? `「${t.slice(0, 40)}」\n\n` : "";
  return (
    head +
    "删掉后不会再出现在 Cody Today 里（邮件本身不会被删，只是不再推这张卡）。"
  );
}

// ───────────────────────────────────────────────────────────────────────────
// 卡片点击 ⇒ 路由决策
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ 卡片点击后**要不要跳页面** —— 逐字对齐安卓 `CodyAssistantScreen.kt:435-487`。
 *
 *   · 审批卡 ⇒ **不跳页面**（清单 §7.2：「点击后**不要**跳页面，直接原地调接口」）
 *     ⇒ 但要给用户一点反馈（提示他去点按钮，而不是「点了没反应」）。
 *   · 其余 ⇒ 由 `parseCardTarget()`（B2 的数据层）决定跳哪儿。
 */
export function shouldNavigateOnCardClick(
  targetKind: string,
): boolean {
  return targetKind !== "approval";
}

/** 审批卡被点时的提示文案（原地提示，不跳页面）。 */
export const APPROVAL_TAP_HINT =
  "这次工具调用在等你审批：点「批准」或「拒绝」";

/**
 * ★ **交给我的 Cody** 成功后的落点决策。
 *
 *   安卓同款（`CodyAssistantScreen.kt:387-400`）：
 *   成功 ⇒ toast「已交给我的 Cody」+ **直接跳到 Cody 会话**
 *   （用户点了按钮要能立刻看到「Cody 在处理」，只弹一条 snackbar 会让人觉得「点了没用」）。
 *
 * @param codySessionId 服务端返回的 Cody 会话 id（空 ⇒ 拿不到 ⇒ 不跳）
 * @returns 要跳转的会话 id（`null` = 不跳，只弹提示）
 */
export function handoffSuccessTarget(
  codySessionId: string | null | undefined,
): string | null {
  const s = (codySessionId ?? "").trim();
  return s === "" ? null : s;
}

/** 交给我的 Cody 成功/失败的提示文案。 */
export function handoffToastText(ok: boolean): string {
  return ok ? "已交给我的 Cody" : "转交失败，请稍后重试";
}

// ───────────────────────────────────────────────────────────────────────────
// 审批成功文案
// ───────────────────────────────────────────────────────────────────────────

/** 审批成功的提示文案（逐字对齐安卓）。 */
export function approvalSuccessText(verb: string): string {
  return verb === "reject" ? "已拒绝这次操作" : "已批准，Cody 会继续执行";
}

// ───────────────────────────────────────────────────────────────────────────
// 深链预选 tab
// ───────────────────────────────────────────────────────────────────────────

/**
 * ★ 深链带来的**预选分类 tab** —— 逐字对齐安卓 `CodyAssistantScreen.kt:159-167`。
 *
 *   用户原话：「点开以后就会进入到对应的卡片哈，不是详情页，是对应的卡片tab。」
 *
 * ⚠️ 只在 tab **非空且是已知分类**时才切 ⇒ 传了脏值不会把页面切到空 tab。
 *   `"all"` 也不切（默认就是「全部」，切了没意义）。
 *
 * @param initialTab  深链带来的 tab（可空）
 * @param knownKeys   已知的分类 key 列表
 */
export function resolveInitialTab(
  initialTab: string | null | undefined,
  knownKeys: readonly string[],
): string | null {
  const tab = (initialTab ?? "").trim();
  if (tab === "" || tab === "all") return null;
  return knownKeys.indexOf(tab) >= 0 ? tab : null;
}
