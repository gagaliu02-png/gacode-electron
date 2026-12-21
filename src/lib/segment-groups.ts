/**
 * lib/segment-groups.ts — [T-430-pc] 把交错段（`lib/stream-segments.ts`）按「正文为轮次」归组
 *
 * ## 为什么要有这一层（用户 2026-12-20 原话）
 *
 *   「现在是以思考为轮次的，而我们应该是以正文为轮次的，也就是说下面的排序应该是
 *     （思考＋工具）—正文——（思考＋工具）正文，每一次的思考和工具都应该被折叠起来，
 *     类似思考 X 次，工具调用 X 次，用户要看的时候才展开…现在是直接把每次调用都显示
 *     出来，会变成刷屏。有点类似于现在点共执行的那里的按钮一个逻辑，只不过就是每个
 *     正文直接都有一次这种折叠，共执行 x 秒那里的展开就不用了。我这个说的是 pc 侧哈」
 *
 *   ⇒ 渲染顺序重建为：`（过程组）→ 正文 →（过程组）→ 正文 …`；
 *     相邻的非 content 段（thinking / tool 任意混合）合并成**一个过程组**（组为空不渲染），
 *     每个过程组折叠成一行 `思考 N 次 · 工具调用 M 次 ›`，点开才列组内明细。
 *
 * ## 口径（★ 与既有代码逐字对齐，不另立一套）
 *
 *   · **思考次数**：组内 thinking **段**数。`appendSegmentFrame` 的判据保证
 *     「同一服务端段号并进同一个 thinking 段」⇒ 段数 == 服务端 `thinkingCount` 的段号口径
 *     （与老「思考 N 次」一致，端侧不另算段数；见 `stream-segments.ts` 硬边界）。
 *   · **工具调用次数**：**逻辑调用**次数 —— 逐字复用服务端 unified-api
 *     `src/modules/yinian/turn/frames.js` 的 `countToolCall` / `countLogicalToolCalls`
 *     判据（T-17 四要素里的 `toolCallCount` 就是它算的）：
 *       - 只有 `tool_start` / `tool_done` / `tool_fail` / `file` / `image` / `web_preview`
 *         计入（审批 / result / compaction / todo_updated 等不算工具调用）；
 *       - 有 id（`tool_use_id` || `toolCallId` || `toolUseId` || `id`）⇒ 按 id 去重
 *         （同一次调用的 tool_start + tool_done + 交付物事件共用一个 id ⇒ 只算 1 次）；
 *         `web_preview` 的 id 带 `_web` 后缀 ⇒ 先剥掉再比；
 *       - 没有 id ⇒ 按「工具名 + 顺序」兜底：`tool_start` 开一次，`tool_done`/`tool_fail`
 *         闭合它；产出物事件归属当前未闭合的那次调用，否则自己算一次。
 *     ⚠️ 为什么**不是**「每段 +1」：一条 tool 事件 = 一个 tool 段（tool_start / tool_done
 *        各一段），按段数会把**一次**调用数成 2~3 次（就是 B19 说的「虚高」）。
 *     ⚠️ 跨组延续：去重状态（seenIds / byName）在**整条消息**上连续维护，每组的次数 = 该组
 *        段处理前后「总逻辑调用数」的**增量** ⇒ 各组之和 == 服务端整条消息的 `toolCallCount`
 *        （同一调用被正文切成两半时，只记在它**开始/首次出现**的那个组里，不重复计）。
 *
 * ## 硬边界
 *
 *   · **纯函数**：零运行时 import（只有 type import，转译后抹掉）⇒ 单测可直接加载；
 *   · 不改入参、不持久化、不产生身份（key 只用段下标：段只追加不重排 ⇒ key 稳定）；
 *   · 归组判据只有这一处（组件里不另写）。
 */

import type { StreamSegment } from "./stream-segments";

/** 过程组头部的计数口径（见文件头「口径」）。 */
export interface ProcessGroupCounts {
  /** 组内 thinking 段数（== 服务端段号口径的思考次数）。 */
  thinkingCount: number;
  /** 组内逻辑工具调用次数（同一次调用的多帧只算 1 次）。 */
  toolCallCount: number;
}

