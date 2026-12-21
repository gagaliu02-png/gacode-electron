/**
 * lib/stream-segments.ts — 流式期间「思考 / 正文 / 工具」交错段（纯渲染层概念）
 *
 * 背景 (T-405-pc)：旧直播视图把正文与「思考/工具」分开累积，渲染成
 * 「整段正文 + 一个折叠的 ExecutionTimeline」，看不出
 * `思考 → 正文 → 工具 → 正文` 的先后顺序。本模块把帧到达顺序投影成有序显示段。
 *
 * ★ [T-423-pc · 2026-12-19] 段不再只活在内里：
 *   服务端 T-418 把**骨架**（thinking/tool 只留 `phaseRef` 引用、content 自带切片）
 *   写进 `metadata.segments`，历史 API 以 `segments_json` 返回 ⇒
 *   历史行也能经 `mapHistoryRows` 恢复本模块定义的 `StreamSegment` 形状。
 *   ⚠️ 本模块的**判据**（阶段切换 / 段号落位 / 一条事件一段）不动 ——
 *      它与安卓 `StreamSegments.kt` 对齐，已审过；这里只新增持久化引用字段。
 *
 * ## 硬边界
 *
 *   · **段不是身份**：不产生 id、不进 mergeKey；端侧不写 DB（服务端负责持久化）；
 *   · **段不改数据**：只投影显示顺序，正文/阶段真值仍分别是 `content` / `phases`；
 *   · **段不推算段数**：思考合并**逐字复用** `appendServerThinking` 的权威语义
 *     （服务端 `thinkingCount` 给段号 ⇒ 段号 == 已渲染段数就并进**最后一个思考段**，
 *      段号变了就开新段；没给段号 ⇒ 只有**相邻**的 thinking 才并一段）。
 *     ⇒ 交错视图里的思考段与折叠区里的 thinking phase **逐段一致**，
 *       两处显示的「思考次数」不会打架；本模块**不**另算「思考了几次」；
 *   · **正文增量只追尾**：同一段内追加字符串，不新开段；只有阶段切换才开新段。
 *
 * ## 判据（一句话）
 *
 *   相邻同阶段 ⇒ 并进当前段（thinking/text 拼接）；阶段变了 ⇒ 新开一段；
 *   工具事件**一条一段**（tool_start / tool_done 是两张卡，不合并）。
 *
 * 设计上本模块是**增量 reducer**：`appendSegmentFrame(prev, frame)` 按帧到达顺序
 * 喂入；`buildInterleavedSegments` 是从零开始的便利构造器（单测用）。
 */

export type StreamSegmentKind = "thinking" | "content" | "tool";

export interface StreamSegment {
  kind: StreamSegmentKind;
  /** content / thinking 段文本；tool 段为空串。 */
  text: string;
  /** 仅 tool 段携带归一化后的富事件（交给 RichEventBubble）。 */
  event?: Record<string, unknown>;
  /** 仅 thinking 段携带服务端段号（1-based）—— 不另算次数。 */
  thinkingIndex?: number;
  /** ms epoch（有就用，仅用于稳定 key，不参与判据）。 */
  ts?: number;
  /**
   * ★ [T-423-pc] 服务端 T-418 段骨架的**引用字段**（历史回放专用）。
   *
   *   thinking / tool 段只存 `phaseRef` —— 指向**收到的那份 phases_json 数组下标**
   *   （服务端已按 include_phases=0 剥 thinking 后重映射；端侧直接查，不再换算）。
   *   全文 / 卡片从 phases 懒加载；content 段自带 `text`，不带 phaseRef。
   *   流式期本地累积的段没有这个字段 ⇒ 永远走「手上有正文」那条路。
   */
  phaseRef?: number;
}

/** 输入帧：与 SSE ChatChunk 的相关字段同形（零依赖，便于单测）。 */
export interface StreamSegmentFrame {
  content?: string;
  reasoning?: string;
  /** 富事件（tool / 交付物）—— 一条事件进一个 tool 段。 */
  event?: Record<string, unknown> | null;
  events?: ReadonlyArray<Record<string, unknown>> | null;
  /** 服务端权威思考段号（与 appendServerThinking 同口径）。 */
  thinkingCount?: number | null;
  ts?: number;
}

/** 内部状态：段数组 + 已渲染的 thinking 段数（用于服务端段号落位）。 */
export interface StreamSegmentState {
  segments: StreamSegment[];
  /** 已渲染的 thinking 段数 —— 与 `appendServerThinking` 的 `rendered` 同口径。 */
  thinkingRendered: number;
}

export const EMPTY_SEGMENT_STATE: StreamSegmentState = {
  segments: [],
  thinkingRendered: 0,
};

function lastOf(segs: StreamSegment[]): StreamSegment | null {
  return segs.length > 0 ? segs[segs.length - 1] : null;
}

/**
 * 替换末尾段（**不原地改**）—— 入参 state 的段对象必须保持逐字不变，
 * 否则 `EMPTY_SEGMENT_STATE` 派生的旧 state 会被后续帧污染（纯函数契约）。
 */
function replaceLast(segs: StreamSegment[], patch: Partial<StreamSegment>): void {
  const last = lastOf(segs);
  if (!last) return;
  segs[segs.length - 1] = { ...last, ...patch };
}

