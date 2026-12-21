/**
 * components/chat/ExecutionTimeline.tsx — 助手气泡内的「思考 / 工具」时间线
 *
 * 源自 web `gacode-web/src/components/chat/ExecutionTimeline.tsx` (A2-D4-02),
 * 但 PC 版本已独立演进、**不是** web 的 1:1 复制：web 只把 tool 渲成一行摘要，
 * PC 的 tool phase 渲染完整 RichEventBubble 卡片，并多了 summaryLabel / onExpand
 * (T-175 懒加载) / 思考限量节流等 PC 专属实现（详见下方各段）。
 *
 * 设计 (2026-12-07 起对齐 MiniMax Code 的「本轮执行过程」行):
 *   - 折叠态: 一行细线 —— 「共执行 1 分 14 秒 ›」(时间由 MessageBubble 算好传进来),
 *     有可展开内容 (思考 / 工具) 才是按钮 + 箭头; 没有就是**同一行纯文字** (格式统一)。
 *   - 行下一条 0.5px 细横线 (MiniMax `turn-process-separator`), 之后才是正文。
 *   - 展开态: 一条 phase 一行 (thinking / tool 两种形态), 限高 208px + 超出滚动
 *   - thinking 行可再点开看原文 (纯文本 + 等宽字体, 不破坏 Markdown 渲染)
 *
 * ★ [PC-20261207-07] 之前这里的小标题是「已深度思考（N 次）· 调用了 M 个工具」,
 *   用户 2026-12-07 指出 MiniMax 的那一行**就是执行时间** ⇒ 改成时间行, 计数不再上标题。
 *
 * ★ [批 G9 · 2026-11-04] **工具过程收纳进本折叠区** (安卓同款) ───────────────
 *   旧实现: tool phase 只给一行摘要 (icon + type + 标题), 而**完整卡片**
 *   (带参数 / 带耗时的 tool_start / tool_done) 渲染在**正文下方**
 *   ⇒ gaga 2026-11-04 反馈: 「工具的使用过程应该收纳到思考和工具这个子气泡里,
 *   而不是直接在正文的地方显示」。
 *
 *   现在: tool phase 渲染成**完整卡片** (安卓 `ToolPhaseRow → RichBubbleList →
 *   ToolCallBubble` 同款), 跟思考段在展开区里**按到达顺序交错**。
 *   ⛔ tool_start / tool_done **不合并成一条** —— 安卓的 `mergeEvents` 只动
 *   `msg.events`, `msg.phases` 是**追加**的 ⇒ 安卓也是两张卡 (参数卡 + 完成卡)。
 *   ⇒ 参数不会因为「完成」而消失。
 *
 *   ⚠️ 事件先过**归一层** (`normalizeRichEvent`) ⇒ 死类型 / 未知类型跳过,
 *     不渲染 JSON 字面 —— 跟正文那条渲染路径 (`parsePhasesRichEvents`) 同一口径。
 *
 * 图标: PC 无 lucide-react →
 *   - ChevronRight / Brain / ChevronDown 全部复用 `components/ui/Glyphs.tsx`
 *     (2026-10-26 并入, A2-D4-02 收尾)
 *
 * 挂载点 (M3 批次): `components/chat/MessageBubble.tsx` assistant 气泡正文**上方**
 *   (对齐 web `MessageBubble.tsx:396-398`).
 *   数据通路 (ChatMessageModel.phases + ChatDetail 流式累积) 同属 M3 批次,
 *   本文件只交付组件本体.
 */
import { useMemo, useState, type ReactNode } from "react";
import {
  BrainIcon,
  ChevronRightIcon,
} from "../ui/Glyphs";
// ★ 重构轮 R2-web (T-16 / T-17): 计数与合并的**口径**归到 sse/ 那一套。
//   · `renderPhases` —— 相邻 thinking 的合并**只有这一处** (主路径原样 / 兼容分支合并);
//   · 计数已随「标题改成执行时间」删掉（见 [PC-20261207-07]）。
import { renderPhases, type SsePhase } from "../../lib/sse/turn-record";
// ★ [PC-20261207-08 · P0] 思考正文的**限量 + 节流**（对齐安卓 ThinkingRenderPolicy）：
//   整段塞进 <pre> 会触发整段排版；长思考（几十 KB）一展开就是一次长任务。
import { bucketOf, tailForRender } from "../../lib/thinking-render";
// ★ [批 G9 · 2026-11-04] 归一层 (死类型 / 未知类型跳过) —— 与正文渲染同一口径。
import { normalizeRichEvent } from "../../lib/rich-events";
// ★ [批 G9 · 2026-11-04] tool phase 渲染成完整卡片 (安卓 ToolPhaseRow 同款)。
import { RichEventBubble } from "./RichEventBubble";

