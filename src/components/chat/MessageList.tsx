/**
 * components/chat/MessageList.tsx — 阶段 2 消息列表容器
 *
 * 渲染: 垂直堆叠 MessageBubble + 自动滚到底部 (仅在用户没主动向上滚时).
 *
 * 状态: messages[] + streamingAssistantId (谁在流式).
 *
 * 设计要点:
 *   - 流式期间持续追加 chunk 不抖动: 用 sticky 底部 + scrollIntoView({block: "end"})
 *   - 用户向上滚动 (滚到底距离 > 阈值) → 停止自动滚, 让用户自己看历史
 *   - 用户再滚到底 → 恢复自动滚
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageBubble } from "./MessageBubble";
import type { RichEvent } from "./RichEventBubble";
import type { MessageAction } from "./MessageMenu";
import type { CallTreeNode } from "./CallTreeCard";
import type { ExecutionPhase } from "./ExecutionTimeline";
// ★ [B9] `card_ref` 真渲染所需的缓存类型（纯逻辑层，零 import 可单测）。
import type { CardRefMap, CardRefEventLike } from "../../lib/card-ref";

export interface ChatMessageModel {
  id: string;
  /**
   * ★ [订正 28 · L-28r] **服务端那一行的真 id**（没有 ⇒ 用 `id`）。
   *
   *   「补充」那条（会话收件箱）渲染时用的是**合成 id** `supplement:<inbox_id>`
   *   （跟直播时插的那条**同一条** ⇒ 不重复显示）⇒ 而「撤回 / 删除」这类
   *   **要打服务端**的动作必须用**真 id** ⇒ 两者分开。
   */
  serverId?: string | null;
  role: "user" | "assistant";
  content: string;
  /** 服务端落库 metadata 字段 (image_urls / attached_file_ids / attached_files) */
  imageUrls?: string[];
  attachedFileIds?: string[];
  attachedFileNames?: Array<{ fileId: string; name: string }>;
  /** 流式累积的 rich events (tool_start / file / image / thinking / …) */
  richEvents?: RichEvent[];
  createdAt?: string;
  /** 阶段 8: 是否已撤回 (server listChatMessages 透传 recalled / recalled_at) */
  recalled?: boolean;
  recalledAt?: string | null;
  // ============== 0.7.5 ==============
  /** chat-id-9: server metadata.knowledge_refs */
  knowledgeRefs?: string[];
  /**
   * ★ v2 (契约订正 16): **轮次身份** (`tk_xxx`)。
   *   历史消息来自 `metadata.turnKey`; 流式行来自帧顶层的 `turnKey` ——
   *   两者是**同一个值** ⇒ 「本地流式行 ↔ 服务端那一行」可精确认亲 (空气泡根治)。
   */
  turnKey?: string | null;
  /**
   * ★ [T-040/T-044 · 2026-11-18] **这条消息的客户端身份**（ULID）——
   *   跟服务端那一行的 `client_msg_id` 对上。
   *
   *   ## 为什么必须带
   *
   *   端侧上屏时先落一条**乐观行**（本地立刻显示）⇒ 服务端那一行回来后要**认亲**，
   *   认上了才把乐观行**撤掉**（否则屏幕上两个 user 气泡）。
   *   ⇒ 老的判据是「**同内容**」⇒ **猜** ⇒ 用户问**两遍同一句**时会把乐观行提前撤掉
   *     （用户自己那条话「闪一下就没了」）。
   *   ⇒ 有 `clientMsgId` ⇒ **逐字相等**才是同一条（物理同一条，不是「看着像」）。
   *
   *   ⚠️ **必须从 history 映射里透传进来** —— 服务端 history 的 user 行**带**这个值
   *      （`yinian.service.js` 的 `client_msg_id`），端侧 `api.getHistory` 也**已经**解析了
   *      （`api.ts` 的 `clientMsgId`）⇒ **只差这一段映射** ⇒ 不带就永远认不上 ⇒ 重复气泡。
   */
  clientMsgId?: string | null;
  /**
   * ★ [2026-11-16] **这一行是不是「服务端投递的系统注记」**（不是用户说的话）。
   *
   *   服务端起轮（订正 30）时落了一条 `role='user'` 的消息行 ⇒ 光看 role 分不出来
   *   ⇒ 端侧靠 `metadata.source` / `metadata.skip_transcript` 认它（判据见
   *   `src/lib/sse/turn-identity.ts` 的 `isSystemNoticeMetadata`）⇒ 渲染成
   *   **系统注记**（居中浅色提示条），**不出现**用户消息专属操作。
   */
  isSystemNotice?: boolean;
  /**
   * ★ [T-288 · 2026-12-01] **机器信来源分类**（服务端 T-287 起写进 metadata）。
   *
   *   null = 老消息（服务端没写这个键）⇒ 渲染走原有兜底，**逐字不变**。
   *   六档：`claude_code` / `background_task` / `my_cody` /
   *   `other_cody_session` / `cron` / `machine_event`（降级档）。
   *   判据见 `src/lib/machine-notice.ts`。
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
  /** chat-id-40: server metadata.quoted_message_id / quoted_content */
  quotedMessageId?: string | null;
  quotedContent?: string | null;
  /** chat-id-20: 流式开始时间戳 ms (parent 用 useRef Date.now() 记) */
  streamingSince?: number | null;
  /** chat-id-11 / chat-id-20: server metadata.tool_total_ms */
  toolTotalMs?: number | null;
  /**
   * A2-D4-02 · 思考 / 工具时间线 (assistant 才有).
   * 数据源 = `routes/ChatDetail.tsx` 流式累积的 `chunk.reasoning` + tool 事件.
   */
  phases?: ExecutionPhase[];
  /** chat-id-12: call tree 节点 (parent 从 chunk.events 解析) */
  callTree?: CallTreeNode[];
  // ====== 重构轮 R2-web · 四要素的**服务端权威值** (T-15 / T-16 / T-17) ======
  /**
   * 服务端算的累计耗时 (ms) —— 四要素之一 (架构 §2.5)。
   *   - 有值 ⇒ 气泡里的「已执行 N 秒」**优先用这个** (不用本地时钟);
   *   - 没有 (老服务端) ⇒ 用本地时钟兜底 (streamingSince / startedAt)。
   */
  elapsedMs?: number | null;
  /**
   * 逻辑工具调用次数 (T-17) —— 四要素之一。
   *   - 有值 ⇒ ExecutionTimeline 的「工具 N 次」用这个 (**端侧不数帧**);
   *   - 没有 (老服务端) ⇒ 端侧按相位数组数 (兜底, 会虚高 —— 一次工具调用会产生多帧)。
   */
  toolCallCount?: number | null;
  /**
   * 逻辑思考段数 (T-16) —— 四要素之一。
   *   - 有值 ⇒ ExecutionTimeline 的「思考 N 次」用这个;
   *   - 没有 ⇒ 端侧数 (兜底)。
   */
  thinkingCount?: number | null;
  /**
   * 终态分类 (T-12): `completed` / `cancelled` / `filtered` / `failed` / `upstream_lost`。
   *   - 服务端没给 (老服务端) ⇒ 由端侧从 error.code / done.cancelled 推导。
   *   - `filtered` = 天眼命中 ⇒ 已渲染的 partial 正文**必须撤掉**。
   */
  terminalReason?: string | null;
  /**
   * 本轮开始时刻 (ms epoch) —— 本地时钟兜底用 (老服务端没有帧级 elapsedMs)。
   *
   * ⚠️ 服务端给了 `elapsedMs` 时**不用**它 (服务端值才是权威的)。
   */
  startedAt?: number | null;
  /**
   * ★ [2026-11-13] 本轮**结束**时刻 (ms epoch) —— 本地时钟兜底用。
   *
   *   ⚠️ 没有它的话，一轮结束后秒表会跳回 0（web `MessageBubble.tsx:251` 同款口径）。
   */
  finishedAt?: number | null;
  /**
   * ★ RC-5: 「**客户端放弃等一个不会来的结果**」—— 与安卓 `messages_local.stalled` 同款。
   *
   *   · `true` ⇒ 续传接不回来了 ⇒ 这一行的正文**只到中断前** ⇒ 气泡上标
   *     「未收到服务端回复, 以上为中断前的内容」。
   *   · ⛔ 与 `terminalReason` **不是一回事** (服务端权威的五类终态 vs 端侧状态)。
   */
  stalled?: boolean;
}