/** 过程组块：相邻的非 content 段（thinking / tool 任意混合）合并而成。 */
export interface ProcessGroupBlock extends ProcessGroupCounts {
  kind: "process";
  /** 稳定 key：`grp-<首段在 segments 里的下标>`。 */
  key: string;
  /** 组内段在 segments 里的下标（保持原始顺序）。 */
  indices: number[];
}

/** 正文块：对应一个 content 段。 */
export interface ContentBlock {
  kind: "content";
  /** 稳定 key：`seg-<段下标>`。 */
  key: string;
  index: number;
  seg: StreamSegment;
}

export type SegmentBlock = ProcessGroupBlock | ContentBlock;

/**
 * 取 tool 段对应的事件（可选注入）。
 *
 * 生产上：流式段自带 `seg.event`；历史骨架的 tool 段只有 `phaseRef`，事件在
 * `phases[phaseRef].event` 里 ⇒ 由组件传入解析器（与渲染时取 event 同一份逻辑）。
 * 不传 ⇒ 默认只认 `seg.event`。
 */
export type ToolEventResolver = (
  seg: StreamSegment,
  index: number,
) => Record<string, unknown> | null | undefined;

// ---------------------------------------------------------------------------
// 逻辑工具调用次数（判据逐字复用 unified-api `frames.js` 的 countToolCall）
// ---------------------------------------------------------------------------

/**
 * 计入「工具调用次数」的事件类型。
 *
 * ⛔ 不计入：`approval_*`（审批是裁决，不是工具调用）、`result` / `agent_handoff` /
 *   `planify_*` / `qrcode` / `compaction` / `todo_updated` / `step_*` 等（都不是工具调用）。
 */
const TOOL_CALL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "tool_start",
  "tool_done",
  "tool_fail",
  "file",
  "image",
  "web_preview",
]);

function asEventObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/** 工具调用的 id 型去重键（没有 id ⇒ null，走「工具名 + 顺序」兜底）。 */
function toolCallIdKey(event: Record<string, unknown>): string | null {
  // ⚠️ 链式 `||` 与服务端同款：空串 / undefined / null 都算「没有 id」。
  const raw = event.tool_use_id || event.toolCallId || event.toolUseId || event.id;
  if (raw === undefined || raw === null || raw === "") return null;
  let key = String(raw);
  // `web_preview` 的 id 带 `_web` 后缀（gaclaw llm.executors.js）⇒ 剥掉，否则同一次调用算两次。
  if (event.type === "web_preview" && key.endsWith("_web")) key = key.slice(0, -4);
  return `id:${key}`;
}

/** 取工具名（无 id 去重时用）。 */
function toolNameOf(event: Record<string, unknown>): string {
  return String(event.tool || event.name || event.toolName || "unknown");
}

interface LogicalToolCallState {
  /** 有 id 的调用：已计入的 id 集合。 */
  seenIds: Set<string>;
  /** 无 id 的调用：工具名 → { 未闭合的调用数, 已计入次数 }。 */
  byName: Map<string, { open: number; count: number }>;
}

function createToolCallState(): LogicalToolCallState {
  return { seenIds: new Set<string>(), byName: new Map() };
}

/** 把一条工具事件计入逻辑调用（同一次调用的多帧落在同一个 id / 同一个未闭合调用上）。 */
function countToolCall(
  event: Record<string, unknown> | null,
  state: LogicalToolCallState,
): void {
  if (!event) return;
  const type = event.type;
  if (typeof type !== "string" || !TOOL_CALL_EVENT_TYPES.has(type)) return;

  const idKey = toolCallIdKey(event);
  if (idKey) {
    state.seenIds.add(idKey);
    return;
  }

  const name = toolNameOf(event);
  let st = state.byName.get(name);
  if (!st) {
    st = { open: 0, count: 0 };
    state.byName.set(name, st);
  }
  if (type === "tool_start") {
    st.count += 1;
    st.open += 1;
    return;
  }
  if (type === "tool_done" || type === "tool_fail") {
    if (st.open > 0) st.open -= 1; // 归属已开始的那次调用
    else st.count += 1; // 没看到 start ⇒ 自己也算一次
    return;
  }
  // 产出物事件（file / image / web_preview）：有未闭合调用 ⇒ 归属它；否则自己算一次
  if (st.open <= 0) st.count += 1;
}