// ════════════════════════════════════════════════════════════
// phase 模型 + helpers
// ════════════════════════════════════════════════════════════

export interface ExecutionPhase {
  type: "thinking" | "tool";
  /** 仅 thinking phase 有 — 累积同一段思考链的多 chunk */
  text?: string;
  /** 仅 tool phase 有 — rich_event 子集 (tool_start / file / image / web_preview / …) */
  event?: Record<string, unknown>;
  /** ms epoch, 用于时间线渲染顺序对齐 */
  ts?: number;
}

export interface ExecutionTimelineProps {
  phases: ExecutionPhase[];
  defaultExpanded?: boolean;
  /**
   * ★ v2 (T-17): 服务端给的**逻辑**工具调用次数。
   *   - 有值 ⇒ header 用它 (端侧**不数帧** —— 一次工具调用会产生多帧, 数帧会虚高);
   *   - 没有 (老服务端) ⇒ 端侧按相位数组兜底数。
   */
  toolCallCount?: number | null;
  /**
   * ★ v2 (T-16): 服务端给的**逻辑**思考段数。
   *   - 有值 ⇒ header 用它;
   *   - 没有 ⇒ 端侧兜底数。
   */
  thinkingCount?: number | null;
  /**
   * ★ [T-175] **展开时按需加载明细**（首屏不下载思考正文）。
   *
   *   ## 为什么
   *
   *     思考正文单条可达几十 KB（`phases_json` 上限 64KB/条）
   *     ⇒ 首屏 100 条就是几 MB 的下载 + JSON.parse ⇒ 开长会话卡。
   *     ⇒ 服务端在 `include_phases=0` 时**剥掉 thinking 段**（保留 tool 段，
   *     交付物卡片不受影响）⇒ 首屏只拿**计数**。
   *
   *   ## 契约
   *
   *     · 用户点开折叠区 ⇒ 调它 ⇒ 拉明细 ⇒ 父组件把新 phases 传下来；
   *     · 拉取**期间**显示 loading 提示（`loading` prop）；
   *     · 不传 ⇒ 老行为（明细本来就在手上，直接展开）。
   */
  onExpand?: (() => void) | null;
  /** ★ [T-175] 明细正在加载（首屏没拿到明细时展开 ⇒ 显示 loading）。 */
  loading?: boolean;
  /**
   * ★ [PC-20261207-07] 时间行的内容 —— MiniMax 同款「共执行 1 分 14 秒」。
   *
   *   由 `MessageBubble` 算好传进来（秒表 + 时钟订阅都在那边，本组件只负责排版）。
   *   不传 ⇒ 退回「已执行」纯文字（老调用方 / 单测）。
   */
  summaryLabel?: ReactNode | null;
  /**
   * ★ [PC-20261207-07] 没有可展开内容时**也**渲染这一行（默认 false）。
   *
   *   用户 2026-12-07 要求「就算没有思考，格式也是保持统一的」⇒
   *   没有思考 / 工具的回复同样在正文上方挂一行「共执行 X 秒」+ 细横线。
   */
  showWhenEmpty?: boolean;
  /**
   * ★ [PC-20261207-07] 整行不渲染（MiniMax 同款判据：不足 1 秒且没有可展开内容）。
   */
  hideSummary?: boolean;
  /**
   * ★ [T-430-pc] **只要那一行「共执行 X 秒」** —— 不折叠、不出箭头、不展开明细。
   *
   *   用户 2026-12-20 原话：「…每个正文直接都有一次这种折叠，**共执行 x 秒那里的展开
   *   就不用了**。我这个说的是 pc 侧哈」。
   *
   *   ## 为什么复用本组件而不是另写一个
   *
   *     交错视图生效时（`showInterleaved`）过程明细已经按「正文轮次」拆进各组折叠行了
   *     ⇒ 正文上方那行「共执行 X 秒」只剩**计时**一个用途 ⇒ 展开区是重复的。
   *     复用本组件 ⇒ 文案口径（`turnProcessLabel`）/ 隐藏判据（`hideSummary`）/
   *     细横线样式全都不用再抄一份。
   *
   *   ## 语义（⚠️ 只改「有 summaryOnly 时」那一支，其它调用方逐字不变）
   *
   *     · 有没有可展开内容都渲染同一行**纯文字**（按钮 + 箭头都不挂）；
   *     · `loading` 提示 / 展开区 / 明细全都不渲染（也就不会触发 `onExpand`）；
   *     · `showWhenEmpty` 的判定退化成「这一轮有没有计时」—— 由调用方用 `hideSummary` 表达。
   */
  summaryOnly?: boolean;
}