interface Props {
  messages: ChatMessageModel[];
  /** 当前正在流式的 assistant message id (本地临时 id), 用于 pulse 光标 + typing dots. */
  streamingAssistantId?: string | null;
  /**
   * A2-D4-06 · 当前 chat 中所有 user message 已上传过的 imageUrls 并集.
   * 透传给每条 MessageBubble 的 `stripImageUrls`: assistant 气泡渲染前把 AI
   * 回复里引用了 user 已发图的 markdown 片段整段去掉.
   * 不传 / 空数组 → 不过滤.
   */
  stripImageUrls?: string[];
  /**
   * 阶段 8: 消息动作回调 (复制 / 保存到 KB / 点赞 / 点踩 / 撤回 / 删除 / rerun).
   * parent (ChatDetail) 收到 ok=true 时调 queryClient.invalidateQueries
   * 刷新 history, 保证 server 端回流 (recalled / deleted_at 字段更新后
   * 占位气泡自动出现, 软删的行彻底从 list 消失).
   */
  onMessageAction?: (msg: ChatMessageModel, action: MessageAction, ok: boolean) => void;
  /**
   * ★ [B9 · 2026-12-02] **`card_ref` → 事件的缓存**（会话级，含标题/摘要/状态）。
   *
   *   上下文里只有卡片 ID ⇒ ChatDetail 独立拉 `GET /assistant/events` 建表后透传；
   *   命中渲染真卡片，未命中/未拉到 ⇒ 退回占位（老行为，逐字不变）。
   */
  cardRefMap?: CardRefMap | null;
  /** ★ [B9] 点整张卡片（跳详情 / 会话）；不传 ⇒ 卡片不可点（纯展示）。 */
  onCardRefClick?: (ev: CardRefEventLike) => void;
}

