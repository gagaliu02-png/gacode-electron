/**
 * components/chat/MessageBubble.tsx — 单条消息气泡 (阶段 8 加 ⋮ 菜单)
 *
 * 角色:
 *   - user      → 右对齐, brand 容器色, 圆角, 文字 / 图片 / 文件 chip
 *   - assistant → 左对齐, **无气泡**（透明背景 / 无圆角 / 全宽裸文本, 对齐安卓
 *                 T-309-ui）, Markdown 渲染; 思考 / 工具 / 富事件
 *                 收在正文上方的 ExecutionTimeline 折叠区（不内联在正文）
 *
 * 跟 web MessageBubble.tsx M2/M3 同源风格 (props + 状态机), 但代码全部自写.
 * markdown 走**自研管线** (`lib/markdown.tsx` → `lib/markdown/renderer.tsx`),
 * 行为基准 = 安卓 (`docs/md-android-behavior-spec.md`).
 *
 * 流式态: assistant 在 isStreaming=true 时, 末尾显示 "▍" pulse 光标,
 *         不抖动附加 reflow (text 累积在父组件).
 *
 * 阶段 8 (chat-id-13..18 P0):
 *   - 挂 MessageMenu (复制 / 保存到知识库 / 撤回 / 删除; 点赞 / 点踩已删)
 *   - recalled 占位气泡 (贴 web 的 "X 撤回了一条消息" 同款, 用 CSS rounded-[8px] 浅底)
 *   - 重新生成 (chat-id-19) ★ 2026-11-04 已删除 (输入框右侧那个态会顶掉发送键)
 *
 * 0.7.5 (ChatDetail P1) 增量:
 *   - chat-id-9:  挂 ReferenceFold (知识库引用折叠条)
 *   - chat-id-11: RichEventBubble 自身挂 ToolTimingBadge (tool_done / tool_fail 的 duration_ms)
 *   - chat-id-12: assistant 气泡顶部挂 CallTreeCard (链路树)
 *   - chat-id-27: assistant 气泡右侧挂 TtsButton (TTS 朗读)
 *   - chat-id-40: 顶部挂 QuoteReplyBlock (引用 / 回复 块)
 *
 * M3 批次 (2026-10-26):
 *   - A2-D4-04: **user 气泡正文从纯文本改成 Markdown 渲染**
 *   - A2-D4-03: user 气泡 markdown **反色** (code / pre / a 走 primary-foreground)
 *   - A2-D4-06: assistant 气泡渲染前 **剥掉 user 已上传图的引用**
 *                (`stripReferencedImageUrls`, 抄 web `MessageBubble.tsx:141-198`)
 *   - A2-D4-02: `ExecutionTiming` 换成 `ExecutionTimeline` (思考 / 工具时间线,
 *                挂在正文**上方**, 对齐 web `MessageBubble.tsx:396-398`)
 *
 * 父组件拿到 recalled=true 时**不传 menu** — 这个组件再卡一道防误调.
 */

import { memo, useMemo, useState, type ReactNode } from "react";
import { formatDistanceToNow } from "date-fns";
import { zhCN } from "date-fns/locale";
// ★ [PC-20261207-05 · 阶段 5] 秒表时间改由父层统一心跳下发（全局 1 个定时器）。
import { useChatNow } from "./ChatClock";
// ★ [PC-20261207-07] 时间行的文案口径（MiniMax 同款「共执行 1 分 14 秒」）—— 纯函数收在 lib/，
//   组件只负责渲染；隐藏判据（不足 1 秒且没内容）也在那边。
import { turnProcessLabel, shouldHideTurnProcess } from "../../lib/turn-duration";
import { Markdown } from "../../lib/markdown";
// ★ [T-405-pc] 流式期间交错段视图要渲工具卡片 ⇒ 这里要**值** import（原来只有 type）。
import { RichEventBubble, type RichEvent } from "./RichEventBubble";
import { MessageMenu, type MessageAction } from "./MessageMenu";
import { ReferenceFold } from "./ReferenceFold";
import { QuoteReplyBlock } from "./QuoteReplyBlock";
import { TtsButton } from "./TtsButton";
import { ExecutionTimeline, type ExecutionPhase } from "./ExecutionTimeline";
import { CallTreeCard, type CallTreeNode } from "./CallTreeCard";
import { BrainIcon, ChevronRightIcon, FileIcon } from "../ui/Glyphs";
// ★ [T-405-pc] 交错段的纯函数在 lib/（零 import，可单测）；这里是渲染分支。
import type { StreamSegment } from "../../lib/stream-segments";
// ★ [T-430-pc] 交错段按「正文为轮次」归组（（思考＋工具）→ 正文 → …）的纯函数 + 单测。
import {
  formatProcessGroupLabel,
  groupSegmentsByContent,
} from "../../lib/segment-groups";
// ★ [T-423-pc] 交错视图的思考行复用 ExecutionTimeline 的渲染策略（80 字 / bucket / 尾部限量）。
import { bucketOf, tailForRender } from "../../lib/thinking-render";
// ★ [批 G9] 归一层 —— 与 ExecutionTimeline / 正文同口径（死类型 / 未知类型跳过）。
import { normalizeRichEvent } from "../../lib/rich-events";
// ★ [T-288 · 2026-12-01] **机器回报信的渲染条**（按 notice_kind 选图标 / 显示服务端抬头）。
import { MachineNoticeStrip } from "./MachineNoticeStrip";
// ★ [B9 · 2026-12-02] 会话里「交给 Cody 的卡片」⇒ 按 `card_ref` 查缓存渲染**真卡片**。
//   缓存与查表逻辑在 `lib/card-ref.ts`（零 import 纯逻辑，可单测）；视觉与聚合页同源。
import { CardRefBubble } from "./CardRefBubble";
import { resolveCardRef, type CardRefMap, type CardRefEventLike } from "../../lib/card-ref";
// ★ 重构轮 R2-PC (T-12): 终态分类的**表现形态**归到 sse/ 那一套 ——
//   `presentTerminal` 是**唯一**的「终态 ⇒ 端侧文案/语气/要不要撤正文」判据。
// ★ RC-5: 「未收到服务端回复」的文案也取**共享层**那一份 (G-3: 一处真值) ——
//   安卓 / web / PC 同一句话, 不许各写一遍。
import {
  isTerminalReason,
  presentTerminal,
  RESUME_FAILED_LABEL,
} from "../../lib/sse/terminal";

// ============================================================================
// A2-D4-06 · 渲染层剥图 (抄 web `gacode-web/src/components/chat/MessageBubble.tsx:133-198`)
// ============================================================================

/**
 * ★ [T-175] 把「没有 phases 的老数据」的富事件转成 timeline phase。
 *
 *   ## 为什么要转
 *
 *     老分支 `hasRichEvents && !hasPhases` 会把 thinking / tool_done /
 *     各类「总结」事件**直接渲在正文里**，且不受 ExecutionTimeline 折叠控制
 *     ⇒ 流式期间这些内容漏进 assistant 正文，终态后服务端 history 带 phases
 *     回来又消失（gaga 报的 bug）。
 *     ⇒ 转成 tool phase 交给 ExecutionTimeline ⇒ 统一走折叠区，行为一致。
 *
 *   ## 语义
 *
 *     富事件的形状本来就是 `{ type, ... }`，跟 `ExecutionPhase.event` 兼容
 *     （ExecutionTimeline 展开时就是把它交给 RichEventBubble 渲染）。
 *     ⚠️ 不丢任何一条事件 —— 只是换个容器。
 */
function richEventsToFallbackPhases(events: RichEvent[]): ExecutionPhase[] {
  return events.map((ev) => ({
    type: "tool" as const,
    event: ev as unknown as Record<string, unknown>,
    ts: Date.now(),
  }));
}

/**
 * URL normalize helpers —— 解决「stream-end / 刷新页面后 server 重签 URL 导致
 * 两边字符串不一致」的 bug:
 *   用户上传时拿到的签名 URL (`?exp=E_upload&sig=S_upload`) 落库到
 *   `metadata.image_urls`; getHistory 时 server 会**重新签名** (new exp / new sig),
 *   两边 query string 不再相等 ⇒ 严格相等匹配永远 false ⇒ user 图剥不掉。
 *   用 **base path** 比较就能稳定命中。
 *
 * 仅渲染层归一, **不动** server 端的重签逻辑 (nginx secure_link 依赖那个 sig)。
 */
function stripUrlQuery(u: string): string {
  return u.split("?")[0];
}

function normalizeUrls(urls: string[]): string[] {
  return urls.map(stripUrlQuery);
}