/**
 * ★ [PC-20261207-07] 端侧兜底计数（`fallbackCount` / `lightweightCount`）已删。
 *
 *   折叠态的小标题以前是「思考 N 次 · 工具 M 次」，现在改成 MiniMax 同款的**执行时间**
 *   ⇒ 计数不再上标题 ⇒ 这两个只为标题服务的函数没有调用方了。
 *   ⚠️ 服务端权威计数 `thinkingCount` / `toolCallCount` 仍照常用（判「有没有可展开内容」）。
 */

// ════════════════════════════════════════════════════════════
// ThinkingPhaseRow — 单条思考（限量 + 节流）
// ════════════════════════════════════════════════════════════

/**
 * ★ [PC-20261207-08 · P0] 思考正文的渲染 —— 对齐安卓 `ThinkingRenderPolicy`。
 *
 * ## 为什么单独一个组件
 *
 *   流式期 `phases` **每帧换引用** ⇒ 展开态每帧重渲染。把思考行拆出来后，
 *   节流的 `bucketOf(text)` 只影响这一个子组件，工具卡片行不受牵连。
 *
 * ## 两条策略（见 `lib/thinking-render.ts`）
 *
 *   · 思考行折叠态（时间线已展开、这一行未点开）：只取前 80 字做一行预览
 *     （**不**做限量，因为只要 80 字）；
 *   · 思考行展开态：`tailForRender` 只画**尾部 8000 字**，并按 `bucketOf` 节流
 *     ⇒ 短思考照旧逐字可见；长思考每 4096 字才换一次显示段（不会每帧重排版）。
 *
 * ⛔ **只限量"画出来的"** —— `text` 本身一个字不动，完整内容仍在服务端 `phases_json`。
 */
function ThinkingPhaseRow({
  index,
  text,
  isOpen,
  onToggle,
}: {
  index: number;
  text: string;
  isOpen: boolean;
  onToggle: () => void;
}) {
  // 折叠态的一行预览 —— 只要 80 字，不走限量/节流（overhead 可忽略）。
  const oneLine = useMemo(() => {
    const t = text.trim();
    return t.length > 80 ? `${t.slice(0, 80)}…` : t;
  }, [text]);

  // ★ 节流的桶号：`text.length` 分桶（**不用内容**当 key —— 内容每帧都变，等于没节流）。
  const bucket = bucketOf(text);
  // ★ 展开态才做限量 + 节流；折叠态直接 null（省掉这活）。
  const preview = useMemo(
    () => (isOpen ? tailForRender(text).trim() : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isOpen, bucket],
  );
  const truncated = isOpen && text.length > preview.length;

  return (
    <div className="px-2.5 py-1.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full flex items-start gap-1.5 text-left hover:opacity-80"
      >
        <BrainIcon className="w-3 h-3 mt-0.5 shrink-0 opacity-70" />
        <span className="flex-1 min-w-0">
          {isOpen ? (
            <span className="font-medium">思考 #{index + 1}</span>
          ) : (
            <span className="line-clamp-1">
              <span className="font-medium">思考 #{index + 1}</span>
              {oneLine ? <span className="opacity-70"> · {oneLine}</span> : null}
            </span>
          )}
        </span>
      </button>
      {isOpen && preview ? (
        <pre
          data-testid="thinking-body"
          data-truncated={truncated ? "1" : "0"}
          className="mt-1.5 ml-4 p-2 rounded bg-bg-base border border-border/40 text-[11px] whitespace-pre-wrap font-mono max-h-48 overflow-y-auto"
        >
          {preview}
        </pre>
      ) : null}
    </div>
  );
}