/**
 * appendSegmentFrame —— 按帧到达顺序把一帧投影进段数组。
 *
 * 判据（阶段切换才开新段）：
 *   1. `reasoning` 连续 delta 合并：服务端给了段号 ⇒ 段号等于已渲染段数就并进
 *      **当前 thinking 段**（若当前段不是 thinking ⇒ 开新段，即阶段切换）；
 *      段号变了 ⇒ 开新段。没给段号 ⇒ 相邻 thinking 并一段（兼容老服务端）。
 *   2. `content` 增量追加到当前 content 段；当前不是 content ⇒ 开新段。
 *   3. `event(s)` 每条进一个 tool 段（一次调用一张卡，不合并 tool_start/done）。
 *   4. 一帧里同时有 reasoning + content（老服务端可能这样发）⇒ 按
 *      thinking → content → tool 的固定顺序落段；这是唯一不带时间戳的兜底，
 *      正常 v2 帧每阶段单独一帧，顺序即到达顺序。
 *
 * ⚠️ 纯函数：不改入参，返回新 state。
 */
export function appendSegmentFrame(
  state: StreamSegmentState,
  frame: StreamSegmentFrame,
): StreamSegmentState {
  if (!frame || typeof frame !== "object") return state;
  const segs = state.segments.slice();
  let thinkingRendered = state.thinkingRendered;
  const ts = typeof frame.ts === "number" ? frame.ts : undefined;

  // ① 思考 —— 合并判据与 `appendServerThinking` **逐字同款**（服务端段号优先）。
  //
  //   ⚠️ 这里刻意与 `appendServerThinking` 保持一致到「并进哪一个段」：
  //     服务端给了段号且段号 == 已渲染段数 ⇒ 并进**最后一个 thinking 段**
  //     （即便它后面已经跟了 tool 段 —— `appendServerThinking` 也是并进最后一个
  //      thinking phase，不看中间夹了什么）；
  //     段号变了 ⇒ 开新段（追加到数组尾部）。
  //     ⇒ 交错视图里的思考段与折叠区里的 thinking phase **逐段一致**，
  //       两处显示的「思考次数」不会打架（端侧不另算段数）。
  if (typeof frame.reasoning === "string" && frame.reasoning.length > 0) {
    const rawSeg = frame.thinkingCount;
    const seg =
      typeof rawSeg === "number" && Number.isFinite(rawSeg)
        ? Math.floor(rawSeg)
        : null;
    // 最后一个 thinking 段的下标（-1 = 还没有）。
    let lastThinkingIdx = -1;
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].kind === "thinking") {
        lastThinkingIdx = i;
        break;
      }
    }
    const authoritative = seg != null && seg >= 1;
    // 权威路径：段号 == 已渲染段数 ⇒ 同一段。
    // 兼容路径（老服务端没给段号）：**相邻**的 thinking 才并一条。
    const sameSegment = authoritative
      ? seg === thinkingRendered
      : lastThinkingIdx >= 0 && lastThinkingIdx === segs.length - 1;
    if (sameSegment && lastThinkingIdx >= 0) {
      const cur = segs[lastThinkingIdx];
      segs[lastThinkingIdx] = {
        ...cur,
        text: cur.text + frame.reasoning,
        ...(ts != null ? { ts } : {}),
      };
    } else {
      // 段号标签用**服务端的段号**（有就给）⇒ 与折叠区标题上的 `thinkingCount` 同值，
      // 两处显示的「思考次数」不会打架；老服务端没给段号才用端侧顺序号兜底。
      const idx = authoritative ? (seg as number) : thinkingRendered + 1;
      segs.push({
        kind: "thinking",
        text: frame.reasoning,
        thinkingIndex: idx,
        ts,
      });
      thinkingRendered += 1;
    }
  }

  // ② 正文 —— 只追尾当前 content 段，阶段切换才开新段。
  if (typeof frame.content === "string" && frame.content.length > 0) {
    const last = lastOf(segs);
    if (last != null && last.kind === "content") {
      replaceLast(segs, { text: last.text + frame.content });
    } else {
      segs.push({ kind: "content", text: frame.content });
    }
  }

  // ③ 工具事件 —— 一条事件一段，不合并。
  const events: Array<Record<string, unknown>> = [];
  if (frame.event && typeof frame.event === "object") events.push(frame.event);
  if (Array.isArray(frame.events)) {
    for (const ev of frame.events) {
      if (ev && typeof ev === "object") events.push(ev);
    }
  }
  for (const ev of events) {
    segs.push({ kind: "tool", text: "", event: ev, ts });
  }

  return { segments: segs, thinkingRendered };
}

/**
 * buildInterleavedSegments —— 从零按帧顺序构造交错段。
 *
 * 这是给纯函数单测与「有完整帧序列」的调用方用的便利入口；
 * 生产流式路径用 `appendSegmentFrame` 增量喂帧（O(1) 摊还，不重放历史帧）。
 */
export function buildInterleavedSegments(
  frames: ReadonlyArray<StreamSegmentFrame> | null | undefined,
): StreamSegment[] {
  let state = EMPTY_SEGMENT_STATE;
  for (const frame of Array.isArray(frames) ? frames : []) {
    state = appendSegmentFrame(state, frame);
  }
  return state.segments;
}

/**
 * interleavedContentOf —— 把所有 content 段按顺序拼起来（= 交错视图里的全部正文）。
 *
 * 用途：渲染前的**一致性闸**。交错段只覆盖「端侧按帧累积的正文」；
 * 若正文被整份替换过（attach 快照 / 续传失败快照 / 天眼撤正文 / 与服务端同轮行
 * 合成了更长的正文），段的正文就与实际要显示的正文对不上 ⇒ 调用方据此
 * **回落折叠形态**（现有渲染），绝不显示少一截的正文。
 */
export function interleavedContentOf(
  segments: ReadonlyArray<StreamSegment> | null | undefined,
): string {
  if (!Array.isArray(segments)) return "";
  let out = "";
  for (const s of segments) {
    if (s && s.kind === "content") out += s.text;
  }
  return out;
}