/** 当前累计的逻辑工具调用次数 = 有 id 的去重数 + 无 id 的按名计数。 */
function logicalToolCalls(state: LogicalToolCallState): number {
  let total = state.seenIds.size;
  for (const st of state.byName.values()) total += st.count;
  return total;
}

/**
 * countLogicalToolCalls —— 从一组工具事件算「逻辑调用次数」（便利入口；口径同上）。
 *
 * 单测 / 其它只读场景用；归组内部走增量的 `state`（跨组连续）。
 */
export function countLogicalToolCalls(
  events: ReadonlyArray<unknown> | null | undefined,
): number {
  const state = createToolCallState();
  for (const ev of Array.isArray(events) ? events : []) {
    countToolCall(asEventObject(ev), state);
  }
  return logicalToolCalls(state);
}

// ---------------------------------------------------------------------------
// 过程组头部文案
// ---------------------------------------------------------------------------

function positiveIntOf(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * formatProcessGroupLabel —— 过程组折叠成的一行摘要：
 * `思考 2 次 · 工具调用 3 次`（有哪个显示哪个）。
 *
 * 两个计数都是 0（比如组里只有 compaction 这类不计调用的事件）⇒ 退回「过程」，
 * 不留一行空文案。
 */
export function formatProcessGroupLabel(
  counts: { thinkingCount?: number | null; toolCallCount?: number | null } | null | undefined,
): string {
  const thinking = positiveIntOf(counts?.thinkingCount);
  const toolCalls = positiveIntOf(counts?.toolCallCount);
  const parts: string[] = [];
  if (thinking > 0) parts.push(`思考 ${thinking} 次`);
  if (toolCalls > 0) parts.push(`工具调用 ${toolCalls} 次`);
  return parts.length > 0 ? parts.join(" · ") : "过程";
}

// ---------------------------------------------------------------------------
// 归组
// ---------------------------------------------------------------------------

/**
 * groupSegmentsByContent —— 把段数组归成「（过程组）→ 正文 →（过程组）→ 正文 …」块序列。
 *
 * 规则（一句话）：**content 是轮次边界**；
 *   · 相邻的非 content 段（thinking / tool 任意混合）合并成**一个**过程组 ⇒
 *     不会出现「空组」（组里至少有一段）；首尾是过程组也照常成块；
 *   · 每个 content 段各成一个 content 块（不合并相邻正文 —— 段判据已经保证相邻正文
 *     并成一段，这里只做投影）；
 *   · 组内 `thinkingCount` = thinking 段数；`toolCallCount` = 逻辑调用次数增量（口径见文件头）。
 *
 * ⚠️ 纯函数：不改入参、不产生 id（key 只用段下标）。
 */
export function groupSegmentsByContent(
  segments: ReadonlyArray<StreamSegment> | null | undefined,
  opts?: { eventOf?: ToolEventResolver | null } | null,
): SegmentBlock[] {
  if (!Array.isArray(segments)) return [];
  const eventOf: ToolEventResolver =
    opts && typeof opts.eventOf === "function"
      ? opts.eventOf
      : (seg) => seg.event ?? null;

  const blocks: SegmentBlock[] = [];
  const callState = createToolCallState();
  let open: ProcessGroupBlock | null = null;
  const flush = () => {
    if (open) {
      blocks.push(open);
      open = null;
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    if (seg.kind === "content") {
      flush();
      blocks.push({ kind: "content", key: `seg-${i}`, index: i, seg });
      continue;
    }
    if (seg.kind !== "thinking" && seg.kind !== "tool") continue;

    if (!open) {
      open = {
        kind: "process",
        key: `grp-${i}`,
        indices: [],
        thinkingCount: 0,
        toolCallCount: 0,
      };
    }
    open.indices.push(i);
    if (seg.kind === "thinking") {
      // 思考次数 = 组内 thinking 段数（段号口径，见文件头）。
      open.thinkingCount += 1;
      continue;
    }
    // tool 段：逻辑调用次数的**增量**记到本组（跨组延续去重状态）。
    const before = logicalToolCalls(callState);
    countToolCall(asEventObject(eventOf(seg, i)), callState);
    open.toolCallCount += logicalToolCalls(callState) - before;
  }
  flush();
  return blocks;
}