// ════════════════════════════════════════════════════════════
// ExecutionTimeline
// ════════════════════════════════════════════════════════════

export function ExecutionTimeline({
  phases,
  defaultExpanded = false,
  toolCallCount = null,
  thinkingCount = null,
  onExpand,
  loading = false,
  summaryLabel = null,
  showWhenEmpty = false,
  hideSummary = false,
  summaryOnly = false,
}: ExecutionTimelineProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [openThinkingIdx, setOpenThinkingIdx] = useState<number | null>(null);

  // ★ [T-299] 「没有信息就不渲染」的判据**挪到所有 hook 之后**再判。
  //
  //   ## 病根（2026-12-03 真机 · React error #310「Rendered fewer hooks than expected」）
  //
  //     改前这里是 `if (!hasPhases && !hasCounts) return null;`，**夹在 hook 中间**：
  //       hook1 useState / hook2 useState / ← early return ← / hook3 useMemo / hook4 useMemo
  //     ⇒ 首屏 phases 为空（服务端 `include_phases=0` 剥掉了 thinking 段）⇒ 只调 2 个 hook；
  //       流式来一帧后 phases 有内容 ⇒ 调 4 个 hook
  //     ⇒ **两次渲染的 hook 数量不一致** ⇒ React 抛 #310 ⇒ 整棵 AssistantBubble 崩。
  //     ⇒ 用户快速发/停消息时最容易触发（diag.log 2026-12-03 11:00:21 实测）。
  //
  //   ## 为什么 web 侧没这个 bug
  //
  //     web 的同名组件 early return 之后**没有别的 hook**（它没有 T-156/T-175 那两个
  //     useMemo 优化）⇒ hook 数量恒定。是 PC 侧后来加优化时插错了位置。
  //
  //   ⇒ 现在：所有 hook 无条件先跑完，最后再判「要不要渲染 null」。
  const hasPhases = !!phases && phases.length > 0;
  const hasCounts = (thinkingCount ?? 0) > 0 || (toolCallCount ?? 0) > 0;

  // ★ 相邻 thinking 的合并**只有这一处** (T-16 / 架构 §2.5.3)。
  //   · 服务端给了权威计数 ⇒ 服务端给的 phases 已是合并形态 ⇒ **原样**渲染;
  //   · 服务端没给 (老服务端 v1 raw) ⇒ 走**兼容分支**合并 (⚠️ 待下线 R5)。
  const authoritative = toolCallCount != null || thinkingCount != null;
  // ⚠️ 适配点: 宿主的 `ExecutionPhase.event` 是 `Record<string, unknown>`,
  //   而 sse/ 那一套是自包含的 `SseToolEvent` (可整目录抄走) ⇒ 这里做一次结构转换。
  // ★ [T-156] 折叠态下 `renderPhases`（v1 兼容分支会把相邻 thinking 的 text 拼起来）
  //   是纯字符串活 —— 列表 re-render（SSE 每帧都来）时不该为**没展开**的时间线重算。
  //   useMemo 按 phases 引用缓存 ⇒ 折叠态只在 phases 真变了才算一次。
  // ★ [T-175] **折叠态不参与 phases 引用** ——
  //   流式期间 `phases` 每帧换新引用 ⇒ 旧的 useMemo 每帧都失效 ⇒ 每帧重算
  //   `renderPhases`（几十 KB thinking 文本的字符串拼接）⇒ 长会话里白烧 CPU。
  //   ⇒ 折叠态只要**计数**（服务端给的权威值优先），明细等展开时再算。
  const rendered = useMemo(
    () => renderPhases((phases ?? []) as unknown as SsePhase[], { authoritative }),
    // 折叠态不订阅 phases 引用变化；展开态才需要明细跟着变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [expanded ? phases : null, authoritative],
  );

  // ★ [T-175] 折叠态的计数路径已随「标题改成执行时间」一起删掉（见上面说明）。
  //   折叠态现在**什么都不算**：既不 `renderPhases`，也不数帧。
  // ★ [PC-20261207-07] 有没有「可展开内容」= 有 phases **或** 服务端给了计数。
  //   决定这一行是「按钮 + 箭头」还是「纯文字」（MiniMax 同款：有内容才可点）。
  // ★ [T-430-pc] `summaryOnly`（交错视图下的「共执行 X 秒」那一行）⇒ 一律算作**不可展开**
  //   ⇒ 走下面那个「同一行纯文字」支：没按钮、没箭头、没 loading、不挂明细区。
  //   ⚠️ 这一行仍保留 `{hasExpandable ? (` 的两支形状（见 pc-turn-process-row R3）。
  const hasProcesses = hasPhases || hasCounts;
  const hasExpandable = !summaryOnly && hasProcesses;
  // ★ [T-430-pc · 订正 2026-12-21 用户报「pc 端执行和秒表也没有了」]
  //   `summaryOnly` 时这一行**没有折叠按钮**，但「共执行/已执行 N 秒」文字 + 横杠
  //   这条展示行**必须还在**（与安卓 `ExecutionInfoContainer.summaryOnly` 同口径）。
  //   根因：老判据是 `!hasExpandable && (!showWhenEmpty || hideSummary)`，而历史行
  //   （服务端回来 / 重开 app）没有本地 timing（`startedAt/elapsedMs` 只在内存
  //   `turnTimingRef` 里）⇒ `showWhenEmpty=false` ⇒ 整行 return null ⇒ 秒表和横杠
  //   在「有思考/工具但没本地计时」的轮次上直接消失（T-430 之前这条走的是
  //   hasExpandable=true 的按钮支，会以「已执行」兜底文字出现）。
  //   ⇒ summaryOnly 且有过程内容时，即使没有 timing 也渲染（标签退回 `turnProcessLabel`
  //   的「已执行」，老行为）。
  const showSummaryOnlyRow = summaryOnly && hasProcesses;

  // ★ [T-299] **所有 hook 都跑完了** ⇒ 这里才允许提前 return。
  //   ⛔ 绝不能把任何 hook 挪到这个判断之后（那就是 #310 的成因）。
  // ★ [PC-20261207-07] 判据从「有没有 phases / 计数」扩成「有没有可展开内容 **或** 要不要显示时间行」：
  //     · 有可展开内容 ⇒ 一定渲染（哪怕没有计时，标题也退回「已执行」）；
  //     · 没有可展开内容 ⇒ 只有 `showWhenEmpty`（这一轮有计时 / 还在跑）才渲染时间行；
  //     · `hideSummary` ⇒ 不足 1 秒且没内容，整行不渲染（MiniMax 同款）。
  if (!hasExpandable && !showSummaryOnlyRow && (!showWhenEmpty || hideSummary)) return null;

  /**
   * ★ [T-175] 点 header ⇒ 展开/收起；**展开时**先触发 `onExpand`（按需拉明细）。
   *
   * ⚠️ 只有「展开」才拉（收起不需要）⇒ 不会反复请求。
   * ⚠️ 父组件负责去重/缓存（同一消息只拉一次）。
   */
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && onExpand) onExpand();
  };

  return (
    // ★ [PC-20261207-06] 去掉浅底 + 边框 + 圆角卡片 —— 改成 MiniMax 同款
    //   「一行细线」：外层只留间距，不再有 rounded/border/bg 卡片外观。
    // ★ [PC-20261207-07] 这一行现在是**执行时间**（「共执行 1 分 14 秒 ›」）+ 一条 0.5px 细横线；
    //   `mb-3` 保证细横线与下方 Markdown 正文之间有明确空隙（正文自己不带上边距）。
    <div
      className="mb-3 text-xs text-fg-muted"
      // 给端到端冒烟测试一个稳定 hook
      data-testid="execution-timeline"
    >
      {/* 时间行 —— MiniMax `turn-process-summary` 同款：
          有可展开内容 ⇒ 按钮 + 箭头；没有 ⇒ **同一行纯文字**（格式统一，只少一个箭头）。 */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        {hasExpandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={expanded}
            className="group/turn-process max-w-full px-0 py-1 flex items-center gap-1 text-left text-fg-muted hover:text-fg transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <span className="truncate">{summaryLabel ?? "已执行"}</span>
            {/* ★ [T-175] 明细在拉 ⇒ 行上给个提示（别让用户以为点了没反应）。 */}
            {loading ? <span className="opacity-70">（加载中…）</span> : null}
            {/* 箭头：MiniMax 同款 —— 同一个 › 展开时转 90°（不换 ↓ 图标）。 */}
            <span
              data-testid="turn-process-chevron"
              className={`-ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center transition-transform duration-200 ease-out motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
            >
              <ChevronRightIcon className="w-4 h-4" />
            </span>
          </button>
        ) : (
          <span
            data-testid="turn-process-summary-only"
            className="max-w-full px-0 py-1 flex items-center gap-2 text-fg-muted"
          >
            <span className="truncate">{summaryLabel ?? "已执行"}</span>
          </span>
        )}
      </div>
      {/* 细横线 —— MiniMax `turn-process-separator` 同款（`mt-2` + 0.5px），始终跟着时间行。 */}
      <div
        className="mt-2 border-b-[0.5px] border-border/60"
        data-testid="turn-process-separator"
        aria-hidden="true"
      />
      {/* 展开后列出每条 phase (★ 用合并后的 rendered —— 不是原始 phases)
          ★ [T-156] 整段只在 expanded=true 时挂载 —— 折叠态不创建几百个 DOM 节点，
            也不让隐藏的思考正文参与布局/重排（长会话里每条消息都带几 KB thinking）。
          ★ [T-175] 明细还没拉到（loading）⇒ 先给个占位，别渲染空的折叠区。 */}
      {expanded && loading ? (
        <div className="mt-3 ml-4 pl-2 py-1 text-xs opacity-70">
          正在加载思考与工具明细…
        </div>
      ) : expanded ? (
        // ★ [PC-20261207-05 · 阶段 5] 展开区限高 208px + 超出滚动（对齐 MiniMax Code 的
        //   `detailMaxHeight: 208`）：长 thinking / 几十个工具步骤不再把整条消息撑到几千像素，
        //   滚动时也不必为超长内容反复布局。⚠️ 只限**容器高度**，phases 语义与
        //   服务端权威 thinkingCount 的用法都不变。
        // ★ [PC-20261207-06] 不再加整卡 `border-t`；用左侧细竖线 + 缩进体现层级。
        // ★ [PC-20261207-07] `mt-3` 与上面的细横线拉开距离（MiniMax 展开区同款）。
        <div
          className="mt-3 ml-1.5 pl-2.5 border-l border-border/40 divide-y divide-border/30 overflow-y-auto"
          style={{ maxHeight: 208 }}
        >
          {rendered.map((p, idx) => {
            if (p.type === "thinking") {
              return (
                <ThinkingPhaseRow
                  key={`p-${idx}`}
                  index={idx}
                  text={p.text ?? ""}
                  isOpen={openThinkingIdx === idx}
                  onToggle={() => setOpenThinkingIdx(openThinkingIdx === idx ? null : idx)}
                />
              );
            }
            // ── tool phase ────────────────────────────────────────────
            // ★ [批 G9 · 2026-11-04] tool phase 渲染成**完整卡片** (安卓同款:
            //   ToolPhaseRow → RichBubbleList → ToolCallBubble) —— 参数 / 耗时
            //   都看得见, 而不是一行摘要。跟思考段按到达顺序交错。
            const raw = p.event;
            if (!raw || typeof raw !== "object") return null;
            // 过归一层: 死类型 / 未知类型跳过 (不渲染 JSON 字面)
            const norm = normalizeRichEvent(raw);
            if (!norm.event) return null;
            return (
              <div key={`p-${idx}`} className="px-2.5 py-1">
                <RichEventBubble event={norm.event} />
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