/**
 * 从 assistant content 里剥除「已经被当前 chat 中 user message 上传过」的所有
 * imageUrl 引用. 纯字符串变换, **不**修改原始 message.content, 只在渲染前对
 * 送进 Markdown 的字符串做一次性过滤. 三种 markdown 形式都覆盖:
 *
 *   1. `![alt](URL)`  —— 标准 markdown 图片语法
 *   2. `[text](URL)`  —— 链接形态 (LLM 可能用 markdown link 而不是 image 引用图)
 *   3. 裸 URL (前后空白 / 行首行尾) —— 也可能直接出现 URL 而无 markdown 包裹
 *
 * 边界:
 *   - content 为空 / urlsToStrip 为空 → 短路返回原文 (避免 RegExp 空 pattern 触发 SyntaxError)
 *   - URL 含 regex metachar (?=) → 已转义, 不当作正则语法
 *
 * export 出来便于单测注入; 调用方在 `routes/ChatDetail.tsx` 算并集后透传.
 */
export function stripReferencedImageUrls(
  content: string,
  urlsToStrip: string[],
): string {
  if (!content) return content;
  if (!urlsToStrip || urlsToStrip.length === 0) return content;
  // 转义每个 URL 的 regex metachar (例如 ?, +, =, &). 单独 escape, 再用 | 串起来
  // 作为 alternation. URL 一般很长, 不需要担心回溯 (顺序 alternation + 量词只在内部).
  const escaped = normalizeUrls(urlsToStrip).map((u) =>
    u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  // 必须用 non-capturing group 包住 alternation, 否则 `\)` 之类只会关连到最后一个 URL,
  // 前面 URL 的尾括号会留在原位 (e.g. `![](A)` → 删 `![](A` 留 `)`).
  const urlAltGroup = `(?:${escaped.join("|")})`;
  let out = content;
  // 1) ![alt](URL) — 必须先剥, 否则会被 (2) 的 [text](URL) 也命中然后误删文本
  const imgRe = new RegExp(`!\\[[^\\]]*\\]\\(${urlAltGroup}\\)`, "g");
  out = out.replace(imgRe, "");
  // 2) [text](URL) — 任意文本链接, URL 命中即整段删 (LLM 偶尔会写 [图](url) 之类)
  const linkRe = new RegExp(`\\[[^\\]]+\\]\\(${urlAltGroup}\\)`, "g");
  out = out.replace(linkRe, "");
  // 3) 裸 URL — 仅匹配前后是空白或行首行尾的整段 URL, 避免误伤正文里的同名字符串
  //    用 (?=\s|$) 而不是 \b, 是因为 URL 含 =, :, / 等非 \w 字符, \b 边界判定不准
  //    replace 用 "$1" 保留前导空白 (行首或 \s), 否则会把它一起吞掉, 破坏 Markdown 段落布局.
  const bareRe = new RegExp(`(^|\\s)${urlAltGroup}(?=\\s|$)`, "g");
  out = out.replace(bareRe, "$1");
  // 兜底: 剥取后可能留下连续空行 (图片占位行被删后, 上下换行连成 3+ 换行),
  // 压成 2 换行, 不破坏段内 \n\n 语义 (Markdown 用 \n\n 切段落)
  out = out.replace(/\n{3,}/g, "\n\n");
  return out;
}

/**
 * A2-D4-03 · user 气泡 markdown **反色** (抄 web `MessageBubble.tsx:340-342`).
 *
 * user 气泡底色是 brand 橙 (`bg-primary`) + 黑字 (`text-primary-foreground`),
 * markdown 里默认的深色 code / pre 底 + brand 橙链接在橙底上看不清 ⇒ 反色。
 *
 * ⚠️ `!` 前缀 = `!important` —— 必须压过 `globals.css` 末尾 M2 段里**未分层**的
 *    `.md-inline-code` / `.md-code-run` / `.md-link` 规则。
 */
const USER_MARKDOWN_WRAPPER_CLASS =
  "[&_code]:!bg-primary-foreground/20 [&_pre]:!bg-primary-foreground/10 [&_blockquote]:!border-primary-foreground/40 [&_a]:!text-primary-foreground";

export interface MessageBubbleProps {
  /** "user" | "assistant" */
  role: "user" | "assistant";
  content: string;
  /** 工具事件累积 (assistant 才有) */
  richEvents?: RichEvent[];
  /** user message 已附图 URL (server metadata.image_urls) */
  imageUrls?: string[];
  /** user message 已附文件 id (server metadata.attached_file_ids) */
  attachedFileIds?: string[];
  /** 配对的真实文件名 (server metadata.attached_files) */
  attachedFileNames?: Array<{ fileId: string; name: string }>;
  /** 流式中: 显示末尾 pulse 光标 */
  isStreaming?: boolean;
  /** 时间戳 — 用于侧边 hover 显示 (optional) */
  createdAt?: string;
  /**
   * 阶段 8: 是否已撤回 (server listChatMessages 透传 recalled 字段).
   * true 时整气泡换成 "已撤回" 占位, 不挂菜单.
   */
  recalled?: boolean;
  /** 撤回时间 (ISO) — 占位文案用的相对时间; recalled=true 时建议提供 */
  recalledAt?: string | null;
  /** 阶段 8: 消息操作完成回调 (parent 用它 invalidate history / 切 store) */
  onAction?: (action: MessageAction, ok: boolean) => void;
  // ============== 0.7.5 ChatDetail P1 增量 ==============
  /** chat-id-9: server metadata.knowledge_refs (用户本轮挂载的 atom id 列表) */
  knowledgeRefs?: string[];
  /**
   * ★ [2026-11-16] **系统注记**（服务端投递的机器事件行）—— 不是用户说的话。
   *
   *   · 服务端起轮（订正 30）时落的 `role='user'` 行，metadata 带
   *     `source='work_unit_result'` / `skip_transcript=true`
   *     （判据见 `src/lib/sse/turn-identity.ts` 的 `isSystemNoticeMetadata`）。
   *   ⇒ 渲染成**居中浅色提示条**，**不是**橙色用户气泡；
   *   ⇒ **不出现**撤回 / 删除 这类**用户消息专属**操作（早返回 ⇒ 整个 ⋮ 菜单不渲染）。
   *   ⚠️ 正文由**服务端**写 ⇒ 端侧只**显示**，**绝不本地合成**（契约 §4.2）。
   */
  isSystemNotice?: boolean;
  /**
   * ★ [T-288 · 2026-12-01] **机器信来源分类**（服务端 T-287 起写进 metadata）。
   *
   *   七档：`claude_code` / `background_task` / `my_cody` /
   *   `other_cody_session` / `cron` / `machine_event`（降级档）/ `pc_question`（T-300）。
   *   null = 老消息 ⇒ 渲染走原有兜底，**逐字不变**。
   */
  noticeKind?: string | null;
  /**
   * ★ [T-288 · 2026-12-01] **服务端写好的中文抬头**（端侧**原样显示**，不合成）。
   */
  noticeLabel?: string | null;
  /**
   * ★ [T-199 · 2026-11-28] **卡片引用 id** —— 这一行是「交给 Cody」转交的卡片。
   *
   *   ⚠️ 判据顺序：**先于**系统注记（契约 §4.2）—— 卡片转交走 `agent_message`。
   */
  cardRef?: string | null;
  /**
   * ★ [B9 · 2026-12-02] **`card_ref` → 事件的缓存**（会话级，由 ChatDetail 维护）。
   *
   *   上下文里只有卡片 ID，卡片内容（标题/摘要/状态）不在消息里 ⇒
   *   端侧独立拉一份 `GET /assistant/events`（与 Cody Today 聚合页同一份数据）
   *   建这张表；命中就渲染**真卡片**，未命中退回占位。
   *
   *   ⚠️ 为 undefined/null（还没拉回来 / 拉失败）⇒ 全部走占位（老行为，逐字不变）。
   */
  cardRefMap?: CardRefMap | null;
  /**
   * ★ [B9] 点整张卡片（跳对应详情页 / 会话）。
   *
   *   不传 ⇒ 卡片不可点（纯展示）。安卓命中卡片后由 `CodyCardTarget.parse`
   *   决定落点，PC 侧把决策交给上层（ChatDetail 有 navigate 能力）。
   */
  onCardRefClick?: (ev: CardRefEventLike) => void;
  /** chat-id-40: server metadata.quoted_message_id / quoted_content */
  quotedMessageId?: string | null;
  quotedContent?: string | null;
  /**
   * A2-D4-02 · 思考 / 工具时间线 (assistant 才有).
   * 数据源 = `routes/ChatDetail.tsx` 流式累积的 `chunk.reasoning` + tool 事件.
   */
  phases?: ExecutionPhase[];
  /**
   * ★ [T-405-pc → T-423-pc] 交错段（思考 → 正文 → 工具 → 正文，按帧到达顺序）。
   *
   *   · 流式行用端侧按帧累积的段；历史行用服务端 `segments_json` 恢复的骨架
   *     （父层 `MessageList` 已过「段正文 == 行正文」逐字一致性闸）。
   *   · 不传 / null ⇒ 走原来的「过程行 + 整段正文」渲染，逐字不变（老消息无段）。
   *   · 段是**渲染层概念**：不带 id、不进 mergeKey。
   */
  streamSegments?: StreamSegment[] | null;
  /**
   * A2-D4-06 · 渲染前剥除的 URL 集合 —— 当前 chat 中所有 user message 已上传过的
   * imageUrls. 用于在 assistant 气泡渲染前, 把 AI 回复里引用了 user 已发图的
   * markdown 片段 (`![alt](URL)` / `[text](URL)` / 裸 URL) 整段去掉.
   * 这是**渲染层过滤**, 不改 message.content, 也不改 server 端 prompt.
   * 不传 / 空数组 → 不过滤.
   */
  stripImageUrls?: string[];
  /** chat-id-12: 链路树节点 (从 chunk.events 解析). 缺省 → 走 RichEventBubble 单卡片 */
  callTree?: CallTreeNode[];
  // ====== 重构轮 R2-web · 四要素 (服务端权威) + 本地时钟兜底 ======
  /**
   * ★ 服务端算的累计耗时 (ms) —— 四要素之一 (T-15 / 架构 §2.5)。
   *   **优先**用它显示「已执行 N 秒」; 没有 (老服务端) 才落回本地时钟。
   */
  elapsedMs?: number | null;
  /** ★ 服务端给的**逻辑**工具调用次数 (T-17) —— 有值则端侧不数帧。 */
  toolCallCount?: number | null;
  /** ★ 服务端给的**逻辑**思考段数 (T-16) —— 有值则端侧不数帧。 */
  thinkingCount?: number | null;
  /**
   * ★ [T-175] **展开时按需拉明细**（首屏不下载思考正文）。
   *
   *   首屏服务端剥掉了 thinking 段（`include_phases=0`）⇒ 用户点开折叠区时
   *   才去 `GET /yinian/messages/:id/phases` 取明细 ⇒ 父组件负责拉 + 回填。
   */
  onExpandPhases?: (() => void) | null;
  /** ★ [T-175] 明细正在加载。 */
  phasesLoading?: boolean;
  /**
   * ★ 终态分类 (T-12): completed / cancelled / filtered / failed / upstream_lost。
   *   `filtered` = 天眼命中 ⇒ 正文已被端侧撤掉 (purge)。
   */
  terminalReason?: string | null;
  /**
   * ★ [T-399] 服务端终态帧 `done{fullContent:'', emptyReply:true}` 的标记
   *   （历史行由 `metadata.emptyReply` 还原）。模型正常跑完但零产出 ⇒
   *   气泡正文是空串，必须强制渲染一行「本轮没有内容」——对齐安卓
   *   `chat_empty_reply_marker`。缺失 ⇒ 老行为（空正文不渲染气泡）。
   */
  emptyReply?: boolean;
  /**
   * 本轮开始时刻 (ms epoch) —— **本地时钟兜底**用 (老服务端没有帧级 elapsedMs)。
   * ⚠️ 服务端给了 `elapsedMs` 时不用它。
   */
  startedAt?: number | null;
  /**
   * ★ [2026-11-13] 本轮**结束**时刻 (ms epoch) —— 本地时钟兜底用。
   *
   *   ⚠️ **必须有它**，否则一轮结束后秒表会**跳回 0**：
   *     旧写法 `const end = isRunning ? nowMs : null` —— 一旦不是 running
   *     （流已结束）就拿不到终点 ⇒ elapsed 归 0 ⇒ 气泡上「共执行 0 秒」。
   *     web `MessageBubble.tsx:251` 用的是 `message.finishedAt ?? (isRunning ? nowMs : null)`
   *     —— PC 这边补上同一份语义（跟 web 逐字同款）。
   */
  finishedAt?: number | null;
  /**
   * ★ RC-5: 「**客户端放弃等一个不会来的结果**」—— 与安卓 `messages_local.stalled` 同款。
   *
   *   · `true` ⇒ 续传接不回来了 (服务端给了 `resumeFailed` 帧) ⇒ 这一轮的正文
   *     **只到中断前** ⇒ 气泡上要标「未收到服务端回复」。
   *   · ⛔ 与 `terminalReason` **不是一回事**:
   *     `terminalReason` 是 T-12 的五类终态 (服务端权威);
   *     `stalled` 是「**我们不等了**」这个**端侧状态**：PC 只在本次运行的内存态里设置
   *     （ChatDetail 的 streamingStalled）；服务端 history 不提供对应字段，
   *     不解析也不回填 ⇒ 刷新后历史行上不保留这个标记（与安卓落库行为不同）。
   *   · 老数据 / 正常轮次 ⇒ undefined / false。
   */
  stalled?: boolean;
}

// ────────────────────────────────────────────────────────────
// User bubble
// ────────────────────────────────────────────────────────────
function UserBubble({
  content,
  imageUrls,
  attachedFileIds,
  attachedFileNames,
  recalled,
  recalledAt,
  onAction,
  createdAt,
  messageId,
  knowledgeRefs,
  quotedMessageId,
  quotedContent,
}: Pick<
  MessageBubbleProps,
  | "content"
  | "imageUrls"
  | "attachedFileIds"
  | "attachedFileNames"
  | "recalled"
  | "recalledAt"
  | "onAction"
  | "createdAt"
  | "knowledgeRefs"
  | "quotedMessageId"
  | "quotedContent"
> & { messageId: string }) {
  // 阶段 7 — chat 附件点击走系统默认应用:
  // image 用 `<a target="_blank">` 让 Electron 主进程 setWindowOpenHandler
  // 自动接 shell.openExternal. file chip 加 onClick -> window.gacode.openWithSystem
  // (远程 url 路径). 失败时 console.warn, 不阻断 UI.
  const timeAgo = createdAt ? formatAgo(createdAt) : "";

  const handleOpenUrl = (url: string) => {
    if (typeof window === "undefined") return;
    const w = window as unknown as {
      gacode?: { openWithSystem: (args: { url?: string; filePath?: string }) => Promise<{ ok: boolean; error?: string }> };
    };
    if (w.gacode?.openWithSystem) {
      void w.gacode.openWithSystem({ url }).then((r) => {
        if (!r.ok) console.warn("[gacode-electron] openWithSystem failed:", r.error);
      });
    } else {
      // fallback: 新窗口由主进程 setWindowOpenHandler 接管
      const a = window.open(url, "_blank", "noopener,noreferrer");
      void a;
    }
  };

  if (recalled) {
    return (
      <div className="flex justify-end items-start gap-1.5">
        <RecalledPlaceholder
          side="user"
          recalledAt={recalledAt}
          createdAt={createdAt}
        />
        {!onAction ? null : null}
      </div>
    );
  }

  return (
    <div className="flex justify-end items-start gap-1.5">
      <div className="max-w-[80%]">
        {/* chat-id-40: 引用块 — 在气泡顶部显示被回复的消息预览 */}
        {quotedContent ? (
          <QuoteReplyBlock
            content={quotedContent}
            from="assistant"
            messageId={quotedMessageId}
          />
        ) : null}

        {/* 图片 (image mode 上传产物) — 阶段 7: 点击唤起系统默认程序
            (图片 URL → shell.openExternal 让 OS 默认图片查看器/浏览器接管) */}
        {imageUrls && imageUrls.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 mb-1.5 justify-end">
            {imageUrls.map((url, i) => (
              <a
                key={`${url}-${i}`}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  handleOpenUrl(url);
                }}
                className="block"
              >
                <img
                  src={url}
                  alt=""
                  className="max-w-[200px] max-h-[200px] rounded-md object-contain bg-bg-sunken cursor-pointer"
                  loading="lazy"
                />
              </a>
            ))}
          </div>
        ) : null}

        {/* 附件 chip (document mode 上传产物) — 阶段 7: 点击唤起系统默认应用
            (chat 端没有 file 原始 url, 但 server 通过 metadata 返回了 fileName,
            渲染层可见的是 fileId; 这里简化为把 fileId 当作 placeholder, chip
            的 onClick 仅供 UI 反馈 — 真实场景需要 server 给一个下载 url) */}
        {attachedFileIds && attachedFileIds.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 mb-1.5 justify-end">
            {attachedFileIds.map((id, i) => {
              const fallback = `附件 ${i + 1}`;
              const name =
                attachedFileNames?.find((n) => n.fileId === id)?.name || fallback;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    // server metadata 暂未在 ChatMessage DTO 暴露 file url;
                    // 此处 chip 不再可以系统打开真实文件, 用 console 提示。
                    // 阶段 N 接 listFiles(id) 时再接 openWithSystem.
                    console.info(
                      `[gacode-electron] chat 附件 ${name} (id=${id}) — file url 暂未暴露, 走 listFiles API`,
                    );
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-bg-elevated text-xs text-fg-muted hover:text-fg hover:bg-bg-sunken cursor-pointer"
                  title={name}
                >
                  <FileIcon size={12} strokeWidth={1.6} />
                  <span className="truncate max-w-[180px]">{name}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {/* 文字气泡 — 对齐 web MessageBubble.tsx:359-372:
            底色 bg-primary (brand 橙) + 黑字 text-primary-foreground,
            右下角 4px 小圆角 (rounded-br-[4px]), 主圆角 16px.
            时间戳在气泡**内** (web footer 行) — 橙底上必须是深色字才看得见.
            ⚠️ A2-D4-04: 正文走 Markdown 渲染 ⇒ 外层**不再**挂 whitespace-pre-wrap
               (段落间距由 `.md-para` 接管, 叠加会多出空行). */}
        {content ? (
          <div className="rounded-[16px] rounded-br-[4px] bg-primary text-primary-foreground px-4 py-3 text-sm leading-relaxed shadow-sm break-words">
            {/* A2-D4-03: user 气泡 markdown 反色 (code / pre / a) */}
            <div className={USER_MARKDOWN_WRAPPER_CLASS}>
              <Markdown>{content}</Markdown>
            </div>
            {timeAgo ? (
              <div className="mt-1 flex items-center gap-1 justify-end">
                <span className="text-[10px] text-primary-foreground/50">
                  {timeAgo}
                </span>
              </div>
            ) : null}
          </div>
        ) : timeAgo ? (
          /* 无文字 (纯图片/附件) 时时间戳单独一行, 用页面可读的弱化色 */
          <div className="mt-1 flex items-center gap-1 justify-end">
            <span className="text-[10px] text-muted-foreground">{timeAgo}</span>
          </div>
        ) : null}

        {/* chat-id-9: 知识库引用折叠条 (在气泡底部, 跟 web MessageBubble 同款) */}
        {knowledgeRefs && knowledgeRefs.length > 0 ? (
          <ReferenceFold ids={knowledgeRefs} />
        ) : null}
      </div>

      {/* 阶段 8 — 消息 ⋮ 菜单 (PC 端常显, 不依赖 hover) */}
      {onAction ? (
        <div className="shrink-0 pt-1">
          <MessageMenu
            role="user"
            messageId={messageId}
            content={content}
            createdAt={createdAt}
            onActionDone={onAction}
          />
        </div>
      ) : null}
    </div>
  );
}

// ────────────────────────────────────────────────────────────
// 秒表（执行耗时）—— ★ [PC-20261207-07] 不再挂在气泡底部，而是作为**时间行**
// 交给 `ExecutionTimeline` 渲染在正文上方（MiniMax 同款「共执行 1 分 14 秒 ›」）。
//
// ★ [PC-20261207-05 · 阶段 5 修正] **时钟订阅下沉到这里**：
//   以前每个气泡各开 `setInterval(1s)` ⇒ 长会话 N 个定时器。
//   中间方案是把 `useChatNow()` 放进气泡本体，但那样 context 每秒变化会让
//   **所有**气泡重渲染（比原问题更糟）。现在的做法：
//     · `ExecutionTimerLive` 只在 `isRunning` 时挂载 ⇒ 只有正在跑的那条订阅时钟；
//     · 已结束的气泡走 `ExecutionTimerStatic`，完全不订阅 context，永不因 tick 重渲染。
//   两种都渲染同一个 `data-testid="execution-timer"` 节点，契约调用方无感。
// ────────────────────────────────────────────────────────────
function formatElapsed(
  isRunning: boolean,
  startedAt: number | null,
  finishedAt: number | null,
  elapsedMs: number | null,
  nowMs: number | null,
): number {
  // 1) 服务端权威值 —— **优先**
  if (typeof elapsedMs === "number" && Number.isFinite(elapsedMs)) {
    return Math.max(0, Math.floor(elapsedMs / 1000));
  }
  // 2) 本地时钟兜底 (老服务端 / 直播帧没带 elapsedMs)
  //    ⚠️ 终点优先用 `finishedAt` —— 没有它的话，一轮结束就归 0（web 同款口径）。
  if (startedAt == null) return 0;
  const end = finishedAt ?? (isRunning ? nowMs : null);
  if (end == null) return 0;
  return Math.max(0, Math.floor((end - startedAt) / 1000));
}

function TimerLabel({
  isRunning,
  elapsedSec,
  hasTiming,
}: {
  isRunning: boolean;
  elapsedSec: number;
  hasTiming: boolean;
}) {
  // ★ [PC-20261207-07] 文案口径统一走 `lib/turn-duration.ts`：
  //   「共执行 1 分 14 秒」/「已执行 1 分 14 秒」/「执行中」/「已执行」。
  //   （以前是 `共执行 74s` 这种裸秒数，跟 MiniMax 不一致。）
  const label = turnProcessLabel({ hasTiming, isRunning, elapsedSec });
  return (
    <span data-testid="execution-timer" aria-label={label} className="tabular-nums">
      {label}
    </span>
  );
}

interface ExecutionTimerProps {
  isRunning: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  elapsedMs: number | null;
  /** 有没有可显示的耗时（服务端 elapsedMs 或本地 startedAt）。 */
  hasTiming: boolean;
}

/** 已结束的气泡：不订阅时钟（`nowMs` 恒为 null，终点走 finishedAt / elapsedMs）。 */
function ExecutionTimerStatic(props: ExecutionTimerProps) {
  const elapsedSec = formatElapsed(false, props.startedAt, props.finishedAt, props.elapsedMs, null);
  return <TimerLabel isRunning={false} elapsedSec={elapsedSec} hasTiming={props.hasTiming} />;
}

/** 正在跑的气泡：每秒随父层心跳重渲染（全局只有这一处在订阅）。 */
function ExecutionTimerLive(props: ExecutionTimerProps) {
  const nowMs = useChatNow();
  const elapsedSec = formatElapsed(true, props.startedAt, props.finishedAt, props.elapsedMs, nowMs);
  return <TimerLabel isRunning elapsedSec={elapsedSec} hasTiming={props.hasTiming} />;
}

/** 秒表入口 —— 只按 `isRunning` 决定是否订阅时钟，非运行态永不重渲染。 */
function ExecutionTimer(props: ExecutionTimerProps) {
  return props.isRunning ? (
    <ExecutionTimerLive {...props} />
  ) : (
    <ExecutionTimerStatic {...props} />
  );
}

// ────────────────────────────────────────────────────────────
// ★ [T-405-pc → T-423-pc] 交错段视图（思考 → 正文 → 工具 → 正文）
// ────────────────────────────────────────────────────────────
/**
 * 思考预览的**长度上限** —— 超过就不画预览（只画「思考 N 次」）。
 *
 *   理由：思考正文可能是 MB 级（安卓 ANR 现场 1.98 MB / 10794 帧）⇒ 每帧展开
 *   一遍字符串是 O(n) 的纯浪费（`String.length` 是 O(1)，不展开）。全文仍在
 *   服务端 `phases_json` 里（点开按需拉）。
 */
const THINKING_PREVIEW_MAX_CHARS = 2000;

/**
 * ★ [T-423-pc] 段的**稳定展开 key** —— 用段下标，不用 `text.length`。
 *
 *   流式期每帧正文都在变 ⇒ 用长度当 key 会「点开马上合上」（安卓
 *   `remember(chunk.text.length)` 踩过同一个坑）。段只往尾部追加、不重排
 *   ⇒ 下标全程稳定；历史骨架的段序也由服务端定稿。
 */
const segmentKeyOf = (index: number): string => `seg-${index}`;

/** 工具段的折叠摘要（一行）——不碰参数正文。 */
function toolSummaryOf(event: RichEvent): string {
  if (event.type === "tool_start" || event.type === "tool_done" || event.type === "tool_fail") {
    return event.tool ?? event.type;
  }
  return event.type;
}

/**
 * ★ [T-423-pc] 交错视图的单条思考 —— 形态对齐 `ExecutionTimeline` 的 `ThinkingPhaseRow`：
 *   · 折叠态：一行「思考 N 次 · ≤80 字预览」（>2000 字不画预览）；
 *   · 展开态：`tailForRender` 尾部 8000 字 + `bucketOf` 节流；
 *   · 历史骨架没有 thinking 全文（只存引用）⇒ 点开时按需补拉（`onExpandPhases`）。
 *
 * ⚠️ 单独成组件（不是 map 里 inline）⇒ hook（useMemo 节流）数量恒定，不踩 React #310。
 */
function SegmentThinkingRow({
  thinkingIndex,
  text,
  hasText,
  isOpen,
  loading,
  canExpand,
  onToggle,
  onExpandPhases,
}: {
  thinkingIndex: number;
  /** 已经能拿到的思考原文（流式段自带；历史骨架展开后从 phases 补）。 */
  text: string;
  /** 有没有拿到全文（false ⇒ 展开态给「加载中/暂不可用」占位）。 */
  hasText: boolean;
  isOpen: boolean;
  loading: boolean;
  canExpand: boolean;
  onToggle: () => void;
  onExpandPhases?: (() => void) | null;
}) {
  // 折叠态只要 80 字预览（跟 ThinkingPhaseRow 同款，不走限量/节流）。
  const oneLine = useMemo(() => {
    const t = text.trim();
    return t.length > 80 ? `${t.slice(0, 80)}…` : t;
  }, [text]);
  // ★ 节流的桶号：`text.length` 分桶（不用内容当 key —— 内容每帧都变，等于没节流）。
  const bucket = bucketOf(text);
  // ★ 展开态才做尾部限量 + 节流；折叠态直接 ""（省掉这活）。
  const preview = useMemo(
    () => (isOpen ? tailForRender(text).trim() : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isOpen, bucket],
  );
  const truncated = isOpen && hasText && text.length > preview.length;
  const showPreview = text.length <= THINKING_PREVIEW_MAX_CHARS;

  return (
    <div
      data-testid="stream-segment-thinking"
      data-expanded={isOpen ? "1" : "0"}
      className="px-2.5 py-1 text-xs text-fg-muted"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full flex items-start gap-1.5 text-left hover:opacity-80"
      >
        <BrainIcon className="w-3 h-3 mt-0.5 shrink-0 opacity-70" />
        <span className="min-w-0 flex-1 line-clamp-1">
          <span className="font-medium">思考 {thinkingIndex} 次</span>
          {!isOpen && showPreview && oneLine ? (
            <span className="opacity-70">{" · "}{oneLine}</span>
          ) : null}
          {loading ? <span className="opacity-70">（加载中…）</span> : null}
        </span>
      </button>
      {isOpen ? (
        hasText && preview ? (
          <pre
            data-testid="thinking-body"
            data-truncated={truncated ? "1" : "0"}
            className="mt-1.5 ml-4 p-2 rounded bg-bg-base border border-border/40 text-[11px] whitespace-pre-wrap font-mono max-h-48 overflow-y-auto"
          >
            {preview}
          </pre>
        ) : (
          <div
            data-testid="thinking-empty"
            className="mt-1 ml-4 text-[11px] opacity-70"
          >
            {loading
              ? "正在加载思考明细…"
              : canExpand
                ? "点击段头按需加载思考明细…"
                : "此消息没有可加载的思考明细"}
          </div>
        )
      ) : null}
      {/* ★ [T-423-pc] 历史行的 thinking 全文不在首屏 ⇒ 点开时补拉（与老样式同链路）。 */}
      {isOpen && !hasText && canExpand && onExpandPhases ? (
        <button
          type="button"
          onClick={onExpandPhases}
          data-testid="thinking-load-more"
          className="mt-1 ml-4 text-[11px] text-fg-muted hover:text-fg underline"
        >
          加载完整思考
        </button>
      ) : null}
    </div>
  );
}

/**
 * StreamSegmentsView —— 把「帧到达顺序」画出来，★ [T-430-pc] 按**正文为轮次**归组。
 *
 * ## 形态（用户 2026-12-20 原话）
 *
 *   「…下面的排序应该是（思考＋工具）—正文——（思考＋工具）正文，每一次的思考和工具
 *    都应该被折叠起来哈，类似思考 X 次，工具调用 X 次，用户要看的时候才展开…」
 *
 *   ⇒ 归组判据只有一处（`lib/segment-groups.ts` 的 `groupSegmentsByContent`，纯函数 + 单测），
 *     这里只负责按块渲染：
 *       · 过程组（相邻非 content 段任意混合）⇒ **折叠成一行** `思考 N 次 · 工具调用 M 次 ›`，
 *         默认收起；展开后才按原顺序列组内每条 thinking（`SegmentThinkingRow`）与
 *         每条 tool 卡（`RichEventBubble`，过归一层）—— 折叠态不挂载任何明细 DOM；
 *       · content 段 ⇒ 交给 `Markdown`，pulse 光标只挂在**最后一个段下标**上（逐字沿用旧判据）；
 *       · 组里没有可显示的段 ⇒ `groupSegmentsByContent` 根本不会产块（不会出现空组）。
 *
 * ## 折叠状态
 *
 *   · `openSegments: Set<string>` —— 组件 local state，**不持久化**（刷新即收起）；
 *   · key 只用**段下标**（`seg-<i>` / `grp-<i>`）：段只往尾部追加、不重排 ⇒ 流式期稳定，
 *     不会出现「点开马上合上」（旧判据，沿用）。
 *   · 展开过程组 / 行时照旧触发 `onExpandPhases`（历史行首屏可能被剥了 thinking 明细，T-175 链路）。
 */
function StreamSegmentsView({
  segments,
  phases,
  showCursor,
  stripImageUrls,
  onExpandPhases,
  phasesLoading,
}: {
  segments: StreamSegment[];
  phases?: ExecutionPhase[];
  showCursor: boolean;
  stripImageUrls?: string[];
  onExpandPhases?: (() => void) | null;
  phasesLoading?: boolean;
}) {
  const [openSegments, setOpenSegments] = useState<Set<string>>(() => new Set());
  const toggle = (key: string) =>
    setOpenSegments((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // ★ 历史骨架里 thinking 只留引用 ⇒ 展开时按 thinkingIndex 从（已按需拉到的）
  //   phases 里找同序号的 thinking 原文。流式段自带 text ⇒ 直接走缓存的那份。
  const thinkingTexts = useMemo(() => {
    const out: string[] = [];
    for (const p of phases ?? []) if (p.type === "thinking") out.push(p.text ?? "");
    return out;
  }, [phases]);

  // ★ [T-430-pc] 以**正文**为轮次归组：（过程组）→ 正文 →（过程组）→ 正文 …
  //   组内计数（思考段数 / 逻辑工具调用次数）也在纯函数里算好；`eventOf` 与渲染取
  //   tool 事件同一份判据（流式段自带 event；历史骨架按 phaseRef 查 phases）。
  const blocks = useMemo(
    () =>
      groupSegmentsByContent(segments, {
        eventOf: (seg) =>
          seg.event ??
          (typeof seg.phaseRef === "number"
            ? phases?.[seg.phaseRef]?.event
            : undefined),
      }),
    [segments, phases],
  );

  const lastIdx = segments.length - 1;
  return (
    <div data-testid="stream-segments" className="space-y-1">
      {blocks.map((block) => {
        const key = block.key;
        const expanded = openSegments.has(key);
        if (block.kind === "content") {
          const seg = block.seg;
          return (
            <div key={key} data-testid="stream-segment-content">
              <Markdown streaming={showCursor}>
                {stripReferencedImageUrls(seg.text, stripImageUrls ?? [])}
              </Markdown>
              {showCursor && block.index === lastIdx ? (
                <span
                  aria-hidden="true"
                  className="inline-block w-2 h-3 bg-current animate-pulse rounded-sm"
                />
              ) : null}
            </div>
          );
        }
        // ── 过程组：折叠成一行「思考 N 次 · 工具调用 M 次 ›」（有哪个显示哪个）─────────
        return (
          <div
            key={key}
            data-testid="stream-process-group"
            data-expanded={expanded ? "1" : "0"}
            className="text-xs text-fg-muted"
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => {
                toggle(key);
                // ★ 历史行首屏可能被剥了 thinking 明细 ⇒ 展开时按需补拉（T-175 链路）。
                if (!expanded && onExpandPhases) onExpandPhases();
              }}
              className="group/turn-process max-w-full px-0 py-1 flex items-center gap-1 text-left text-fg-muted hover:text-fg transition-colors"
            >
              <span className="font-medium">{formatProcessGroupLabel(block)}</span>
              {expanded && phasesLoading ? (
                <span className="opacity-70">（加载中…）</span>
              ) : null}
              <span
                className={`-ml-1 inline-flex h-4 w-4 shrink-0 items-center justify-center transition-transform duration-200 ease-out ${expanded ? "rotate-90" : ""}`}
              >
                <ChevronRightIcon className="w-4 h-4" />
              </span>
            </button>
            {/* ★ 折叠不创建 DOM —— 组内 thinking 行 / RichEventBubble 只在 expanded 时挂载。 */}
            {expanded ? (
              <div
                data-testid="stream-process-group-body"
                className="ml-1.5 pl-2.5 border-l border-border/40"
              >
                {block.indices.map((i) => {
                  const seg = segments[i];
                  if (!seg) return null;
                  const rowKey = segmentKeyOf(i);
                  const rowOpen = openSegments.has(rowKey);
                  if (seg.kind === "thinking") {
                    // 历史骨架没有 thinking 全文（服务端 T-418 只存 phaseRef）⇒ 从 phases 补；
                    // 首屏 include_phases=0 剥了 thinking ⇒ 没拉明细前 text="" ⇒ 不画预览。
                    const text =
                      seg.text.length > 0
                        ? seg.text
                        : (thinkingTexts[(seg.thinkingIndex ?? i + 1) - 1] ?? "");
                    return (
                      <SegmentThinkingRow
                        key={rowKey}
                        thinkingIndex={seg.thinkingIndex ?? 1}
                        text={text}
                        hasText={text.length > 0}
                        isOpen={rowOpen}
                        loading={!!phasesLoading}
                        canExpand={!!onExpandPhases}
                        onToggle={() => {
                          toggle(rowKey);
                          if (!rowOpen && onExpandPhases) onExpandPhases();
                        }}
                        onExpandPhases={onExpandPhases ?? null}
                      />
                    );
                  }
                  if (seg.kind !== "tool") return null;
                  // 行内折叠态只画一行摘要；展开才挂载 RichEventBubble（折叠不创建 DOM）。
                  // 过归一层：死类型 / 未知类型跳过（与 ExecutionTimeline 同口径，不渲 JSON 字面）。
                  const raw =
                    seg.event ??
                    (typeof seg.phaseRef === "number"
                      ? phases?.[seg.phaseRef]?.event
                      : undefined);
                  const norm = normalizeRichEvent(raw);
                  if (!norm.event) return null;
                  return (
                    <div
                      key={rowKey}
                      data-testid="stream-segment-tool"
                      data-expanded={rowOpen ? "1" : "0"}
                      className="px-2.5 py-1 text-xs text-fg-muted"
                    >
                      <button
                        type="button"
                        aria-expanded={rowOpen}
                        onClick={() => {
                          toggle(rowKey);
                          // ★ 与老样式一致：展开时才触发按需补拉（首屏 phases 可能没全文）。
                          if (!rowOpen && onExpandPhases) onExpandPhases();
                        }}
                        className="w-full flex items-center gap-1.5 text-left hover:opacity-80"
                      >
                        <span className="font-medium">工具 · {toolSummaryOf(norm.event)}</span>
                      </button>
                      {rowOpen ? (
                        <div className="mt-1" data-testid="stream-segment-tool-body">
                          <RichEventBubble event={norm.event} />
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

// ────────────────────────────────────────────────────────────
// Assistant bubble
// ────────────────────────────────────────────────────────────
function AssistantBubble({
  content,
  richEvents,
  isStreaming,
  recalled,
  recalledAt,
  onAction,
  createdAt,
  messageId,
  knowledgeRefs,
  quotedMessageId,
  quotedContent,
  phases,
  streamSegments,
  stripImageUrls,
  callTree,
  elapsedMs,
  toolCallCount,
  thinkingCount,
  onExpandPhases,
  phasesLoading,
  terminalReason,
  emptyReply,
  startedAt,
  finishedAt,
  stalled,
}: Pick<
  MessageBubbleProps,
  | "content"
  | "richEvents"
  | "isStreaming"
  | "recalled"
  | "recalledAt"
  | "onAction"
  | "createdAt"
  | "knowledgeRefs"
  | "quotedMessageId"
  | "quotedContent"
  | "phases"
  | "streamSegments"
  | "stripImageUrls"
  | "callTree"
  | "elapsedMs"
  | "toolCallCount"
  | "thinkingCount"
  // ★ [T-175] 展开时按需拉明细
  | "onExpandPhases"
  | "phasesLoading"
  | "terminalReason"
  | "emptyReply"
  | "startedAt"
  | "finishedAt"
  | "stalled"
> & { messageId: string }) {
  const showCursor = !!isStreaming;
  const hasRichEvents = !!richEvents && richEvents.length > 0;
  const hasCallTree = !!callTree && callTree.length > 0;
  const hasContent = !!content && content.trim().length > 0;
  const hasPhases = !!phases && phases.length > 0;
  // ★ [T-175] **有计数也算「有执行信息」** ——
  //   首屏服务端剥掉了 thinking 段 ⇒ 有些消息 `phases` 为空但 `thinkingCount > 0`
  //   ⇒ ⛔ 老判据（只看 phases）会让这类消息**整个气泡都不渲染**（连折叠区都没了）
  //   ⇒ 用户看不到「思考 N 次」⇒ 更没法点开去拉明细。
  const hasPhaseCounts =
    (toolCallCount ?? 0) > 0 || (thinkingCount ?? 0) > 0;
  const timeAgo = createdAt ? formatAgo(createdAt) : "";

  // ====== M2 2A P0-3 实时秒表 (对齐 web `MessageBubble.tsx:221-251`) ======
  // ★ R2-web (T-15): 耗时**优先**用服务端帧里的 `elapsedMs` (四要素之一, 权威值);
  //   本地时钟 (startedAt + now) 只作**兜底** —— 老服务端没有这个字段。
  // ⚠️ hook 必须挂在任何 early return 之前 (下面 recalled / 空内容会 return)。
  //
  // ★ [PC-20261207-05 · 阶段 5] **单定时器**：原先每个气泡各开一个
  //   `setInterval(…, 1000)` ⇒ 长会话里 N 条气泡 = N 个定时器 + N 次重渲染。
  //   现在时间由**父层** `ChatClockProvider` 统一 tick 并下发（`useChatNow`），
  //   气泡只消费、不再自建定时器。
  // ★ [PC-20260705 · 阶段 5 修正] 本组件**不**订阅时钟：
  //   以前每个气泡各自 setInterval ⇒ N 个定时器；但若在这里直接 useChatNow()，
  //   context 每秒变一次 ⇒ 长会话 N 个气泡每秒全部重渲染，比原来更糟。
  //   现在把「订阅」下沉到 `ExecutionTimerLive`（只在正在跑时挂载）⇒ 每秒只有 1 个
  //   小组件重渲染，历史气泡完全不参与。
  //
  // ★ [PC-20261207-07] 时间行（MiniMax 同款「共执行 1 分 14 秒 ›」）的三个判据：
  //   · `turnActive`  这一轮还在跑（流式中、没收到 finishedAt）⇒ 文案用「已执行」；
  //   · `hasTiming`   有没有可显示的耗时（服务端 elapsedMs 或本地 startedAt）；
  //   · `showTurnRow` 没有可展开内容时要不要也挂这一行 —— 用户要求「没思考也保持同一格式」。
  const turnActive = !!isStreaming && finishedAt == null;
  const hasTiming = startedAt != null || elapsedMs != null;
  const showTurnRow = hasTiming || turnActive;
  const expandable = hasPhases || hasPhaseCounts;
  // 已结束那一轮的最终秒数（**不订阅时钟**，纯计算）⇒ 只用来判「不足 1 秒整行不渲染」。
  const elapsedSecFinal = formatElapsed(
    false,
    startedAt ?? null,
    finishedAt ?? null,
    elapsedMs ?? null,
    null,
  );
  const hideTurnRow = shouldHideTurnProcess({
    hasTiming,
    isRunning: turnActive,
    elapsedSec: elapsedSecFinal,
    expandable,
  });
  const turnRow = (
    <ExecutionTimer
      isRunning={turnActive}
      hasTiming={hasTiming}
      startedAt={startedAt ?? null}
      finishedAt={finishedAt ?? null}
      elapsedMs={elapsedMs ?? null}
    />
  );

  // ====== ★ R2-PC (T-12): 终态分类 ⇒ 端侧表现 ======
  //   五类终态各有各的形态 (completed / cancelled / filtered / failed /
  //   upstream_lost) —— 判据只有 `sse/terminal.ts` 这一处 (端侧不另写一套)。
  //   `completed` 是常态 ⇒ 不额外标一行 (免得每条正常回复都挂个「已完成」)。
  const terminalView = isTerminalReason(terminalReason)
    ? presentTerminal(terminalReason)
    : null;
  const showTerminalBadge =
    terminalView != null && terminalView.form !== "answer";

  // A2-D4-06: 渲染前剥掉 user 已上传过的图引用 (不改原始 content)
  const markdownContent = stripReferencedImageUrls(content, stripImageUrls ?? []);

  // ★ [T-405-pc → T-423-pc] 有段且通过父层一致性闸就走交错视图
  //   （思考 → 正文 → 工具 → 正文，按帧到达顺序）。历史行有持久化段时也传；
  //   老消息 / 段正文不一致 ⇒ 不传 ⇒ 走原来的整段正文渲染，逐字不变。
  const showInterleaved = !!streamSegments && streamSegments.length > 0;

  if (recalled) {
    return (
      <div className="flex justify-start items-start gap-1.5">
        <RecalledPlaceholder
          side="assistant"
          recalledAt={recalledAt}
          createdAt={createdAt}
        />
        {/* assistant 菜单也在 (复制 / 保存到知识库) — 但 web 习惯 recalled 后整菜单不下.
            这边为统一, recalled 时 MessageMenu 自己不挂 (见 MessageMenu 的判定). */}
      </div>
    );
  }

  // 空 + 没事件 → 一般不渲染。
  //
  // ★ [PC-20261207-18] **但流式态例外**（对齐安卓「先渲染框架、流到了再填」）。
  //
  //   ## 原来为什么不对
  //
  //     这一行直接 `return null` ⇒ **整条气泡连 DOM 都不建** ⇒ 用户发完消息后
  //     屏幕上只有自己那条，AI 那边**什么都没有**，直到第一个内容帧到达才「蹦」出来。
  //
  //     顺带一个隐藏问题：下面 `isStreaming && !hasContent` 那个 `TypingDots` 分支
  //     **永远执行不到**（早 return 了）—— 它一直是死代码。
  //
  //   ## 安卓怎么做的
  //
  //     `sendInternal` 里就创建 `text=""` + `streaming=true` 的 assistant 行
  //     （`ChatDetailViewModel.kt:3697-3705`）⇒ 气泡框架**立刻**出现 ⇒ 流到了往里填。
  //     `LazyColumn` 的 key 从这一刻起就是 `neg-<stableOptimisticId>`，全程不变。
  //
  //   ## 现在的口径
  //
  //     · 流式中（`isStreaming`）⇒ **渲染空框架**（气泡容器 + TypingDots 占位），
  //       让用户立刻看到「AI 那边已经在工作了」；
  //     · 非流式 + 全空 ⇒ 仍然 `return null`（历史里不该有空气泡）。
  //
  //   ⚠️ 空框架里**不渲染** ExecutionTimeline / Markdown（没内容），只给 TypingDots。
  const hasAnyRenderable =
    hasContent || hasRichEvents || hasCallTree || hasPhases || hasPhaseCounts
    // ★ [T-399] 服务端把被停止那一轮正文清空后（terminalReason=cancelled），
    //   这一行只剩终态标记 ⇒ 也必须渲染，否则「已停止」徽章不可达。
    || emptyReply === true
    || showTerminalBadge;
  if (!hasAnyRenderable && !isStreaming) return null;

  return (
    <div className="flex justify-start items-start gap-1.5 w-full">
      <div className="w-full min-w-0 space-y-1">
        {/* chat-id-40: 引用块 (assistant 也可能引用 user 消息) */}
        {quotedContent ? (
          <QuoteReplyBlock
            content={quotedContent}
            from="user"
            messageId={quotedMessageId}
          />
        ) : null}

        {/* chat-id-12: 链路树卡片 (从 chunk.events 解析, 整棵树挂到气泡顶部) */}
        {hasCallTree ? <CallTreeCard nodes={callTree!} /> : null}

        {/* Markdown 正文 — ★ [T-405-pc · 2026-12-19] **去气泡**（对齐安卓 T-309-ui）：
            透明背景 + 无圆角 + 全宽裸文本；**只有 user 消息保留气泡**（`bg-primary`）。
            安卓同款判据见 `ChatDetailScreen.kt` 的 `Surface(color = … Transparent,
            shape = RoundedCornerShape(0.dp), Modifier.fillMaxWidth())`，内边距 4dp/6dp。
            ⛔ 旧的「风格 A」浅底卡片（`bg-bg-sunken` + `rounded-[20px]` + `px-4 py-3`）
               已按 T-405-pc 撤掉 —— 流式空框架也走这个容器，透明 ⇒ 不会出现空的有底框。
            时间戳仍在正文**内**的 footer 行 (web MessageBubble.tsx:494-510).
            ⚠️ 容器在「有正文 **或** 有 phases **或** 有富事件」时都渲染 —— 跟 web / 安卓一致:
               思考还没产出正文时, 时间线就已经可见 (web 的气泡容器无条件渲染).
            ★ [批 G8 · 2026-11-02] 加 hasRichEvents: 富事件挪进容器**内**后,
               「只有工具事件、没有正文」的消息也得有容器装它 (web 同款). */}
        {/* ★ [PC-20261207-18] 流式态即使**全空**也要渲染框架（对齐安卓「先出框架」）。
            否则用户发完消息后 AI 那边一片空白，直到第一个内容帧才「蹦」出来。 */}
        {hasAnyRenderable || isStreaming ? (
          <div
            data-testid="assistant-body"
            className="w-full text-foreground px-1 py-1.5 text-sm leading-relaxed"
          >
            {/* 空框架：只给 TypingDots 占位（没有内容，不渲染时间线与 Markdown）。 */}
            {!hasAnyRenderable && isStreaming ? <TypingDots /> : null}
            {/* A2-D4-02: 思考 / 工具时间线 (正文**上方**, 对齐 web MessageBubble.tsx:396-398).
                ★ [PC-20261207-07] 标题行现在是**执行时间**（MiniMax 同款），由 `turnRow` 传进来；
                  没有思考 / 工具时也照挂这一行（`showWhenEmpty`）⇒ 格式统一。
                ★ [T-405-pc] 过程行仍挂在正文上方、**结构不变** —— 交错段只替换它下面的正文区。
                ★ [T-430-pc] 交错视图生效时（`showInterleaved`）只留「共执行 X 秒」那一行
                  **纯文字**（`summaryOnly`：无按钮 / 无箭头 / 不展开明细）—— 用户 2026-12-20：
                  「每个正文直接都有一次这种折叠，**共执行 x 秒那里的展开就不用了**」。
                  ⚠️ 非交错视图 / 历史老消息 / 没有段的普通消息 ⇒ `showInterleaved=false`
                     ⇒ 这一支逐字不变（照样可展开）。 */}
            <ExecutionTimeline
              phases={phases ?? []}
              toolCallCount={toolCallCount}
              thinkingCount={thinkingCount}
              // ★ [T-175] 展开时按需拉明细（首屏不下载思考正文）。
              onExpand={onExpandPhases ?? null}
              loading={phasesLoading ?? false}
              summaryLabel={turnRow}
              showWhenEmpty={showTurnRow}
              hideSummary={hideTurnRow}
              summaryOnly={showInterleaved}
            />
            {showInterleaved ? (
              /* ★ [T-405-pc → T-430-pc] 以**正文为轮次**：（思考＋工具）→ 正文 →（思考＋工具）→ 正文 …，
                 每个过程组默认折叠成一行「思考 N 次 · 工具调用 M 次 ›」。 */
              <StreamSegmentsView
                segments={streamSegments!}
                phases={phases}
                showCursor={showCursor}
                stripImageUrls={stripImageUrls}
                // ★ [T-423-pc] 历史骨架里 thinking 只留引用 ⇒ 点开时按需补拉全文。
                onExpandPhases={onExpandPhases ?? null}
                phasesLoading={phasesLoading ?? false}
              />
            ) : hasContent ? (
              <>
                {/* ★ [PC-20261207-11] 流式气泡必须传 `streaming` —— 否则块切分每帧重切，
                    块结构（半截表格 / 未闭合围栏）持续翻转 ⇒ 视觉微抖。
                    ≥4000 字后每 512 字才重切一次；终态强制全量重切一次（对齐安卓）。 */}
                <Markdown streaming={showCursor}>{markdownContent}</Markdown>
                {showCursor ? (
                  <span
                    aria-hidden="true"
                    className="inline-block w-2 h-3 bg-current animate-pulse rounded-sm"
                  />
                ) : null}
              </>
            ) : null}
            {/* ★ [批 G9 · 2026-11-04] 富事件(工具过程)**不再**渲染在正文 ——
                统一收进上面的「思考 / 工具」折叠区 (安卓同款:
                ExecutionInfoContainer → PhasesList → ToolPhaseRow → RichBubbleList)。
                gaga 2026-11-04 反馈: 「这些 tool 的使用过程应该收纳到思考和工具这个
                子气泡里, 而不是直接在正文的地方显示」。
                ⚠️ 兜底: 极老数据(有 richEvents 却**没有** phases) —— 由下方 T-175 分支
                   转成 phases 后同样交给 ExecutionTimeline 渲染（不再直接渲在正文）。 */}
            {/* ★ [T-175] 修「思考/工具总结漏进正文」——
                老兜底分支 `hasRichEvents && !hasPhases` 把**所有**富事件
                （含 thinking / tool_done / 各类「总结」）直接渲在正文里，
                且**不受 ExecutionTimeline 的折叠控制** ⇒ 流式期间用户看到
                「上下文思考 / 工具调用结果总结」混在 assistant 正文；
                等终态后服务端 history 回来（带 phases）⇒ 走正常折叠路径
                ⇒ 这些内容「又没了」。这正是 gaga 报的 bug。
                ⇒ 改成：把缺 phases 的富事件**构造成 phases** 交给
                  ExecutionTimeline ⇒ 统一走折叠区（默认收起，点开才看）。
                ⚠️ 只在 `hasRichEvents && !hasPhases` 时才合成，正常路径逐字不变。 */}
            {hasRichEvents && !hasPhases && !showInterleaved ? (
              <ExecutionTimeline
                phases={richEventsToFallbackPhases(richEvents!)}
                toolCallCount={null}
                thinkingCount={null}
                summaryLabel={turnRow}
              />
            ) : null}
            {/* ★ [T-399] 「本轮没有内容」—— 服务端 done 帧明确说零产出
                （历史行来自 metadata.emptyReply）。跟安卓 chat_empty_reply_marker 同一句话；
                ⛔ 不编造正文、不落库文案，只在这里渲染提示。 */}
            {emptyReply === true ? (
              <div
                data-testid="empty-reply-marker"
                className="mt-1 text-[11px] text-amber-600"
              >
                本轮没有内容
              </div>
            ) : null}
            {/* ★ R2-PC (T-12): 终态标记 —— 只有「非正常完成」才显形。
                ⛔ 天眼 (filtered) 不是错误 ⇒ 用 warn 语气, 不弹红色报错。 */}
            {showTerminalBadge && terminalView ? (
              <div
                data-testid="terminal-badge"
                data-terminal={terminalView.reason}
                className={[
                  "mt-1 text-[11px]",
                  terminalView.tone === "danger"
                    ? "text-destructive"
                    : terminalView.tone === "warn"
                      ? "text-amber-600"
                      : "text-muted-foreground",
                ].join(" ")}
              >
                {terminalView.label}
              </div>
            ) : null}
            {/* ★ [PC-20261207-07] 秒表已上移成正文上方的时间行（`turnRow`）——
                这里只留「多久之前」。(原来这里还有 `共执行 Ns`，用户 2026-12-07 要求按
                MiniMax 的格式放到思考上面。) */}
            {timeAgo ? (
              <div className="mt-1 flex items-center gap-1 justify-start">
                <span className="text-[10px] text-muted-foreground">{timeAgo}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 流式态: 还没收到任何文字但有事件 → 显示占位 */}
        {/* ★ [PC-20261207-18] 原来的 `isStreaming && !hasContent …→ TypingDots` 挪进气泡**内部**了
            （见上面那个空框架分支）—— 放外面会多出一块不跟气泡对齐的孤立占位。
            现在气泡内部渲染，位置与 MiniMax / 安卓一致。 */}

        {/* ★ RC-5: 「未收到服务端回复」标注 —— 与安卓 `chat_turn_stalled_marker` 同款。
            ⛔ 只在 `stalled` 的行上出现 (续传接不回来 ⇒ 这一轮只到中断前);
              正常轮次 / 用户主动停止**不**标 (那是另一回事, 别混)。
            ⚠️ 文案取**共享层**那一份 (G-3: 一处真值) —— 安卓/web/PC 同一句话。 */}
        {stalled === true ? (
          <div
            data-testid="stalled-marker"
            className={[
              "mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-2 py-1",
              "text-xs text-amber-600",
            ].join(" ")}
          >
            {RESUME_FAILED_LABEL}
          </div>
        ) : null}

        {/* chat-id-9: assistant 也支持 knowledge_refs (server 暂未回传, 解析就位) */}
        {knowledgeRefs && knowledgeRefs.length > 0 ? (
          <ReferenceFold ids={knowledgeRefs} />
        ) : null}
      </div>

      {/* 阶段 8 — 消息 ⋮ 菜单 + 0.7.5 chat-id-27 TTS */}
      {onAction || hasContent ? (
        <div className="shrink-0 pt-1 flex flex-col items-center gap-1">
          {hasContent ? (
            <TtsButton content={content} disabled={isStreaming} />
          ) : null}
          {onAction ? (
            <MessageMenu
              role="assistant"
              messageId={messageId}
              content={content}
              createdAt={createdAt}
              isStreaming={isStreaming}
              onActionDone={onAction}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ────────────────────────────────────────────────────────────
// RecalledPlaceholder — 跟 web "已撤回了一条消息" 同款; 用户/助手共用
// ────────────────────────────────────────────────────────────
function RecalledPlaceholder({
  side,
  recalledAt,
  createdAt,
}: {
  side: "user" | "assistant";
  recalledAt?: string | null;
  createdAt?: string;
}) {
  // 用 recalledAt (撤回时间) 或 createdAt 显示相对时间; 都缺就退到空
  const ts = recalledAt || createdAt;
  const ago = ts ? formatAgo(ts) : "";
  const text =
    side === "user" ? "你撤回了一条消息" : "AI 撤回了一条消息";
  return (
    <div
      role="note"
      data-testid="msg-recalled-placeholder"
      className="rounded-[8px] bg-muted/60 text-muted-foreground border border-border px-3 py-1.5 text-xs italic flex items-center gap-1.5"
    >
      <span>{text}</span>
      {ago ? <span className="opacity-70 not-italic">· {ago}</span> : null}
    </div>
  );
}

// 相对时间 — 对齐 web MessageBubble.tsx:335-337:
//   formatDistanceToNow(new Date(createdAt), { addSuffix: true, locale: zhCN })
// 文案: 「大约 1 分钟前」/「大约 2 小时前」/「10月20日」
function formatAgo(iso: string): string {
  try {
    const t = new Date(iso);
    if (Number.isNaN(t.getTime())) return "";
    return formatDistanceToNow(t, { addSuffix: true, locale: zhCN });
  } catch {
    return "";
  }
}

// ────────────────────────────────────────────────────────────
// TypingDots — 流式"正在思考"占位
// ────────────────────────────────────────────────────────────
function TypingDots(): ReactNode {
  return (
    <div className="inline-flex items-center gap-1 px-3.5 py-2.5 rounded-md bg-bg-sunken text-fg-muted">
      <Dot delay={0} />
      <Dot delay={0.15} />
      <Dot delay={0.3} />
    </div>
  );
}

function Dot({ delay }: { delay: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block w-1.5 h-1.5 rounded-full bg-fg-muted"
      style={{
        animation: `gagaos-bounce 1s ease-in-out ${delay}s infinite`,
      }}
    />
  );
}

// ────────────────────────────────────────────────────────────
// 主入口
// ────────────────────────────────────────────────────────────

export const MessageBubble = memo(function MessageBubble(props: MessageBubbleProps & { messageId: string }) {
  // 0.7.5: 拆出新字段分别传递, 不走 spread (避免某些 React 版本把未知 prop 推到 DOM).
  const {
    knowledgeRefs,
    quotedMessageId,
    quotedContent,
    phases,
    // ★ [T-405-pc → T-423-pc] 交错段只给 assistant 用（流式 / 历史段共用这一条）⇒ user 气泡不接。
    streamSegments,
    stripImageUrls,
    callTree,
    isSystemNotice,
    noticeKind,
    noticeLabel,
    cardRef,
    cardRefMap,
    onCardRefClick,
    ...rest
  } = props;
  // ★ [T-288 · 2026-12-01] **机器回报信的渲染决策**（契约 §4.2 的三条判据顺序）。
  //
  //   ```
  //   ① card_ref 有值     → 渲染成 Cody 卡片（**最先判**）
  //   ② isSystemNotice    → 渲染成系统注记条（抬头 + 图标按 notice_kind）
  //   ③ 其它              → 普通气泡
  //   ```
  //
  //   ⚠️ ① 必须在 ② 之前 —— T-201 踩过这个坑：卡片转交走 `agent_message`
  //      ⇒ 会被系统注记分支先拦掉。
  //
  //   ⚠️ 正文由**服务端**写 ⇒ 端侧只**显示**，**绝不本地合成**（契约 §4.2）。
  if (cardRef) {
    // ★ [B9 · 2026-12-02] **真卡片渲染**（用户原话：「把 Cody Today 里的样式搬到
    //   user 发的消息里，只不过真实的上下文其实只是任务 ID，不过前端渲染的时候
    //   渲染的是完整的卡片内容」）。
    //
    //   上下文里只有卡片 ID ⇒ 端侧按 id 查 `GET /assistant/events` 的缓存
    //   （`lib/card-ref.ts` 的 `buildCardRefMap` / `resolveCardRef`，会话级缓存由
    //   `routes/ChatDetail.tsx` 维护并透传下来）。
    //   · 命中 ⇒ 渲染完整卡片（`CardRefBubble`，与聚合页视觉同源）
    //   · 未命中 ⇒ 保留**占位**（老行为，逐字不变）—— 缓存可能还没回来、
    //     或那张卡已被删除 ⇒ 不能让这一行凭空消失。
    const hit = cardRefMap ? resolveCardRef(cardRef, cardRefMap) : null;
    if (hit) {
      return (
        <div className="flex justify-center" data-testid="cody-card-notice">
          <div className="w-full max-w-[80%]">
            <CardRefBubble
              ev={hit}
              onClick={
                onCardRefClick ? () => onCardRefClick(hit) : undefined
              }
            />
          </div>
        </div>
      );
    }
    // ★ [T-199] 占位版 —— 缓存未命中时的降级（与改动前逐字一致）。
    return (
      <div className="flex justify-center" data-testid="cody-card-notice">
        <div className="max-w-[80%] rounded-lg border border-border bg-bg-sunken/60 px-3 py-1.5 text-xs text-fg-muted">
          Cody 卡片：{cardRef}
        </div>
      </div>
    );
  }
  if (isSystemNotice) {
    return (
      // ⚠️ testid 挂在**这一层**（渲染分支的宿主）——
      //   `test/pc-turn-identity.test.mjs` 的 E6 断言「系统注记要有自己的 testid」
      //   是对着 MessageBubble 源码查的（渲染层可断言）。
      <div className="flex justify-center" data-testid="system-notice">
        <MachineNoticeStrip
          text={rest.content}
          noticeKind={noticeKind}
          noticeLabel={noticeLabel}
        />
      </div>
    );
  }
  const bubbleProps = {
    ...rest,
    knowledgeRefs,
    quotedMessageId,
    quotedContent,
    phases,
    streamSegments,
    stripImageUrls,
    callTree,
  };
  return rest.role === "user" ? (
    <UserBubble {...bubbleProps} />
  ) : (
    <AssistantBubble {...bubbleProps} />
  );
});