export function MessageList({
  messages,
  streamingAssistantId,
  onMessageAction,
  stripImageUrls,
  cardRefMap,
  onCardRefClick,
}: Props) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [autoFollow, setAutoFollow] = useState(true);

  // 自动滚到底 — 在 messages 改变时
  // 对齐 web MessageList.tsx:55-57 — `scrollIntoView({ behavior: "smooth" })`.
  // PC 的 autoFollow (用户上滚 80px 阈值停自动滚) 是 PC 增强 → 保留不动.
  useLayoutEffect(() => {
    if (!autoFollow) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, autoFollow]);

  // 用户滚动 → 判断是否处于"主动向上"  (阈值 80px)
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      // 阈值 80px: 距离 > 80 视为用户在看历史 → 停自动滚
      const sticky = distance < 80;
      setAutoFollow((prev) => {
        if (prev === sticky) return prev;
        return sticky;
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <div className="relative h-full">
      <div
        ref={scrollerRef}
        className="h-full overflow-y-auto p-4"
        aria-label="消息列表"
      >
        {/* 消息内容容器 — 对齐 web MessageList.tsx:79 `max-w-3xl mx-auto space-y-4` */}
        <div className="max-w-3xl mx-auto space-y-4">
          {messages.map((m) => (
            <MessageBubble
              key={m.id}
              // ★ [订正 28 · L-28r] 「撤回 / 删除」要打服务端 ⇒ 用**真 id**
              //   （`id` 可能是合成 id `supplement:<inbox_id>`）。
              messageId={m.serverId ?? m.id}
              role={m.role}
              content={m.content}
              richEvents={m.richEvents}
              imageUrls={m.imageUrls}
              attachedFileIds={m.attachedFileIds}
              attachedFileNames={m.attachedFileNames}
              isStreaming={
                !!streamingAssistantId &&
                m.id === streamingAssistantId &&
                m.role === "assistant" &&
                // ★ RC-5: `stalled` 的行**不是**在流式 ⇒ 不打 pulse 光标、不挂秒表
                //   「正在跑」态 (这一轮已经不等了)。
                m.stalled !== true
              }
              createdAt={m.createdAt}
              recalled={m.recalled}
              recalledAt={m.recalledAt}
              knowledgeRefs={m.knowledgeRefs}
              // ★ [2026-11-16] 系统注记（服务端投递的机器事件行）⇒ 渲染成居中提示条。
              isSystemNotice={m.isSystemNotice}
              // ★ [T-288 · 2026-12-01] 机器信来源分类 / 服务端抬头 / 卡片引用。
              noticeKind={m.noticeKind}
              noticeLabel={m.noticeLabel}
              cardRef={m.cardRef}
              // ★ [B9] 卡片真渲染所需的缓存 + 点击回调（会话级，由 ChatDetail 建）。
              cardRefMap={cardRefMap}
              onCardRefClick={onCardRefClick}
              quotedMessageId={m.quotedMessageId}
              quotedContent={m.quotedContent}
              phases={m.phases}
              stripImageUrls={stripImageUrls}
              callTree={m.callTree}
              // ★ R2-web: 四要素 (服务端权威) —— 透传给气泡, 端侧只渲染不推算。
              elapsedMs={m.elapsedMs}
              toolCallCount={m.toolCallCount}
              thinkingCount={m.thinkingCount}
              terminalReason={m.terminalReason}
              startedAt={m.startedAt}
              finishedAt={m.finishedAt}
              // ★ RC-5: 「未收到服务端回复」标注 (安卓同款 `stalled`)。
              stalled={m.stalled}
              onAction={
                onMessageAction
                  ? (action, ok) => onMessageAction(m, action, ok)
                  : undefined
              }
            />
          ))}

          <div ref={bottomRef} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}