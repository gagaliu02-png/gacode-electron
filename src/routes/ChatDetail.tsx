/**
 * routes/ChatDetail.tsx — Chat 详情 (SSE 流式核心；早期按「阶段 2」建、阶段 8 加重写)
 *
 * 数据流:
 *   - useQuery(["chats"], getChats)  ←→ 顶 Header 标题
 *   - useQuery(["history", id], () => getHistory(id))  ←→ 消息列表
 *   - useChatStream()  ←→ POST /yinian/sessions/:id/chat/stream
 *     （默认开启常驻订阅模式时走 sendNoStream 建轮 + GET /chat/subscribe 收帧）
 *
 * 流式 status:
 *   - 流式开启 → 本地流式行 id = stableLocalRowId(chatId, "assistant", anchor)
 *   - chunk.content 累积 → streamingContent
 *   - chunk.event / chunk.events → streamingEvents (含 approval_request)
 *   - isTerminalDone → 冻结本地内容(frozenAssistantRow) + clearLocalRow + 冻结行转正为本地历史
 *                       （★ [T-416-pc] 正常完成路径不再刷 history；服务端数据由异常路径
 *                         刷新回来后走 diffHistory 增量合并，避免排版跳动）
 *                       服务端行 id 通过 adoptLocalIds 继承本地行 id
 *   - isCancelFrame  → 冻结已输出正文 + terminalReason='cancelled' + 清行 (不调 ack, 已经在取消中)
 *                      ★ [T-402] A 口径：被取消这一轮若**零产出** ⇒ 不冻结（不留空气泡）
 *
 * 取消路径 (双带 intent, 走 lib/cancel.ts sendCancelDelete):
 *   - 用户按停止按钮 → abort() / sendCancelDelete(STOP_TURN)（只停当前这一轮）
 *   - 收到轮次终态 → ack ACK_DONE (finally 里, 互斥路径)
 *   - 组件卸载 → abort() 但不发取消意图 (让 gaclaw 跑完正常落库)
 *
 * 边界:
 *   - 输入附件入口统一收在 ChatInputBar 左侧 `+` 按钮 (gagaOS 2026-10-20 hotfix 2):
 *     点 `+` → PlusActionsSheet (6 项: image / document / emoji / knowledge / camera / template)
 *     → ChatDetail 自管 sheet / file input / emoji picker / knowledge sheet.
 *     ChatInputBar 只通过 ref 暴露 insertEmoji / addAttachment / focus.
 *   - 当前 chat 标题 来自 useChats 拿到的 chat.title (server 持久化)
 *
 * 阶段 8 (chat-id-1/13/14/15/16/17/18/19 P0):
 *   - chat-id-1 : Header ⋮ DropdownMenu (重命名 / 固定 / 删除) + ConfirmDialog
 *   - chat-id-13: ApprovalBanner sticky 在输入栏上方, SSE approval_request 累积
 *   - chat-id-14: 消息 ⋮ → recallMessage PATCH, 客户端 2 分钟窗口 UI 卡
 *   - chat-id-15: 消息 ⋮ → createLibraryItem(doc) (跟 web fallback 同款, server
 *                 还没专用端点 /messages/:id/save-to-kb, 文末报告 send-blocker)
 *   - chat-id-16: 消息 ⋮ → deleteMessage DELETE, 软删, ConfirmDialog 二次确认
 *   - chat-id-17: ⚠️ gagaOS 2026-10-19 新拍板 推翻之前 yes, **点赞 / 点砍**功能
 *                 整体删除 (server 端没 /messages/:id/feedback endpoint), 保留
 *                 复制 / 撤回 / 保存 KB / 删除 4 项 — 见 MessageMenu.tsx
 *                 (原第 5 项「重新生成」已于 2026-11-04 随 chat-id-19 一并删除)
 *   - chat-id-18: 消息 ⋮ → clipboard.writeText + toast
 *   - chat-id-19: ★ 2026-11-04 删除 —— 原「ChatInputBar 右侧三态按钮 (stop / rerun / send)」,
 *                 rerun 态会顶掉发送键 ⇒ 每轮答完输入框永远停在"重试"态。
 *                 判据 = web / 安卓 (都没这状态) ⇒ 右侧按钮回到 stop / send 两态。
 *
 * 0.7.5 ChatDetail P1 (f08e147) 增量:
 *   - chat-id-30: 知识库挂载 chip + KnowledgeAttachSheet; ChatInputBar 内置 📚 按钮
 *     选中 → handleKnowledgePick 推送 item.id 到 pendingKnowledgeRefs
 *   - chat-id-31: ModelChips 顶部 model 切换
 *     ★ [2026-11-12 · gaga 拍板] **已删** —— PC 端只有 gawen 一种模型,
 *       后端的模型切换不需要暴露到前端。
 *   - chat-id-33: autoTitleSession 800ms delay 触发 server LLM 标题 (gagaOS §⑤)
 *
 * gagaOS 2026-10-19 反馈 (0.7.5 hotfix):
 *   - §① ChatInputBar 重复 textarea 删除 (阶段 8 P0 + 0.7.5 P1 三 worker 撞改)
 *   - §② ChatInputBar 内置 image / document / emoji / knowledge, 不再依赖外部 sheet
 *   - §③ EmojiPicker 入口接入 ChatInputBar (复用 components/home/EmojiPicker.tsx)
 *   - §④ ChatDetail.tsx 独立附件按钮区删除 (leftSlot / PlusActionsSheet 全删)
 *   - §⑤ autoTitle 跨 chat firedRef reset 修复 (chatId 变化时清 ref)
 *   - §⑥ 点赞 / 点砍删除, MessageMenu 退到 4 项
 *
 * gagaOS 2026-10-20 反馈 (0.7.5 hotfix 2):
 *   - §A 撤销 §②③④ — 附件入口应统一收在 `+` 按钮, 不再 inline 塞入 ChatInputBar
 *   - §B 恢复 PlusActionsSheet (chat/PlusActionsSheet.tsx) 6 项:
 *     图片 (image) / 文档 (document) / 表情 (emoji) / 知识库 (knowledge) /
 *     拍照 (camera) / 模板 (template, electron 未实现 → toast)
 *   - §C ChatInputBar 只保留 1 个 `+` 按钮 → onPlusClick → ChatDetail 弹 sheet
 *   - §D ChatDetail 自管 EmojiPicker / KnowledgeAttachSheet open 状态
 *   - §E 文件格式明确列出 (image: jpeg/png/gif/webp/svg/heic/bmp;
 *     document: pdf/doc/docx/xls/xlsx/ppt/pptx/txt/md)
 *
 * M3 批次 (2026-10-26):
 *   - A2-D4-02: `chunk.reasoning` → `message.phases` (思考 / 工具时间线数据通路)
 *   - A2-D4-06: `userImageUrls` 并集 → MessageList → MessageBubble.stripImageUrls
 *   - C4-08: 轮次终态 (`isTerminalDone`) → 「AI 回复到达」系统通知
 *     (仅窗口不在前台时弹; 取消帧 / error 帧不弹)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteSessions,
  getChats,
  getHistory,
  loadOlderMessages,
  // ★ [T-175] 按需拉思考/工具明细（首屏不下载思考正文）。
  fetchMessagePhases,
  parsePhasesOnce,
  parseSegmentsOnce,
  renameChat,
  setSessionPin,
  autoTitleSession,
  createLibraryItem,
  getStreamState,
  getMessageByClientMsgId,
  submitApprovalDecisionOutcome,
  type ApprovalAction,
  type ChatMessage,
  type LibraryItem,
  type StreamState,
} from "../lib/api";
// ★ [B4 · PC 端补齐「我的 Cody」] 固定会话的标题判据 + 会话 id（深链兜底）。
import { getCodySession, listCodyEvents } from "../lib/cody-api";
// ★ [B9 · 2026-12-02] 会话里「交给 Cody 的卡片」⇒ 按 `card_ref` 查缓存渲染真卡片。
//   纯逻辑（建表/查表/分支判据）在 `lib/card-ref.ts`；卡片视觉与聚合页同源。
import { buildCardRefMap, type CardRefEventLike } from "../lib/card-ref";
import { parseCardTarget } from "../lib/cody-events";
import { codySessionTitle } from "../lib/cody-session";
import { useToast } from "../components/ui/Toast";
import { useChatStream } from "../lib/chat-stream";
// ★ [订正 32 · 2026-11-15] 会话级「一条流」常驻订阅（GET /chat/subscribe）。
//   ⛔ 纯增量：开关默认**开**（见 persistentStreamEnabled；`gacode:persistentStream=0` 才关）；
//     关掉或服务端 404/409 降级 ⇒ 老路径（start / attach / turn_started）逐字不变。
import { usePersistentSubscribe } from "../lib/chat-subscribe";
// ★ [T-447] 常驻订阅模式下「发消息后等首帧超时」兜底判据（纯函数，node 测试可直接跑）。
import {
  decideFirstFrameFallback,
  FIRST_FRAME_FALLBACK_MS,
  FIRST_FRAME_FALLBACK_MAX_ARMS,
} from "../lib/first-frame-fallback";
// ★ [2026-11-16] **轮次/消息的「发起方」判据**（web 是原件端 · PC 端逐字抄那一份）。
//   · `claimPersistentFrame` —— 常驻订阅路径**认领**帧顶层的 turnKey（问题 1 的修法）；
//   · `resolveTurnOrigin`   —— 这一轮是用户发起的还是服务端起的后台回报轮（问题 2）；
//   · `isSystemNoticeMetadata` —— 这一行是不是「机器投递」⇒ 渲染成系统注记（问题 3）。
import {
  claimPersistentFrame,
  emptyPersistentTurnState,
  isMachineTurnOrigin,
  readFrameOrigin,
  type PersistentTurnState,
} from "../lib/sse/turn-identity";
// ★ [T-052 · T-114] **按段序归位**（判据住在共享层 · web 是原件端 ⇒ PC 端逐字抄那一份）。
//   本机「切开」出来的段用**本机时钟**、服务端补写的注入行用**服务端时钟**
//   ⇒ 同毫秒谁大谁小看运气 ⇒ 「LLM 气泡跑到用户气泡上面」。
//   服务端给注入行写 `metadata.turnKey = tk_xxx#N`（段号锚点）⇒ 按段号定序。
// ★ [T-144] PC 专属排序口径（共享层 `src/lib/sse/**` 是 web/PC 逐字节共享 ⇒ 不改它）。
import { orderByTurnSegmentForPC as orderByTurnSegment } from "../lib/turn-segment-order";
// ★ [PC-20261207-16] 段号解析 —— 「同轮合成」只认**同段**（修复切段时 A1 被吞）。
import { parseTurnSegment } from "../lib/sse/merge-history";
// ★ [PC-20261207-19] **迟到帧闸**（对齐安卓 `decideLateFrame` / T-036）：
//   已收尾的行不许再被迟到内容帧写正文，但终态帧的收尾照常执行。
//   （判据在 `lib/sse/late-frame.ts`；★ [T-451-pc] 新轮首帧的例外在 `lib/foreign-turn.ts`。）
// ★ [T-451-pc] **「别的端发起的轮」的两个判据**（纯函数 · 可离线单测）：
//   · `shouldResetSubscribedTurn` —— 常驻订阅切轮时要不要复位 per-turn 渲染态；
//   · `decideSubscribedFrameWrite` —— 新轮第一帧不许被「迟到帧闸」整帧吞掉。
import {
  decideSubscribedFrameWrite,
  findTurnCid,
  sameTurnIdentity,
  setHasTurnIdentity,
  shouldResetSubscribedTurn,
  turnIdentityOf,
} from "../lib/foreign-turn";
// ★ [T-402] 「本轮有没有已产出内容」的判据（A 口径：点停止时没产出 ⇒ 不留空气泡）。
//   判据住在 lib（纯函数、可离线单测）⇒ 这里只接线。
import { shouldDropEmptyCancelledTurn } from "../lib/turn-output";
import { notifyAiReplyArrived } from "../lib/chat-notifications";
// ★ [订正 30 · 2026-11-15] 「服务端起轮了」的端内广播（观众侧）。
import { subscribeTurnStarted } from "../lib/turn-started";
import {
  isTerminalDone,
  isCancelFrame,
  isUserAbortError,
  sendCancelDelete,
  UserAbortError,
  type ChatChunk,
  type CancelIntent,
} from "../lib/cancel";
// ★ [P2-3′′ · 2026-11-17] P2 开关（「安全边界停止（软停）」+「看门狗分级/休眠抑制」）
//   ⚠️ 「停止」恒发 STOP_TURN（T-044；只停当前这一轮）⇒ `safeStop` 只作插话预留位；
//   ④ 看门狗三个开关默认全开；判据只有这一份。
import { readP2Flags, resolveStopIntent } from "../lib/p2-features";
// ★ [T-044] 渲染层诊断日志（落盘）.
import { diagLog } from "../lib/diag";
// ★ [P2-2 · 2026-11-17] 会话级 ack（「那条排队消息已被处理」）的形状。
import type {
  UserMessageProcessedEvent,
  UserRowCreatedEvent,
} from "../lib/session-events";
import {
  uploadAttachment,
  deriveUploadMode,
  type UploadMode,
} from "../lib/upload";
import { MessageList, type ChatMessageModel } from "../components/chat/MessageList";
import {
  ChatInputBar,
  type ChatInputBarHandle,
  type PendingAttachment,
} from "../components/chat/ChatInputBar";
// ★ [2026-11-14 · 订正 28 · W5] 会话收件箱（队列）+ 按钮状态机。
import {
  listInbox,
  flushInboxMessage,
  foldInboxMessage,
  interruptAndSendInboxMessage,
  consumeInboxMessage,
  deleteInboxMessage,
  listPendingWork,
  enqueueUserMessage,
  isUserLetter,
  type InboxAttachments,
  type InboxItem,
  type PendingWorkItem,
} from "../lib/session-inbox";
import { QueueBar, type QueueEntry } from "../components/chat/QueueBar";
import { BackgroundWorkBanner } from "../components/chat/BackgroundWorkBanner";
import type { LocalJobInfo } from "../../shared/types";
import { TERMINAL_BACKGROUND_STATUSES } from "../../shared/types";
import {
  PlusActionsSheet,
  type PlusActionKind,
  PLUS_ACTION_ACCEPT,
} from "../components/chat/PlusActionsSheet";
import { EmojiPicker } from "../components/home/EmojiPicker";
import { KnowledgeAttachSheet } from "../components/chat/KnowledgeAttachSheet";
import {
  StreamingErrorBanner,
  classifyStreamingError,
  type StreamingErrorKind,
} from "../components/chat/StreamingErrorBanner";
import { ApprovalBanner } from "../components/chat/ApprovalBanner";
// ★ 待审批列表的本机落点 (契约 L-21 / L-32a / L-32b / 任务书 P-6 / P-11 / P-12)。
//   `ApprovalRequest` 的**唯一定义**在 lib 里 —— 组件与页面都从这儿取,
//   ⛔ 不写第二份同型 interface (组件那份改成 re-export)。
import {
  addPendingApproval as appendPendingApproval,
  removePendingApproval as dropPendingApproval,
  loadPendingApprovals,
  savePendingApprovals,
  type ApprovalRequest,
} from "../lib/chat-pending-approvals";
// ★ [T-399] fold 乐观补充行的本机草稿（localStorage，按 sessionId 分键）——
//   服务端在工具边界才把补充写进 history，刷新窗口里靠这份草稿继续显示。
import {
  loadSupplementDrafts,
  saveSupplementDrafts,
  addSupplementDraft,
  removeSupplementDraft,
} from "../lib/chat-supplement-drafts";
// ★ 裁决结果的**纯分类** (契约 L-26 ~ L-30 / 任务书 P-14) —— 409 ⇒ conflict
//   (收卡不报错), 不是 error。抠成零依赖纯函数 ⇒ 断言脚本能在运行时验证。
import { classifyApprovalDecision } from "../lib/chat-approval-decision";
// ★ 契约判别联合 + 旧协议双写去重 (契约 L-14 ~ L-18 / 任务书 P-8 / P-9 / P-13)。
import {
  dedupeRichEvents,
  type RichEventBase,
} from "../lib/rich-events";
// ★ a4 契约 v1 · 交付物删除推送 —— 「顶层字段 `deletedDeliverables`」的帧解析。
//   ⛔ 不写第三份 SSE 帧解析器 —— 复用共享零件 `lib/chat-sse.ts` 的
//     `parseDeletedDeliverables` (只认顶层字段, 不碰游标)。
import { parseDeletedDeliverables } from "../lib/chat-sse";
// ★ [PC-阶段4 · 2026-12-07] **乐观屏身份合并（mergeKey upsert）** ——
//   「一条消息只有一个身份」的判据只在 `lib/optimistic-merge.ts`（零依赖、可断言）。
//   ⛔ 别处不许再写第二套「正文相等」的猜法。
//   注：`mergeContentNoRegress` / `planSettle` / `SETTLE_TIMEOUT_MS` 是纯函数与单测契约，
//   本阶段**未接进 ChatDetail**（终态撤行仍走既有 T-114/T-138 认亲+递增重试），
//   仅为未来收敛保留；此处只 import 实际接线用的 mergeKeyOf / upsertHistoryRow，避免死引用。
//   ★ [T-426-pc] `upsertHistoryRow` —— history 缓存按身份就地上的位置语义（user 行排在
//     本轮 assistant 行前面，不再一律 append 末尾）。
import { mergeKeyOf, upsertHistoryRow, promoteTurnToHistory } from "../lib/optimistic-merge";
// ★ [T-416-pc] history 增量合并：未变行复用旧对象引用（React.memo 才能真正跳过重渲染）。
import { diffHistory } from "../lib/history-diff";
// ★ [PC-20261207-12] **本地行的稳定 id**（对齐安卓 `stableOptimisticId`）。
//   原来流式行用 `streaming-<时间戳>-<随机>` ⇒ 终态换服务端行时 key 变化
//   ⇒ React 卸载重建 ⇒ Markdown 缓存失效 ⇒ 整块重新排版。
import { stableLocalRowId, assistantAnchorAfter, isLocalRowId } from "../lib/row-identity";
// ★ [T-452-pc] 「按需拉思考明细」的请求闸口（纯函数）：只有服务端真 id 才发那个请求。
import { canFetchMessagePhases } from "../lib/phases-request";
// ★ [PC-20261207-08 · P0] **同 id 只留一条** —— 列表身份的最后一道闸（对齐安卓
//   `MessageMerger.dedupeByIdKeepingRicher`：那边不兜会崩，React 不兜是两条气泡）。
import { dedupeByIdKeepingRicher } from "../lib/dedupe-by-id";
// ★ [2026-11-14 · 订正 28 · L-28r] **补充边界** —— 「这里插进来一条补充」。
//   ⛔ 判据与切法都在零依赖的 `lib/supplement-boundary.ts`（可被断言脚本直接跑）。
import {
  parseSupplementBoundary,
  planSupplementCut,
  supplementRowId,
  SUPPLEMENT_ROW_ID_PREFIX,
  type SupplementBoundary,
  type ClosedSegmentRow,
  type SupplementRow,
} from "../lib/supplement-boundary";
// =========================================================================
// ★ 重构轮 R2-web · 「端侧续传中枢」(src/lib/sse/) —— 唯一的一套轮次状态机
// ---------------------------------------------------------------------------
// 这个页面**不再自己发明**续传语义:
//   · 状态机 / 轮次记录 / seq 幂等 / 降级闭环 / 终态分类 —— 全部在 `src/lib/sse/` 里
//     (与 web / 安卓**逐字一致**的定稿版, PC 只抄不改)。
//   · 页面只做三件事: ① 把现实事件翻译成状态机事件 ② 把状态映射成 UI
//     ③ 提供端口 (网络 / 存储的实现)。
// =========================================================================
import {
  createEntryController,
  type StreamStateProbe,
} from "../lib/sse/entry";
import {
  appendServerThinking,
  emptyTurnRecord,
  type SsePhase,
  type TurnFrameLike,
  type TurnSummaryLike,
} from "../lib/sse/turn-record";
// ★ [T-405-pc] 流式期间的「思考 / 正文 / 工具」交错段 —— 纯渲染层（判据 + 单测在
//   `lib/stream-segments.ts`）。⛔ 段不进身份 / mergeKey / 落库；历史回放不消费它。
import {
  appendSegmentFrame,
  EMPTY_SEGMENT_STATE,
  type StreamSegment,
  type StreamSegmentState,
} from "../lib/stream-segments";
// ★ v2 帧信封 —— 宿主要把服务端的**显式 seq** 搬进帧里 (T-09 幂等主键, 缺陷 W-1)。
//   ⚠️ `seq-guard.ts` 是 `src/lib/sse/` 的定稿模块 —— 本文件**只 import, 不改**。
import { type SeqFrameLike } from "../lib/sse/seq-guard";
import {
  OUTPUT_FILTER_HIT_CODE,
  presentTerminal,
  readTerminalReason,
  isStreamNoTerminalError,
  // ★ RC-5: 「本端续传接不回来」帧的判据 + 文案 (共享层, 与 web 那份逐字节相同)。
  isResumeFailedFrame,
  readResumeStatusLabel,
  type TerminalReason,
} from "../lib/sse/terminal";
import {
  shouldRenderSnapshot,
  // ★ RC-5: 失败帧里带的**服务端快照** (契约订正 20: 键恒在, 值可为 null)。
  readServerSnapshot,
  type ServerSnapshotLike,
} from "../lib/sse/degrade";
// ★ RC-7 (F4): 断线重连**状态机** (退避 + 预算 + park + jitter) —— 共享层定稿,
//   web 与 PC 逐字节相同 (`src/lib/sse/reconnect.ts`)。
//   宿主层**只调**, 不自己写退避 (G-3: 一处真值)。
import {
  runReconnectFlow,
  sleepWithSignal,
  waitForSignal,
  type SignalTarget,
} from "../lib/sse/reconnect";
// ★ RC-12: 跨端并发提问 (409 TURN_ALREADY_RUNNING) ⇒ 不弹错 ⇒ 转跨端 attach。
//   判据在**共享层** (`../lib/sse/concurrent.ts`, 与 web 那份逐字节相同)。
import { readConcurrentTurnError } from "../lib/sse/concurrent";
// ★ 轮次记录的**存储端口实现** (PC 用 localStorage —— 选型理由见
//   `src/lib/turn-record-store.ts` 的文件头注释)。
import { turnRecordStore } from "../lib/turn-record-store";
// ★ a4 契约 v1 · 交付物可见性判据 (W-3 / H-1 / H-2 / H-3 / H-9) ——
//   判据只写一遍 (纯函数), 页面层只接线, ⛔ 不在 JSX 里 inline 判据。
import {
  filterDeletedDeliverableEvents,
  filterDeletedDeliverablePhases,
  // ★ [T-405-pc] 交错段里的工具事件也要过同一道「交付物已删除」判据（判据仍只写一遍）。
  isDeletedDeliverable,
} from "../lib/deliverable-visibility";
// ★ a4 契约 v1 · 「已删除交付物」集合的本机落点 (W-2 / H-5 / H-6)。
import {
  pruneDeletedDeliverables,
  readDeletedDeliverables,
  recordDeletedDeliverables,
} from "../lib/deliverable-deleted-store";
// ★ 当前登录用户 —— 交付物集合**按用户隔离** (H-6)。
import { useAuth } from "../lib/auth";
// ★ 跟进控制器 + 游标决策 (契约 L-33 / L-34 / L-58 / L-60)。
import {
  createFollowController,
  decideAttachCursor,
  type FollowController,
} from "../lib/sse-follow";
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../components/ui/DropdownMenu";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { Input } from "../components/ui/Input";
import { Button } from "../components/ui/Button";
import { MoreIcon, PlusIcon } from "../components/ui/Glyphs";

// 0.7.5 ChatDetail P1 增量 — 新组件
import { ChatTopBanner } from "../components/chat/ChatTopBanner";
// ★ [T-335-pc] **会话内的两个面板容器**（工作区 / 侧边栏）。
//   ⚠️ 面板是**绝对定位贴右侧**的浮层（不是聊天列的 flex 兄弟）——
//     聊天列的根节点结构因此保持官方 1.0.7 的原样，见下方「回归修复」注释。
//   状态按 session 隔离，账本在 `lib/session-panel-store.ts`（面板组件自己订阅）。
//   ⛔ `/browser` 旧路由**保留不动**，浏览器还没迁进侧边栏面板。
import { SessionPanelToggles } from "../components/chat/panels/SessionPanelToggles";
import { WorkspacePanel } from "../components/chat/panels/WorkspacePanel";
import { SidebarPanel } from "../components/chat/panels/SidebarPanel";
// ★ [T-335-pc · 回归修复 2026-12-08] 根节点要给「开着的面板」让出右侧宽度
//   ⇒ 这里需要读面板账本（第一阶段那句「本文件不需要为此加任何 hook」已作废）。
import { useSessionPanels } from "../lib/use-session-panels";
// ★ [T-335-pc · 第三阶段 2026-12-08] **任务进度**（`todo_updated` 富事件）落账 ——
//   按 session 隔离，工作区面板的「任务进度」tab 订阅它。
//   ⚠️ 服务端 `gaclaw` 暂时不产出这个事件（没有 `todowrite` 工具）⇒ 平时不会有写入。
import { setTodos as setSessionTodos } from "../lib/session-todo-store";
// ★ [T-040 · 2026-11-18] **消息的客户端身份**（ULID）—— 随请求发给服务端 ⇒ 服务端幂等去重.
import { generateClientMsgId } from "../lib/client-msg-id";
import type { CallTreeNode } from "../components/chat/CallTreeCard";
import type { ExecutionPhase } from "../components/chat/ExecutionTimeline";
import type { SlashCommand } from "../components/chat/SlashMenu";
import {
  HOME_FIRST_MESSAGE_KEY,
  HOME_ATTACHMENTS_KEY,
  type HomeAttachments,
} from "./Home";

// 标签 id — 临时 assistant message 用, server 真 messageId 回来后替换

// =========================================================================
// RC-7 · 重连的「恢复信号」事件源
// -------------------------------------------------------------------------
//   共享层 (`src/lib/sse/reconnect.ts`) ⛔ 不许 import window ⇒ 事件源由宿主层传进去。
//   · `online`            —— 网络回来了 (window)
//   · `visibilitychange`  —— 页面回到前台 (document; 注意它在 document 上, 不在 window 上)
//   共享层另外用 `accept` 过滤掉「切到后台」那一次 visibilitychange。
// =========================================================================
const reconnectSignalTarget: SignalTarget = {
  addEventListener(type, listener) {
    if (type === "visibilitychange") {
      document.addEventListener("visibilitychange", listener);
    } else {
      window.addEventListener(type, listener);
    }
  },
  removeEventListener(type, listener) {
    if (type === "visibilitychange") {
      document.removeEventListener("visibilitychange", listener);
    } else {
      window.removeEventListener(type, listener);
    }
  },
};

/**
 * ★ 重构轮 R2-web (T-16) —— **端侧不再合并 thinking**。
 *
 * ⛔ 原来这里有个 `mergeThinkingPhase` (相邻 thinking 就地拼接) —— **删掉了**:
 *   「该合成几条」是**服务端**的决定 (v2 落库的 `phases_json` 已是合并形态),
 *   端侧再合并一次 = 把服务端刻意分开的思考段粘回去 ⇒ 「思考 N 次」次数漂移
 *   (gaga 真机截图证据: 🧠 思考 20 次 · 工具 0 次)。
 *   ⇒ 累积层**原样各占一条**; 合并只发生在**渲染层**的那一处兼容分支
 *     (`src/lib/sse/turn-record.ts` 的 `renderPhases`, `authoritative=false` 时才合并;
 *      ⚠️ 兼容分支待下线 R5 —— 老服务端 v1 的 raw 数据靠它兜)。
 *
 * ⚠️ 老服务端 (v1) 下 `renderPhases` 的兼容分支会把相邻 thinking 合成一条 ⇒
 *   观感与删掉之前**一致** (不合并的话, 一次思考被切成 N 条短句)。
 */

// ────────────────────────────────────────────────────────────
// ★ 适配层 (G-3 一处真值) —— 宿主的 `ChatChunk` ↔ 状态机的 `TurnFrameLike`
//
//   `src/lib/sse/` 里的类型是**自包含**的 (不引宿主工程的 `RichEventBase`),
//   所以页面这一层要做**双向适配** —— 适配点集中在这三个函数里,
//   别的地方不许再出现第二份字段映射。
// ────────────────────────────────────────────────────────────

/**
 * toProbe —— 把服务端的 `stream-state` 响应适配成「端侧续传中枢」的探测形态。
 *
 * ⚠️ **v2 扩展键 (lastSeq / elapsedMs / toolCallCount / …) 老服务端一个都没有**
 *   ⇒ 一律 null ⇒ 上层走本地兜底 (契约 §2.3 兜底表)。
 */
function toProbe(state: StreamState): StreamStateProbe {
  return {
    reachable: true,
    running: state.running,
    canAttach: state.canAttach,
    turnKey: state.turnKey,
    lastEventId: state.lastEventId,
    pendingApprovals: state.pendingApprovals,
    // ── v2 扩展键: 老服务端没有 ⇒ null (上层走兜底) ──
    lastSeq: null,
    turnState: state.phase,
    upstreamAlive: state.running,
    snapshotAvailable: null,
    completeness: null,
    startedAt: null,
    elapsedMs: null,
    toolCallCount: null,
    thinkingCount: null,
  };
}

/**
 * toTurnFrame —— 把服务端的 `ChatChunk` 适配成「端侧续传中枢」的帧形态。
 *
 * ⚠️ 适配点集中在这里 (G-3 一处真值) —— `src/lib/sse/` 里的类型自包含,
 *   不引宿主工程的 `RichEventBase` (那个联合会随契约演进变化)。
 */
function toTurnFrame(chunk: ChatChunk): TurnFrameLike & SeqFrameLike {
  return {
    content: chunk.content ?? null,
    reasoning: chunk.reasoning ?? null,
    event: (chunk.event as unknown as Record<string, unknown>) ?? null,
    events: (chunk.events as unknown as Record<string, unknown>[]) ?? null,
    // ★ v2: 服务端显式发的轮次序号 (T-09 幂等主键)。
    //   ⚠️ 历史: web 的 `toTurnFrame` 曾经**漏了这一项** ⇒ 跳号判定在生产里永远不生效
    //     (帧没有 seq ⇒ 状态机只能按 SSE 游标判重复)。web 已在 R2-web′ 补齐,
    //     两端现在**逐字同款**。
    //   ★ 现在 `TurnFrameLike.seq` 是**必填** ⇒ 这里漏了**直接编译不过** (INV-1 由类型保证)。
    seq: chunk.seq ?? null,
    startedAt: chunk.startedAt ?? null,
    elapsedMs: chunk.elapsedMs ?? null,
    toolCallCount: chunk.toolCallCount ?? null,
    thinkingCount: chunk.thinkingCount ?? null,
    done: chunk.done ?? null,
    messageId: chunk.messageId ?? null,
    cancelled: chunk.cancelled ?? null,
    error: chunk.error ?? null,
    code: chunk.code ?? null,
    terminalReason: chunk.terminalReason ?? null,
  };
}

/**
 * toChatChunk —— 把「端侧续传中枢」的帧形态适配回宿主的 `ChatChunk`。
 *
 * ⚠️ 这是**反向适配** (toTurnFrame 的镜像) —— 状态机给的是自包含类型,
 *   渲染层要的是宿主类型 ⇒ 适配点集中在这里 (G-3 一处真值)。
 */
function toChatChunk(frame: TurnFrameLike & SeqFrameLike): ChatChunk {
  return {
    content: frame.content ?? undefined,
    reasoning: frame.reasoning ?? undefined,
    event: (frame.event as unknown as RichEventBase) ?? undefined,
    events: (frame.events as unknown as RichEventBase[]) ?? undefined,
    // ⚠️ `ChatChunk.seq` 是 **number** (跟 web 定稿版同一形状) ⇒ 字符串形态的
    //   seq 在反向适配里丢掉 (正向适配 `toTurnFrame` 原样保留)。
    seq: typeof frame.seq === "number" ? frame.seq : undefined,
    startedAt: frame.startedAt ?? undefined,
    elapsedMs: frame.elapsedMs ?? undefined,
    toolCallCount: frame.toolCallCount ?? undefined,
    thinkingCount: frame.thinkingCount ?? undefined,
    done: frame.done ?? undefined,
    messageId: frame.messageId ?? undefined,
    cancelled: frame.cancelled ?? undefined,
    error: frame.error ?? undefined,
    code: frame.code ?? undefined,
    terminalReason: frame.terminalReason ?? undefined,
  };
}

// 跟进控制器 —— 进程级单例 (状态按 sessionId 分键, 组件重渲染不影响)。
// 契约 L-58: 本机痕迹**只用于加速** (决定续传时带不带 `Last-Event-ID`),
// 「该不该接回」的判据**永远**是服务端的 `stream-state`。
const followController: FollowController = createFollowController();

/**
 * ★ 四要素的**服务端权威值** (架构 §2.5 / T-15 / T-16 / T-17) —— 流式期间的载体。
 *
 * ⛔ 端侧**只渲染不推算**: 服务端给了就用服务端的; 没给 (老服务端) 才走本地兜底
 *   (耗时落回本地时钟, 计数落回 `countPhases` 的兜底数)。
 */
interface StreamingTurnMeta {
  /** 服务端算的累计耗时 (ms)。 */
  elapsedMs: number | null;
  /** 逻辑工具调用次数 (端侧不数帧)。 */
  toolCallCount: number | null;
  /** 逻辑思考段数 (端侧不数帧)。 */
  thinkingCount: number | null;
  /** 终态分类 (T-12)。 */
  terminalReason: string | null;
  /** 轮次开始时刻 (服务端时钟) —— 本地时钟兜底用。 */
  startedAt: number | null;
}

const EMPTY_STREAMING_TURN_META: StreamingTurnMeta = {
  elapsedMs: null,
  toolCallCount: null,
  thinkingCount: null,
  terminalReason: null,
  startedAt: null,
};

// 附件上限 — 与 lib/upload.ts MAX_BYTES 对齐.
// uploadAttachment 的 size 校验是**同步 throw**, 不在 promise 链里, 所以调用点必须前置拦截.
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * ★ [订正 32] 「一条流」常驻订阅开关 —— **默认开**（2026-11-16 联调起，与 web / 安卓对齐）。
 *
 *   · 开（默认）：会话页建一条 GET /chat/subscribe 常驻 SSE（跨轮存活收帧）；
 *          发消息走 `X-Stream-Mode: none`（建轮不建流，帧回常驻流）；
 *          后台回报轮（服务端起轮）的帧也直接到常驻流 ⇒ 不再依赖通知流信号。
 *   · 关：老路径逐字不变（start 一轮一连接 + attach 接回 + turn_started 自动 attach）。
 *
 * ⚠️ 服务端回滚 / subscribe 返回 404/409 ⇒ 运行时**自动关**（见常驻 effect 的 onError）
 *    ⇒ 端侧退回老流程，无需发版。
 * 手动关：localStorage `gacode:persistentStream=0`（想退回老路径时用）。
 */
function persistentStreamEnabled(): boolean {
  try {
    if (typeof window === "undefined") return false;
    // ★ [订正 32 · 2026-11-16] **默认开**（与 web / 安卓对齐 —— 三端都直接走常驻订阅）。
    //   灰度期是「默认关 + localStorage=1 开」，联调开始后翻成「默认开 + localStorage=0 关」。
    //   ⛔ 显式设了 "0" 才关 ⇒ 运行时想退回老路径仍有一条路（不用发版）。
    //   ⛔ 服务端回滚 / subscribe 404/409 ⇒ 运行时自动关（见常驻 effect 的 onError）⇒ 退老流程。
    const v = window.localStorage?.getItem("gacode:persistentStream");
    if (v === "0" || v === "false" || v === "off") return false;
    return true;
  } catch {
    return true;
  }
}

// utils ─────────────────────────────────────────────────────
function extractImageUrls(msg: ChatMessage): string[] {
  return msg.imageUrls ?? [];
}
function extractFileIds(msg: ChatMessage): string[] {
  return msg.attachedFileIds ?? [];
}
function extractFileNames(msg: ChatMessage): Array<{ fileId: string; name: string }> {
  return msg.attachedFileNames ?? [];
}

/**
 * 从消息文本里提取 `@[library:id] title` 形式的 marker, 拿 id 列表.
 * 跟 web `src/app/(main)/chat/[id]/page.tsx:196-206` 同款实现 (同一正则),
 * 作用是当「用户直接在输入框里粘 marker」这条路径的解析入口 ——
 * 这类 id 用户没走过 LibraryPicker, 不在 pendingKnowledgeRefs 里.
 */
function extractKnowledgeRefIdsFromMessage(message: string): string[] {
  const ids: string[] = [];
  // `@[library:123] title` 或 `@[library:abc-uuid] 标题`
  const re = /@\[library:([^\]\s]+)\][^\n]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(message)) !== null) {
    if (m[1]) ids.push(m[1]);
  }
  return ids;
}

/**
 * 把 approval_request rich_event 抽成 ApprovalRequest。
 *
 * ⚠️ 审批身份**只**认 `pending_id` (契约 L-21 / 任务书 P-11):
 *   审批事件里的 `id` 是 **tool_use_id** —— 同一个工具调用可能对应多个 pending,
 *   拿 `id` 当身份会撞键 + 删错条。认不出 `pending_id` ⇒ **宁可不显示**,
 *   也不拿 `id` 冒充 (跟 web 定稿版 `chat/[id]/page.tsx` 的 `handleApprovalEvent` 同款)。
 *
 *   `pending_id` 的 snake / camel 两个别名已由归一层 (`lib/rich-events.ts`)
 *   解析好 ⇒ 这里只读 `pending_id` 一个字段。
 */
function toApprovalRequest(ev: RichEventBase): ApprovalRequest | null {
  if (ev.type !== "approval_request") return null;
  const pendingId = ev.pending_id;
  if (!pendingId) return null;
  const risk = ev.risk_level;
  return {
    // 用 pendingId 当 store 去重 key, 跟 web store.addPendingApproval 同款
    id: pendingId,
    pendingId,
    tool: ev.tool || "tool",
    title: ev.title || "需要你的授权",
    detail: ev.detail || undefined,
    riskLevel: risk === "high" || risk === "low" ? risk : "medium",
  };
}

// ────────────────────────────────────────────────────────────
// 从历史里拿最后一条 user 消息的 (text + attachments),
//   严格只读 server 端同步下来的字段. 历史里的 user message 必然有 serverId,
//   image_urls / attached_file_ids 都来自 metadata, 重发时同样能跑知识库知识图匹配.
//   (原为「重新生成」按钮服务; 那个按钮 2026-11-04 删除后, 留给**错误重试**兜底)
// ────────────────────────────────────────────────────────────
function reconstructLastUserSubmission(messages: ChatMessageModel[]): {
  text: string;
  attachments: PendingAttachment[];
} | null {
  // 从尾部往前找第一条 role=user 的
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    // ★ [订正 28 · L-28r] 「补充」那条（合成 id `supplement:<inbox_id>`）**不是**
    //   一条独立的提问 ⇒ 重试不许拿它当「上一条用户消息」⇒ 跳过。
    if (m.id.startsWith(SUPPLEMENT_ROW_ID_PREFIX)) continue;
    const text = m.content || "";
    const attachments: PendingAttachment[] = [];
    if (m.imageUrls) {
      m.imageUrls.forEach((url, idx) =>
        attachments.push({ url, name: m.attachedFileNames?.[idx]?.name ?? `图片 ${idx + 1}` }),
      );
    }
    if (m.attachedFileIds) {
      m.attachedFileIds.forEach((fileId) => {
        attachments.push({
          fileId,
          name: m.attachedFileNames?.find((n) => n.fileId === fileId)?.name ?? "附件",
        });
      });
    }
    return { text, attachments };
  }
  return null;
}

/**
 * ★ [2026-11-14 · 订正 28 · W5] 端侧**乐观**队列项。
 *
 *   服务端确认后（`inbox` 里出现同样内容）它就消失 ⇒ 用户只看见一条。
 *   服务端一直没确认 ⇒ 标 `unconfirmed`（灰）⇒ 用户能看见「这条可能没排上」，
 *   也能自己删掉（⛔ 不悄悄吞掉用户写的话）。
 */
interface LocalQueueEntry {
  /** 本地 id（`local:<时间戳>-<随机>`）；服务端 id 到位后由内容匹配换掉。 */
  id: string;
  /** 正文。 */
  content: string;
  /** 入列时刻（ISO）。 */
  createdAt: string;
  /**
   * 状态：送达中 / 服务端没确认 / **已被处理**（★ [P2-2] 服务端 ack 过了）。
   */
  state: "sending" | "unconfirmed" | "processed";
  /** 发出去的时刻（epoch ms）—— 用来判「多久没确认」。 */
  sentAt: number;
  /** ★ 附件（排队消息的附件**不丢**）—— 显示「📎 N 个附件」。 */
  attachments?: InboxAttachments | null;
  /**
   * ★ [P2-2 · 2026-11-17] 服务端给的**收件箱行 id**（= ack 帧里的 `inboxId`）。
   *
   *   ⚠️ **键是 `inboxId`，不是 `eventId`** —— 服务端的 `eventId` 是
   *   `"inbox_<id>"`（带前缀的稳定别名）⇒ 跟 ack 帧里的 `inboxId` **对不上**。
   */
  inboxId?: string | null;
}

/**
 * 队列轮询间隔（毫秒）。★ [T-183] 4000 → 8000。
 *
 * 这两个轮询（`inbox` + `pending-work`）打的是**服务端 HTTP**，在当前公网链路上
 * 每轮要 0.3~1.2s ⇒ 4 秒一轮等于持续占用连接、还拖慢首屏其它请求。
 * 8 秒仍能及时发现插队/后台回报，但把请求量减半。
 */
const QUEUE_POLL_MS = 8000;
/** 本机作业轮询间隔（毫秒）—— 纯本机 IPC，不走公网，保持原值。 */
const LOCAL_JOBS_POLL_MS = 5000;
/** 乐观队列项多久没被服务端确认 ⇒ 标「未送达」（毫秒）。 */
const QUEUE_UNCONFIRMED_MS = 8000;

/**
 * ★ [2026-11-14 · 订正 28] 队列项的**附件** ⇒ 正常发消息用的 `PendingAttachment[]`。
 *
 * ## 为什么是「原样取」
 *
 *   服务端（`bb46bd4`）把入队时的 `image_urls` / `attached_file_ids` **原样**存进收件箱行
 *   ⇒ 泵队列时**原样重发**即可（形态跟正常那条消息逐字一致）。
 *
 * ## ⛔ 端侧**不**解析签名 URL
 *
 *   签名 URL 有有效期 ⇒ 服务端在「这条消息真要发出去」那一刻才解析
 *   （fold 插入本轮 / 泵队列）⇒ 签名串**不该**在端侧或库里长期躺。
 */
function pendingAttachmentsOf(item: InboxItem): PendingAttachment[] {
  const att = item?.attachments;
  if (!att) return [];
  const out: PendingAttachment[] = [];
  // 文件名（服务端存了描述 ⇒ 气泡上能显示真名）。
  const names = new Map<string, string>();
  for (const f of att.files || []) {
    if (f && f.file_id) names.set(String(f.file_id), f.name || "");
  }
  for (const url of att.image_urls || []) {
    if (typeof url !== "string" || !url) continue;
    out.push({ url, name: "图片", mode: "image" });
  }
  for (const id of att.attached_file_ids || []) {
    if (!id) continue;
    const key = String(id);
    out.push({
      fileId: key,
      name: names.get(key) || "附件",
      mode: "document",
    });
  }
  return out;
}

/**
 * ★ [2026-11-14 · 订正 28] 这一条消息挂的**知识库条目 id**（跟正常发消息同款口径）。
 *
 * ## 三个来源（合并去重）
 *
 *   ① 用户本轮通过 KnowledgeAttachSheet 挂的（`pendingKnowledgeRefs`）
 *   ② 用户在输入框里直接粘的 markdown marker `@[library:id] title`（兜底）
 *   ③ **队列项带来的**（★ 服务端 `1bb8cd3`：排队期间挂的引用，出队那一刻要跟着发）
 *
 * ⚠️ 端侧**只传 id** —— atom 原文是服务端建轮时解析的（⛔ 端侧不解析、不存原文）。
 */
function collectKnowledgeRefs(
  text: string,
  mountedIds: string[],
  extraIds?: string[] | null,
): string[] | undefined {
  const markerIds = extractKnowledgeRefIdsFromMessage(text);
  const explicitIds = mountedIds;
  const queuedIds = Array.isArray(extraIds) ? extraIds : [];
  const seen = new Set<string>();
  const uniq = [...explicitIds, ...markerIds, ...queuedIds].filter((id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return uniq.length > 0 ? uniq : undefined;
}

export function ChatDetail() {
  const { id: chatId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // ★ a4 契约 v1 —— 「已删除交付物」集合**按用户隔离** (H-6):
  //   换用户登录 ⇒ 看到的是他自己那一份, 绝不串号。
  const { user } = useAuth();
  const userId = user?.id ?? null;

  const stream = useChatStream();
  // ★ [订正 32] 常驻订阅流（开关开才 start）。
  const persistentSub = usePersistentSubscribe();
  /**
   * 常驻模式此刻是否真的生效（开关开 + 服务端支持；404/409 ⇒ 自动回落老路径）。
   * ⚠️ [T-447] 写值必须走下面的 `setPersistentOn`（同步写 state + `persistentOnRef`）。
   */
  const [persistentOn, setPersistentOnState] = useState(false);
  /**
   * ★ [T-447] `persistentOn` 的 **ref 镜像**（同步写）。
   *
   *   `startStream` 是 useCallback，依赖数组里没有 `persistentOn` ⇒ 闭包里的
   *   state 过期 ⇒ onError 降级后仍走 `sendNoStream`（收不到帧的病根之一）。
   *   ⇒ 回调里读值一律走这个 ref；state 只留给渲染与 effect 守卫。
   */
  const persistentOnRef = useRef(false);
  /** 同步写 state + ref 的唯一入口。 */
  const setPersistentOn = useCallback((on: boolean) => {
    persistentOnRef.current = on;
    setPersistentOnState(on);
  }, []);
  /**
   * ★ [T-447] 重建常驻订阅的令牌 —— bump ⇒ 常驻订阅 effect 重跑
   *   （`persistentSub.start` 带 `persistentCursorRef.current` 原游标，服务端回放）。
   */
  const [subscribeEpoch, setSubscribeEpoch] = useState(0);
  /** 常驻流最后一次游标（重连/离开再回来补帧用）。 */
  const persistentCursorRef = useRef<string | null>(null);
  /** 常驻流帧交给渲染层的稳定引用（effect 里不重建，避免闭包过期）。 */
  const handleStreamChunkRef = useRef<
    | ((
        chunk: ChatChunk,
        rowPrefix: "streaming" | "attach",
        attachments: PendingAttachment[] | null,
      ) => void)
    | null
  >(null);
  /**
   * ★ [2026-11-16] **「我端侧发起过」的轮次身份集合**。
   *
   *   · 来源 ①：`sendNoStream`（建轮不建流）的 JSON 应答里的 `turnKey`
   *     —— 服务端建轮那一刻就把它给了（比第一帧早）。
   *   · 来源 ②：发起流路径的 `onTurnKey` 回调（响应头 `x-turn-key`）。
   *
   *   ⚠️ **只存内存**（`useRef`）—— 不落持久化（判据见 `lib/sse/turn-identity.ts`）。
   *   ⚠️ 这个集合是「origin 判定」的**唯一**依据：常驻流里用户提问轮和后台回报轮
   *     长得一模一样 ⇒ 靠「帧的 turnKey 在不在这个集合里」区分。
   */
  const ownTurnKeysRef = useRef<Set<string>>(new Set());
  /**
   * ★ [2026-11-16] **常驻订阅当前正在旁观的那一轮**（认领状态）。
   *
   *   · `turnKey` —— 这一轮的轮次身份（认领自帧顶层 ⇒ 老路径的「认领」修法搬到常驻流）；
   *   · `origin` —— 这一轮是**用户发起**的还是**服务端起的后台回报轮**；
   *   · `seq`    —— 切了几轮（旁观落点行的 id 唯一化用）。
   */
  const persistentTurnRef = useRef<PersistentTurnState>(
    emptyPersistentTurnState(),
  );
  /**
   * ★ [T-089] 常驻流「机器起轮 ⇒ 刷一次 history」的**同轮去重**表。
   *
   *   键：`${chatId}|${turnKey}` —— 手机端普通用户轮在常驻流里被反推判成
   *   `work_unit_result` 时，旧逻辑切轮刷一次、done 终态又刷一次 ⇒ 两次 history
   *   invalidate 叠在一起（用户看到整轮列表闪两次 / 顺序错乱）。
   *   ⚠️ 只在这里记「机器切轮刷新」这一路；终态帧那次刷新是必需路径，照常走。
   *   ⚠️ 切 chatId ⇒ 整表清空（跨会话身份不能复用）。
   */
  const machineHistoryRefreshRef = useRef<Set<string>>(new Set());

  // ══════════════════════════════════════════════════════════════════
  // ★ [2026-11-14 · 订正 28 · W5] **会话收件箱（队列）** + **按钮状态机**
  //
  //   契约：docs/design/async-work-unit-architecture-2026-11.md §3.6 / §3.7 / §3.8
  //
  //   · 队列条（「N 条排队中 ⌄」+「⤵ 插入本轮」）—— 数据源 = 服务端 `GET .../inbox`
  //   · 「⤵ 插入本轮」= fold = `POST .../inbox/:id/fold`（**不打断**当前轮；[T-139] 起
  //     「⏫ 立即发送」/ flush 按钮已取消）
  //   · 按钮形态 = ① 主 agent 轮次在不在跑（客户端已知）
  //             + ② 本会话有没有未完成的后台活（**服务端给** = `pending-work`
  //               + 本机作业表）
  //   · 「停止」= 只停当前这一轮（STOP_TURN，[T-044]）⇒ 产出丢弃；停后台活走
  //     BackgroundWorkBanner 的独立按钮（STOP_BACKGROUND）
  // ══════════════════════════════════════════════════════════════════

  /** 服务端队列（`state=held` 的行）。 */
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  /**
   * 端侧**乐观**队列项 —— 刚发出去、服务端还没确认的那几条。
   *
   * ⚠️ 为什么要有它：服务端把「轮次在跑时用户发消息 ⇒ 进队列」的那一步（W3-①）
   *   是**服务端**的事 ⇒ 端侧在拿到服务端的回执之前，只能**先摆出来**，
   *   否则用户点了「发送」什么反馈都没有（消息像是丢了）。
   * ⚠️ 服务端确认后（inbox 里出现同样内容）本项**自动消失** ⇒ 不重复显示。
   */
  const [localQueue, setLocalQueue] = useState<LocalQueueEntry[]>([]);
  /**
   * ★ [P2-2 · 2026-11-17] 服务端**已经处理掉**的队列项（ack 帧带来的 `inboxId` 集合）。
   *
   *   · 服务端在「那封信真的被取走/被消费」那一刻，往该 session 的**全部** socket
   *     推一帧 `{events:[{type:'user_message_processed', inboxId, processedAt}]}`；
   *   · 端侧据此把那条乐观行从「排队中」改成「已处理」（⛔ 别再让用户以为还没发出去）。
   *
   *   ⚠️ **键是 `inboxId`**（服务端收件箱行的 id）—— **不是** `eventId`
   *   （服务端的 `eventId` = `"inbox_<id>"`，带前缀 ⇒ 对不上）。
   */
  const [processedInboxIds, setProcessedInboxIds] = useState<Set<string>>(
    () => new Set<string>(),
  );
  /** 队列条是不是展开着（父组件持有 ⇒ 收起时不丢）。 */
  const [queueExpanded, setQueueExpanded] = useState(false);
  /** 服务端说的「本会话还有没跑完的后台活」。 */
  const [pendingWork, setPendingWork] = useState<PendingWorkItem[]>([]);

  // ══════════════════════════════════════════════════════════════════
  // ★ [T-175] **思考/工具明细按需加载**（首屏不下载思考正文）。
  //
  //   ## 为什么
  //
  //     思考正文单条可达几十 KB（服务端 `phases_json` 上限 64KB/条）
  //     ⇒ 首屏 100 条 = 几 MB 下载 + JSON.parse ⇒ 开长会话卡（真机反馈）。
  //     ⇒ 服务端在 `include_phases=0` 时**剥掉 thinking 段**（保留 tool 段 ⇒
  //       交付物卡片不受影响）⇒ 首屏只拿**计数**。
  //     ⇒ 用户点开折叠区 ⇒ 这里按 messageId 拉明细 ⇒ 回填。
  //
  //   ## 状态
  //
  //     · `phasesDetailCache` —— messageId → { phases, richEvents }（已拉过的缓存）；
  //     · `phasesLoadingIds` —— 正在拉的那些（防重复请求）。
  // ══════════════════════════════════════════════════════════════════
  /** 已按需拉到的明细（messageId → 解析结果）。 */
  const [phasesDetailCache, setPhasesDetailCache] = useState<
    Record<
      string,
      {
        phases: ExecutionPhase[];
        richEvents: RichEventBase[];
        /** ★ [T-423-pc] 从 /phases 端点一并取回的段骨架（含 thinking 段，首屏剥掉了）。 */
        segments?: StreamSegment[];
      }
    >
  >({});
  /** 正在拉明细的 messageId（防并发重复请求）。 */
  const [phasesLoadingIds, setPhasesLoadingIds] = useState<Set<string>>(new Set());

  /**
   * ★ [T-175] **按需拉某条消息的思考/工具明细**（用户点开折叠区时调）。
   *
   * · 拉到的明细**缓存**在 `phasesDetailCache` ⇒ 再展开同一条不再请求；
   * · 正在拉的 id 记在 `phasesLoadingIds` ⇒ 并发点两次也只发一个请求；
   * · 失败**静默**（不弹错）—— 明细拉不到不影响聊天（跟队列条同款降级）。
   */
  const loadPhasesFor = useCallback(async (messageId: string) => {
    // ★ [T-452-pc] **请求闸口**：只有**服务端真 id**才发这个请求。
    //   本地行（`local-assistant-…`）还没落库 ⇒ 拿它去请求 ⇒ 服务端把 :id 当
    //   BigInt 解析 ⇒ `SyntaxError: Cannot convert … to a BigInt` ⇒ 500
    //   （2026-12-23 真机事故：diag.log 三条 `[T-175] 拉思考明细失败`）。
    //   ⇒ 这里**静默**返回：不发请求、不重试、不弹错（明细拉不到不影响聊天）。
    //   ⚠️ 闸口在缓存读**之前** ⇒ 不合法的 id 既不进缓存也不进 loading 集合。
    if (!canFetchMessagePhases(messageId)) return;
    if (phasesDetailCache[messageId]) return;                 // 已拉过
    if (phasesLoadingIds.has(messageId)) return;              // 正在拉
    setPhasesLoadingIds((prev) => {
      const next = new Set(prev);
      next.add(messageId);
      return next;
    });
    try {
      const res = await fetchMessagePhases(messageId);
      const parsed = parsePhasesOnce(res.phases_json);
      // ★ [T-423-pc] T-418 的 `/phases` 端点目前只返完整 phases_json（不返 segments_json）
      //   ⇒ 段骨架沿用首屏那份（thinking 全文按 thinkingIndex 从这份 phases 取）。
      //   若服务端将来补了 segments_json，这里也会优先用它（按完整 phases 下标）。
      const persistedSegments = parseSegmentsOnce(res.segments_json);
      setPhasesDetailCache((prev) => ({
        ...prev,
        [messageId]: {
          phases: parsed.phases ?? [],
          richEvents: parsed.richEvents ?? [],
          segments: persistedSegments ?? prev[messageId]?.segments ?? [],
        },
      }));
    } catch (e) {
      console.warn("[T-175] 拉思考明细失败:", e);
    } finally {
      setPhasesLoadingIds((prev) => {
        const next = new Set(prev);
        next.delete(messageId);
        return next;
      });
    }
  }, [phasesDetailCache, phasesLoadingIds]);

  /** 本机的后台作业（老端没有这张表 ⇒ 空数组，不影响别的）。 */
  const [localJobs, setLocalJobs] = useState<LocalJobInfo[]>([]);
  /** 正在插队的那一条（防重复点）。 */
  const [flushingId, setFlushingId] = useState<string | null>(null);
  // ★ [T-118 · 段二/段三] 两个新动作各自的在途标记（防连点）
  const [foldingId, setFoldingId] = useState<string | null>(null);
  const [interruptingId, setInterruptingId] = useState<string | null>(null);
  /** 正在删除的那一条（防重复点 —— 删除请求在飞时按钮转「处理中」）。 */
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /** 正在停后台活（防重复点）。 */
  const [stoppingBackground, setStoppingBackground] = useState(false);

  // ────────────── 派生数据 ──────────────
  const chatsQuery = useQuery({
    queryKey: ["chats"],
    queryFn: getChats,
  });
  const currentChat = useMemo(
    () => chatsQuery.data?.chats.find((c) => c.id === chatId) ?? null,
    [chatsQuery.data, chatId],
  );

  // ★ [B4 · PC 端补齐「我的 Cody」] 「我的 Cody」固定会话的 id。
  //   `GET /assistant/cody/session` 幂等返回**每用户恰好一条**那条。
  //   ⚠️ 与侧栏 `AppShell` 用**同一个 queryKey** ⇒ React Query 自动去重、
  //      共享缓存 ⇒ 侧栏已经拉过的话这里**不再发请求**。
  //   ⚠️ `staleTime` 长 + 不随窗口聚焦重拉 ⇒ 不打扰服务端。
  //   ⛔ 失败不阻断渲染（`data` 为 undefined ⇒ 按普通会话处理）。
  const codySessionQuery = useQuery({
    queryKey: ["cody-session"],
    queryFn: getCodySession,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const codySessionId = codySessionQuery.data?.id ?? null;

  /**
   * ★ [B4] 顶栏标题 —— 「我的 Cody」会话显示**本地常量**「我的 Cody」。
   *
   *   ⚠️ 契约 §5.4：服务端 `title` 只作文档用途、**不渲染** ⇒ 命中 Cody 会话时
   *      不读 `session.title`（服务端那条叫「Cody 助理」，用户要看到的是「我的 Cody」）。
   *   ⚠️ 判据 = `kind === 'cody'` **或** id 等于 Cody 会话 id
   *      （深链直进时 `currentChat` 还没加载出来 ⇒ 只能靠 id 兜底）。
   */
  const chatTitle = useMemo(
    () => codySessionTitle(currentChat, codySessionId, currentChat?.title, chatId),
    [currentChat, codySessionId, chatId],
  );

  // ────────────── 消息列表 ──────────────
  const historyQuery = useQuery({
    queryKey: ["history", chatId],
    queryFn: () => getHistory(chatId!),
    enabled: !!chatId,
  });

  /**
   * ★ [T-156] **增量历史** —— historyQuery 首屏只有最近 100 条；
   *   `nextCursor` 非空 ⇒ 还有更早的，滚到顶 / 点「加载更早」才去取。
   *
   *   ## 为什么单独放 state 而不是塞进 query 缓存
   *
   *   historyQuery 会在终态 / 动作后被 `invalidateQueries` 重刷（几十处），
   *   重刷拿回来的仍是**最近 100 条** ⇒ 之前加载的老消息会被整批抹掉。
   *   ⇒ 把「已加载的老消息」单独存起来，按 server id 去重后 prepend 到基底上
   *     ⇒ 任意次 history 重刷都不丢老消息（session 1134 的教训）。
   */
  const [olderMessages, setOlderMessages] = useState<ChatMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderLoadingRef = useRef(false);
  const [olderScrollAnchor, setOlderScrollAnchor] = useState<{
    firstId: string | null;
    scrollHeight: number | null;
  } | null>(null);

  // 切会话 ⇒ 老消息缓存必须跟着清（否则 A 会话的老消息跑到 B 会话）。
  useEffect(() => {
    setOlderMessages([]);
    setOlderCursor(null);
    setLoadingOlder(false);
    olderLoadingRef.current = false;
    setOlderScrollAnchor(null);
  }, [chatId]);

  // history 首屏到齐 ⇒ 用它的 nextCursor 初始化增量加载游标。
  useEffect(() => {
    setOlderCursor(historyQuery.data?.nextCursor ?? null);
  }, [historyQuery.data?.nextCursor]);

  const loadOlder = useCallback(async () => {
    if (!chatId || olderLoadingRef.current || !olderCursor) return;
    olderLoadingRef.current = true;
    setLoadingOlder(true);
    try {
      const firstId = historyQuery.data?.messages?.[0]?.id ?? null;
      const scroller = document.querySelector<HTMLElement>('[aria-label="消息列表"]');
      setOlderScrollAnchor({
        firstId,
        scrollHeight: scroller?.scrollHeight ?? null,
      });
      const result = await loadOlderMessages(
        chatId,
        olderCursor,
        firstId ?? "",
      );
      if (result.messages.length > 0) {
        setOlderMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          // 跟首屏也去重（增量页可能带首屏最老那条 ⇒ 别显示两遍）。
          const initialIds = new Set(historyQuery.data?.messages?.map((m) => m.id) ?? []);
          return [
            ...result.messages.filter(
              (m) => !seen.has(m.id) && !initialIds.has(m.id),
            ),
            ...prev,
          ];
        });
      }
      setOlderCursor(result.nextCursor);
    } catch (err) {
      console.warn("[T-156] 加载更早消息失败:", err);
    } finally {
      olderLoadingRef.current = false;
      setLoadingOlder(false);
    }
  }, [chatId, olderCursor, historyQuery.data]);

  /**
   * ★ [2026-11-13] 一轮的**计时**（本地时钟兜底口径）。
   *
   *   · `startedAt`  —— 本轮开始（本地时钟，ms epoch）
   *   · `finishedAt` —— 本轮结束（ms epoch）；还在跑 ⇒ null
   *   · `elapsedMs`  —— 服务端给的权威值（直播帧目前**不带** ⇒ 一般是 null）
   *
   *   ⚠️ 为什么端侧要自己记：服务端**直播帧**没有 `elapsedMs`
   *     （unified-api `sseChunkFrames.js` 只发 content/reasoning/done/events），
   *     历史接口也不带 ⇒ 「执行时间」这个四要素之一，端侧只能靠本地时钟兜底
   *     （跟 web `page.tsx:1340` 的 `startedAt = Date.now()` 同款口径）。
   */
  interface TurnTiming {
    startedAt: number;
    finishedAt: number | null;
    elapsedMs: number | null;
  }

  /** 已完成轮次的计时 —— 按 `turnKey` 认亲（跨轮次不串）。 */
  const turnTimingRef = useRef<Map<string, TurnTiming>>(new Map());
  /** 最近完成的一轮（兜底认亲用：老服务端没有 turnKey 时）。 */
  const lastTurnTimingRef = useRef<{
    chatId: string | null;
    timing: TurnTiming;
  } | null>(null);

  /**
   * ★ [T-423-pc] 段骨架的**形状摘要**（不读正文全文，长消息 O(段数)）。
   *   只用于判断 `phasesDetailCache` 是否给这一行带来了可见变化：
   *   T-416 要求「diff 后无变化不更新」，不能因为重复点开就把旧模型换成新对象。
   */
  function segmentShapeOf(segments?: StreamSegment[] | null): string {
    if (!Array.isArray(segments) || segments.length === 0) return "";
    return segments
      .map((s) =>
        [
          s.kind,
          typeof s.text === "string" ? s.text.length : -1,
          s.thinkingIndex ?? "",
          s.phaseRef ?? "",
        ].join(":"),
      )
      .join(";");
  }

  /**
   * ★ [T-423-pc] 明细缓存是否让这一行**真的变了**。
   *
   *   - phases / richEvents：引用不同就算变（它们由 detailCache 一次性替换）；
   *   - segments：只在「更长」或「等长但形状不同」时算变；短骨架不覆盖已有段。
   */
  function phasedDetailChangesModel(
    detail: {
      phases: ExecutionPhase[];
      richEvents: RichEventBase[];
      segments?: StreamSegment[];
    },
    prev: ChatMessageModel,
  ): boolean {
    if (detail.phases !== prev.phases) return true;
    if (detail.richEvents !== prev.richEvents) return true;
    const nextLen = detail.segments?.length ?? 0;
    const prevLen = prev.segments?.length ?? 0;
    if (nextLen > prevLen) return true;
    if (nextLen !== prevLen) return false;
    return segmentShapeOf(detail.segments) !== segmentShapeOf(prev.segments);
  }
  // ── end T-423 detail comparator ──

  /**
   * ★ [T-416-pc] `baseMessages` 的上一版映射结果。
   *   `diffHistory` 判定「服务端行未变」时直接复用这里的 `ChatMessageModel`，
   *   跳过整段字段 map —— 否则即使 diff 命中，map 也会重新建对象，引用相等白做。
   */
  const historyDiffRef = useRef<{
    rows: ChatMessage[];
    models: ChatMessageModel[];
  }>({ rows: [], models: [] });

  // 服务端 history → 本地模型, isStreaming 标志由 streamingAssistantId 控制
  const baseMessages: ChatMessageModel[] = useMemo(() => {
    // ★ [T-416-pc] diff **必须在 map 之前**：未变行直接复用上一版映射好的模型，
    //   异常降级路径刷 history 时不再让所有气泡引用都变（排版跳动的根因）。
    const serverRows = historyQuery.data?.messages ?? [];
    const { rows, models: prevModels } = historyDiffRef.current;
    const { messages: mappedRows } = diffHistory(rows, serverRows);
    // 引用相等 = diff 判定未变 ⇒ 直接复用上一版映射好的模型，跳过整段字段 map。
    const reused = mappedRows.map((m, i) => (m === rows[i] ? prevModels[i] : null));

    // ★ [T-156] 已加载的老消息 prepend 在首屏前面（按 id 去重，防 history 重刷重复）。
    const initial = mappedRows;
    const initialIds = new Set(initial.map((m) => m.id));
    const raw = [
      ...olderMessages.filter((m) => !initialIds.has(m.id)),
      ...initial,
    ];

    const lastAssistantIdx = raw.reduce(
      (acc, m, idx) => (m.role === "assistant" ? idx : acc),
      -1,
    );
    const list: ChatMessageModel[] = raw.map((m, idx) => {
      // ★ [T-416-pc] 服务端行未变 ⇒ 复用上一版对象；注意 olderMessages 在前，
      //   偏移要按 prepend 后的下标算（服务端行从 raw.length - mappedRows.length 开始）。
      const serverIdx = idx - (raw.length - mappedRows.length);
      if (serverIdx >= 0 && reused[serverIdx]) {
        // ★ [T-423-pc] phasesDetailCache 是**端侧新状态**（不在 diff 签名里）：
        //   点开拉到完整 phases 后必须把新明细透传进模型，否则 `phases` /
        //   `segments` 仍是旧的 ⇒ 用户点开找不到思考全文（T-180 同类 bug）。
        //   ⚠️ 无缓存时用原引用（T-416 零重渲染不破坏）；有缓存才换那一条。
        const detail = phasesDetailCache[m.id];
        const prevModel = reused[serverIdx]!;
        if (!detail || !phasedDetailChangesModel(detail, prevModel)) return prevModel;
        return {
          ...prevModel,
          phases: detail.phases,
          richEvents: detail.richEvents,
          segments:
            (detail.segments?.length ?? 0) > (prevModel.segments?.length ?? 0)
              ? detail.segments
              : prevModel.segments,
        };
      }
      const timing =
        (m.turnKey ? turnTimingRef.current.get(m.turnKey) : undefined) ??
        (idx === lastAssistantIdx &&
        lastTurnTimingRef.current &&
        lastTurnTimingRef.current.chatId === chatId
          ? lastTurnTimingRef.current.timing
          : undefined);
      return {
        // ★ [订正 28 · L-28r] **补充那条** ⇒ 用合成 id `supplement:<inbox_id>`。
        //   · 服务端 flush 时写的那条 user 行带 `metadata.inbox_id`（api.getHistory
        //     已解析成 `m.inboxId`）⇒ 端侧算**同一个** id
        //   ⇒ 跟直播时插的那条**是同一条** ⇒ 刷新前后都只显示一遍（不重复）。
        //
        // ★ [PC-20261207-12] **本地行已在列表里 ⇒ 服务端行继承它的 id**（对齐安卓）。
        //
        //   ## 为什么必须这样做
        //
        //     React 的 key 是 `row.id`。流式行现在是稳定 id（`local-assistant-...`），
        //     而服务端行默认用服务端裸 id（`String(m.id)`）。终态换成服务端行时 key 变了
        //     ⇒ **卸载重建** ⇒ Markdown 缓存销毁 ⇒ 整块重新排版。
        //
        //     安卓的同款做法在 `YinianChatRepository.kt:909`：
        //       `val target = candidates.firstOrNull { it.id < 0L } ?: candidates.first()`
        //     —— 服务端字段**搬进本地那一行**，id 连续性不变。
        //
        //   ## 判据只认身份（`mergeKeyOf`），不认正文
        //
        //     `mergeKeyOf` 已有三套键（`supp:` / `cid:` / `tk:`），跟认亲用的是**同一份**判据。
        //     ⛔ 绝不拿「正文相同」去猜 —— 那是本仓反复踩过的坑。
        id: m.inboxId ? supplementRowId(m.inboxId) : m.id,
        // ★ [订正 28 · L-28r] 服务端那一行的**真 id**（撤回 / 删除要用它 ——
        //   上面那个 id 可能是合成 id `supplement:<inbox_id>`）。
        serverId: m.id,
        role: m.role,
        content: m.content,
        imageUrls: extractImageUrls(m),
        attachedFileIds: extractFileIds(m),
        attachedFileNames: extractFileNames(m),
        // chat-id-9: 知识库引用 id — api.getHistory 已从 metadata.knowledge_refs
        //   解析出来 (存的是 server 侧实际生效的 atom id).
        knowledgeRefs: m.knowledgeRefs,
        // ★ [T-044 · 2026-11-18] **客户端身份必须透传** ⇒ 认亲才精确（否则重复 user 气泡）。
        //   服务端 history 的 user 行带 `client_msg_id`（`yinian.service.js`），
        //   端侧 `api.getHistory` **已经**解析成 `m.clientMsgId`（`api.ts`）⇒ 只差这一段映射。
        //   ⚠️ 不带 ⇒ `historyHasSameUser` 里的 `m.clientMsgId` 永远是 undefined
        //      ⇒ 乐观行**永远撤不掉** ⇒ 屏幕上**两个 user 气泡**（PM 2026-11-18 报的）。
        clientMsgId: m.clientMsgId ?? null,
        createdAt: m.createdAt,
        recalled: m.recalled ?? false,
        recalledAt: m.recalledAt ?? null,
        // 历史消息的思考/工具时间线 (M5 批): api.getHistory 已把服务端 phases_json 解析成 ExecutionPhase[]
        // ★ [T-175] 首屏服务端剥掉了 thinking 段 ⇒ `m.phases` 只有 tool 段；
        //   思考**明细**等用户点开时按需拉（`loadPhasesFor`）⇒ 这里优先用缓存里的完整明细。
        //   ★ [T-180] 缓存键必须跟拉取/展开那一侧一致 —— 那边传的是
        //     `m.serverId`（= 本行 m.id，见上面的 `serverId: m.id`）；
        //     `ChatMessageModel.id` 对注入行却是合成 id `supplement:<inbox_id>` ⇒ 不能用它查缓存。
        phases: phasesDetailCache[m.id]?.phases ?? m.phases,
        // ★ [T-423-pc] 段骨架：首屏那份（无 thinking 全文）直接用；
        //   点开拉到完整段（含 thinking/tool 引用）⇒ 取**更全那份**，与上面的 phases 同源。
        segments:
          (phasesDetailCache[m.id]?.segments?.length ?? 0) > (m.segments?.length ?? 0)
            ? phasesDetailCache[m.id]?.segments
            : m.segments,
        // ★ 任务书 P-4 —— 历史消息的**富事件** (工具卡片 / 文件 / 图片 / 审批回执)
        //   也得还原出来, 否则刷新后历史里的工具卡片全没了。
        //   api.getHistory 已按 web 定稿版口径从 phases_json 里解析 (只认 type==="tool")。
        // ★ [T-175] 拉回来的完整明细里也有富事件 ⇒ 有缓存时用它（更全）。
        richEvents: phasesDetailCache[m.id]?.richEvents ?? m.richEvents,
        // ★ [T-175] 折叠态显示用的计数（服务端从完整 phases_json 数好给的）。
        thinkingCount: m.thinkingCount ?? null,
        toolCallCount: m.toolCallCount ?? null,
        // ★ v2 (契约订正 16): 这一行的**轮次身份** (metadata.turnKey) ——
        //   与流式行的 turnKey 同值 ⇒ 可精确判「是不是同一轮」。
        turnKey: m.turnKey ?? null,
        // ★ [2026-11-16]: 这一行是不是「服务端投递的系统注记」（判据在
        //   lib/sse/turn-identity.ts）⇒ 渲染成居中提示条，不是用户气泡。
        isSystemNotice: m.isSystemNotice ?? false,
        // ★ [T-288 · 2026-12-01] 机器信来源分类 / 服务端抬头 / 卡片引用 ——
        //   api.getHistory 已从 metadata 解析出来（口径见 lib/machine-notice.ts）。
        noticeKind: m.noticeKind ?? null,
        noticeLabel: m.noticeLabel ?? null,
        cardRef: m.cardRef ?? null,
        // ★ [2026-11-13] 这一轮的执行时间（本地时钟兜底）—— 气泡上的「共执行 N 秒」。
        startedAt: timing?.startedAt ?? null,
        finishedAt: timing?.finishedAt ?? null,
        elapsedMs: timing?.elapsedMs ?? null,
        // ★ [T-399] 历史行也要带终态标记 —— 刷新后仍能显示「已停止」/「本轮没有内容」。
        terminalReason: m.terminalReason ?? null,
        emptyReply: m.emptyReply,
        // ★ [T-400] 服务端 metadata.stalled ⇒ 历史行刷新后仍显示「未收到服务端回复」。
        stalled: m.stalled,
      };
    });
    // ★ [T-416-pc] 映射结果交给下一轮 diff 复用（服务端段从 offset 开始，olderMessages 不参与）。
    const serverOffset = raw.length - mappedRows.length;
    historyDiffRef.current = {
      rows: serverRows,
      models: mappedRows.map((_, i) => list[serverOffset + i]),
    };
    return list;
    // ★ [T-180] `phasesDetailCache` 必须进依赖 —— 否则「点开 → 拉到明细 → setState」
    //   只会让组件重渲染，这个 useMemo 却因依赖没变直接复用旧数组
    //   ⇒ 回填的 thinking 永远到不了气泡 ⇒ 用户点开只有工具记录（本次报障根因）。
    //
    // ★ [PC-20261207-12] 新增的四个依赖 —— `localIdForServerRow` 要从它们里找同身份的本地行。
    //   漏一个 ⇒ 服务端行拿不到本地 id ⇒ key 变化 ⇒ 卸载重建（白改）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyQuery.data, olderMessages, chatId, phasesDetailCache]);

  // 流式期间累积 (content + events). MessageList 用 streamingContent 渲染最后一条.
  const [streamingAssistantId, setStreamingAssistantId] = useState<string | null>(null);
  const [streamingContent, setStreamingContent] = useState("");

  // ══════════════════════════════════════════════════════════════════
  // ★ [T-175] 流式正文的 rAF 提交闸门（治「帧风暴卡黑屏」的端侧那半）。
  //
  //   ## 病根
  //
  //     服务端常驻订阅回放曾经**无上限**（session 1193 实证 82,976 帧）。
  //     虽然 React 18 的 createRoot 对原生 Promise 回调**已经自动批处理**
  //     （不是 8 万次渲染），但每帧仍然会构造一个新的 `prev + chunk.content`
  //     字符串 ⇒ 8 万次全串复制 ⇒ **O(n²)** ⇒ 渲染线程长期占满 ⇒ 黑屏。
  //
  //   ## 修法
  //
  //     帧到达只写 `streamingContentRef.current`（rope 拼接，amortized O(1)），
  //     用 `requestAnimationFrame` 把**同一帧内的所有 chunk** 合并成一次
  //     `setStreamingContent(ref.current)` ⇒ 每屏幕刷新周期最多一次提交。
  //
  //   ## 终态 / 切边界必须同步 flush
  //
  //     `flushStreamingContent()` 是**幂等**的：有 pending 才提交。终态帧、
  //     `applySupplementBoundary`、`clearLocalRow` 之前都必须调一次，
  //     否则最后一帧正文会留在 rAF 队列里没写入 ref 之外的 state。
  // ══════════════════════════════════════════════════════════════════
  // ★ [PC-P0 · 2026-12-07] 阶段 2 渲染止损：把 phases / events / turnMeta / waitingFirstFrame
  //   也纳入同一个 rAF 提交闸门。原先只有 content 走 ref+rAF，reasoning 每帧一次
  //   setStreamingPhases（长 thinking 109 帧 = 109 次列表重渲染），事件/meta 同理。
  //   现在所有流式 state 都先写 ref，rAF 里一次提交；终态/错误/取消/补充边界强制 flush。
  const streamingEventsPending = useRef(false);
  const streamingPhasesPending = useRef(false);
  const streamingTurnMetaPending = useRef(false);
  const waitingFirstFramePending = useRef(false);
  const flushRafRef = useRef<number | null>(null);
  const flushStreaming = useCallback(() => {
    if (flushRafRef.current != null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    setStreamingContent(streamingContentRef.current);
    if (streamingEventsPending.current) {
      streamingEventsPending.current = false;
      setStreamingEvents(streamingEventsRef.current.slice());
    }
    if (streamingPhasesPending.current) {
      streamingPhasesPending.current = false;
      setStreamingPhases(streamingPhasesRef.current.slice());
    }
    // ★ [T-405-pc] 交错段与 content / phases 走同一个提交闸门 ⇒ 同一帧里一起上屏，
    //   不会「正文到了、段还没到」而闪一下折叠形态。
    if (streamingSegmentsPending.current) {
      streamingSegmentsPending.current = false;
      setStreamingSegments(streamingSegmentsRef.current.segments);
    }
    if (streamingTurnMetaPending.current) {
      streamingTurnMetaPending.current = false;
      setStreamingTurnMeta({ ...streamingTurnMetaRef.current });
    }
    if (waitingFirstFramePending.current) {
      waitingFirstFramePending.current = false;
      setWaitingFirstFrame(false);
    }
  }, []);
  const flushStreamingContent = flushStreaming;
  const scheduleStreamingFlush = useCallback(() => {
    if (flushRafRef.current != null) return; // 同一帧只排一次
    flushRafRef.current = requestAnimationFrame(() => {
      flushRafRef.current = null;
      flushStreaming();
    });
  }, [flushStreaming]);
  // 卸载 / 切会话时清掉未提交的 rAF（否则可能把上一会话的正文写进新会话）。
  useEffect(() => () => {
    if (flushRafRef.current != null) cancelAnimationFrame(flushRafRef.current);
  }, []);
  /**
   * ★ [T-138] **终态冻结行** —— 终态帧到达时不撤本地内容，而是把它冻在这里，
   * 直到服务端 history 里同 turnKey 的行**正文到齐**才撤掉。
   *
   * ## 病根（真机 2026-11-24）
   * 服务端是**增量落库**：先落一个 `len=0` 的助手行，约 1.6s 后才 UPDATE 正文；
   * 而 PC 在终态帧就 `clearLocalRow()` ⇒ 本地那一份唯一的内容被删掉
   * ⇒ 2s 延迟刷新恰好在正文到达**之前**拉到空行 ⇒ 气泡内容突然消失
   * ⇒ 之后无人再刷 ⇒ 必须退出重进才拉得回来。
   *
   * ⇒ 安卓同款场景**不会闪**：它 done 时不清本地 Room 行，归并取**较长正文**，
   *   迟到的空服务端行盖不空本地行。这里把同样的思路搬到 PC：
   *   冻结行一直渲染，直到服务端行正文长度 ≥ 冻结行（= 正文到齐）才撤。
   */
  const [frozenAssistantRow, setFrozenAssistantRow] = useState<{
    id: string;
    /**
     * ★ [PC-20261207-10] **必须有 role** —— 这是身份判据的一部分，不是装饰字段。
     *
     * ## 病根（真机 2026-12-07 · session 1243「电脑在线状态查询」）
     *
     * `mergeKeyOf` 判助手身份的条件是 `row.role === "assistant" && row.turnKey`
     * （`lib/optimistic-merge.ts:79`）。而这个 state 原来**没有 role 字段**
     * ⇒ `mergeKeyOf(frozenAssistantRow)` **恒为 null**
     * ⇒ `historyHasSameAssistant` 走进 `: false` 分支 ⇒ **恒 false**
     * ⇒ 「按身份精确撤除冻结行」那条 effect **从来没有生效过**。
     *
     * 实测（补 role 前后对照）：
     *   冻结行（无 role）mergeKeyOf = null
     *   历史行             mergeKeyOf = tk:tk_4a3a47251e15d66f70e3e452
     *   ⇒ 能对上吗 = false
     *
     * ## 为什么"复杂轮次"更容易出事
     *
     * 没了身份判据，撤除只剩 T-138 那套按服务端历史的兜底。而服务端落库是
     * **节流**的（`snapshot.js`：每 2s **或** 每 20 帧，先到者）⇒ 带思考的轮次帧多
     * ⇒ 走 20 帧那档 ⇒ 反复 UPDATE，终态后 3/6/12s 拉历史时很容易拉到**半截正文**。
     */
    role: "assistant";
    content: string;
    richEvents: RichEventBase[];
    phases: ExecutionPhase[];
    /**
     * ★ [T-423-pc] 冻结行随流式段一起冻结 ⇒ 终态后屏幕上换冻结行时，不会
     *   因本地缓存没段而「啪」地掉回折叠形态（T-416 正常路径不刷 history）。
     *   注意：这里放段本身不是从 phases 反推；段只是按帧累积的副本。
     */
    segments?: StreamSegment[] | null;
    turnKey: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    elapsedMs: number | null;
    toolCallCount?: number;
    thinkingCount?: number;
    terminalReason?: string | null;
    /** ★ [T-399] done 帧明确说零产出 ⇒ 空正文也要渲染「本轮没有内容」。 */
    emptyReply?: boolean;
    /** ★ [T-399] 续传接不回来的标记 → 撤流式行后仍要留在冻结行上。 */
    stalled?: boolean;
  } | null>(null);
  /** ★ [T-399] 冻结行的 ref 镜像 —— 「二次冻结不倒退」要在同一 tick 里读到最新值。 */
  const frozenAssistantRowRef = useRef<typeof frozenAssistantRow>(null);
  useEffect(() => {
    frozenAssistantRowRef.current = frozenAssistantRow;
  }, [frozenAssistantRow]);
  // ★ 契约判别联合 (契约 §2) —— 流式富事件的类型是**冻结**的, ⛔ 不再是
  //   `Record<string, unknown>` (那样按 type 收窄就拿不到字段名检查)。
  const [streamingEvents, setStreamingEvents] = useState<RichEventBase[]>([]);
  // A2-D4-02 · 思考 / 工具时间线 (流式累积 chunk.reasoning + tool 事件).
  // 合并策略跟 web `chat/[id]/page.tsx:605-618` + 安卓 SsePipeline.WORK 一致:
  //   相邻 thinking chunk **就地拼接** (不是每 chunk 一条) —— 否则时间线会显示
  //   "思考 20 次" 的短句列表, 而不是 1 条完整思考链.
  const [streamingPhases, setStreamingPhases] = useState<ExecutionPhase[]>([]);
  // ★ [2026-11-14 · 订正 28 · L-28r] **补充边界** —— 本轮被「补充」切开的气泡。
  //
  //   ## 为什么要有它
  //   「用户在 agent 跑的时候补了一句话（插队）」⇒ 后端**不另起一轮**（同一 turn、
  //   同一把 SSE 流）⇒ agent 读到了补充并接着回答 ⇒ **功能是通的**，但**排版不对**：
  //   两段回答被并成**同一条** assistant 气泡，用户的补充排在它**下面**
  //   ⇒ 看起来像「补充是在补充后内容下面」（PM 2026-11-14 真机报障）。
  //
  //   ⇒ 收到 `supplementBoundary` 帧（顶层字段）⇒ ① 当前流式气泡**收尾**
  //     （正文/事件/阶段搬进这里）② 补充那条**按自己的角色**插进来
  //     ③ 续答进**新**的气泡 ⇒ 顺序 = [A1][补充][A2]。
  //
  //   ⚠️ 只放**本轮**的气泡；下一轮开始（`startStream`）/ 切会话 ⇒ 整组清掉。
  const [cutRows, setCutRows] = useState<(ClosedSegmentRow | SupplementRow)[]>(
    [],
  );
  /** ★ [T-399] fold 补充草稿的 ref 镜像（落盘 + hydrate 用，渲染仍走 cutRows 单一来源）。 */
  const supplementDraftsRef = useRef<SupplementRow[]>([]);
  /** 这一轮**被补充切开过**吗？（⇒ 终态帧要把最后一段也收尾成独立气泡） */
  const turnWasSplitRef = useRef(false);
  /**
   * ★ [PC-20261207-15] **上一轮被切开的气泡的暂存区**。
   *
   * ## 为什么需要它
   *
   *   原来新一轮开始就 `setCutRows([])`，但服务端切段行进 history 要等 3s/6s/12s
   *   的递增刷新 ⇒ 那段时间屏幕上 A1/补充/A2 **凭空消失**，然后才回来。
   *
   *   ⇒ 新一轮开始时把上一轮的 cutRows 挪到这里，让它们继续参与渲染；
   *     等 `adoptLocalIds` 能按身份认出服务端那几行之后，它们自然被
   *     `finalize` 的同 id 合并收掉 ⇒ 那时再从暂存区移除。
   *
   * ⚠️ 换会话时必须清空（见 reset effect）。
   */
  const retiredCutRowsRef = useRef<(ClosedSegmentRow | SupplementRow)[]>([]);
  /** 已经处理过的补充（收件箱行 id）⇒ 同一帧重放（重连 / 接回）不重复插。 */
  const handledSupplementIdsRef = useRef<Set<string>>(new Set());
  /** `streamingEvents` 的 ref 镜像（切气泡时要把当前事件搬进「已收尾」那一条）。 */
  const streamingEventsRef = useRef<RichEventBase[]>([]);
  // ★ v2 (契约订正 16): 本轮流式行的**轮次身份** (`tk_xxx`)。
  //   帧顶层的 `turnKey` (第一帧就有) ⇒ 与历史行的 `metadata.turnKey` 同值
  //   ⇒ 「本行 ↔ 服务端那一行」可**精确**判成同一轮 (空气泡根治点)。
  //   老服务端没有 ⇒ null ⇒ 回落老的启发式, 行为不变。
  const [streamingTurnKey, setStreamingTurnKey] = useState<string | null>(null);
  const streamingTurnKeyRef = useRef<string | null>(null);
  // ★ RC-5: 本轮「续传接不回来」了吗?
  //   ⛔ 与 `terminalReason` **不是一回事** (安卓同款 `messages_local.stalled`):
  //     `terminalReason` 是 T-12 的五类终态 (服务端权威);
  //     `stalled` 是「**我们不等了**」这个**端侧状态** ⇒ 气泡上标
  //     「未收到服务端回复，以上为中断前的内容」⇒ 用户看得见「没接回来」,
  //     而不是「界面卡住了」。⚠️ 服务端不提供对应字段 ⇒ 只在本次运行内保留
  //     （冻结行也带上），刷新后历史侧无法恢复；不做本地持久化，避免自建第二套真值。
  const [streamingStalled, setStreamingStalled] = useState(false);
  /** ★ [T-399] `streamingStalled` 的 ref 镜像 —— 冻结行要用最新值
   *   （`freezeLocalRow` 是 useCallback，闭包里的 state 会过期）。 */
  const streamingStalledRef = useRef(false);
  // ★ RC-12: 「本端现在正在旁观那一轮」吗?
  //   跨端并发提问时服务端 409 ⇒ 本端要么**已经在旁观** (这一轮是别的设备起的),
  //   要么**还没接** (那一轮是本端发出请求之后才起来的) ⇒ 只有后一种才需要再接一次。
  //   ⛔ 已经旁观着的时候**不许**再接一次 (同一 id 会多出一行 + 内容重复)。
  const attachLiveRef = useRef(false);
  // ★ RC-12: 「进场接回」的**重跑令牌** —— bump 一次 ⇒ 那条路径 (契约 L-57 / L-58)
  //   重跑一遍 (先问 stream-state, 在跑才接) ⇒ 跨端并发提问时转成「旁观者」。
  const [attachEpoch, setAttachEpoch] = useState(0);

  // ══════════════════════════════════════════════════════════════════
  // ★ [2026-11-14 · 订正 28 · W5] **出队（泵队列）** 的几个信号灯
  //
  //   规则（PM 拍板）：轮次自然结束 ⇒ 把队首那条当**普通消息**发出去
  //   ⇒ 发完调 `consume` 收掉 ⇒ 再看下一条。
  //   ⛔ 只有**发起那一轮**的客户端负责泵（别的设备只看得到队列 + 点 ⤵ 插入本轮）。
  // ══════════════════════════════════════════════════════════════════
  /** 这一轮是**本端发起**的吗？（旁观别人的轮次 ⇒ 不许泵队列） */
  const myTurnRef = useRef(false);
  // ★ [订正 30 · 2026-11-15] 本端**拥有**的那一轮属于**哪个会话**（null = 没有）。
  //   ⚠️ 不能拿 `myTurnRef` 当「本端正在跑自己那一轮」的判据 ——
  //     · 它**跨会话存活**（切会话不复位 —— ChatDetail 换会话**不重挂载**）;
  //     · 「用户喊停 / 切会话」那条路**不复位**它（见 :2306 的条件）;
  //     · 它也**分不出**「这一轮属于哪个会话」。
  //   ⇒ 「自动 attach」那个判据用**会话级**的这个（:2558 那段用）。
  const ownTurnSessionIdRef = useRef<string | null>(null);
  /** 本机的聊天流现在**占着**吗？（终态帧之后服务端还要等 ACK 才关流 ⇒ 有窗口） */
  const streamBusyRef = useRef(false);
  /** 泵队列正在跑（防重入）。 */
  const pumpBusyRef = useRef(false);
  /** 已经「当普通消息发出去」的队列项 id（⇒ 那一轮结束后调 consume 收掉）。 */
  const pumpedItemIdRef = useRef<string | null>(null);
  /** 服务端队列的 ref 镜像（泵队列的回调里要读最新的一份 ⇒ 闭包会过期）。 */
  const inboxItemsRef = useRef<InboxItem[]>([]);
  /** 泵队列函数本身的 ref（终态帧的处理函数定义在它前面 ⇒ 用 ref 绕开定义顺序）。 */
  const pumpQueueRef = useRef<(() => void) | null>(null);
  /** 刷队列的函数 ref（终态帧里要用来刷新队列条）。 */
  const refreshInboxRef = useRef<(() => Promise<void>) | null>(null);
  // ★ 四要素 (服务端权威值) —— 见模块顶部 `StreamingTurnMeta` 的说明。
  //   端侧**只渲染不推算** (T-15 / T-16 / T-17)。
  const [streamingTurnMeta, setStreamingTurnMeta] =
    useState<StreamingTurnMeta>(EMPTY_STREAMING_TURN_META);
  // onChunk 回调闭包里的 state 是**旧值** ⇒ 终态帧要拿「本轮完整正文 / phases」
  // 发通知 (C4-08) 必须走 ref 镜像.
  const streamingContentRef = useRef<string>("");
  const streamingPhasesRef = useRef<ExecutionPhase[]>([]);
  // ★ [T-405-pc → T-423-pc] 流式交错段的累积器（**只在渲染层用**：思考 / 正文 / 工具按帧到达顺序）。
  //   · 帧到达只写 ref（与 content / phases 同一套 rAF 提交闸门）；
  //   · `null` = 没有可用的交错视图（没开始流 / 正文被整份替换过）⇒ 气泡回落折叠形态；
  //   · ⛔ 不进 mergeKey；历史回放的段来自服务端 `segments_json`（T-418），不是这里的 ref。
  const streamingSegmentsRef = useRef<StreamSegmentState>(EMPTY_SEGMENT_STATE);
  const streamingSegmentsPending = useRef(false);
  const [streamingSegments, setStreamingSegments] = useState<
    StreamSegment[] | null
  >(null);
  // ★ 四要素的 ref 镜像 (state 闭包里拿到的是旧值 ⇒ 累积必须走 ref)。
  const streamingTurnMetaRef = useRef<StreamingTurnMeta>(
    EMPTY_STREAMING_TURN_META,
  );
  // ★ [2026-11-13] 本轮的**计时**（本地时钟兜底）—— 气泡上的「已执行 N 秒 / 共执行 N 秒」。
  //   流式行用它；轮次结束后把终值存进 `turnTimingRef` / `lastTurnTimingRef`，
  //   补回服务端历史行（终态帧后流式行会被撤掉 ⇒ 不补的话秒表会消失）。
  const [streamingTiming, setStreamingTiming] = useState<TurnTiming | null>(
    null,
  );
  // 计时 state 的 ref 镜像（onChunk 闭包里拿到的是旧 state ⇒ 必须走 ref）。
  const streamingTimingRef = useRef<TurnTiming | null>(null);
  /**
   * ★ [T-451-pc] **「常驻订阅刚切到一轮新轮」的一次性标记**。
   *
   *   切轮（`beginSubscribedTurn()`）与该帧的处理在**同一个 tick** ⇒ React state
   *   还没 flush ⇒ `handleStreamChunk` 闭包里的 `isStreaming` / `streamingTiming`
   *   仍是**上一轮**的值（上一轮收尾后 `finishedAt != null` 且没有流式行）
   *   ⇒ 迟到帧闸会把**新轮的第一帧正文整帧吞掉** ⇒ 新回复缺开头。
   *   ⇒ 切轮那一帧同步置 true ⇒ 该帧不做迟到帧判（下一帧自动恢复原口径）。
   */
  const subscribedTurnFreshRef = useRef(false);
  // C4-08: 通知标题 = 会话标题 (取不到 → 「新对话」), 同样走 ref.
  const chatTitleRef = useRef<string>("新对话");
  useEffect(() => {
    chatTitleRef.current = chatTitle;
  }, [chatTitle]);

  // A2-D4-06 · 本轮上传的图 URL (还没落进 history) ——
  //   新对话场景下首次发图的 URL 漏在 history 之外, AI 流里引用它时不会被剥.
  const [pendingUserImageUrls, setPendingUserImageUrls] = useState<string[]>([]);
  // ★ [批 G8 · 2026-11-02] 乐观上屏的用户行 —— 对标**安卓** (sendInternal 立刻写 user 行,
  //   REPLACE 策略) 与 **web** (发送后先插一条临时 user 行)。
  //   旧实现: 发出去的消息要等**服务端 history 回来**才出现在屏幕上 ⇒ 用户看着像「没发出去」
  //   (gaga 2026-11-02 反馈 bug2)。⇒ 这里先本地插一行, 等服务端那一行到了自动撤掉。
  const [pendingUserMsg, setPendingUserMsg] = useState<{
    id: string;
    /** ★ [T-399] 必须有 role —— `mergeKeyOf` 的 cid 分支要求 role === "user"，
     *   缺了它认亲退回「同内容猜测」⇒ 同内容重发被误判成已认亲（乐观行不显示）。 */
    role: "user";
    content: string;
    /** ★ [T-040 · 2026-11-18] **客户端身份**（ULID）—— 跟服务端那一行的 client_msg_id 对上. */
    clientMsgId?: string;
    imageUrls?: string[];
    attachedFileIds?: string[];
    attachedFileNames?: Array<{ fileId: string; name: string }>;
    createdAt: string;
  } | null>(null);
  // ★ [T-426-pc · 2026-12-21] `pendingUserMsg` 的 **ref 镜像**（必须在每处 setter 同步写）。
  //
  //   ## 病根（T-416 回归 · 真机「新会话用户气泡显示在 Cody 回复下方，退出重进自愈」）
  //
  //     常驻订阅 effect 的依赖只有 `[chatId]` ⇒ 注册的是**挂载时**那一版
  //     `handleUserRowCreated` 闭包（当时 `pendingUserMsg=null`）⇒ `mine` 恒 false
  //     ⇒ `user_row_created` 被静默忽略 ⇒ user 行永远不进 history 缓存
  //     ⇒ 渲染层 `withPendingUser` 把乐观行拼在末尾（assistant 之后）⇒ 气泡倒挂。
  //   ⇒ handler 只读 ref（永远是最新值）；ref 在每处 setter 同步写（含切会话 reset）。
  const pendingUserMsgRef = useRef<typeof pendingUserMsg>(null);
  /**
   * ★ [T-451-pc] **「这一轮的 user 行是哪个 cid」**（turnKey → clientMsgId）。
   *
   * 终态转正 assistant 行时用它定位「插在哪条 user 行后面」：
   *   · 本端自己的轮 ⇒ 用 `pendingUserMsgRef`（本端乐观行）；
   *   · **别的端发起的轮** ⇒ 本端没有乐观行 ⇒ 只能靠 `user_row_created` 事件记下的这一对。
   * ⚠️ 原来终态一律拿 `pendingUserMsgRef.current`（可能是**上一条**本端消息）⇒
   *   新回复被插到旧 user 行后面 ⇒ 顺序错乱（真机 2026-12-23）。
   * 只存内存；切会话清空（见 reset effect）。
   */
  const turnUserCidRef = useRef<Map<string, string>>(new Map());
  /**
   * ★ [T-451-pc] **「本端当前这条乐观行属于哪一轮」**（turnKey）。
   *
   * 终态转正时要判「这一轮是不是本端发起的」⇒ 除了 `ownTurnKeysRef`（本端建过的轮），
   * 还要认「这条乐观行就是这一轮发的」⇒ 老服务端建轮应答不带 turnKey、帧里带时也能认。
   * 只存内存；切会话清空（见 reset effect）。
   */
  const pendingUserTurnKeyRef = useRef<string | null>(null);
  // ★ [T-114 · 2026-11-23] **乐观行的「已认亲」标记**（一次性）。
  //
  //   ## 病根（生产实证 · PC 端 diag.log 2026-11-23 00:51）
  //
  //     `认亲 same=true` → `same=false` → `same=true` **来回翻转**，
  //     而 `optCid` 跨 8 小时**始终是同一条**（16:09 那条）⇒
  //     **`pendingUserMsg` 这个 state 在当时代码里从来没被清过**（现在切会话的 reset effect
  //     会 `setPendingUserMsg(null)`；事故当时代码无清理点）。
  //
  //   ## 为什么会「闪现一下然后消失」
  //
  //     `messages` 组装里 `withPendingUser` 的判据是「history 里**此刻**有没有那条 user 行」：
  //       · 有 ⇒ 乐观行撤掉（显示服务端行）；
  //       · 没有 ⇒ 乐观行被**加回**列表。
  //     而「有没有」随 history 每次 refetch 而变（切会话 / 分页 / 过滤）：
  //     ⇒ 同一条消息在屏幕上**反复出现又消失** = 用户看到的「闪一下就没了」。
  //
  //   ## 修法
  //
  //     乐观行的使命是「服务端那一行还没到时先占位」⇒ **一旦认亲成功就该退休**。
  //     ⇒ 用一个**一次性标记**记住「它已经认过亲了」，之后无论 history 怎么变，
  //       都**不再**把这条乐观行加回列表（服务端行才是真值）。
  //     ⛔ 不是简单 `setPendingUserMsg(null)` —— 那会让「服务端行还没到」的窗口里
  //       乐观行**提前消失**（消息看着像没发出去）⇒ 保留 state，只冻结「不再加回」。
  const [pendingUserAdopted, setPendingUserAdopted] = useState(false);
  // 流式 error 状态 (network / sse / server). 仅在被动失败时显示; 用户主动停止(STOP_TURN) 不显示.
  const [streamError, setStreamError] = useState<{
    kind: StreamingErrorKind;
    message: string;
    /** 用于重试的回放上下文 (image_urls + file_ids) */
    userAttachments: PendingAttachment[];
  } | null>(null);

  // 取最后一次成功发送的 user (text + attachments), 供重试 / 重新生成复用.
  const lastUserTextRef = useRef<string>("");
  const lastUserAttachmentsRef = useRef<PendingAttachment[]>([]);

  // ★ RC-7: 这一轮的「叫停」开关 —— 用户按停止 / 组件卸载时 abort 它。
  //   重连状态机靠它判断「用户停 = 真停」(铁律三)。
  const turnAcRef = useRef<AbortController | null>(null);
  // ★ [批 G8] 「等服务端落库完再刷一次会话列表」的定时器 (bug1) —— 换轮/卸载时要清。
  const chatsRefreshTimerRef = useRef<number | null>(null);
  /**
   * ★ [T-138] 终态后「刷到正文到齐」的递增重试：
   *   [1000, 3000, 6000, 10000] ms 各刷一次 history，直到该 turnKey 的助手正文非空
   *   （= 服务端把增量落库补完）⇒ 撤掉冻结行。
   *   ⚠️ 只刷 history，不刷 chats（那个交给原来的 2s 定时器）。
   */
  const terminalRefreshTimersRef = useRef<number[]>([]);

  // 0.7.5 增量 — 知识库挂载 (chat-id-30) /
  //   流式起始时间戳 (chat-id-20) / call tree (chat-id-12) / phases 合并 (chat-id-35)
  // ★ [2026-11-12 · gaga 拍板] model 选择 (原 chat-id-31 的 ModelChips) **已删** ——
  //   PC 端只有 gawen 一种模型, 后端的模型切换**不需要**暴露到前端。
  /** 已挂载知识库条目 (id + 标题) — 对齐 web attachedKnowledgeRefs
      (web `src/app/(main)/chat/[id]/page.tsx:279-281`) */
  const [pendingKnowledgeRefs, setPendingKnowledgeRefs] = useState<
    Array<{ id: string; title: string }>
  >([]);
  // 0.7.5 chat-id-12: call tree 节点 (走 React state 渲染)
  const [streamingCallTree, setStreamingCallTree] = useState<CallTreeNode[]>([]);
  // 这 ref 不进 useMemo, 仅 startStream 内部用
  const callTreeRef = useRef<CallTreeNode[]>([]);
  // ⚠️ M3 批次: 原 `streamingSinceState` / `streamingSinceRef` / `phaseTimelineRef`
  //   三个声明**从未被赋值** (grep 全仓 0 写入点) ⇒ 死代码。
  //   `streamingSince*` 随 `ExecutionTiming` → `ExecutionTimeline` 的替换一起删
  //   (A2-D4-02); `phaseTimelineRef` 由 `streamingPhases` state 取代 (A2-D4-02 数据通路).

  // 阶段 8 chat-id-13 — approval_request 累积.
  //
  // ⚠️ 任务书 P-6 · 待审批列表**必须持久化**:
  //   PC 端零持久化的口径是「不落任何用户数据到磁盘」, 但待审批列表必须活过
  //   页面刷新 —— 否则用户点一下「刷新」, 正在等裁决的工具调用就永远没人管了
  //   (工具卡在 gaclaw 那儿, 前端再也看不见)。
  //   ⇒ 落 localStorage (PC 端唯一可用的浏览器存储), key 按 sessionId 分键,
  //     只存**审批身份 + 展示字段**, 不存任何正文 / 附件 / token。
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);

  /**
   * 加一条待审批 (按 pending_id 去重) —— 并同步落盘。
   *
   * ⚠️ 幂等: 重复的 pending_id 保留**先到**的那条 (web store 同款)。
   */
  const addPendingApproval = useCallback(
    (req: ApprovalRequest) => {
      if (!chatId) return;
      setPendingApprovals((prev) => {
        const next = appendPendingApproval(prev, req);
        if (next === prev) return prev;
        savePendingApprovals(chatId, next);
        return next;
      });
    },
    [chatId],
  );

  /**
   * ★ 精确删**一条**待审批 (契约 L-32a / L-32b / 任务书 P-12)。
   *
   * ⛔ 不是「清掉不在集合里的」, 也不是「整表清」—— 兄弟 pending 必须留下:
   *   整表清会把兄弟一起清掉, 而服务端真值仍在, 兄弟端会再收到这条,
   *   于是「别的端已经批过了」这件事被本端悄悄吞掉。
   */
  const removePendingApproval = useCallback(
    (pendingId: string) => {
      if (!chatId || !pendingId) return;
      setPendingApprovals((prev) => {
        const next = dropPendingApproval(prev, pendingId);
        if (next === prev) return prev;
        savePendingApprovals(chatId, next);
        return next;
      });
    },
    [chatId],
  );

  // =========================================================================
  // ★ a4 契约 v1 · 交付物删除推送 (W-1 / W-2 / W-3 / H-1 / H-2 / H-4 / H-5 / H-6)
  //
  //   交付物从服务端消失后, 交付中心里那张卡没了, 但**消息气泡里**那张卡还在
  //   —— 气泡只认 rich_event, 它自己不知道文件没了 ⇒ 用户点进去是个死链。
  //
  //   判据只有一条 (H-1): **事件带了交付物主键, 且这个主键在「已删除」集合里**。
  //   ⛔ 判据**不是**「查服务端这个 id 还在不在」—— 那会把「从没同步过的
  //     老会话气泡」误判成消失 (历史消息气泡集体消失 = 严重回归)。
  //   ⛔ 端侧**零判断** (H-4): 收到 id 就记, 不查本地有没有、不猜服务端语义。
  //
  //   两个来源写进**同一张**集合 (W-5):
  //     ① 推模式 —— 会话 SSE 帧的顶层字段 `deletedDeliverables` (best-effort);
  //     ② 拉模式 —— 列表接口的 `removedIds` (交付中心页写, 见 routes/Deliveries.tsx)。
  //   帧推是 best-effort (没开聊天页就收不到) ⇒ **正确性由拉模式兜底** (H-7)。
  // =========================================================================
  const [deletedDeliverableIds, setDeletedDeliverableIds] = useState<Set<string>>(
    () => new Set(),
  );

  /**
   * 记一批「已被服务端删除的交付物主键」→ 更新内存态。
   *
   * ⚠️ 只增不减 + 幂等 (H-5): 已经在集合里的 id 不重复记。
   */
  const markDeletedDeliverables = useCallback(
    (ids: string[]) => {
      if (!userId || ids.length === 0) return;
      const added = recordDeletedDeliverables(userId, ids);
      if (added.length === 0) return;
      setDeletedDeliverableIds((prev) => {
        const next = new Set(prev);
        for (const id of added) next.add(id);
        return next;
      });
    },
    [userId],
  );

  // 进场 / 换用户 ⇒ 从本机落盘 hydrate 回「已删除交付物」集合 (W-2 / H-6)。
  //   ⚠️ 刷新页面后那张死链卡必须**不回来** —— 服务端不会重推这帧。
  useEffect(() => {
    if (!userId) {
      setDeletedDeliverableIds(new Set());
      return;
    }
    // TTL 清理: 超过 180 天的条目从落盘里剔掉 (H-5)。
    pruneDeletedDeliverables(userId);
    setDeletedDeliverableIds(readDeletedDeliverables(userId));
  }, [userId]);

  // ────────────── 0.7.5 hotfix 2 (gaga 反馈 2026-10-20) — `+` 按钮 + sheet 流程 ──────────────
  // ChatInputBar 不再内置 4 个附件按钮, 只在 textarea 左侧放一个 `+` 按钮.
  //   点 `+` → onPlusClick → ChatDetail 把 plusOpen=true → 弹 PlusActionsSheet.
  //   选中某项 → handlePlusAction(kind) → 触发对应 file input / 弹 EmojiPicker / 弹 KB sheet / toast.
  // ChatInputBar 通过 ref 暴露 imperative handle:
  //   - inputBarRef.current.insertEmoji(emoji)  → EmojiPicker 选中后插入 cursor 位置
  //   - inputBarRef.current.addAttachment(att) → 文件上传完成后加 chip
  //   - inputBarRef.current.focus()            → EmojiPicker / KB sheet 关闭后拿回焦点
  const [plusOpen, setPlusOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const inputBarRef = useRef<ChatInputBarHandle | null>(null);
  // 三个隐藏 file input: image / document / camera. trigger 通过 imageInputRef.current.click().
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  // 当前 sheet 选中的 kind → handleFileChange 拿到 File 后用它选 upload mode.
  const pendingUploadKindRef = useRef<UploadMode | null>(null);

  // 是否处于"等待首帧" 的状态 — 用来显示"正在思考" 占位
  const [waitingFirstFrame, setWaitingFirstFrame] = useState(false);

  // ══════════════════════════════════════════════════════════════════
  // ★ [T-447] 常驻订阅模式「发消息后等首帧超时」看门狗
  //   · 发消息走 sendNoStream 成功后武装；任何一帧到达 / 本地行被清 /
  //     新一轮开始 / 组件卸载 ⇒ `cancelFirstFrameWatchdog` 取消。
  //   · 超时 ⇒ 问 stream-state ⇒ 决策见 `lib/first-frame-fallback.ts`（纯函数）。
  //   · `firstFrameEpochRef` 是「这一发是否已作废」的令牌（await 期间被取消/重武装 ⇒ 丢弃）。
  // ══════════════════════════════════════════════════════════════════
  const firstFrameWatchdogRef = useRef<number | null>(null);
  const firstFrameArmsRef = useRef(0);
  const firstFrameEpochRef = useRef(0);
  /** 本轮是否已经见过帧 —— 避免「首帧先于看门狗武装到达 ⇒ 20s 后误判仍在跑」而重复重建订阅。 */
  const firstFrameSeenRef = useRef(false);
  const cancelFirstFrameWatchdog = useCallback(() => {
    firstFrameEpochRef.current += 1;
    if (firstFrameWatchdogRef.current != null) {
      window.clearTimeout(firstFrameWatchdogRef.current);
      firstFrameWatchdogRef.current = null;
    }
  }, []);

  // ★ [T-083/T-088 · 2026-11-20] chatId 变化 = 换 session ⇒ 清掉**所有**本轮 / 本会话内存态。
  //   ⚠️ ChatDetail 在 /chat/:id 路由间不重挂载 ⇒ 任何漏掉的 state/ref 都会串到下一个 session。
  //   典型事故: 上个 session 的 pendingUserMsg / cutRows 被 messages useMemo 无条件拼进去
  //   ⇒ 新 session 的 history 里根本没有那条 user 行, 却显示出旧用户的乐观气泡。
  //
  //   ⛔ 落盘数据不在这里清:
  //     · pendingApprovals 按 chatId 从 localStorage hydrate (刷新后仍可裁决);
  //     · sse-turn-record 是 per-session localStorage, 由 followController/turnRecordStore 自己管。
  useEffect(() => {
    setPendingApprovals(chatId ? loadPendingApprovals(chatId) : []);
    // ★ [T-399] hydrate 本机补充草稿（跨刷新保留 fold 乐观行）。
    supplementDraftsRef.current = (chatId ? loadSupplementDrafts(chatId) : []).map(
      (d) => ({
        kind: "supplement" as const,
        id: d.id,
        role: "user" as const,
        content: d.content,
        createdAt: d.createdAt,
        turnKey: null,
      }),
    );
    setStreamingAssistantId(null);
    // ★ [PC-P0] 清流式行时也清 pending 标记（rAF 已在终态/取消/错误帧同步 flush）。
    streamingContentRef.current = "";
    setStreamingContent("");
    setStreamingEvents([]);
    setStreamingPhases([]);
    // ★ [T-405-pc] 交错段跟着流式累积一起归零（换会话 ⇒ 上一会话的段不许带过来）。
    streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
    streamingSegmentsPending.current = false;
    setStreamingSegments(null);
    streamingEventsPending.current = false;
    streamingPhasesPending.current = false;
    streamingTurnMetaPending.current = false;
    waitingFirstFramePending.current = false;
    setStreamError(null);
    setWaitingFirstFrame(false);
    setStreamingStalled(false);
    streamingStalledRef.current = false;
    setStreamingTurnKey(null);
    streamingTurnKeyRef.current = null;
    setStreamingTurnMeta(EMPTY_STREAMING_TURN_META);
    streamingTurnMetaRef.current = EMPTY_STREAMING_TURN_META;
    // ★ [T-138] 换会话 ⇒ 清掉上一会话的终态冻结行与递增刷新定时器。
    setFrozenAssistantRow(null);
    frozenAssistantRowRef.current = null;
    terminalRefreshTimersRef.current.forEach((t) => window.clearTimeout(t));
    terminalRefreshTimersRef.current = [];
    // ★ [T-416-pc] 清掉上一会话的 history diff 基准，防止首屏误复用旧模型引用。
    historyDiffRef.current = { rows: [], models: [] };
    // ── 本轮「切开」气泡 + 补充幂等 ──
    setCutRows([]);
    // ★ [T-399] 清表后把本机补充草稿（上方已按 chatId hydrate）装回 ——
    //   服务端行到位时再由身份 effect 撤掉。⚠️ 两行顺序不能反。
    setCutRows((prev) => [...prev, ...supplementDraftsRef.current]);
    turnWasSplitRef.current = false;
    handledSupplementIdsRef.current.clear();
    // ★ [PC-20261207-15] 换会话 ⇒ 上一轮的暂存 cut 行也要清（它们属于旧会话）。
    retiredCutRowsRef.current = [];

    // ── 乐观上屏 / 队列 / 重试上下文: 只属于当前会话 ──
    setPendingUserMsg(null);
    // ★ [T-426-pc] ref 镜像同步置 null（切会话后旧会话的乐观行不许再被 handler 认领）。
    pendingUserMsgRef.current = null;
    // ★ [T-451-pc] 「轮次 → user 行 cid」映射也只属于当前会话。
    turnUserCidRef.current.clear();
    // ★ [T-451-pc] 「这条乐观行属于哪一轮」也只属于当前会话。
    pendingUserTurnKeyRef.current = null;
    // ★ [T-451-pc] 「刚切到新轮」的一次性标记也复位（跨会话不许继承）。
    subscribedTurnFreshRef.current = false;
    // ★ [T-114 · 2026-11-23] **冻结标记也要复位**（跨会话残留）。
    //
    //   ## 病根（生产实证 · PC 端 diag.log 2026-11-23 00:51）
    //
    //     切会话后 `pendingUserMsg` **仍是上一个会话那条**（`optCid` 跨会话不变）
    //     ⇒ 新会话的 history 里没有那条 ⇒ 认亲判据 `same=false`
    //     ⇒ **上一个会话的消息被加进新会话的列表** ⇒ 屏幕上「闪一下就没了」。
    //
    //   ⚠️ 与上面那句 `setPendingUserMsg(null)` 是**一对**：乐观行清了 ⇒ 它的冻结标记
    //     也必须清（否则新会话的第一条消息的乐观行会被旧标记挡住）。
    setPendingUserAdopted(false);
    setPendingUserImageUrls([]);
    setLocalQueue([]);
    setProcessedInboxIds(new Set());
    setInboxItems([]);
    setPendingWork([]);
    setFlushingId(null);
    setDeletingId(null);
    setStoppingBackground(false);
    lastUserTextRef.current = "";
    lastUserAttachmentsRef.current = [];

    // ── 本轮计时 + 本机流式行身份 ──
    setStreamingTiming(null);
    streamingTimingRef.current = null;
    localRowIdRef.current = null;
    // ★ [PC-P0] 换会话：撤销待提交的 rAF，清掉所有 pending 标记。
    if (flushRafRef.current != null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    streamingContentRef.current = "";
    streamingPhasesRef.current = [];
    streamingEventsRef.current = [];
    // ★ [T-405-pc] 交错段跟着流式累积一起归零（换会话）。
    streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
    streamingSegmentsPending.current = false;
    setStreamingSegments(null);
    streamingEventsPending.current = false;
    streamingPhasesPending.current = false;
    streamingTurnMetaPending.current = false;
    waitingFirstFramePending.current = false;
    turnTimingRef.current.clear();
    lastTurnTimingRef.current = null;

    // ── 队列泵 / 流占用信号灯: 旧会话的在跑标志不能带进新会话 ──
    streamBusyRef.current = false;
    myTurnRef.current = false;
    pumpBusyRef.current = false;
    pumpedItemIdRef.current = null;
    // ★ [T-447] 切会话 ⇒ 上一会话的「等首帧超时」看门狗作废 + 计数归零。
    cancelFirstFrameWatchdog();
    firstFrameArmsRef.current = 0;
    firstFrameSeenRef.current = false;
    ownTurnKeysRef.current.clear();
    // ownTurnSessionIdRef 是 session-scoped 的: 换 session 后旧归属必须失效。
    ownTurnSessionIdRef.current = null;
    attachLiveRef.current = false;

    // ── 常驻订阅的轮次身份 ──
    persistentTurnRef.current = emptyPersistentTurnState();
    machineHistoryRefreshRef.current.clear();
    return () => {
      // 卸载时只清**内存态** —— 本机落盘的那份要留着 (跨刷新存活, 任务书 P-6)。
      setPendingApprovals([]);
    };
  }, [chatId]);

  // ★ [T-114 · 2026-11-23] **历史基底（去重 + 滤切开段）+ 认亲判定** —— 提到组件级。
  //
  //   ## 为什么要提上来
  //
  //     `historyHasSameUser`（认亲判定）原先是 `messages` useMemo 里的一个**局部变量**
  //     ⇒ 外面（effect）拿不到 ⇒ 「认亲成功 ⇒ 冻结乐观行」这个状态推进无处安放。
  //     ⇒ 提上来后：**判据只有一份**（messages 与 effect 共用）⇒ 不会两处漂移。

  // 拼装最终 messages: 历史 + 流式那条占位
  const { baseWithoutSplitTurn, historyHasSameUser, historyHasSameAssistant } = useMemo(() => {
    // ★ 任务书 P-8 · 旧协议双写去重 (契约 L-14 ~ L-18)。
    //   服务端同一次工具产出可能既推新协议 `file`/`image`, 又推旧协议
    //   `tool_done[file]`/`tool_done[image]` ⇒ 同一张卡片渲两遍。
    //   去重按 **(事件族, id)**: 同族同 id 只留一条, 且留**新协议**那条。
    //   ⛔ `web_preview` 不参与 (它的 id 被加工成 `id+'_web'`, 同族同 id 判据不成立)。
    //
    // ★ a4 契约 v1 · W-3 · 气泡收敛 —— **历史路径与流式路径都要滤**。
    //   只滤一边 ⇒ 安卓踩过的两个坑: 「空壳气泡」与「判定还成立但内容空了」。
    //   ⇒ `richEvents` 与 `phases` 两边一起滤 (判据在 lib/deliverable-visibility.ts)。
    const dedupedBase = baseMessages.map((m) => {
      const deduped =
        m.richEvents && m.richEvents.length > 0
          ? dedupeRichEvents(m.richEvents)
          : m.richEvents;
      const keptEvents = filterDeletedDeliverableEvents(
        deduped,
        deletedDeliverableIds,
      );
      const keptPhases = filterDeletedDeliverablePhases(
        m.phases,
        deletedDeliverableIds,
      );
      if (keptEvents === deduped && keptPhases === m.phases) return m;
      return { ...m, richEvents: keptEvents, phases: keptPhases };
    });
    // ★ [订正 28 · L-28r] **补充边界** —— 本轮被补充切开了 ⇒ 服务端那几行
    //   （assistant 行被切成两段 + flush 时写的那条 user 行）**不重复渲染**。
    //
    //   ## 为什么服务端那几行要滤掉
    //   · 服务端把这一轮切成**两行** assistant（`metadata.turnKey` 同值）+
    //     一条 user 行（`metadata.inbox_id`）⇒ 跟本机「切开」出来的三条**同内容**；
    //   · 不滤 ⇒ 同一条补充显示两遍、回答 A1 显示两遍（PM 报障的原始形态）。
    //
    //   ## 判据
    //   · assistant 行：轮次身份（`metadata.turnKey`）跟本机切开的段同值 ⇒ 滤掉；
    //   · 补充那条：合成 id（`supplement:<inbox_id>`）跟本机插的那条同 id ⇒ 滤掉。
    // ★ [PC-20261207-15] 判据要含**暂存区**的行 —— 否则上一轮的服务端副本会跟暂存的
    //   cut 行**同时**渲染（双气泡），而暂存区的存在本意正是"别让它们消失"。
    const allCutRowsForFilter = [...retiredCutRowsRef.current, ...cutRows];
    const cutSupplementIds = new Set(
      allCutRowsForFilter
        .filter((r): r is SupplementRow => r.kind === "supplement")
        .map((r) => r.id),
    );
    const cutTurnKeys = new Set(
      allCutRowsForFilter
        .filter((r): r is ClosedSegmentRow => r.kind === "assistant")
        .map((r) => r.turnKey)
        .filter((k): k is string => !!k),
    );
    const baseWithoutSplitTurn = dedupedBase.filter((m) => {
      if (cutTurnKeys.size > 0 && m.turnKey && cutTurnKeys.has(m.turnKey)) {
        return false;
      }
      if (cutSupplementIds.size > 0 && cutSupplementIds.has(m.id)) return false;
      return true;
    });
    // ★ [批 G8] 乐观上屏的用户行 —— 服务端那一行到了就自动撤掉临时行.
    //
    // ★ [T-040 · 2026-11-18] 判据用 `client_msg_id`（精确，物理同一条）。
    // ★ [PC-阶段4 · 2026-12-07] **判据收进 `mergeKeyOf`**（`lib/optimistic-merge.ts`）：
    //   补充行 / 用户行 / 助手行三类的身份只有**一处**定义，这里只接线。
    //   ⇒ 有身份 ⇒ 身份逐字相等才是同一条；⛔ 新数据**不再**用「同内容」猜。
    //   ⇒ 没有身份（老服务端 / 老数据）⇒ 原样落回老的内容判据（行为不变）。
    const historyHasSameUser =
      !!pendingUserMsg &&
      (mergeKeyOf(pendingUserMsg) !== null
        ? baseWithoutSplitTurn.some(
            (m) => mergeKeyOf(m) === mergeKeyOf(pendingUserMsg),
          )
        : baseWithoutSplitTurn.some(
            (m) => m.role === "user" && m.content === pendingUserMsg.content,
          ));
    // ★ [PC-阶段4] 助手侧同款判据：服务端已有同 turnKey 的行 ⇒ 本地流式/冻结行该退休。
    //   （终态后 `frozenAssistantRow` 的撤除走同一条身份，不再靠「正文非空」的猜测。）
    const historyHasSameAssistant =
      !!frozenAssistantRow &&
      (mergeKeyOf(frozenAssistantRow) !== null
        ? baseWithoutSplitTurn.some(
            (m) => mergeKeyOf(m) === mergeKeyOf(frozenAssistantRow),
          )
        : false);
    return { baseWithoutSplitTurn, historyHasSameUser, historyHasSameAssistant };
  }, [baseMessages, cutRows, deletedDeliverableIds, pendingUserMsg, frozenAssistantRow]);

  const messages: ChatMessageModel[] = useMemo(() => {
    // ★ [T-114] 历史基底（去重 + 滤切开段）与认亲判定已提到**组件级**
    //   （见本组件上方的 useMemo）⇒ 这里直接用，不再内联第二份判据。
    // ★ [T-114 · 2026-11-23] 认亲判定提升到**组件级**（见下面的 `historyHasSameUser` useMemo）。
    //   ⚠️ 这里不再内联判据 —— 判据**只有一份**（`historyHasSameUser`），避免两处漂移。
    // ★ [T-114 · 2026-11-23] **认亲成功 ⇒ 这条乐观行退休**（冻结，不再被加回）。
    //
    //   ## 病根（生产实证 · PC 端 diag.log 2026-11-23 00:51:32–00:51:47）
    //
    //     `认亲 same=true` → `same=false` → `same=true` **来回翻转**，
    //     而 `optCid=2ASA0200003KNQ4PY22HCBZZAR` 跨 8 小时**始终是同一条**
    //     ⇒ `pendingUserMsg` 这个 state **从来没被清过**（现切会话 reset 会置 null）。
    //     `same=false` 的那几帧 `histCid=-`（history 里**一条 user 行都没有**）
    //     ⇒ 乐观行被**加回**列表 ⇒ 同一条消息在屏幕上**闪一下就没了**。
    //
    //   ## 修法（为什么不是简单地 `setPendingUserMsg(null)`）
    //
    //     · 乐观行的使命 = 「服务端那一行**还没到**时先占位」⇒ 认亲成功 ⇒ 使命完成。
    //     · ⛔ 直接置 null 会让「服务端行还没到」的窗口里乐观行**提前消失**
    //       ⇒ 消息看着像「没发出去」（这正是它当初被加进来的原因）⇒ 不能那么做。
    //     ⇒ **保留 state，只冻结「不再加回」**：`pendingUserAdopted` 一旦为 true，
    //       无论 history 之后怎么变（切会话 / 分页 / 过滤）都**不再**把这条乐观行加回。
    //       服务端行才是真值（它已经落库了）。
    //
    //   ⚠️ 「认亲成功」这个**事实**由 `pendingUserAdopted` 记住 ⇒ 它不随 history 抖动。
    const pendingUserVisible =
      !!pendingUserMsg && !historyHasSameUser && !pendingUserAdopted;
    // ★ [T-044 · 2026-11-18] **认亲结果落盘**（打包版没有 devtools ⇒ 看不到 console.log）——
    //   重复用户气泡的根因就在这条判据上（client_msg_id 没透传 ⇒ 乐观行撤不掉）。
    // ★ [T-175] **认亲结果的落盘挪到下面的 effect** ——
    //   原先这条 `diagLog` 写在 **useMemo 里** ⇒ 每帧 SSE 都重算一次 useMemo
    //   ⇒ 每帧打一条日志 ⇒ 主进程每次都做一次**同步**磁盘写（`appendFileSync`）
    //   ⇒ 机器回合跑着时（199 帧/秒）把主进程 IO 打死 ⇒ **窗口黑屏**
    //   （生产实证 2026-11-27：`diag.log` 里 `[merge]` 写了 49,552 条）。
    //   ⇒ 现在只在「认亲状态**变化**」时打一次（见下面的 `useEffect`）。
    const withPendingUser: ChatMessageModel[] =
      pendingUserVisible
        ? [
            ...baseWithoutSplitTurn,
            {
              id: pendingUserMsg!.id,
              role: "user",
              content: pendingUserMsg!.content,
              clientMsgId: pendingUserMsg!.clientMsgId ?? null,
              imageUrls: pendingUserMsg!.imageUrls,
              attachedFileIds: pendingUserMsg!.attachedFileIds,
              attachedFileNames: pendingUserMsg!.attachedFileNames,
              createdAt: pendingUserMsg!.createdAt,
            },
          ]
        : baseWithoutSplitTurn;
    // ★ [订正 28 · L-28r] 本机「切开」出来的气泡 ⇒ 插在**流式行之前**
    //   ⇒ 顺序 = [A1][补充][A2]（A2 = 还在流式的那条）。
    // ★ [PC-20261207-15] 把上一轮暂存的 cut 行也拼进来（防止新一轮开始时"先消失后回来"）。
    //   同一个 id 若两边都有，以**当前轮**那份为准（`retired` 放前面 ⇒ 后者覆盖前者）。
    const allCutRows = [...retiredCutRowsRef.current, ...cutRows];
    const withCutRows: ChatMessageModel[] = [
      ...withPendingUser,
      ...allCutRows.map((r) =>
        r.kind === "supplement"
          ? {
              id: r.id,
              role: r.role,
              content: r.content,
              createdAt: r.createdAt,
              // ★ [T-144] 直播补充行带段序锚点 ⇒ 排序按段号，不比墙钟。
              turnKey: r.turnKey ?? null,
            }
          : {
              id: r.id,
              role: "assistant" as const,
              content: r.content,
              richEvents: r.richEvents,
              phases: r.phases,
              startedAt: r.startedAt,
              finishedAt: r.finishedAt,
              elapsedMs: r.elapsedMs,
              turnKey: r.turnKey,
              createdAt: r.createdAt,
            },
      ),
    ];
    // ★ [T-052 · T-114] **按段序归位**（跨轮保持原顺序 · 同一轮内按段号排）。
    //   ⛔ 稳定排序 ⇒ 不带段号锚点的行（老数据 / 老服务端）位置**逐字不变**。
    // ★ [T-138] 终态冻结行 — 终态帧清掉流式行后，用冻结的那一份继续渲染，
    //   直到服务端同 turnKey 的正文到齐（见下方「正文到齐 ⇒ 撤冻结行」）。
    const liveRow = streamingAssistantId
      ? {
          id: streamingAssistantId,
          content: streamingContent,
          richEvents: dedupeRichEvents(streamingEvents),
          phases: streamingPhases,
          turnKey: streamingTurnKey ?? null,
          startedAt: streamingTiming?.startedAt ?? streamingTurnMeta.startedAt ?? null,
          finishedAt: streamingTiming?.finishedAt ?? null,
          elapsedMs: streamingTurnMeta.elapsedMs ?? streamingTiming?.elapsedMs ?? null,
          toolCallCount: streamingTurnMeta.toolCallCount,
          thinkingCount: streamingTurnMeta.thinkingCount,
          terminalReason: streamingTurnMeta.terminalReason,
        }
      : frozenAssistantRow;
    // ★ [PC-20261207-08 · P0] **列表身份的最后一道闸：同 id 只留一条**。
    //   对齐安卓 `MessageMerger.dedupeByIdKeepingRicher`（那边不兜会 **崩**：
    //   Compose LazyColumn 的 key 唯一性是硬约束；React 只警告，但会**渲染两条气泡**）。
    //
    //   上面的归并各按各的口径判重（正文 / client_msg_id / turnKey / inbox_id）
    //   ⇒ 只要两边的口径对不上（正文被归一化过、身份还没回填、Room 快照滞后……），
    //   同一条就会漏过去。⇒ 这里做一道**与判据无关**的兜底。
    //
    //   ⚠️ 位置在**所有**归并 + 排序之后（最后一道）⇒ 只影响 id 重复的行，老行为逐字不变。
    //   ⚠️ 没有重复时返回**同一引用** ⇒ 上层 memo 不会白失效。
    const finalize = (rows: ChatMessageModel[]): ChatMessageModel[] =>
      dedupeByIdKeepingRicher(rows) as ChatMessageModel[];

    /**
     * ★ [PC-20261207-12] **服务端行继承本地行的 id**（对齐安卓 `YinianChatRepository.kt:909`）。
     *
     * ## 为什么必须这样做
     *
     *   React 的 key 是 `row.id`。流式行现在是稳定 id（`local-assistant-...`），
     *   而服务端行默认用服务端裸 id（`String(m.id)`）。终态换成服务端行时 key 变了
     *   ⇒ **卸载重建** ⇒ `MdMarkdown` 的 cacheRef 销毁 ⇒ 全量重解析 ⇒ 整块重新排版。
     *
     *   安卓的同款做法：`val target = candidates.firstOrNull { it.id < 0L } ?: candidates.first()`
     *   —— 服务端字段**搬进本地那一行**，id 连续性不变。
     *
     * ## 判据只认身份，不认正文
     *
     *   `mergeKeyOf` 的三套键（`supp:` / `cid:` / `tk:`）—— 与认亲用的是**同一份**判据。
     *   ⛔ 绝不拿「正文相同」去猜（本仓反复踩过的坑）。
     *
     * ## 为什么放在这里（而不是 baseMessages 里）
     *
     *   `baseMessages` 声明在 `pendingUserMsg` / `frozenAssistantRow` / `cutRows` 这些
     *   state **之前**（1055 行 vs 1230~1462 行）⇒ 在它的 useMemo 里闭包捕获会触发
     *   「block-scoped variable used before declaration」。
     *   这里在所有 state 之后 ⇒ 可以安全读取。
     */
    const adoptLocalIds = (rows: ChatMessageModel[]): ChatMessageModel[] => {
      const candidates: Array<{ id: string } | null | undefined> = [
        pendingUserMsg,
        frozenAssistantRow,
        ...cutRows,
      ];
      let changed = false;
      const out = rows.map((row) => {
        // 只改「还没有本地 id」的行（本地行自身已经是目标 id，跳过）。
        if (isLocalRowId(row.id)) return row;
        const key = mergeKeyOf(row);
        if (!key) return row;
        for (const c of candidates) {
          if (!c) continue;
          if (mergeKeyOf(c as never) === key) {
            changed = true;
            return { ...row, id: c.id };
          }
        }
        // 本轮流式行（`liveRow` 没有走 mergeKeyOf 的对象形态，单独判）
        if (
          liveRow &&
          liveRow.turnKey &&
          row.role === "assistant" &&
          row.turnKey === liveRow.turnKey &&
          !isLocalRowId(liveRow.id)
        ) {
          changed = true;
          return { ...row, id: liveRow.id };
        }
        return row;
      });
      return changed ? out : rows;
    };

    /** 出列表的统一出口：先继承本地 id，再去重（顺序不能反 —— 继承后才会出现同 id 需要合并）。 */
    const finish = (rows: ChatMessageModel[]): ChatMessageModel[] =>
      finalize(adoptLocalIds(rows));

    if (!liveRow) return finish(orderByTurnSegment(withCutRows));
    const streamingMsg: ChatMessageModel = {
      id: liveRow.id,
      role: "assistant",
      content: liveRow.content,
      richEvents: liveRow.richEvents,
      // A2-D4-02 · 思考 / 工具时间线随消息下传 → ExecutionTimeline
      phases: liveRow.phases,
      // ★ [T-423-pc] 冻结行已带本地段快照（与 content 同源）⇒ 终态后仍走交错视图。
      segments: (liveRow as { segments?: StreamSegment[] | null }).segments,
      // ★ RC-5 + [T-399]: 续传接不回来 ⇒ 这一行只到中断前 ⇒ 气泡上标「未收到服务端回复」。
      //   ⛔ 与 `terminalReason` **不是一回事** (安卓同款 `messages_local.stalled`)。
      //   冻结行也带上 stalled ⇒ 收尾撤流式行后标记不消失。
      stalled: !streamingAssistantId
        ? (liveRow as { stalled?: boolean }).stalled || undefined
        : streamingStalled || undefined,
      // ★ [批 G13-4 · 2026-11-08] 这一行的**轮次身份** —— 与历史行的 `metadata.turnKey`
      //   同值 ⇒ 「是不是同一轮」可以精确命中 (web 端同款: buildAttachRow 带 turnKey)。
      //   没有 ⇒ null ⇒ 回落老的启发式, 行为不变。
      turnKey: liveRow.turnKey,
      startedAt: liveRow.startedAt,
      finishedAt: liveRow.finishedAt,
      elapsedMs: liveRow.elapsedMs,
      toolCallCount: liveRow.toolCallCount,
      thinkingCount: liveRow.thinkingCount,
      terminalReason: liveRow.terminalReason,
      // ★ [T-399] 冻结行的零产出标记 —— 空正文也强制渲染提示。
      emptyReply: (liveRow as { emptyReply?: boolean }).emptyReply,
    };
    // ★ a4 契约 v1 · W-3 · 气泡收敛 —— **流式路径**也要滤掉「已被服务端删除的交付物」。
    //   ⛔ 判据在 `lib/deliverable-visibility.ts` (H-9) —— 这里**只接线**, 不 inline 判据。
    //   ⚠️ 两边都要滤 (`richEvents` 与 `phases`) —— 只滤一边 ⇒ 安卓踩过的两个坑:
    //     「空壳气泡」(phase 还在、事件没了) 与「判定还成立但内容空了」。
    streamingMsg.richEvents = filterDeletedDeliverableEvents(
      streamingMsg.richEvents,
      deletedDeliverableIds,
    );
    streamingMsg.phases = filterDeletedDeliverablePhases(
      streamingMsg.phases,
      deletedDeliverableIds,
    );
    // ★ v2 (契约订正 16): **同一轮**判定 —— 本轮流式行与服务端历史行的 turnKey
    //   相同 ⇒ **同一轮** ⇒ 屏幕上只能有一条 (空气泡的根治点)。
    //   之前只能靠「服务端落库前历史里没这行」的**时间互斥**来猜, 时序一错开就是两条。
    //
    //   ## 为什么是「合成」而不是「留服务端那条」
    //
    //   服务端那一行是**增量落库**的 ⇒ 流还在跑的时候它可能只落了一半正文。
    //   留服务端那条 ⇒ 正在流的内容被截断; 留本地那条 ⇒ 服务端追上来之后正文反而变短。
    //   ⇒ 合成: 服务端那一条从列表里去掉, 它的正文/事件/阶段取**较长**的那份搬进流式行
    //   ⇒ 一轮一行, 且内容永远不倒退。
    //
    //   没有 turnKey (老服务端 / 老数据) ⇒ 回落老行为, 不变。
    //
    //   ⚠️ [订正 28 · L-28r] 判据查的是**滤过补充行之后**那份 (baseWithoutSplitTurn)
    //   —— 这一轮被补充切开时, 服务端那几行已经由「切开的气泡」接管了 ⇒ 不能再合成。
    //
    //   ★ [PC-20261207-16] **只认「同段」才算同一轮**（修复切段时 A1 被吞）。
    //
    //     ## 病根
    //
    //       生产 `.env` 开了 `SUPPLEMENT_ROW_SPLIT=on` ⇒ 服务端把切开的一轮写成多行：
    //         A1 行   metadata.turnKey = tk_xxx     （无后缀 = 第 1 段）
    //         A2 行   metadata.turnKey = tk_xxx#2
    //       而流式行在**切段那一刻**其 `streamingTurnKey` 还是 `tk_xxx`（没来得及加后缀）。
    //       ⇒ 下面这个 `m.turnKey === streamingTurnKey` 会命中 **A1 行**
    //       ⇒ A1 被从列表里删掉、只留正文更长的那份 ⇒ **A1 气泡丢失**。
    //       （服务端 `yinian.chat.routes.js:5773-5779` 的注释警告的正是这个。）
    //
    //     ## 修法
    //
    //       合成的前提改成**段号相等**（`parseTurnSegment` 的 `index`），
    //       而不是「turnKey 字符串全等」。这样：
    //         · 流式行 tk_xxx（段 1）只跟 A1 行（段 1）合并 ✅
    //        · 不会跟 A2 行（段 2）合并 ✅
    //        · 老服务端没有后缀 ⇒ 两边都是段 1 ⇒ 行为与改动前**逐字一致** ✅
    if (streamingTurnKey) {
      const streamSeg = parseTurnSegment(streamingTurnKey);
      const sameTurn = baseWithoutSplitTurn.find((m) => {
        if (m.turnKey == null) return false;
        if (m.turnKey === streamingTurnKey) {
          // 字符串全等 ⇒ 一定同段（快路径，老服务端走这里）
          return true;
        }
        // 字符串不等时，只有「同基键 + 同段号」才算同一轮。
        const rowSeg = parseTurnSegment(m.turnKey);
        return (
          streamSeg != null &&
          rowSeg != null &&
          streamSeg.base === rowSeg.base &&
          streamSeg.index === rowSeg.index
        );
      });
      if (sameTurn) {
        const serverWins = sameTurn.content.length > streamingMsg.content.length;
        streamingMsg.content = serverWins ? sameTurn.content : streamingMsg.content;
        streamingMsg.richEvents =
          (sameTurn.richEvents?.length ?? 0) > (streamingMsg.richEvents?.length ?? 0)
            ? sameTurn.richEvents
            : streamingMsg.richEvents;
        streamingMsg.phases =
          (sameTurn.phases?.length ?? 0) > (streamingMsg.phases?.length ?? 0)
            ? sameTurn.phases
            : streamingMsg.phases;
        // ★ [T-423-pc] 段必须跟正文**同源**：正文取了服务端那份 ⇒ 段也取服务端那份，
        //   否则「段正文 == 行正文」闸失败 ⇒ 无故回落折叠形态（本地段比服务端短）。
        if (serverWins) streamingMsg.segments = sameTurn.segments;
        return finish(
          orderByTurnSegment([
            ...withCutRows.filter((m) => m !== sameTurn),
            streamingMsg,
          ]),
        );
      }
    }
    return finish(orderByTurnSegment([...withCutRows, streamingMsg]));
  }, [
    baseMessages,
    streamingAssistantId,
    streamingContent,
    streamingEvents,
    streamingPhases,
    streamingTurnKey,
    streamingStalled,
    // ★ [T-138] 终态冻结行（终态帧清掉流式行后靠它继续渲染）
    frozenAssistantRow,
    deletedDeliverableIds,
    // ★ [批 G8] 乐观上屏那一行
    pendingUserMsg,
    // ★ [T-114] 认亲冻结标记（进了 deps ⇒ 冻结的那一刻会重算一次 messages）
    pendingUserAdopted,
    // ★ [订正 28 · L-28r] 本轮被补充切开的那些气泡
    cutRows,
    // ★ [2026-11-13] 四要素 + 计时 —— 不进 deps 的话，气泡拿不到它们
    //   （「PC 端气泡缺执行时间」的根因之一）。
    streamingTurnMeta,
    streamingTiming,
    // ★ [T-180] 显式订阅缓存（baseMessages 引用也会随它变）—— 防未来有人改
    //   baseMessages 的派生方式时把「点开拉明细回填」再次弄丢。
    phasesDetailCache,
  ]);


  // ★ [T-114 · 2026-11-23] **认亲成功 ⇒ 冻结这条乐观行**（不再被加回列表）。
  //
  //   ## 为什么放 effect（不放 useMemo 里）
  //
  //     useMemo **不许有副作用**（React 可能重算它、StrictMode 会调两次）
  //     ⇒ 状态推进放 effect，判据（`pendingUserVisible`）在 useMemo 里只读。
  //
  //   ## 触发时机
  //
  //     history 里出现了 client_msg_id **逐字相等**的那条 user 行 ⇒ 服务端那一行到了
  //     ⇒ 乐观行使命完成 ⇒ 冻结（此后 history 再怎么变都不会把它加回）。
  //     ⚠️ 只在「**真的认到亲**」时冻结 ⇒ 服务端行还没到的窗口里，乐观行照常占位。
  // ★ [T-114 · 2026-11-23] **认亲成功 ⇒ 冻结这条乐观行**（不再被加回列表）。
  //
  //   ## 为什么放 effect（不放 useMemo 里）
  //
  //     useMemo **不许有副作用**（React 可能重算它、StrictMode 会调两次）
  //     ⇒ 状态推进放 effect，判据（`pendingUserVisible`）在 useMemo 里只读。
  //
  //   ## 触发时机 + 复位（两件事在**同一个 effect**里做，顺序才是对的）
  //
  //     · **认亲成功** ⇒ 冻结（history 里出现了 client_msg_id 逐字相等的那条 user 行
  //       ⇒ 服务端那一行到了 ⇒ 乐观行使命完成 ⇒ 此后 history 再怎么变都不再加回它）。
  //     · **乐观行换了新的一条**（client_msg_id 变）⇒ 上一条的冻结标记对新条无意义
  //       ⇒ 复位。
  //     ⚠️ **必须同一个 effect**：分成两个 ⇒ 复位那个后执行 ⇒ 会把「刚冻结上」的标记又抹掉
  //       ⇒ 新消息的乐观行在服务端行回来之前不显示 ⇒ 用户看着像「这条没发出去」。
  //     ⚠️ 用 **client_msg_id** 做判据（不是整条乐观行对象）⇒ 同一轮里 history 抖动
  //       不会误复位（老消息的乐观行仍保持冻结）。
  const adoptedClientMsgIdRef = useRef<string | null>(null);
  useEffect(() => {
    const cid = pendingUserMsg?.clientMsgId ?? null;
    // 换了新的一条 ⇒ 复位（上一条的冻结标记对新条无意义）。
    if (adoptedClientMsgIdRef.current !== cid) {
      adoptedClientMsgIdRef.current = cid;
      setPendingUserAdopted(false);
    }
    // 认亲成功 ⇒ 冻结（服务端那一行已经落库 ⇒ 它才是真值）。
    if (historyHasSameUser) setPendingUserAdopted(true);
  }, [historyHasSameUser, pendingUserMsg?.clientMsgId]);

  // ★ [T-175] **认亲结果落盘**（打包版没有 devtools ⇒ 看不到 console.log）——
  //   重复用户气泡的根因就在这条判据上（client_msg_id 没透传 ⇒ 乐观行撤不掉）。
  //
  //   ## 为什么放在 effect（而不是 useMemo 里）
  //
  //     useMemo **不许有副作用**（React 可能重算它、StrictMode 会调两次）。
  //     而 `messages` 那个 useMemo 的依赖含 `streamingContent` / `streamingEvents` /
  //     `streamingPhases` ⇒ **每帧 SSE 都重算它** ⇒ 写在里面的 `diagLog` 就是
  //     **每帧打一条日志** ⇒ 主进程每条做一次**同步**磁盘写 ⇒ 主进程 IO 被打死
  //     ⇒ **窗口黑屏**（生产实证 2026-11-27：`diag.log` 的 `[merge]` 写了 49,552 条，
  //     其中**一秒 199 条**）。
  //
  //   ## 现在的口径
  //
  //     只在「认亲状态**变化**」时打 ⇒ 一条消息最多打两次（认亲前 + 认亲后）
  //     ⇒ 信息量不减（还是能看出认亲成功没成功），但日志量从「每帧」降到「每次变化」。
  const lastMergeLogKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const optCid = pendingUserMsg?.clientMsgId ?? "-";
    const histCid =
      baseWithoutSplitTurn.find((m) => m.role === "user")?.clientMsgId ?? "-";
    const key = `${historyHasSameUser}|${optCid}|${histCid}`;
    if (lastMergeLogKeyRef.current === key) return;
    lastMergeLogKeyRef.current = key;
    diagLog(
      "merge",
      `认亲 same=${historyHasSameUser} optimistic=${pendingUserMsg?.id ?? "-"} ` +
        `optCid=${optCid} histCid=${histCid}`,
    );
  }, [
    historyHasSameUser,
    pendingUserMsg?.id,
    pendingUserMsg?.clientMsgId,
    baseWithoutSplitTurn,
  ]);

  /**
   * ★ [B9 · 2026-12-02] **会话里「交给 Cody 的卡片」的渲染缓存**。
   *
   *   上下文只存卡片 ID（用户明确要求）⇒ 卡片内容（标题/摘要/状态）必须另行拉。
   *   数据源与 Cody Today 聚合页**同一份**：`GET /assistant/events?scope=all&limit=50`。
   *
   *   ⚠️ **只在渲染用**，不进编辑上下文（安卓 `ChatDetailViewModel` 口径）。
   *   ⚠️ **拉取失败静默** —— 缓存为空 ⇒ 全部走占位分支，与改动前逐字一致；
   *      用户还没要求看卡片，不该因为辅助数据拉不到就弹错或让对话崩。
   *   ⚠️ 会话级缓存：换会话 ⇒ queryKey 变 ⇒ 重拉（卡片会随时间变化，
   *      全局永久缓存会显示过期卡片）。
   *   ⚠️ 只在**确有 `card_ref` 行**时才拉 —— 用 `enabled` 控住，
   *      避免每个会话都多打一次接口。
   */
  const hasCardRef = useMemo(
    () => messages.some((m) => !!(m as { cardRef?: string | null }).cardRef),
    [messages],
  );
  const cardRefQuery = useQuery({
    queryKey: ["cody-events", "card-ref", chatId],
    queryFn: () => listCodyEvents({ limit: 50, scope: "all" }),
    enabled: !!chatId && hasCardRef,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const cardRefMap = useMemo(
    () => buildCardRefMap(cardRefQuery.data?.items ?? []),
    [cardRefQuery.data],
  );

  /**
   * ★ [B9] 点卡片 ⇒ 按 `action.value` 的意图跳转（与聚合页同一套判据）。
   *
   *   复用 `parseCardTarget()`（B2 落地，与安卓 `CodyCardTarget.parse` 逐字同款）：
   *   · `session:<id>` → 跳那个会话
   *   · `schedule:<id>` → 跳日程详情
   *   · `detail:<type>` → 跳 Cody 详情页
   *   · 其它 / 解析不出 → 不跳（卡片就是当前上下文，跳走反而丢上下文）
   */
  const handleCardRefClick = useCallback(
    (ev: CardRefEventLike) => {
      const target = parseCardTarget(ev);
      switch (target.kind) {
        case "session":
          navigate(`/chat/${target.sessionId}`);
          break;
        case "schedule":
          navigate(`/schedule/schedule/${target.scheduleId}`);
          break;
        case "detail":
          navigate(`/cody-detail/${target.detailType}/${ev.id}`);
          break;
        default:
          // handoff / approval / none：会话内不重复提供动作入口
          // （动作属于 Cody Today 聚合页），这里保持不跳。
          break;
      }
    },
    [navigate],
  );

  // ★ [2026-11-04 · gaga 拍板删除] 原 chat-id-19 的 `canRerun`:
  //   「不在流式 + 最后一条是 assistant」⇒ 每轮答完就把输入框右侧的发送键顶成 ↺ 重试键,
  //   对话结束后永远停在"重试"态, 发新消息只能按 Enter。判据 = web / 安卓 (都没这状态) ⇒ 删除。

  // =========================================================================
  // A2-D4-06 · 渲染层剥图: 当前 chat 中所有 user message 已上传过的 imageUrls 并集
  //
  //   - 数据源: 历史里 role==="user" 的 message.imageUrls (server metadata.image_urls,
  //     结构化字段) + 本轮上传的图 (pendingUserImageUrls).
  //   - 用途: 透传给 MessageList → MessageBubble.stripImageUrls, 在 assistant
  //     渲染前剥掉 AI 重复引用的 user 已发图 (**渲染层过滤**, 不改 prompt).
  //   - 用并集而不是「最近一条 user 的图」: 范围更稳; 即使 AI 引用了 session
  //     早期的图, 也会被剥掉, 不会出现「上下文变长后漏剥」的退化路径.
  //   - Set 去重, 但保留稳定顺序 (按 messages 出现顺序), 便于将来调试 diff.
  // =========================================================================
  const userImageUrls = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const m of baseMessages) {
      if (m.role !== "user") continue;
      for (const u of m.imageUrls ?? []) {
        if (!u || seen.has(u)) continue;
        seen.add(u);
        ordered.push(u);
      }
    }
    for (const u of pendingUserImageUrls) {
      if (!u || seen.has(u)) continue;
      seen.add(u);
      ordered.push(u);
    }
    return ordered;
  }, [baseMessages, pendingUserImageUrls]);

  // ────────────── SSE 启动 + chunk 处理 ──────────────

  /**
   * 本机正在渲染的那一行 assistant 的本地 id。
   *   发起流 = `streaming-*`; 只读接入流 = `attach-<chatId>`。
   */
  const localRowIdRef = useRef<string | null>(null);
  /**
   * ★ [PC-20261207-12] **本轮的锚点**（毫秒）—— 行 id 的唯一来源。
   *
   * 每轮在 `sendInternal` 开头落一次（或 attach 建行时落一次），之后本轮所有
   * 「本地行 id」都从它派生。⛔ 不许中途重算（重算 ⇒ id 变化 ⇒ 卸载重建）。
   */
  const turnAnchorRef = useRef<number | null>(null);

  /** 清掉本机的流式行 (终态 / 取消 / 出错 / 切会话)。 */
  const clearLocalRow = useCallback(() => {
    // ★ [T-447] 本地行被清 ⇒ 这一轮不再「等首帧」⇒ 取消看门狗。
    cancelFirstFrameWatchdog();
    const rowId = localRowIdRef.current;
    localRowIdRef.current = null;
    setStreamingAssistantId((cur) => (rowId && cur === rowId ? null : cur));
    setStreamingContent("");
    setStreamingEvents([]);
    setStreamingPhases([]);
    // ★ [订正 28 · L-28r] 事件累加器的 ref 镜像也跟着清（切气泡时要搬它）。
    streamingEventsRef.current = [];
    // ★ [T-451-pc] **正文 / 阶段的 ref 镜像也必须归零**（原来只清 state）。
    //   病根：下一轮若不是本端 `startStream` 起的（服务端起轮 / 安卓发起 / 帧不带 turnKey
    //   ⇒ 不触发 claim.switched），`streamingContentRef` 仍是上一轮的正文 ⇒ 新正文
    //   `+=` 在旧正文后面 / reasoning 帧一 flush 就把旧正文写回屏幕
    //   ⇒ 「新回复接着上一条回复显示」（真机 2026-12-23 报障）。
    //   ⚠️ 冻结行已在 `freezeLocalRow()` 里把正文 / 阶段快照走（终态路径先冻后清）⇒ 不丢内容；
    //     终态分支的 `frozenLen` 改读冻结行快照（不再依赖这里清空后的 ref）。
    streamingContentRef.current = "";
    streamingPhasesRef.current = [];
    // ★ [T-405-pc] 交错段跟着流式行一起撤（终态后走历史 / 冻结行的折叠形态）。
    streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
    streamingSegmentsPending.current = false;
    setStreamingSegments(null);
    // ★ RC-5: 「没接回来」的标记跟着本行一起清 (下一轮重新累积)。
    setStreamingStalled(false);
    streamingStalledRef.current = false;
    // ★ v2 (契约订正 16): 轮次身份跟着本行一起清 (下一轮重新累积)。
    streamingTurnKeyRef.current = null;
    setStreamingTurnKey(null);
    // ★ 四要素跟着本行一起清 (下一轮重新累积)。
    streamingTurnMetaRef.current = EMPTY_STREAMING_TURN_META;
    setStreamingTurnMeta(EMPTY_STREAMING_TURN_META);
    // ★ [2026-11-13] 计时的 ref 镜像清掉（下一轮重新起表）。
    //   ⚠️ 终值已经存进 `turnTimingRef` / `lastTurnTimingRef`（认亲补历史行用）⇒ 不丢。
    streamingTimingRef.current = null;
  }, [cancelFirstFrameWatchdog]);

  /**
   * ★ [2026-11-13] 本轮**收表** —— 记下结束时刻，并把计时存进认亲用的表里。
   *
   *   ## 为什么必须存
   *
   *   终态帧一到，`clearLocalRow()` 把**流式行**撤掉 ⇒ 屏幕上换成服务端历史行
   *   ⇒ 历史行没有 startedAt/elapsedMs ⇒ 气泡上的秒表**在轮次结束的瞬间消失**
   *   （web 不会：它 store 里那条消息一直带着 startedAt/finishedAt）。
   *
   *   ⇒ 端侧自己记一份，按 `turnKey` 认亲（`turnTimingRef`），
   *     老服务端没有 turnKey 时用「本会话最后一轮」兜底（`lastTurnTimingRef`）。
   *
   *   ⚠️ 必须在 `clearLocalRow()` **之前**调 —— 它会把 turnKey 清成 null。
   */
  const finishTurnTiming = useCallback(() => {
    const cur = streamingTimingRef.current;
    if (!cur) return;
    const finishedAt = Date.now();
    const timing: TurnTiming = {
      startedAt: cur.startedAt,
      finishedAt,
      elapsedMs: cur.elapsedMs,
    };
    streamingTimingRef.current = timing;
    setStreamingTiming(timing);
    const tk = streamingTurnKeyRef.current;
    if (tk) turnTimingRef.current.set(tk, timing);
    lastTurnTimingRef.current = { chatId: chatId ?? null, timing };
  }, [chatId]);

  // [T-083/T-088] 原「第二个 chatId effect」的 localRowIdRef / cutRows / ref 镜像复位
  // 已合并进上面的统一 reset effect；这里不再重复，避免多 effect 的执行顺序决定结果。

  /**
   * ★ [T-399] 收尾前把本机流式行冻成一条静态行（终态 / 取消 / 用户按停止共用）。
   *
   *   · 冻结发生在 `clearLocalRow()` **之前** —— 它一清 ref/state 就再也拿不到正文；
   *   · `terminalReason` 用来驱动 `MessageBubble` 的「已停止」徽章
   *     （历史行由 `api.mapHistoryRows` 从 `metadata.terminalReason` 还原，刷新后仍在）；
   *   · `emptyReply` / `stalled` 一起冻住 ⇒ 空回复 / 接不回来的提示不随流式行消失。
   *   · 没有正文也没有标记 ⇒ 不冻空气泡（保持老行为）。
   *   · 同一轮可能被冻两次（按停止时乐观冻一次 + 后续取消帧/终态帧再冻一次）⇒
   *     用 ref 镜像判「正文更长者胜」，只补标记不倒退正文。
   *
   * ★ [T-402] **A 口径**（用户拍板 2026-12-18）—— 被停止 / 被取消这一轮的特殊闸：
   *   · 本轮**什么都没产出**（正文空 + 没有事件/阶段）⇒ **不建冻结行**
   *     （配合调用方的 `clearLocalRow()` ⇒ 屏幕上不留空气泡）；
   *   · 本轮**有产出** ⇒ 照常冻结正文 + 「已停止」徽章（现状不变）。
   *   ⛔ 只影响 `cancelled` 这一轮 —— 正常终态（done）与「空回复 / 接不回来」标记逐字不变。
   */
  const freezeLocalRow = useCallback(
    (reason: TerminalReason | string | null | undefined, opts?: {
      emptyReply?: boolean;
      stalled?: boolean;
    }) => {
      const content = streamingContentRef.current;
      // ★ [T-402] A 口径闸 —— 「被停止 / 被取消」这一轮若什么都没产出 ⇒ 不建冻结行。
      //   ⚠️ 只**不新建**：已有的冻结行（同一轮冻两次时的那条）**不动**
      //     ⇒ 「正文更长者胜 / 只补标记」的逻辑逐字保留。
      if (
        shouldDropEmptyCancelledTurn({
          reason,
          content,
          richEvents: streamingEventsRef.current,
          phases: streamingPhasesRef.current,
        })
      ) {
        return;
      }
      // ★ [T-399] 终态标记（emptyReply / stalled / cancelled）⇒ 正文空也留一行：
      //   「本轮没有内容」「未收到服务端回复」「已停止」三个提示都可达
      //   （cancelled 那一支是为了徽章**立即**可达 —— 否则要等 2s 后 history 刷新才出现）。
      //   ⚠️ [T-402] cancelled 且**零产出**那一支已被上面的 A 口径闸拦掉。
      const hasMarkers =
        !!opts?.emptyReply || !!opts?.stalled || reason === "cancelled";
      if (!content && !hasMarkers) return;
      // ★ [T-399] 同一轮可能被冻两次（按停止时乐观冻一次 + 后面的取消帧/终态帧再冻一次）
      //   ⇒ 已有冻结行正文更长时**保留正文**，只把这次带来的标记补上（正文不倒退）。
      const prev = frozenAssistantRowRef.current;
      if (prev && prev.content.length > content.length) {
        const kept = {
          ...prev,
          terminalReason:
            reason ?? prev.terminalReason ?? streamingTurnMetaRef.current.terminalReason,
          emptyReply: opts?.emptyReply ?? prev.emptyReply,
          stalled: opts?.stalled ?? prev.stalled,
        };
        frozenAssistantRowRef.current = kept;
        setFrozenAssistantRow(kept);
        return;
      }
      const next = {
        id: localRowIdRef.current || `frozen-${Date.now()}`,
        // ★ [PC-20261207-10] 身份判据的一部分（mergeKeyOf 要求 role === "assistant"）。
        role: "assistant" as const,
        content,
        // ★ [T-423-pc] 冻结行随段一起快照（冻结发生在 clearLocalRow **之前** ⇒ ref 还活着）。
        segments: streamingSegmentsRef.current.segments.slice(),
        richEvents: streamingEventsRef.current,
        phases: streamingPhasesRef.current,
        turnKey: streamingTurnKeyRef.current,
        startedAt: streamingTimingRef.current?.startedAt ?? null,
        finishedAt: Date.now(),
        elapsedMs: streamingTimingRef.current?.elapsedMs ?? null,
        toolCallCount: streamingTurnMetaRef.current.toolCallCount ?? undefined,
        thinkingCount: streamingTurnMetaRef.current.thinkingCount ?? undefined,
        terminalReason: reason ?? streamingTurnMetaRef.current.terminalReason,
        emptyReply: opts?.emptyReply,
        // ★ [T-399] 没显式给 ⇒ 沿用本行当前 stalled（命中过 resumeFailed 的情况）。
        stalled: opts?.stalled ?? (streamingStalledRef.current || undefined),
      };
      frozenAssistantRowRef.current = next;
      setFrozenAssistantRow({
        id: next.id,
        // ★ [PC-20261207-10] 身份判据的一部分（mergeKeyOf 要求 role === "assistant"）。
        role: "assistant",
        content: streamingContentRef.current,
        richEvents: next.richEvents,
        phases: next.phases,
        segments: next.segments,
        turnKey: next.turnKey,
        startedAt: next.startedAt,
        finishedAt: next.finishedAt,
        elapsedMs: next.elapsedMs,
        toolCallCount: next.toolCallCount,
        thinkingCount: next.thinkingCount,
        terminalReason: next.terminalReason,
        emptyReply: next.emptyReply,
        stalled: next.stalled,
      });
    },
    [],
  );

  /**
   * ★ [T-205] 渲染「接入流」那一行的**快照内容** (架构 §5.2 / G-4 / 缺陷 D-1)。
   *
   *   两个来源:
   *     ① 本机轮次记录 (刷新 / 重开页面后, 端上已经渲染过的那部分);
   *     ② 服务端给的 `attach_failed.snapshot` (接不回来时, 至少还有内容可看)。
   *
   *   ⚠️ 快照与后续帧是**接续**的 (快照在前, 增量在后) ⇒ 这里的赋值是
   *     「把累计正文**置成**快照」, 后续帧继续往上加。
   *
   *   ★ [T-205] **旧回复闪现的两道闸**（Android 早就有，PC 原来漏了）：
   *     ① 目标气泡已经有正文 ⇒ 不回填（否则把新回复/当前轮内容整段覆盖成旧快照）；
   *     ② 快照 turnKey 与当前轮 turnKey 都在且不同 ⇒ 不回填（跨轮旧记录不配认亲）。
   *     ⚠️ 老服务端 / 老记录没有 turnKey ⇒ 不因缺字段而阻断，继续靠第①道闸防守。
   */
  const renderAttachSnapshot = useCallback(
    (content: string, phases: ExecutionPhase[], snapshotTurnKey?: string | null) => {
      const currentTurnKey = streamingTurnKeyRef.current;
      if (
        snapshotTurnKey &&
        currentTurnKey &&
        snapshotTurnKey !== currentTurnKey
      ) {
        diagLog(
          "attach-snapshot",
          `skip reason=turn-key-mismatch snap=${snapshotTurnKey} current=${currentTurnKey}`,
        );
        return;
      }
      // ★ 目标气泡已有正文 ⇒ 这份快照不是"刷新后空白回填"，而是旧内容重放。
      if (streamingContentRef.current.trim() !== "") {
        diagLog(
          "attach-snapshot",
          `skip reason=target-has-content len=${streamingContentRef.current.length} snap=${snapshotTurnKey ?? "-"} current=${currentTurnKey ?? "-"}`,
        );
        return;
      }
      // 建行 (第一次有内容才建 —— 控制帧不带内容, 建早了会挂一个空气泡)。
      if (!localRowIdRef.current) {
        localRowIdRef.current = `attach-${chatId}`;
        setStreamingAssistantId(localRowIdRef.current);
      }
      streamingContentRef.current = content;
      setStreamingContent(content);
      streamingPhasesRef.current = phases;
      setStreamingPhases(phases);
      // ★ [T-405-pc] 正文 / phases 被**整份替换**（不是按帧累积）⇒ 帧到达顺序不可重建
      //   ⇒ 交错段作废，回落折叠形态（⛔ 不猜顺序、不显示少一截的正文）。
      streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
      streamingSegmentsPending.current = false;
      setStreamingSegments(null);
      diagLog(
        "attach-snapshot",
        `render len=${content.length} snap=${snapshotTurnKey ?? "-"} current=${currentTurnKey ?? "-"}`,
      );
    },
    [chatId],
  );

  /**
   * ★ RC-5: 「本端续传接不回来」⇒ 降级闭环 (G-4: **不弹错**)。
   *
   *   服务端给的失败帧形状 (契约订正 20): `{done:true, resumeFailed:true,
   *   resumeStatus, snapshot}` —— ⛔ **没有** messageId ⇒ 它**不是**终态帧。
   *
   *   流程 (五步, 缺一不可):
   *     ① 渲染服务端给的快照 (有正文才渲染 —— 空快照渲染出来是空气泡);
   *     ② 标 `stalled` (安卓同款语义: 「未收到服务端回复」) ⇒ 用户看得见;
   *     ③ 关掉「等首帧」态 (输入框恢复可用);
   *     ④ 回落历史 (服务端那一轮可能已经落库了);
   *     ⑤ **不发** ACK_DONE (服务端那一轮**可能还在跑** —— 见下)。
   *
   *   ⛔ **不发** ACK_DONE —— 失败帧只说「你接不回来」, 不是「这一轮结束了」
   *     ⇒ 误发会把还在跑的推理杀掉 (`chat-stream.ts` 里 `sawFailed` 也**不并进**
   *     `sawDone`, 就是这个原因)。
   *   ⛔ **不弹错** —— 「接不回来」是常态分支 (G-4), 不是异常。
   */
  const handleResumeFailed = useCallback(
    (chunk: ChatChunk) => {
      // 服务端契约订正 20: `snapshot` 键**恒在** (值可为 null)
      //   ⇒ 「有快照可用」与「连快照都没有」由**键在不在**区分。
      const serverSnap = readServerSnapshot(chunk);
      // 服务端给的快照比本机新 ⇒ 以它为准 (与 attach_failed 的降级路径同款口径)。
      if (serverSnap?.content && serverSnap.content !== streamingContentRef.current) {
        streamingContentRef.current = serverSnap.content;
        setStreamingContent(serverSnap.content);
        if (serverSnap.phases && serverSnap.phases.length > 0) {
          streamingPhasesRef.current = serverSnap.phases as unknown as ExecutionPhase[];
          setStreamingPhases(streamingPhasesRef.current);
        }
        // ★ [T-405-pc] 同上：正文被服务端快照整份替换 ⇒ 交错段作废，回落折叠形态。
        streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
        streamingSegmentsPending.current = false;
        setStreamingSegments(null);
      }
      // 标 stalled —— 用户要看得见「这一轮没接回来」, 而不是「界面卡住了」。
      //   ⚠️ 与安卓同款 (安卓: messages_local.stalled)；服务端 history 不提供这个字段，
      //     PC 只在本次运行内保留（冻结行也带着），刷新后无法恢复。
      setStreamingStalled(true);
      streamingStalledRef.current = true;
      // 关掉「等首帧」态 (输入框恢复可用) —— **保留**这一行的内容 (不清行!).
      setWaitingFirstFrame(false);
      // 回落历史 (服务端那一轮可能已经落库了) ⇒ 静默补拉, 不弹错。
      queryClient.invalidateQueries({ queryKey: ["history", chatId] });
      console.warn(
        "[sse] 续传接不回来 ⇒ 降级 (不弹错):",
        readResumeStatusLabel(chunk.resumeStatus ?? null),
      );
    },
    [chatId, queryClient],
  );

  // =========================================================================
  // ★ [2026-11-14 · 订正 28 · L-28r] **补充边界** —— 把这一轮切开
  // ---------------------------------------------------------------------------
  //   「用户在 agent 跑的时候补了一句话（插队）」⇒ 后端**不另起一轮**
  //   （同一 turn、同一把 SSE 流）⇒ agent 读到了补充并接着回答 ⇒ **功能是通的**，
  //   但**排版不对**：两段回答并成同一条 assistant 气泡，用户的补充排在它**下面**
  //   ⇒ 看起来像「补充是在补充后内容下面」（PM 2026-11-14 真机报障）。
  //
  //   ⇒ 后端在补充并进去那一刻发一个**无内容帧**（顶层字段 `supplementBoundary`）
  //   ⇒ 端侧据此：① 当前流式气泡**收尾** ② 补充那条**按自己的角色**插进去
  //     ③ 续答进**新**的气泡 ⇒ 顺序 = [A1][补充][A2]。
  // =========================================================================

  /**
   * 流式累积归零（正文 / 事件 / 阶段）—— 切气泡时用。
   *   ⇒ 归零之后 arriving 的正文就是**新**气泡的内容（续答）。
   */
  const resetStreamingAccumulation = useCallback(() => {
    // ★ [PC-P0] 撤销未提交的 rAF：否则下一轮第一段会带着上一轮的 pending 标记提交。
    if (flushRafRef.current != null) {
      cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    streamingContentRef.current = "";
    streamingEventsRef.current = [];
    streamingPhasesRef.current = [];
    // ★ [T-451-pc] 常驻订阅切轮（别的端发起的新一轮）也走这里复位累加器 ⇒
    //   上一轮的正文 / 阶段 ref 不漏给下一轮（否则 reasoning/tool 帧一 flush，
    //   旧正文就被重新写回屏幕，新回复接在上一条后面）。
    //   冻结行在 `freezeLocalRow()` 里已把正文 / 阶段快照走（终态先冻后清）⇒ 不丢内容。
    // ★ [T-405-pc] 交错段跟着流式累积一起归零（切气泡 / 补充边界 ⇒ 续答进新气泡）。
    streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
    streamingSegmentsPending.current = false;
    setStreamingSegments(null);
    streamingEventsPending.current = false;
    streamingPhasesPending.current = false;
    streamingTurnMetaPending.current = false;
    waitingFirstFramePending.current = false;
    setStreamingContent("");
    setStreamingEvents([]);
    setStreamingPhases([]);
  }, []);

  /**
   * ★ [T-451-pc · 2026-12-23] **常驻订阅里「切轮」= 新的一轮开始** ⇒ 复位 per-turn 渲染态。
   *
   * ## 病根（真机 2026-12-23：服务端起轮 / 安卓发起轮次，PC 停在会话页显示错乱）
   *
   *   PC 自己的轮在 `startStream` 里做过完整复位（流式行 id / 计时 / 累加器）。
   *   而**别的端发起的轮**只走常驻订阅 `onChunk` ⇒ 那里原来**只换 turnKey**
   *   （注释明写「不在这里清本机的行」）⇒ 上一轮的
   *     · `streamingContentRef` / `streamingPhasesRef` / `streamingEventsRef`（正文 / 阶段 / 事件累加器）
   *     · `streamingTiming.finishedAt`（迟到帧闸据此把新轮正文整帧丢掉）
   *     · `localRowIdRef` / `turnAnchorRef`（新轮复用上一轮的行 id）
   *   全都漏给下一轮。
   *
   * ## 口径（对齐安卓 `SsePipeline.bindPersistentTurn`：切轮时 per-turn 状态全复位）
   *
   *   ① 累加器归零（`resetStreamingAccumulation`）；
   *   ② 流式行身份 / 计时归零 ⇒ 下一帧 `ensureRow()` 造**新**行、起新表；
   *   ③ 迟到帧闸不再误伤新轮（`finishedAt` 归 null）。
   *
   * ⛔ **只给「不是本端发起的轮」用**（判据在 `lib/foreign-turn.ts` 的
   *   `shouldResetSubscribedTurn` ⇒ 只认「本端发起过的轮次身份」），
   *   本端自己的轮仍由 `startStream` 复位 ⇒ 行为逐字不变。
   */
  const beginSubscribedTurn = useCallback(() => {
    resetStreamingAccumulation();
    localRowIdRef.current = null;
    setStreamingAssistantId(null);
    streamingTimingRef.current = null;
    setStreamingTiming({ startedAt: Date.now(), finishedAt: null, elapsedMs: null });
    streamingTurnMetaRef.current = EMPTY_STREAMING_TURN_META;
    setStreamingTurnMeta(EMPTY_STREAMING_TURN_META);
    setStreamingStalled(false);
    streamingStalledRef.current = false;
    // 行 id 锚点归零（⛔ 这里**不**写死新锚点）—— 下一帧 `ensureRow()` 里
    // `turnAnchorRef == null` 时会当场取一次 ⇒ 新轮的行 id 与上一轮不同
    // （原来 `turnAnchorRef` 只在 `startStream` 赋值、从不清 ⇒ 跨轮复用同一个行 id）。
    turnAnchorRef.current = null;
  }, [resetStreamingAccumulation]);
  const beginSubscribedTurnRef = useRef<(() => void) | null>(null);
  beginSubscribedTurnRef.current = beginSubscribedTurn;

  /**
   * ★ [订正 28 · L-28r] 收到「补充边界」帧 ⇒ 把这一轮切开。
   *
   *   ⛔ 端侧**零推算**：正文 / 事件 / 阶段 / 计时都是**搬过去**的（判据在
   *     `lib/supplement-boundary.ts` 的 `planSupplementCut`，纯函数、可断言）。
   *   ⛔ **幂等**：同一帧可能重放（重连 / 接回）⇒ 同一条补充只插一次。
   */
  const applySupplementBoundary = useCallback(
    (sb: SupplementBoundary) => {
      // ⚠️ 既没有收件箱行 id、又没有正文 ⇒ 这一帧什么都不是 ⇒ 不插空气泡。
      if (!sb.id && !sb.content) return;
      const rowId = supplementRowId(sb.id);
      if (handledSupplementIdsRef.current.has(rowId)) return;
      handledSupplementIdsRef.current.add(rowId);

      const now = Date.now();
      const timing = streamingTimingRef.current;
      const plan = planSupplementCut({
        boundary: sb,
        now,
        segment: {
          content: streamingContentRef.current,
          richEvents: dedupeRichEvents(streamingEventsRef.current),
          phases: streamingPhasesRef.current,
          startedAt: timing?.startedAt ?? null,
          finishedAt: null,
          elapsedMs: timing?.elapsedMs ?? null,
          turnKey: streamingTurnKeyRef.current,
        },
      });
      // ★ [T-144] 续答气泡（A2）也要带上段号锚点 #N（N = 服务端本次切段后的段数）
      //   ⇒ 与补充行同段号、与服务端历史行同锚点 ⇒ orderByTurnSegment 第一次就排对。
      //   ⚠️ **N=1 时不改**（`offset=0` ⇒ 第一段本来就切不开 ⇒ 服务端只有一段、锚点 `#1`）
      //   ⇒ 续答行保持原基键 ⇒ 与服务端那一行认得亲（否则会多出一条气泡）。
      if (sb.segmentIndex != null && sb.segmentIndex >= 2 && streamingTurnKeyRef.current) {
        const base = String(streamingTurnKeyRef.current).replace(/#\d+$/, "");
        streamingTurnKeyRef.current = `${base}#${sb.segmentIndex}`;
        setStreamingTurnKey(streamingTurnKeyRef.current);
      }
      // ① 收尾的那一段 + ② 插进来的补充（按出现顺序 ⇒ [A1][补充]）
      //   ⚠️ 补充来得太早（agent 还没吐出任何东西）⇒ 前半截是**空的**
      //   ⇒ 不生成空气泡，只插补充那条。
      const hasContentBeforeCut =
        plan.closedSegment.content.trim() !== "" ||
        plan.closedSegment.richEvents.length > 0 ||
        plan.closedSegment.phases.length > 0;
      setCutRows((prev) =>
        hasContentBeforeCut
          ? [...prev, plan.closedSegment, plan.supplementRow]
          : [...prev, plan.supplementRow],
      );
      turnWasSplitRef.current = true;
      // ③ 续答进**新**的气泡
      resetStreamingAccumulation();
    },
    [resetStreamingAccumulation],
  );

  /**
   * ★ [订正 28 · L-28r] 这一轮的**最后一段**也要收尾成独立气泡。
   *
   *   什么时候用：终态帧一到，流式行会被撤掉（`clearLocalRow`）⇒ 那一段
   *   （续答 A2）会跟着**一起消失** ⇒ 用户看不到后半截回答。
   *   ⇒ 这一轮被补充切开过 ⇒ 先把它收尾进 `cutRows` 再撤流式行。
   *
   *   ⚠️ **只在这一轮被切开过时才做** —— 没切开的老路径行为**逐字不变**。
   */
  const closeTailSegment = useCallback(() => {
    const timing = streamingTimingRef.current;
    const now = Date.now();
    const content = streamingContentRef.current;
    const richEvents = dedupeRichEvents(streamingEventsRef.current);
    const phases = streamingPhasesRef.current;
    // ⚠️ 这一段啥都没有（模型零产出）⇒ 不生成空气泡。
    if (content.trim() === "" && richEvents.length === 0 && phases.length === 0) {
      resetStreamingAccumulation();
      return;
    }
    const closed: ClosedSegmentRow = {
      kind: "assistant",
      id: `cut:tail:${localRowIdRef.current ?? now}`,
      content,
      richEvents,
      phases,
      startedAt: timing?.startedAt ?? null,
      finishedAt: now,
      elapsedMs:
        timing?.elapsedMs ??
        (timing ? Math.max(0, now - timing.startedAt) : null),
      turnKey: streamingTurnKeyRef.current,
      createdAt: new Date(now).toISOString(),
    };
    setCutRows((prev) => [...prev, closed]);
    resetStreamingAccumulation();
  }, [resetStreamingAccumulation]);

  /**
   * ★ 流帧处理 —— **发起流与只读接入流共用这一条** (契约 L-57)。
   *
   * 两者的帧语义完全一样 (正文 / 思考 / 富事件 / 审批事件) ⇒ 同一个 handler,
   * ⛔ 不写第二遍同型代码 (web 定稿版 `accumulateChunk` 同样只有一份)。
   *
   * @param rowPrefix   本机那一行的 id 前缀 (发起流 `streaming` / 接入流 `attach`)
   * @param attachments 发起流的附件 (用于错误条的重试上下文); **null** = 静默
   *                    (只读接入流出错不打扰用户 —— 契约 L-50 同款降级)
   */
  const handleStreamChunk = useCallback(
    (
      chunk: ChatChunk,
      rowPrefix: "streaming" | "attach",
      attachments: PendingAttachment[] | null,
    ) => {
      if (!chatId) return;
      // ★ [T-451-pc] 同步消费「常驻订阅刚切到一轮新轮」标记（**只对本帧有效**）——
      //   切轮与本帧处理在同一个 tick ⇒ React state 还没 flush ⇒ 闭包里的
      //   `isStreaming` / `streamingTiming` 还是上一轮的 ⇒ 迟到帧闸会整帧吞掉新轮正文。
      const freshTurn = subscribedTurnFreshRef.current;
      subscribedTurnFreshRef.current = false;
      // ★ [T-447] 任何一帧到达 ⇒ 这一轮不再「等首帧」⇒ 取消超时看门狗。
      firstFrameSeenRef.current = true;
      cancelFirstFrameWatchdog();
      // ★ [PC-P0] waiting first frame → 收到任意 chunk 即结束 typing（rAF 合并提交）。
      waitingFirstFramePending.current = true;
      scheduleStreamingFlush();
      // ★ RC-5: 失败帧**不是内容帧** (正文空、无 messageId) ⇒ 单独一条路走,
      //   ⛔ 不许把它当普通帧累积 (它会把空正文当增量, 也会误触发终态分支)。
      if (isResumeFailedFrame(chunk)) {
        handleResumeFailed(chunk);
        return;
      }
      // ★ v2 (契约订正 16): 帧顶层的 `turnKey` ⇒ 本轮身份 (第一帧就有)。
      if (!streamingTurnKeyRef.current && chunk.turnKey) {
        streamingTurnKeyRef.current = chunk.turnKey;
        setStreamingTurnKey(chunk.turnKey);
      }

      // ★ a4 契约 v1 · W-1 —— 认「顶层字段 `deletedDeliverables`」这一帧。
      //   ⛔ 它**不是** events[] 里的一条富事件 (契约 §二: 走顶层字段,
      //     老版本端侧天然安全) ⇒ 在**消费层**认, 不改帧解析器 (H-8)。
      //   ⛔ 端侧**零判断** (H-4): 收到 id 就记 —— 不查本地有没有这个交付物、
      //     不猜服务端语义、不加任何前置条件。
      //   ⚠️ 这帧**不带 `id:` 行** ⇒ 游标不推进 (读帧层已按契约 L-34 处理)。
      const deletedIds = parseDeletedDeliverables(chunk);
      if (deletedIds && deletedIds.length > 0) {
        markDeletedDeliverables(deletedIds);
      }

      // ★ [2026-11-14 · 订正 28 · L-28r] —— 认「顶层字段 `supplementBoundary`」这一帧。
      //   「用户在 agent 跑的时候补了一句话（插队）」⇒ 后端**不另起一轮**
      //   （同一 turn、同一把 SSE 流）⇒ agent 读到了补充并接着回答 ⇒ **功能是通的**，
      //   但**排版不对**（两段回答并成一条、补充排在它下面 ⇒ PM 2026-11-14 报障）。
      //
      //   ⇒ 这一帧是「**这里**插进来一条补充」⇒ ① 当前流式气泡**收尾**
      //     ② 补充那条**按自己的角色**插进去 ③ 续答进**新**的气泡。
      //
      //   ⚠️ 这一帧是**无内容帧**（没有 content / reasoning / done…）⇒ 认完就收工
      //     （不许把 `supplementBoundary.content` 当正文累积!).
      const supplement = parseSupplementBoundary(chunk);
      if (supplement) {
        // ★ [T-175] 切气泡前先同步提交正文 —— 否则 rAF 队列里的 content
        //   会晚于「切开」动作写入，导致上一段气泡正文缺失 / 错位。
        flushStreamingContent();
        applySupplementBoundary(supplement);
        return;
      }

      // 本机那一行: **第一次有内容才建** —— 控制帧 (attach_ok) 不带内容,
      // 建早了会挂一个空气泡。
      const ensureRow = () => {
        if (localRowIdRef.current) return;
        // ★ [PC-20261207-12] **接入流也走稳定 id**（原来 attach 是 `attach-<chatId>`，
        //   同一会话多次接入会撞同一个 id —— 反而更糟）。
        //   锚点：本端发送的轮已在 `sendInternal` 落过 ⇒ 复用；
        //         服务端起的轮 / 刷新后接入 ⇒ 此刻落一次（本轮内不再变）。
        if (turnAnchorRef.current == null) {
          turnAnchorRef.current = Date.now();
        }
        localRowIdRef.current = stableLocalRowId(
          chatId ?? "",
          "assistant",
          assistantAnchorAfter(turnAnchorRef.current),
        );
        setStreamingAssistantId(localRowIdRef.current);
        // ★ [2026-11-13] **接回**（attach）路径也要起表 ——
        //   否则「接回来的一轮」没有秒表（直播路径在 `startStream` 里起表了）。
        //   服务端随后给 startedAt 的话，chunk 处理器会覆盖成服务端的值。
        if (!streamingTimingRef.current) {
          const t: TurnTiming = {
            startedAt: Date.now(),
            finishedAt: null,
            elapsedMs: null,
          };
          streamingTimingRef.current = t;
          setStreamingTiming(t);
        }
      };

      if (chunk.content) {
        // ★ [PC-20261207-19] **迟到帧闸**（对齐安卓 `decideLateFrame` / T-036）。
        //
        //   这一行如果**已经收尾**（`!streaming && finishedAt != null`），
        //   晚到的内容帧**不许写** —— 否则用户点了停止之后气泡还在冒字，
        //   看起来像「停止没生效」。
        //
        //   ⚠️ 只挡**正文**，不挡收尾 —— 终态帧该执行的收尾照样执行（见下面的终态分支）。
        //     安卓踩过这个坑：连收尾一起挡 ⇒ 服务端立刻取消的那一轮**永远等不到终态**
        //     ⇒ `finishedAt` 永远 NULL ⇒ 空气泡 + 停止键常亮（真机 session 1035）。
        //
        //   ★ [T-451-pc] **刚切到一轮新轮的那一帧**不算迟到帧（`freshTurn`）：常驻订阅里
        //     `beginSubscribedTurn()` 与本帧处理在**同一个 tick** ⇒ 闭包里的
        //     `isStreaming` / `streamingTiming` 还是**上一轮**的 state（上一轮收尾后
        //     `finishedAt != null` 且没有流式行）⇒ 这一帧的正文会被整帧吞掉
        //     ⇒ 新回复缺开头。
        const late = decideSubscribedFrameWrite(
          {
            freshTurn,
            streaming: isStreaming,
            finishedAt: streamingTiming?.finishedAt ?? null,
          },
          // 终态帧的判据与下面收尾分支同口径（done+messageId / cancelled / error / terminalReason）。
          isTerminalDone(chunk) || isCancelFrame(chunk) || !!chunk.error || !!chunk.terminalReason,
        );
        if (!late.writeContent) return;
        ensureRow();
        // ★ [T-175] **只写 ref，不每帧 setState 字符串拼接**。
        //   `streamingContentRef.current += chunk.content` 是 O(1) amortized（JS 字符串 rope），
        //   而旧的 `setStreamingContent(prev => prev + chunk.content)` 每帧都构造一个新字符串
        //   ⇒ 一轮 8 万帧（服务端回放无上限时）就是 8 万次全串复制 ⇒ O(n²) ⇒ 渲染线程卡死。
        //   ⇒ 由下方 `scheduleStreamingFlush()` 在 rAF 里一次性提交。
        streamingContentRef.current += chunk.content;
        // ★ [T-405-pc] 同一帧的正文增量进交错段（只追尾当前正文段，阶段切换才开新段）。
        //   ⚠️ 放在**正文真的写进去之后** —— 上面那道迟到帧闸拦掉的帧不许进段。
        streamingSegmentsRef.current = appendSegmentFrame(
          streamingSegmentsRef.current,
          { content: chunk.content, ts: Date.now() },
        );
        streamingSegmentsPending.current = true;
        scheduleStreamingFlush();
      }
      // ★ T-16 · 思考链 → phases —— 按**服务端的分段决定**落位 (端侧零推算)。
      //   「该合成几条」是**服务端**的决定 (v2 落库的 phases_json 已是合并形态);
      //   端侧再合并一次 = 把服务端刻意分开的思考段粘回去 ⇒ 次数漂移。
      //   ⇒ 直播帧的 reasoning 是**逐 delta 原文** (一轮 109 帧 × 15 字),
      //     而落库的是**合并过的** (同一轮 4 段) ⇒ 两个形状不一样。
      //     旧写法 (每条 delta 各自一个 phase) ⇒ 直播视图碎成"一小句一小句",
      //     跟刷新之后的历史视图对不上 (gaga 真机报的 bug)。
      //   ⇒ 帧**顶层**的 `thinkingCount` 就是服务端合并后的段数 (与落库同一个函数)
      //     ⇒ 按它落位 = 零推算, 且直播视图与历史视图逐段一致。
      //   ⇒ 老服务端 (v1) 没给段号 ⇒ `appendServerThinking` 走兼容分支 (相邻并一条)。
      if (chunk.reasoning) {
        ensureRow();
        streamingPhasesRef.current = appendServerThinking(
          streamingPhasesRef.current as unknown as SsePhase[],
          chunk.reasoning,
          Date.now(),
          chunk.thinkingCount
        ) as unknown as ExecutionPhase[];
        streamingPhasesPending.current = true;
        // ★ [T-405-pc] 思考 delta 进交错段：段号沿用服务端 `thinkingCount`
        //   （`appendSegmentFrame` 内部与 `appendServerThinking` 同口径，端侧不另算段数）。
        streamingSegmentsRef.current = appendSegmentFrame(
          streamingSegmentsRef.current,
          {
            reasoning: chunk.reasoning,
            thinkingCount: chunk.thinkingCount,
            ts: Date.now(),
          },
        );
        streamingSegmentsPending.current = true;
        scheduleStreamingFlush();
      }
      // ★ 四要素 (服务端权威值) —— 端侧**只渲染不推算** (T-15 / T-16 / T-17)。
      //   服务端给了才覆盖; 没给 (老服务端) ⇒ 保持 null ⇒ 渲染层走本地兜底。
      if (
        typeof chunk.elapsedMs === "number" ||
        typeof chunk.toolCallCount === "number" ||
        typeof chunk.thinkingCount === "number" ||
        typeof chunk.startedAt === "number" ||
        typeof chunk.terminalReason === "string"
      ) {
        const cur = streamingTurnMetaRef.current;
        const next: StreamingTurnMeta = {
          elapsedMs:
            typeof chunk.elapsedMs === "number" ? chunk.elapsedMs : cur.elapsedMs,
          toolCallCount:
            typeof chunk.toolCallCount === "number"
              ? chunk.toolCallCount
              : cur.toolCallCount,
          thinkingCount:
            typeof chunk.thinkingCount === "number"
              ? chunk.thinkingCount
              : cur.thinkingCount,
          terminalReason:
            typeof chunk.terminalReason === "string"
              ? chunk.terminalReason
              : cur.terminalReason,
          startedAt:
            typeof chunk.startedAt === "number" ? chunk.startedAt : cur.startedAt,
        };
        streamingTurnMetaRef.current = next;
        streamingTurnMetaPending.current = true;
        scheduleStreamingFlush();
      }
      // ★ [2026-11-13] 计时同步 —— 服务端给了 `startedAt` / `elapsedMs` 就用服务端的
      //   （四要素以服务端为权威，契约 订正 12 / T-15）；没给 ⇒ 保持本地时钟兜底。
      //   ⚠️ 只在**值真的变了**时才 setState ⇒ 不会每帧都重渲染。
      {
        const curT = streamingTimingRef.current;
        const srvStartedAt =
          typeof chunk.startedAt === "number" ? chunk.startedAt : null;
        const srvElapsedMs =
          typeof chunk.elapsedMs === "number" ? chunk.elapsedMs : null;
        if (
          curT &&
          (srvStartedAt != null || srvElapsedMs != null) &&
          (curT.startedAt !== srvStartedAt || curT.elapsedMs !== srvElapsedMs)
        ) {
          const nextT: TurnTiming = {
            startedAt: srvStartedAt ?? curT.startedAt,
            finishedAt: curT.finishedAt,
            elapsedMs: srvElapsedMs ?? curT.elapsedMs,
          };
          streamingTimingRef.current = nextT;
          setStreamingTiming(nextT);
        }
      }
      // ★ 天眼 (T-13 / 订正 11): `error{code:'OUTPUT_FILTER_HIT'}` ⇒
      //   **撤掉已渲染的 partial 正文**, 换成天眼文案 (合规要求)。
      //   状态机那边已经把**记录**里的正文清了 (purgeContent) —— 这里清**渲染层**的。
      //   ⚠️ 天眼帧的形状是 `{type:'error', code, content:'❗️天眼…'}` ——
      //     文案在 `content` 里, 所以「撤 partial」= 把累计正文换成这一帧的 content。
      if (chunk.code === OUTPUT_FILTER_HIT_CODE) {
        streamingContentRef.current = chunk.content ?? "";
        // ★ [T-405-pc] 天眼把已渲染的 partial 正文整份撤掉 ⇒ 交错段里的旧正文必须一起作废
        //   （⛔ 不许在段里留下违规正文），回落折叠形态。
        streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
        streamingSegmentsPending.current = false;
        setStreamingSegments(null);
        const next: StreamingTurnMeta = {
          ...streamingTurnMetaRef.current,
          terminalReason: "filtered",
        };
        streamingTurnMetaRef.current = next;
        streamingTurnMetaPending.current = true;
        // 天眼帧是终态语义 ⇒ 同步 flush，不能让违规正文留在 rAF 队列里。
        flushStreamingContent();
      }
      // 阶段 8 chat-id-13/17 — 抽 approval_request / approval_granted /
      //   approval_denied 事件走 ApprovalBanner / store, 不进 message.richEvents
      //   (跟 web page.tsx:622-655 + Android ApprovalBanner 同款)。
      //   ⛔ 'feedback' 不在契约的活类型名单里 ⇒ 归一层 (`lib/rich-events.ts`)
      //     已经把它整条丢掉 (gagaOS §⑥ 点赞/点砍整体删除)。
      const dispatch = (ev: RichEventBase) => {
        if (!ev || typeof ev !== "object") return;
        const type = ev.type;
        if (type === "approval_request") {
          const req = toApprovalRequest(ev);
          if (req) addPendingApproval(req);
          return; // 不进 richEvents (banner 唯一展示源)
        }
        if (type === "approval_granted" || type === "approval_denied") {
          // ★ 只收**那一条** (契约 L-32a / L-32b / 任务书 P-12) —— 兄弟 pending
          //   必须并存。认不出是哪一条 ⇒ 不删 (宁多留一张卡, 不可错删兄弟)。
          if (ev.pending_id) removePendingApproval(ev.pending_id);
          return;
        }
        // ★ [T-335-pc · 第三阶段 · 2026-12-08] **任务进度** (`todo_updated`) ⇒
        //   session 级 todo 账本 ⇒ 工作区面板「任务进度」tab。
        //
        //   为什么在这里（而不是某个更早/更晚的层）：
        //     · 这里已经是**三条流路的汇合点** —— 发起流 (`onTurnChunk`) / 只读接入
        //       (`entry.onFrame`) / 常驻订阅 (`handleStreamChunkRef`) **全部**走到
        //       `handleStreamChunk` ⇒ 只挂一处就三路通吃（契约 L-57 同款口径）；
        //     · 事件已经过归一层（`normalizeChatChunk`）⇒ `ev.todos` 必是
        //       `TodoItem[]`（归一里的 `normalizeTodoItems` 兜过底）。
        //
        //   ⛔ **不进 `richEvents` / `phases`** ⇒ 直接 return：
        //     它是**状态**不是**一条消息**（同 approval_* 的口径）。放进去的话
        //     ① 每条气泡都会挂一张「todo_updated · {...}」原始 JSON 卡
        //       (`RichEventBubble` 的 default 分支)；
        //     ② 状态会跟着消息滚动，而它属于**会话**（面板关着重开也要在）。
        if (type === "todo_updated") {
          setSessionTodos(chatId, ev.todos);
          return;
        }
        ensureRow();
        streamingEventsRef.current = [...streamingEventsRef.current, ev];
        streamingEventsPending.current = true;
        // tool 事件同时进 phases 时间线 (跟 web page.tsx:648-655 同款)
        streamingPhasesRef.current = [
          ...streamingPhasesRef.current,
          {
            type: "tool",
            event: ev as unknown as Record<string, unknown>,
            ts: Date.now(),
          },
        ];
        streamingPhasesPending.current = true;
        // ★ [T-405-pc] 工具事件进交错段（一条事件一段，不合并 tool_start / tool_done）。
        //   位置与上面 phases 的 push 同一处 ⇒ 「进时间线」与「进交错段」永远同口径。
        streamingSegmentsRef.current = appendSegmentFrame(
          streamingSegmentsRef.current,
          { event: ev as unknown as Record<string, unknown>, ts: Date.now() },
        );
        streamingSegmentsPending.current = true;
        scheduleStreamingFlush();
      };
      if (chunk.event) dispatch(chunk.event);
      if (chunk.events && chunk.events.length > 0) {
        for (const ev of chunk.events) dispatch(ev);
      }
      if (isTerminalDone(chunk)) {
        // ★ [T-175] 终态前同步提交正文 —— 最后一帧不能留在 rAF 队列里。
        flushStreamingContent();
        // 终态 → 用 server messageId 替换本地临时 id (由 history 认亲)
        const serverId = chunk.messageId!;
        // C4-08 · 「AI 回复到达」系统通知 ——
        //   仅窗口不在前台时弹 (主进程算 isFocused, 不用 document.hidden).
        //   取消帧 / error 帧不走这里 ⇒ 用户按停止时**不**通知
        //   (gaga 口径: 打断 = 彻底丢弃产出).
        void notifyAiReplyArrived({
          chatId,
          chatTitle: chatTitleRef.current,
          content: chunk.fullContent ?? streamingContentRef.current,
          phases: streamingPhasesRef.current,
        });
        // ★ [订正 28 · L-28r] 这一轮被补充切开过 ⇒ **最后一段**（续答 A2）先收尾成
        //   独立气泡 —— 不然下面 `clearLocalRow()` 撤掉流式行时, 后半截回答会**跟着消失**。
        //   ⚠️ 没切开过 ⇒ 什么都不做（老路径逐字不变）。
        if (turnWasSplitRef.current) {
          closeTailSegment();
        }
        // ★ [2026-11-13] 收表（**必须在 clearLocalRow 之前** —— 它会清 turnKey）。
        finishTurnTiming();
        // ★ [T-138 + T-399] **先冻结本地流式内容，再清流式行** —— 安卓同款做法：
        //   服务端增量落库先写空正文行（约 1.6s 后才补正文）⇒ 这段窗口里
        //   只渲染冻结行（= 用户刚看到的完整内容）⇒ 气泡不再闪/消失。
        //   ⚠️ 通过统一 helper 冻结（终态 / 取消 / 用户按停止共用同一口径）。
        const frozenTk = streamingTurnKeyRef.current;
        const frozenReason = readTerminalReason(chunk);
        freezeLocalRow(frozenReason, {
          emptyReply: chunk.emptyReply === true,
        });
        clearLocalRow();
        // ★ [T-416-pc] 正常完成路径**不刷 history**：
        //   刷新 chats 只更新标题；冻结行已在本地转正为历史（见下面的写入），
        //   服务端数据由异常路径刷新回来后走 `diffHistory` 增量合并。
        queryClient.invalidateQueries({ queryKey: ["chats"] });
        // ★ [T-416-pc] 冻结行转正为本地历史：写入 React Query 的 history 缓存，
        //   但**不 invalidate** ⇒ 不触发 refetch，不产生全量重渲染/排版跳动。
        //   服务端随后刷新回来时按 `mergeKeyOf`（turnKey / cid / supp）认亲、逐条 patch。
        {
          const frozen = frozenAssistantRowRef.current;
          // ★ [T-451-pc] **只认「这一轮冻出来的那一行」** —— 本轮零产出时 `freezeLocalRow`
          //   直接 return，`frozenAssistantRowRef` 里留的是**上一轮**的冻结行；
          //   拿它转正会把上一轮的正文再写一遍 / 把它挪到别的轮次后面。
          const frozeThisTurn =
            !!frozen && (frozen.turnKey ?? null) === (frozenTk ?? null);
          // ★ [T-451-pc] **本端乐观行只属于本端自己发起的轮** ——
          //   `pendingUserMsgRef` 跨轮存活（上一条本端消息一直留着），原来终态不分
          //   发起方一律拿它当「本轮 user 行」⇒ 别端 / 服务端起的轮把 assistant 插到
          //   **旧 user 行**后面（顺序错乱）并把旧乐观行再标一次已认亲。
          //   判据：本端建过的轮（`ownTurnKeysRef`）或「这条乐观行就是这一轮发的」
          //   （`pendingUserTurnKeyRef`）；老服务端帧不带 turnKey ⇒ 保持老行为。
          //   ★ [T-451-pc · M1] **按基键比较** —— 本轮被补充切段后 `frozenTk` 带 `#N`
          //   （`applySupplementBoundary` 改的），而集合里存的是**基键** ⇒ 全等比较恒 false
          //   ⇒ 本端轮被误判成别端轮 ⇒ 乐观 user 行不转正（倒挂回归）。
          const ownTurn =
            !frozenTk ||
            setHasTurnIdentity(ownTurnKeysRef.current, frozenTk) ||
            sameTurnIdentity(pendingUserTurnKeyRef.current, frozenTk);
          const pendingUser = ownTurn ? pendingUserMsgRef.current : null;
          // 别端发起的轮：本轮 user 行由 `user_row_created` 记在 `turnUserCidRef`。
          //   ★ [T-451-pc · M1] 同样按**基键**查（段锚点 `tk#N` ⇒ 查基键 `tk`）。
          const turnUserCid = findTurnCid(turnUserCidRef.current, frozenTk);
          // ★ [T-426-pc] 本轮 user 行也一起转正（若缓存里还没有）——
          //   旧实现只写 assistant 行 ⇒ user 行只剩渲染层 `withPendingUser` 拼在末尾
          //   ⇒ 气泡倒挂 [assistant, user]。⇒ 走纯函数 `promoteTurnToHistory`：
          //   user 行写在本轮 assistant 行**前面**；已有同身份行则不重复。
          //   ⚠️ 没有 pendingUserMsg（服务端起轮 ⇒ 服务端自己写了 user 行）⇒ 只写 assistant。
          //   ★ [T-451-pc] 别端发起的轮没有本端乐观行 ⇒ 传 `turnUserCid`
          //     （`user_row_created` 记下的本轮 cid）让 assistant 排在**本轮** user 行后面。
          const localUserRow: ChatMessage | null = pendingUser
            ? {
                id: pendingUser.id,
                role: "user",
                content: pendingUser.content,
                createdAt: pendingUser.createdAt,
                clientMsgId: pendingUser.clientMsgId ?? null,
                imageUrls: pendingUser.imageUrls,
                attachedFileIds: pendingUser.attachedFileIds,
                attachedFileNames: pendingUser.attachedFileNames,
              }
            : null;
          const localHistoryRow: ChatMessage | null =
            frozen && frozeThisTurn
              ? {
                  id: frozen.id,
                  role: "assistant",
                  content: frozen.content,
                  createdAt: new Date(frozen.finishedAt || Date.now()).toISOString(),
                  turnKey: frozen.turnKey,
                  richEvents: frozen.richEvents,
                  phases: frozen.phases,
                  // ★ [T-423-pc] 本地段随冻结行一起转正（已在 freezeLocalRow 中随段内容
                  //   一起快照，不再受 clearLocalRow 清 ref 的影响）⇒ 流结束走交错视图时
                  //   不会因 history 缓存里没段而「啪」地掉回折叠形态（T-416 无刷新配套）。
                  segments: frozen.segments?.length ? frozen.segments : undefined,
                  terminalReason: frozen.terminalReason,
                  emptyReply: frozen.emptyReply,
                  stalled: frozen.stalled,
                  thinkingCount: frozen.thinkingCount,
                  toolCallCount: frozen.toolCallCount,
                }
              : null;
          if (localHistoryRow) {
            queryClient.setQueryData<{ messages: ChatMessage[] }>(
              ["history", chatId],
              (old) => {
                const list = old?.messages ?? [];
                const next = promoteTurnToHistory(list, {
                  userRow: localUserRow,
                  assistantRow: localHistoryRow,
                  clientMsgId: turnUserCid,
                });
                if (next === list) return old;
                return { ...(old ?? {}), messages: next };
              },
            );
          } else if (localUserRow) {
            // ★ [T-451-pc] **本轮没有冻结行**（被补充切开 ⇒ 尾段进了 `cutRows`；
            //   或本轮零产出）⇒ 只把本端乐观 user 行按身份 upsert 进缓存。
            //   位置：追加末尾 ⇒ 渲染层里它排在 `cutRows`（本轮的 A1 / 补充 / A2）**之前**
            //   ⇒ 顺序 = [user, A1, 补充, A2]（老口径把它插到**上一轮** assistant 前面 ⇒ 更糟）。
            queryClient.setQueryData<{ messages: ChatMessage[] }>(
              ["history", chatId],
              (old) => {
                const list = old?.messages ?? [];
                // 服务端那一行已经到了（`user_row_created` 写过）⇒ 不动（保服务端 id）。
                const key = mergeKeyOf(localUserRow);
                if (key && list.some((m) => mergeKeyOf(m) === key)) return old;
                const next = upsertHistoryRow(list, localUserRow, {
                  turnKey: frozenTk,
                  clientMsgId: localUserRow.clientMsgId ?? null,
                });
                if (next === list) return old;
                return { ...(old ?? {}), messages: next };
              },
            );
          }
          // 本地乐观行退休（缓存里已有同身份 user 行 ⇒ 不再拼乐观行）。
          if (pendingUser) setPendingUserAdopted(true);
        }
        // ★ [T-138 · B → T-416-pc] 递增重试改为**只撤冻结行的本地状态推进**：
        //   不再 invalidate history，也不从 query cache 查服务端正文。
        //   冻结行已是本地历史真值；服务端数据仅在异常/取消路径刷新时按身份 diff 合并。
        {
          const delays = [3000, 6000, 12000];
          // ★ [T-451-pc] `clearLocalRow()` 现在会把 `streamingContentRef` 归零
          //   ⇒ 冻结长度改读**本轮冻结行快照**（同一轮、同一份正文），不依赖已清空的 ref。
          const frozenNow = frozenAssistantRowRef.current;
          const frozenLen =
            frozenNow && (frozenNow.turnKey ?? null) === (frozenTk ?? null)
              ? frozenNow.content.trim().length
              : 0;
          terminalRefreshTimersRef.current.forEach((t) => window.clearTimeout(t));
          terminalRefreshTimersRef.current = delays.map((ms) =>
            window.setTimeout(() => {
              // 本地冻结行已稳定存在 ⇒ 到点撤掉「临时冻结」标记，本地历史继续显示正文。
              const frozen = frozenAssistantRowRef.current;
              if (frozen && frozen.content.trim().length >= frozenLen && frozen.turnKey === frozenTk) {
                setFrozenAssistantRow((cur) => (cur?.turnKey === frozenTk ? null : cur));
                terminalRefreshTimersRef.current.forEach((t) => window.clearTimeout(t));
                terminalRefreshTimersRef.current = [];
              }
            }, ms),
          );
        }
        // ★ [批 G8 · 2026-11-02] 终态帧这一刻, 服务端**还没落库**(webhook 还要 ~1s),
        //   ⇒ 上面那次 invalidate 拉回来的仍是旧列表 ⇒ 新会话不出现 (bug1)。
        //   ⇒ 再补一次**延迟**刷新 (等服务端落库完)。web 的同款做法是把 invalidate
        //   放在 auto-title 的 800ms 定时器里 (web chat/[id]/page.tsx:763)。
        //
        // ★★ [T-121 · 2026-11-23] **这里原来只刷 `["chats"]` ⇒ 漏了 `["history"]`**
        //   ⇒ **用户气泡在流走完后消失，退出重进才出现**。
        //
        //   ## 病根（生产实证 · PC 端 diag.log 2026-11-23 22:11）
        //
        //     `认亲 same=true optimistic=pending-user-… optCid=8SJBB4000003VBBVXR4VCE0Q09`
        //     ⇒ **乐观行认亲成功过一次** ⇒ `pendingUserAdopted=true`（T-114 的冻结标记）
        //     ⇒ 乐观行**再也不加回**了（T-114 的设计：认亲成功后它就该退休）。
        //
        //     而**服务端那一行**此刻还**不在 PC 手上的 history 里**（终态帧那一刻
        //     服务端还没落库 ⇒ 上面那次 invalidate 拉回的是旧列表）
        //     ⇒ `historyHasSameUser` 变 false ⇒ 乐观行不加回、服务端行又没来
        //     ⇒ **屏幕上那条气泡凭空消失**。
        //     ⇒ 退出重进 ⇒ `getHistory` 重新拉全量 ⇒ 服务端行回来了 ⇒ 气泡出现。
        //     **与用户现象逐字吻合。**
        //
        //   ## 修法
        //     延迟刷新**必须也刷 `["history"]`** —— 上面的注释自己都写了「服务端还没落库」，
        //     那这次延迟刷新就是**专门为等落库**准备的 ⇒ 只刷 chats 等于白等。
        //     ⇒ 落库完成后再刷一次 history ⇒ 服务端行到位 ⇒ 气泡在（不用退出重进）。
        chatsRefreshTimerRef.current = window.setTimeout(() => {
          // ★ [T-121] 保留刷 chats（会话标题在落库后也会变）；
          // ★ [T-416-pc] history 不再刷 —— 乐观 user 行靠 `client_msg_id`、冻结行靠
          //   `turnKey` 都有本地身份，服务端数据到达时走 diff 增量合并，气泡不会消失。
          queryClient.invalidateQueries({ queryKey: ["chats"] });
        }, 2000);
        // ══════════════════════════════════════════════════════════════
        // ★ [2026-11-14 · 订正 28 · W5] **出队（泵队列）· 收掉已发出去的那条**
        //
        //   规则（PM 拍板）：轮次自然结束 ⇒ 把队首那条当**普通消息**发出去
        //   ⇒ 发完调 `consume` 收掉 ⇒ 再看下一条。
        //
        //   这里只做「收」：**证明它真的发出去了**（服务端落了 user 行、有回复）
        //   ⇒ 这时候收才安全（⛔ 早了 = 用户的话被吞掉）。
        //   「泵下一条」在**流彻底收掉**之后做（见 startStream 的 finally）。
        // ══════════════════════════════════════════════════════════════
        const pumpedId = pumpedItemIdRef.current;
        if (pumpedId) {
          pumpedItemIdRef.current = null;
          void consumeInboxMessage(chatId, pumpedId)
            .then(() => {
              void refreshInboxRef.current?.();
            })
            .catch(() => {
              /* 收不掉 ⇒ 留着（下一轮结束还会再收一次） */
            });
        }
        // ★ [T-399] fullContent / emptyReply 已在上面消费：前者发通知，后者冻结成提示。
        void serverId;
        return;
      }
      if (isCancelFrame(chunk)) {
        // ★ [T-175] 取消前也 flush —— 用户按停止时屏幕上应停在中断前的正文。
        flushStreamingContent();
        // ★ [T-399] 取消帧 (done+cancelled) 同样要冻结正文 + 落 terminalReason='cancelled'：
        //   否则 clearLocalRow 一撤，用户刚看到的半截回答整段消失，且「已停止」徽章不可达。
        //   ⚠️ 服务端取消帧不带 messageId，isTerminalDone 不命中 ⇒ 必须在这里单独收口。
        // ★ [T-402] A 口径：这一轮**零产出** ⇒ freezeLocalRow 不建冻结行（不留空气泡）。
        const cancelReason = readTerminalReason(chunk);
        finishTurnTiming();
        freezeLocalRow(cancelReason, { emptyReply: chunk.emptyReply === true });
        clearLocalRow();
        // ★ [T-399] 服务端广播取消帧时，被取消那一轮的落库行可能已经落了一半
        //   （或者随后被 writeDb 清空正文 + 打 terminalReason='cancelled'）⇒
        //   延迟刷一次 history，让『已停止』徽章/清空后的服务端行与冻结行对齐。
        terminalRefreshTimersRef.current.push(
          window.setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          }, 2000),
        );
        return;
      }
      if (chunk.error) {
        // ★ [T-175] 错误帧同样 flush（天眼那条会自己重置 ref，这里幂等无害）。
        flushStreamingContent();
        if (attachments) {
          setStreamError({
            kind: "server",
            message: String(chunk.error),
            userAttachments: attachments,
          });
        }
        finishTurnTiming();
        clearLocalRow();
      }
    },
    [
      chatId,
      queryClient,
      addPendingApproval,
      removePendingApproval,
      markDeletedDeliverables,
      clearLocalRow,
      finishTurnTiming,
      handleResumeFailed,
      // ★ [订正 28 · L-28r] 补充边界（切气泡）
      applySupplementBoundary,
      closeTailSegment,
      // ★ [T-175] rAF 提交闸门（flush 是幂等的，引用稳定）
      flushStreamingContent,
      scheduleStreamingFlush,
      // ★ [T-399] 终态 / 取消帧统一走冻结 helper
      freezeLocalRow,
      // ★ [T-447] 首帧超时看门狗取消（引用稳定，不引起回调重建）
      cancelFirstFrameWatchdog,
    ],
  );
  // ★ [订正 32] 常驻流 effect 通过 ref 拿最新的帧处理器（effect 只挂一次，不随回调重建）。
  handleStreamChunkRef.current = handleStreamChunk;

  /**
   * ★ [T-447] 武装（或再武装）「发消息后等首帧超时」看门狗。
   *
   *   超时 ⇒ 问 stream-state ⇒ 纯函数 `decideFirstFrameFallback` 给动作：
   *     · finished   ⇒ 已结束 ⇒ finishTurnTiming + clearLocalRow + 刷 history；
   *     · resubscribe⇒ 还在跑 ⇒ bump `subscribeEpoch` 重建常驻订阅（带原游标，服务端回放）+ 再武装；
   *     · wait_again ⇒ 问不到（null）⇒ 再武装；
   *     · skip_old_stream ⇒ 老路径的流正在跑 ⇒ 跳过（不许同一轮两条流）；
   *     · give_up    ⇒ 名额用尽 ⇒ 只记日志。
   */
  const armFirstFrameWatchdog = useCallback(
    (targetChatId: string) => {
      if (firstFrameSeenRef.current) return; // 首帧已到 ⇒ 不用等
      cancelFirstFrameWatchdog();
      const epoch = firstFrameEpochRef.current;
      firstFrameWatchdogRef.current = window.setTimeout(() => {
        firstFrameWatchdogRef.current = null;
        if (firstFrameEpochRef.current !== epoch) return;
        firstFrameArmsRef.current += 1;
        const armsUsed = firstFrameArmsRef.current;
        void (async () => {
          const state = await getStreamState(targetChatId);
          if (firstFrameEpochRef.current !== epoch) return;
          // 防重：老路径的流正在跑这一轮 ⇒ 不许重建订阅（同一轮两条流 ⇒ 重复渲染）。
          //   `attachLiveRef` = 老路径的只读接入流正在跑（attach 不进 streamBusyRef/turnAcRef），
          //   同样算「老路径占着」。
          const oldPathBusy =
            streamBusyRef.current || turnAcRef.current != null || attachLiveRef.current;
          const action = decideFirstFrameFallback(state, {
            oldPathBusy,
            armsUsed,
            maxArms: FIRST_FRAME_FALLBACK_MAX_ARMS,
          });
          diagLog(
            "first-frame-timeout",
            `action=${action} running=${state ? String(state.running) : "null"} ` +
              `arms=${armsUsed} oldPathBusy=${oldPathBusy}`,
          );
          switch (action) {
            case "finished":
              finishTurnTiming();
              clearLocalRow();
              setWaitingFirstFrame(false);
              void queryClient.invalidateQueries({ queryKey: ["history", targetChatId] });
              return;
            case "resubscribe":
              // 重建常驻订阅（带原游标）⇒ 服务端回放；再武装一次看门狗。
              setPersistentOn(true);
              setSubscribeEpoch((e) => e + 1);
              armFirstFrameWatchdog(targetChatId);
              return;
            case "wait_again":
              armFirstFrameWatchdog(targetChatId);
              return;
            case "skip_old_stream":
            case "give_up":
            default:
              return;
          }
        })();
      }, FIRST_FRAME_FALLBACK_MS);
    },
    [cancelFirstFrameWatchdog, clearLocalRow, finishTurnTiming, queryClient, setPersistentOn],
  );

  const startStream = useCallback(
    async (
      text: string,
      attachments: PendingAttachment[],
      /**
       * ★ [2026-11-14 · 订正 28] **额外**要带的知识库条目 id
       *   （泵队列时 = 排队期间挂的引用 ⇒ 出队那一刻要跟着发，服务端 `1bb8cd3`）。
       */
      extraKnowledgeRefs?: string[] | null,
      /**
       * ★ [T-040 · 2026-11-18] **这一轮消息的客户端身份**（ULID）.
       *   · 普通发送 ⇒ 现场生成一个；
       *   · **泵队列** ⇒ **沿用队列项那一个** ⇒ 服务端认出「同一条」⇒ 不写第二条 user 行.
       */
      clientMsgIdOverride?: string | null,
    ) => {
      if (!chatId) return;
      // ★ [T-447] 新一轮开始 ⇒ 上一轮的首帧超时看门狗作废 + 计数归零。
      cancelFirstFrameWatchdog();
      firstFrameArmsRef.current = 0;
      firstFrameSeenRef.current = false;
      // ★ [2026-11-14 · 订正 28] 这一轮是**本端发起**的 ⇒ 轮次结束后由本端**泵队列**。
      myTurnRef.current = true;
      // ★ [订正 30] 这一轮属于**本会话**（自动 attach 的判据用 —— 见上面的说明）。
      ownTurnSessionIdRef.current = chatId;
      // 本机的聊天流**占着**（泵队列要等它彻底收掉才能起下一轮）。
      streamBusyRef.current = true;
      // ★ [PC-20261207-12] **本轮的锚点** —— 只在这里取一次，之后全程复用。
      //
      //   ## 为什么必须当场落定
      //
      //     行 id 由 `stableLocalRowId(sessionId, role, anchorTs)` 算出来。
      //     锚点若事后重算（再调一次 `Date.now()`）⇒ 算出**不同的 id** ⇒
      //     React key 变化 ⇒ 卸载重建 ⇒ Markdown 缓存失效 ⇒ 整块重新排版。
      //     ⇒ 所以锚点存进 `turnAnchorRef`，本轮所有的 id 都从它派生。
      //
      //   ⚠️ 必须声明在 `localRowIdRef.current` 赋值**之前**（assistant 行要用它）。
      const turnUserAnchor = Date.now();
      turnAnchorRef.current = turnUserAnchor;
      const turnAssistantAnchor = assistantAnchorAfter(turnUserAnchor);

      // 重置流式态
      // ★ [PC-20261207-12] 流式行 id 用**本轮锚点**派生 ⇒ 从这一刻起固定不变。
      //   原来是 `streamingId()`（时间戳+随机）⇒ 终态换服务端行时 key 变化 ⇒ 卸载重建。
      localRowIdRef.current = stableLocalRowId(chatId, "assistant", turnAssistantAnchor);
      setStreamingAssistantId(localRowIdRef.current);
      setStreamingContent("");
      setStreamingEvents([]);
      setStreamingPhases([]);
      streamingContentRef.current = "";
      streamingPhasesRef.current = [];
      streamingEventsRef.current = [];
      // ★ [T-405-pc] 新的一轮 ⇒ 交错段从头累积（上一轮的段不许带进来）。
      streamingSegmentsRef.current = EMPTY_SEGMENT_STATE;
      streamingSegmentsPending.current = false;
      setStreamingSegments(null);
      streamingEventsPending.current = false;
      streamingPhasesPending.current = false;
      streamingTurnMetaPending.current = false;
      waitingFirstFramePending.current = false;
      // ★ [订正 28 · L-28r] 新的一轮 ⇒ 「切开的气泡」要让位给新一轮。
      //
      // ★ [PC-20261207-15] **不再无条件 `setCutRows([])`**（对齐安卓的合并语义）。
      //
      //   ## 原来的问题（真机可复现）
      //
      //     终态 → `closeTailSegment`（屏上有 A1/补充/A2）→ 用户 3 秒内发下一条
      //     → 这里 `setCutRows([])` ⇒ **A1/补充/A2 立刻消失**
      //     → 而服务端切段行进 history 靠 3s/6s/12s 递增刷新 ⇒ 3 秒后才回来
      //     ⇒ 用户看到「上一轮的回答闪一下、然后才回来」。
      //     更糟：这一发 POST 若失败/202 排队，cutRows 已清空，**无法回滚**。
      //
      //   ## 现在的做法
      //
      //     把上一轮的 cutRows **暂存**起来（`retiredCutRowsRef`），
      //     它们继续参与渲染，直到「服务端那几行真的到了」（`mergeKeyOf` 能认出来）
      //     再由 `adoptLocalIds` + `finalize` 自然收敛 —— 那时才真正丢弃。
      //
      //     ⚠️ 暂存的是**上一轮**，新一轮自己的 `cutRows` 从空开始（下面 `setCutRows([])`）。
      //     ⚠️ 暂存区只在**本会话内**有效，换会话时一并清掉（见 reset effect）。
      if (cutRows.length > 0) {
        retiredCutRowsRef.current = [...retiredCutRowsRef.current, ...cutRows];
      }
      setCutRows([]);
      turnWasSplitRef.current = false;
      handledSupplementIdsRef.current = new Set();
      // ★ [2026-11-13] 本轮计时**起表** —— 本地时钟（跟 web `page.tsx:1340` 同款）。
      //   ⚠️ 必须在 `setStreamingAssistantId` **之前**落 —— 流式行是那一刻出现的，
      //     气泡渲染时就要拿到 startedAt（否则秒表不出现）。
      setStreamingTiming({
        startedAt: Date.now(),
        finishedAt: null,
        elapsedMs: null,
      });
      // ★ RC-5: 新的一轮 ⇒ 「没接回来」的标记作废 (下一轮重新累积)。
      setStreamingStalled(false);
      streamingStalledRef.current = false;
      setStreamError(null);
      setWaitingFirstFrame(true);
      // ⚠️ 任务书 P-12 —— 这里**不再**清空待审批列表:
      //   兄弟 pending 还在服务端真值里 (契约 L-32a / L-32b), 整表清会让用户
      //   再也看不见那条没批的授权。列表的收敛只发生在「那条真的被裁决了」时。

      // image 端点 (/yinian/upload) 不返 fileId; document 端点 (/yinian/documents)
      // url + fileId 都有 → 按 fileId 有无分流, 否则文档会同时进 image_urls 和
      // attached_file_ids, 被当图片重复投喂。
      const imageUrls = attachments
        .filter((a) => !!a.url && !a.fileId)
        .map((a) => a.url as string);
      const fileIds = attachments
        .filter((a) => !!a.fileId)
        .map((a) => a.fileId as string);

      // A2-D4-06: 本轮上传的图 URL 也要进剥图并集 (还没落进 history)
      if (imageUrls.length > 0) {
        setPendingUserImageUrls((prev) => {
          const merged = [...prev];
          for (const u of imageUrls) if (!merged.includes(u)) merged.push(u);
          return merged;
        });
      }

      // ★ [T-040 · 2026-11-18] **这一轮消息的客户端身份**（ULID）.
      //   服务端按 (user_id, client_msg_id) 幂等去重 ⇒ 重发不新建 ⇒ 服务端**只有一条**.
      //   乐观行**带着**它 ⇒ history 回来时能**精确**认亲（不用再靠「同内容」猜）.
      //   ⚠️ 泵队列 ⇒ **沿用队列项那一个**（不然服务端认不出「同一条」⇒ 写第二条 user 行）.
      const clientMsgId = clientMsgIdOverride || generateClientMsgId();

      // ★ [批 G8] 乐观上屏 —— 立刻把**本轮用户消息**插进列表 (不等服务端 history)。
      //   附件名从 attachments 里取 (与 web 的 attachedFileNames 同口径)。
      // ★ [T-426-pc] 写 state 的同时**同步写 ref 镜像**（handleUserRowCreated 只读 ref ⇒
      //   不再因常驻订阅 effect 的闭包滞后而丢掉 user_row_created）。
      const nextPendingUser = {
        // ★ [PC-20261207-12] 稳定 id（原来是 `pending-user-${Date.now()}`，
        //   每次重算都不同 ⇒ 与行 id 稳定化的目标冲突）。
        id: stableLocalRowId(chatId, "user", turnUserAnchor),
        role: "user" as const, // ★ [T-399] 让 mergeKeyOf 走 cid: 精确认亲
        content: text,
        clientMsgId,
        imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
        attachedFileIds: fileIds.length > 0 ? fileIds : undefined,
        attachedFileNames:
          attachments.length > 0
            ? attachments.map((a) => ({
                fileId: a.fileId ?? a.url ?? "",
                name: a.name ?? "文件",
              }))
            : undefined,
        createdAt: new Date(turnUserAnchor).toISOString(),
      };
      pendingUserMsgRef.current = nextPendingUser;
      setPendingUserMsg({
        ...nextPendingUser,
      });

      // M3 3B: 知识库引用 id 列表 — 合并来源 (跟 web chat/[id]/page.tsx:759-774 同款):
      //   ① 用户本轮通过 KnowledgeAttachSheet 挂的 (pendingKnowledgeRefs)
      //   ② 用户在输入框里直接粘的 markdown marker `@[library:id] title` (兜底)
      //   ③ ★ 排队项带来的 (泵队列时) —— 见 collectKnowledgeRefs
      //   合并去重 (id 形式天然唯一); 空 ⇒ undefined (server 走原路径).
      const knowledgeRefs = collectKnowledgeRefs(
        text,
        pendingKnowledgeRefs.map((r) => r.id),
        extraKnowledgeRefs,
      );

      // =========================================================================
      // ★ [订正 32] 常驻订阅模式 ⇒ **建轮不建流**（一条流）
      //
      //   发消息只 POST /chat/stream + `X-Stream-Mode: none` ⇒ 服务端建轮跑轮，
      //   **不另开 SSE 响应**；所有帧（用户轮 + 后台回报轮）经内核广播到会话页那条
      //   常驻 subscribe 流 ⇒ 这里不再建本地连接、不收尾 ACK、不重连。
      //
      //   ⛔ 流式态已在上面起表 / 乐观上屏（跟老路径同一份）⇒ 常驻流收到终态帧时
      //     `handleStreamChunk` 照常 clearLocalRow + 拉历史，收口一致。
      //   ⚠️ 失败（网络 / 服务端 4xx）⇒ 如实报错 + 复位流式态，别把用户的话吞掉。
      // =========================================================================
      if (persistentOnRef.current) {
        try {
          const sent = await stream.sendNoStream({
            message: text,
            sessionId: chatId,
            imageUrls,
            attachedFileIds: fileIds,
            knowledgeRefs,
            // ★ [T-040] 客户端身份 ⇒ 服务端幂等去重.
            clientMsgId,
            onChunk: () => {}, // 帧走常驻流，这里不收
          });
          // ★ [2026-11-16] **记下「这一轮是我发起的」** ——
          //   服务端建轮那一刻就把 turnKey 给了（比第一帧早）⇒ 端侧据此判
          //   「这一轮是用户提问轮还是服务端起的后台回报轮」（判据见
          //   `lib/sse/turn-identity.ts` 的 `resolveTurnOrigin`）。
          //   ⚠️ **只存内存**（`ownTurnKeysRef`）—— 不落持久化。
          if (sent?.turnKey) {
            ownTurnKeysRef.current.add(sent.turnKey);
            // ★ [T-451-pc] 这条乐观行属于**这一轮** ⇒ 终态转正时认得出「本端轮」。
            pendingUserTurnKeyRef.current = sent.turnKey;
            // ★ [T-387] 这就是**本轮的权威身份**（比常驻流第一帧更早）⇒ 立刻存进
            //   streamingTurnKeyRef，供「停止」按钮按 key 精确停这一轮；
            //   常驻流首帧的 claimPersistentFrame 认领到的是同一个值 ⇒ 幂等。
            streamingTurnKeyRef.current = sent.turnKey;
            setStreamingTurnKey(sent.turnKey);
          }
          // ★ [P2-1 · 2026-11-17] 服务端**明说**这条消息去了哪。
          //   · `'queued'` —— 这条**进了会话收件箱**（排队中）⇒ **这一轮压根没起**
          //     ⇒ 不会有帧来 ⇒ 收掉「等首帧」的流式行（**用户那条乐观气泡留着**
          //     —— 消息没丢）；并摆一条本地队列项（带服务端 `inboxId`
          //     ⇒ 后面 ack 帧能对上 ⇒ 标「已处理」）。
          //   · `'started'` / null —— 起了新轮（老服务端没这个字段 ⇒ 老启发式）⇒ 照旧等帧。
          if (sent?.disposition === "queued") {
            clearLocalRow();
            setWaitingFirstFrame(false);
            streamBusyRef.current = false;
            ownTurnSessionIdRef.current = null;
            myTurnRef.current = false;
            if (sent.inboxId) {
              setLocalQueue((prev) => [
                ...prev,
                {
                  id: `local:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  content: text,
                  createdAt: new Date().toISOString(),
                  state: "sending",
                  sentAt: Date.now(),
                  attachments:
                    imageUrls.length || fileIds.length
                      ? {
                          image_urls: imageUrls,
                          attached_file_ids: fileIds,
                        }
                      : null,
                  inboxId: sent.inboxId,
                },
              ]);
            }
            void refreshInbox();
            return;
          }
          // 发成功 ⇒ 等常驻流的帧。本轮「占着」的标记交给终态帧路径收口：
          //   handleStreamChunk 的 isTerminalDone 会 clearLocalRow；这里只把
          //   streamBusyRef 复位（泵队列不必等一条不存在的本地流）。
          streamBusyRef.current = false;
          // ★ [T-447] 等首帧超时兜底 —— N 秒内一帧都没到 ⇒ 问 stream-state ⇒
          //   已结束就收表/清行/刷历史；还在跑就重建常驻订阅（带游标回放）。
          armFirstFrameWatchdog(chatId);
        } catch (err) {
          streamBusyRef.current = false;
          ownTurnSessionIdRef.current = null;
          setStreamError({
            kind: "server",
            message: err instanceof Error ? err.message : String(err),
            userAttachments: attachments,
          });
          clearLocalRow();
          setWaitingFirstFrame(false);
        }
        return;
      }

      // =========================================================================
      // ★ 重构轮 R2-web · 发送流**也走状态机** (G-3 一处真值)
      //
      //   发起流 (POST /chat/stream) 与接入流 (POST /chat/attach) 是两条路,
      //   但**状态机只有一套** —— 帧都走 `ctrl.dispatch({type:"frame"})`:
      //   幂等 / 降级 / 终态分类**只有一处判据** (不许在宿主层另写一套)。
      // =========================================================================

      // 新的一轮 ⇒ 旧游标作废 (游标是**按轮次**的, 契约 L-40 / L-60) ——
      //   带着上一轮的游标去接这一轮 ⇒ 会接回上一轮的帧 ⇒ 正文重复。
      void followController.start(chatId, null);
      // ⚠️ 本机轮次记录先重置 —— 游标与已渲染内容在**同一条记录**里 (架构 §5.3),
      //   不许只删一半 (缺陷 D-1 / 断言 B7)。
      await turnRecordStore.write(emptyTurnRecord(chatId, Date.now()));

      // 本轮服务端下发的最后一个合法游标 (端侧**不自增**, 契约 L-33)。
      let lastCursor: string | null = null;
      // 这一轮见过终态帧吗 (见过 ⇒ 不许重连)。
      let sawTerminal = false;
      // 重连模式 ⇒ 走续传 (带 Last-Event-ID, 契约 L-35)。
      let resumeMode = false;
      // ★ RC-7: 这一轮的「叫停」开关 (用户按停止 / 组件卸载 ⇒ 置 aborted)。
      //   重连状态机靠它判断「用户停 = 真停」(铁律三) —— PC 的 `stream.abort()`
      //   只掐它自己那条流, 跨不过重连循环 ⇒ 这里自己拿一个控制器。
      const turnAc = new AbortController();
      turnAcRef.current = turnAc;
      // ⚠️ RC-7: 旧的「只重连一次」一次性标志 (`reconnectTried`) 已经**删掉** ——
      //   断线后的重连交给共享层的**状态机** (退避 + 预算 + park + jitter),
      //   无限重连的担心由**预算 (60 次) + 挂起 (≤5 分钟)** 兜住。

      // 「本轮在跑」的探测结果 —— 发送流由**本端**发起 ⇒ 这一轮必然在跑。
      // ⚠️ 这是**恒真**的, 但走同一条决策路径 ⇒ 状态机只有一套。
      const runningProbe: StreamStateProbe = {
        reachable: true,
        running: true,
        canAttach: true,
        turnKey: null,
        lastEventId: null,
        pendingApprovals: [],
        lastSeq: null,
        turnState: "running",
        upstreamAlive: true,
        snapshotAvailable: false,
        completeness: "partial",
        startedAt: null,
        elapsedMs: null,
        toolCallCount: null,
        thinkingCount: null,
      };

      // 发起流 / 接入流共用的「吃一帧」—— 状态机先判, 宿主层只渲染 (G-3)。
      const onTurnChunk = (chunk: ChatChunk, cursor: string | null) => {
        // ★ RC-5: 失败帧**不是内容帧** ⇒ 单独一条路走。
        //
        //   ⛔ **必须在状态机之前拦** —— 这一帧没有自己的 `id:` 行 ⇒ 读帧层给回的
        //     游标是**上一帧**的 ⇒ 状态机会把它判成「重复帧」直接丢掉
        //     ⇒ 降级闭环永远不触发 (这一轮就白等)。
        //   ⛔ 也不许当普通帧累积 (它正文是空串, 会把空正文当增量)。
        if (isResumeFailedFrame(chunk)) {
          // 状态机侧: 降级闭环 (判据在共享层 `turn-session.ts`, 与 web 同一份)。
          ctrl.dispatch({
            type: "resume_failed",
            reason: chunk.resumeStatus ?? null,
            snapshot: readServerSnapshot(chunk),
          });
          // 宿主层侧: 渲染快照 + 标 stalled + 关流式态 + 回落历史 (不弹错)。
          handleStreamChunk(chunk, "streaming", attachments);
          return;
        }
        // ★ [订正 28 · L-28r] **补充边界帧** —— 同样**必须在状态机之前认**。
        //
        //   ⛔ 这一帧**没有内容**（正文在 `supplementBoundary.content` 里）⇒
        //     它的幂等判据对「内容」没有意义；而老服务端下这一帧**不带 `id:` 行**
        //     ⇒ 读帧层给回的游标是**上一帧**的 ⇒ 状态机会把它判成「重复帧」丢掉
        //     ⇒ 补充就永远插不进来（PM 2026-11-14 报障）。
        //   ⇒ 端侧**先认**它（幂等由 `handledSupplementIdsRef` 兜），
        //     再照样交给状态机**记一笔账**（游标/seq 该推进还是要推进）。
        const supplement = parseSupplementBoundary(chunk);
        if (supplement) {
          ctrl.dispatch({
            type: "frame",
            frame: toTurnFrame(chunk),
            cursor: cursor ?? lastCursor,
          });
          handleStreamChunk(chunk, "streaming", attachments);
          return;
        }
        // ★ 幂等结论由**状态机**给 (T-09 / G-3): duplicate ⇒ 不重渲染; gap ⇒ 已降级。
        //   `cursor` = **这一帧**生效的 SSE 游标 (读帧层保证它先于本帧回调)。
        const s = ctrl.dispatch({
          type: "frame",
          frame: toTurnFrame(chunk),
          cursor: cursor ?? lastCursor,
        });
        if (s.frameOutcome !== "applied") return;
        if (s.state === "draining") sawTerminal = true;
        handleStreamChunk(chunk, "streaming", attachments);
      };

      // 本轮的「轮次控制器」—— 与进场接回**共用**同一个状态机。
      const ctrl = createEntryController(
        chatId,
        {
          probe: async () => runningProbe,
          loadRecord: async (id) => turnRecordStore.read(id),
          saveRecord: async (rec) => {
            await turnRecordStore.write(rec);
          },
          attach: async (args) => {
            await stream.start({
              sessionId: chatId,
              message: text,
              imageUrls,
              attachedFileIds: fileIds,
              knowledgeRefs,
              // ★ [T-040] 客户端身份 ⇒ 服务端幂等去重 ⇒ 重发不新建.
              //   ⚠️ 续传那条路（resumeMode）body 是空的 ⇒ 天然不带 ⇒ 不会被判成「重复」.
              clientMsgId: resumeMode ? undefined : clientMsgId,
              // ★ RC-7: 这一轮的叫停开关 (用户按停止 ⇒ 这条流 + 后续重连一起收手)。
              signal: turnAc.signal,
              // ★ 重连模式 ⇒ **空 body + 续传头** (契约 L-35 / L-36):
              //   绝不能重复投喂用户消息, 也不能建新轮次。
              resume: resumeMode
                ? {
                    cursor: args.cursor ?? lastCursor ?? null,
                    // ★ RC-3 (契约订正 19): 把本机记住的服务端 epoch 带回去
                    //   ⇒ 服务端重启过就能回 `stale_epoch` (而不是笼统的 `not_running`)。
                    epoch: ctrl.session.record.epoch ?? null,
                  }
                : null,
              onCursor: (c) => {
                // 游标推进 —— 只接受纯十进制数字串 (非法值由控制器直接丢弃)
                if (typeof c === "string" && /^\d+$/.test(c)) lastCursor = c;
                void followController.advanceCursor(chatId, c);
              },
              // ★ v2 (契约订正 17): 身份在**响应头**就到了 (比第一个数据帧早 3~20s)
              //   ⇒ 本机那一行从这一刻起就带 turnKey ⇒ 就算一个帧都没收到就被杀,
              //     回来时也能靠 turnKey **精确**认亲 (空气泡根治点)。
              onTurnKey: (tk) => {
                // ★ [2026-11-16] **记下「这一轮是我发起的」** ——
                //   响应头 `x-turn-key` 在第一帧之前就到了 ⇒ 端侧据此判
                //   「这一轮是用户提问轮还是服务端起的后台回报轮」
                //   （判据见 `lib/sse/turn-identity.ts` 的 `resolveTurnOrigin`）。
                //   ⚠️ **只存内存**（`ownTurnKeysRef`）—— 不落持久化。
                if (tk) {
                  ownTurnKeysRef.current.add(tk);
                  // ★ [T-451-pc] 这条乐观行属于**这一轮**（老路径同款）。
                  pendingUserTurnKeyRef.current = tk;
                }
                if (streamingTurnKeyRef.current) return;
                streamingTurnKeyRef.current = tk;
                setStreamingTurnKey(tk);
              },
              // ★ RC-3 (契约订正 19): 服务端的**进程级** epoch 从响应头就到 ——
              //   存进轮次记录 ⇒ 下次续传带回去 ⇒ 服务端重启过端侧能知道。
              onTurnEpoch: (ep) => {
                ctrl.dispatch({ type: "epoch", epoch: ep });
              },
              onChunk: (chunk: ChatChunk, cur: string | null) => {
                onTurnChunk(chunk, cur);
              },
              // ★ [P2-2] 双发 ack（会话级）—— 发起流也是该 session 的 socket
              //   ⇒ 服务端**也**把 ack 帧推给它 ⇒ 这里要消费。
              onUserMessageProcessed: handleUserMessageProcessed,
              // ★ [PC-阶段4] user 行落库 ⇒ 按 clientMsgId 原地 upsert（老服务端不发 ⇒ 不触发）。
              onUserRowCreated: handleUserRowCreated,
              // ★ [P2-1] 服务端把这条**排进队列**了（202）⇒ 这一轮压根没起
              //   ⇒ 收掉「等首帧」的流式行（**用户那条乐观气泡留着**）。
              onQueued: (info) => {
                clearLocalRow();
                setWaitingFirstFrame(false);
                if (info.inboxId) {
                  setLocalQueue((prev) => [
                    ...prev,
                    {
                      id: `local:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                      content: text,
                      createdAt: new Date().toISOString(),
                      state: "sending",
                      sentAt: Date.now(),
                      attachments:
                        imageUrls.length || fileIds.length
                          ? {
                              image_urls: imageUrls,
                              attached_file_ids: fileIds,
                            }
                          : null,
                      inboxId: info.inboxId,
                    },
                  ]);
                }
                void refreshInbox();
              },
            });
          },
        },
        {
          // 降级 ⇒ 先渲染快照, 再回落历史 (G-4: 降级是常态分支, 不弹错误)。
          onDegrade: (plan, session) => {
            const snap = session.record.renderedSnapshot;
            if (plan.renderSnapshot && snap.content) {
              renderAttachSnapshot(
                snap.content,
                snap.phases as unknown as ExecutionPhase[],
                session.record.turnKey ?? session.turnKey ?? null,
              );
            }
            queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          },
          onHistory: () => {
            queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          },
        },
      );

      try {
        await ctrl.start();
        // ★ RC-6 (F3c): 「流结束但没有终态帧」现在由流层**抛** `STREAM_NO_TERMINAL`
        //   ⇒ 断链一律落到下面的 catch ⇒ 重连 (RC-7) → 降级闭环。
        //   ⇒ 这里**不再**有「正常返回但没终态 ⇒ 重连」的分支 (那条路已被 RC-6 收编;
        //     剩下的「正常返回」只有两种: 见过终态帧 / 见过取消帧 —— 都不该重连)。
      } catch (err) {
        // ★ RC-6 (F3c) + RC-7 (F4): 「流结束但没有终态帧」= 断链 ⇒ **不是**错误 ⇒
        //   ① RC-7 重连状态机 (退避 + 预算 + park + jitter) —— 每一发都走**续传**
        //      (带 Last-Event-ID, body 空) ⇒ 重连**绝不重新提问**; 没网**不烧预算**;
        //      预算用尽 (60 次) ⇒ 挂起等恢复 (≤5 分钟), 不是无限重试;
        //   ② 轮询兜底 (每 3 秒一次, 上限 60 秒) 在 runReconnectFlow 里;
        //   ③ 降级闭环: 静默补拉历史 (**不弹错**) —— 断言 RC-W11。
        //   · 用户按了停止 / 组件卸载 ⇒ **不重连** (铁律三: 用户停 = 真停)。
        if (isStreamNoTerminalError(err)) {
          console.warn("[sse] 流结束但没有终态帧 ⇒ 重连/降级 (不弹错)", err);
          if (!turnAc.signal.aborted) {
            resumeMode = true;
            await runReconnectFlow({
              isOnline: () =>
                typeof navigator === "undefined" ? true : navigator.onLine !== false,
              // 等「恢复信号」: 网络回来 (online) 或 页面回到前台 (visibilitychange)。
              awaitSignal: (timeoutMs) =>
                waitForSignal(reconnectSignalTarget, timeoutMs, {
                  events: ["online", "visibilitychange"],
                  // 只有**真的可见**才算唤醒 (切到后台不算)。
                  accept: (type) =>
                    type !== "visibilitychange" ||
                    document.visibilityState === "visible",
                  signal: turnAc.signal,
                }),
              shouldStop: () => turnAc.signal.aborted,
              runOnce: async (attempt) => {
                console.warn(
                  `[sse] 这一轮还没结束就断了 ⇒ 重连 (attempt=${attempt}, 带 Last-Event-ID), 游标:`,
                  lastCursor,
                );
                try {
                  // 重连走的是**同一个**控制器 ⇒ 游标从落盘的记录里读 ⇒ 这一发必然带 Last-Event-ID。
                  await ctrl.reconnect();
                } catch (err2) {
                  // ★ 重连失败**不弹错误** (G-4: 降级是常态分支) ⇒ 静默回落历史补拉。
                  console.warn("[sse] 重连失败:", err2);
                  return { kind: "connection_lost", reason: String(err2) };
                }
                return sawTerminal
                  ? { kind: "completed" }
                  : {
                      kind: "connection_lost",
                      reason: "重连后这一轮仍然没有终态帧",
                    };
              },
              sleep: (ms) => sleepWithSignal(ms, turnAc.signal),
              // 降级轮询兜底的一拍 ⇒ 静默补拉一次历史 (不弹错误)。
              onPollTick: () => {
                queryClient.invalidateQueries({ queryKey: ["history", chatId] });
              },
              log: (m) => console.warn(m),
            });
          }
          if (!sawTerminal) {
            // 重连也没拿到终态帧 ⇒ 标成「未完成」(T-12 的 upstream_lost)
            ctrl.dispatch({ type: "terminal", reason: "upstream_lost" });
            // PC 的流式行是**临时**的 (正常终态也是 clearLocalRow + 拉历史) ⇒ 同款处理。
            clearLocalRow();
            // ★ 降级闭环的最后一步: 静默补拉历史 (服务端那一轮可能已经落库了)。
            queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          }
          setWaitingFirstFrame(false);
          return;
        }
        // user abort → 静默关闭, 不弹错误
        if (isUserAbortError(err) || err instanceof UserAbortError) {
          // ★ [2026-11-14 · 订正 28] 用户喊停 ⇒ 这一轮的消息**已经发出去了**
          //   （服务端已经落了 user 行）⇒ 队列项要**收掉**（不然会被再发一遍）。
          const pumpedId = pumpedItemIdRef.current;
          if (pumpedId) {
            pumpedItemIdRef.current = null;
            void consumeInboxMessage(chatId, pumpedId).catch(() => {
              /* 收不掉就留着（下次轮次结束还会再收一次） */
            });
          }
          // ★ [T-399] 老路径用户按停止也要保住已输出的正文 + 「已停止」徽章。
          flushStreamingContent();
          freezeLocalRow("cancelled");
          clearLocalRow();
          setWaitingFirstFrame(false);
          return;
        }
        // ★ RC-12 (跨端并发提问): 服务端 **409 TURN_ALREADY_RUNNING**
        //   ⇒ 这一轮正在**另一台设备**上跑 ⇒ 本端不当「失败」⇒ 转成**旁观者**。
        //
        //   · 契约订正 5: 被拒的那次请求**没建轮** ⇒ 本地的流式行撤掉;
        //   · ⛔ **不弹错** (G-4: 这是常态分支) ⇒ 不走 setStreamError;
        //   · ⛔ 审批 409 (带 decidedBy) **进不来这里** (共享层判据直接排除, 断言 RC-W23)。
        if (readConcurrentTurnError(err)) {
          console.warn(
            "[sse] 命中 TURN_ALREADY_RUNNING ⇒ 这一轮正在另一台设备上跑 ⇒ 转跨端 attach (旁观)",
          );
          // ★ [2026-11-14 · 订正 28] 这一轮**不是本端发起的** ⇒ 不许替它泵队列
          //   （会跟那台设备重复发同一条消息）。
          myTurnRef.current = false;
          clearLocalRow();
          // 转跨端 attach —— **复用**「进场接回」那条路径 (契约 L-57 / L-58):
          //   「该不该接」的判据**永远**是服务端的 stream-state ⇒ bump 一次进场令牌
          //   ⇒ 那条路径重跑一遍 (probe → attach)。
          //   ⚠️ 已经在旁观 (attachLiveRef) ⇒ **别再接一次** (同一 id 会多出一行)。
          if (!attachLiveRef.current) {
            setAttachEpoch((e) => e + 1);
          }
          setWaitingFirstFrame(false);
          return;
        }
        // 真正的网络/服务端错误 → banner + 暂存以备重试
        const kind = classifyStreamingError(err);
        const msg = err instanceof Error ? err.message : String(err);
        setStreamError({
          kind,
          message: msg,
          userAttachments: attachments,
        });
        // ★ [2026-11-14 · 订正 28] 这一轮**没发出去** ⇒ 队列项**不许收**
        //   （⛔ 收了 = 用户写的话被吞掉）⇒ 留着，下一轮结束时再泵一次。
        pumpedItemIdRef.current = null;
        clearLocalRow();
        setWaitingFirstFrame(false);
      } finally {
        // ★ [2026-11-14 · 订正 28] 本机的流**彻底收掉**了（终态帧 + ACK + 服务端关流）
        //   ⇒ 泵队列可以起下一轮了。
        streamBusyRef.current = false;
        // ★ [T-447] 老路径这一轮彻底结束 ⇒ 清空「在跑的轮次控制器」引用。
        //   ⚠️ 不清的话 `turnAcRef.current != null` 会永久为真（只在卸载/停止时 abort，不置 null）
        //     ⇒ 首帧超时兜底的 `oldPathBusy` 判据恒真 ⇒ 兜底永远 skip_old_stream。
        //   只清自己那一个（`=== turnAc`）：防误清后来新一轮已经换上的新控制器。
        if (turnAcRef.current === turnAc) turnAcRef.current = null;
        // ★ [订正 30] 本端不再拥有任何一轮（喊停 / 断链 / 结束都走这里）
        //   ⇒ 「自动 attach」的判据复位。
        ownTurnSessionIdRef.current = null;
        // ── 出队（泵队列）──
        //   「轮次**自然结束**」⇒ 队列里还有 ⇒ 把队首那条当普通消息发出去。
        //   ⛔ 用户喊停（turnAc.aborted）⇒ **不泵**（用户明确放弃了当前方向）。
        //   ⛔ 旁观别人的轮次（myTurnRef 为 false）⇒ **不泵**（会跟对方重复发）。
        //   ⛔ 没见到终态帧（断链降级）⇒ **不泵**（这一轮到底成没成不知道 ⇒ 别猜）。
        if (!turnAc.signal.aborted && sawTerminal && myTurnRef.current) {
          myTurnRef.current = false;
          void pumpQueueRef.current?.();
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatId, queryClient, handleStreamChunk, clearLocalRow, flushStreamingContent, freezeLocalRow, pendingKnowledgeRefs, cancelFirstFrameWatchdog, armFirstFrameWatchdog],
  );

  // =========================================================================
  // ★ [订正 32 · 2026-11-15] **会话级常驻订阅流**（一条流）
  //
  //   开关开 ⇒ 进会话页建一条 GET /chat/subscribe 常驻 SSE：
  //     · 跨轮存活：用户自己发的轮 + 服务端起的后台回报轮，帧都从这条流到；
  //     · 轮次终态（done/cancelled）收到**不下线**，继续等下一轮；
  //     · 断线自动重连带 Last-Event-ID 补帧；离开页面 abort 回收。
  //
  //   ⛔ 与老路径互斥：常驻生效时「进场接回 effect」与「turn_started 自动 attach
  //      effect」各自 return（否则同一帧两条流 ⇒ 重复渲染）。
  //   ⛔ 服务端老版本（404/409）⇒ onError 自动关开关 ⇒ 老路径照常接管（无需发版）。
  // =========================================================================
  useEffect(() => {
    if (!chatId) return;
    if (!persistentStreamEnabled()) {
      setPersistentOn(false);
      return;
    }
    setPersistentOn(true);
    const ac = new AbortController();
    void persistentSub.start({
      sessionId: chatId,
      cursor: persistentCursorRef.current,
      signal: ac.signal,
      onOpen: () => {
        // 常驻流已接管 ⇒ 不再需要「正在接回」的占位。
        setWaitingFirstFrame(false);
      },
      onCursor: (c) => {
        persistentCursorRef.current = c;
      },
      // ★ [P2-2] 双发 ack（会话级）—— 常驻订阅**也**会收到（服务端写给该 session
      //   的全部 socket）⇒ 这里消费（发起流那条在 `stream.start` 里）。
      onUserMessageProcessed: handleUserMessageProcessed,
      // ★ [PC-阶段4] user 行落库 ⇒ 按 clientMsgId 原地 upsert（常驻订阅这条路也会收到）。
      onUserRowCreated: handleUserRowCreated,
      onChunk: (chunk, _cur) => {
        // ★ [T-447] 常驻流有任何帧到达 ⇒ 取消「等首帧超时」看门狗。
        firstFrameSeenRef.current = true;
        cancelFirstFrameWatchdog();
        // ★ [2026-11-16] **认领这一帧的轮次身份**（常驻订阅路径）。
        //
        //   病根（安卓 6f5f523 · 真机 2026-11-16）：「认领 turnKey」的判据**只在
        //   发起流路径**里生效 ⇒ 订正 32 之后发消息走 `X-Stream-Mode: none` ⇒
        //   帧从 **GET chat/subscribe 常驻流**回来 ⇒ **从不经过发起流路径** ⇒
        //   本地那一行**永远拿不到 turnKey** ⇒ 归并层（按 turnKey 判「同一轮」）
        //   配不上 ⇒ **本地行 + 服务端行 = 两个一模一样的气泡**。
        //
        //   ⇒ 常驻订阅路径**必须**认领帧顶层的 turnKey，并把它**落到本地那一行上**
        //     （判据只有一处：`lib/sse/turn-identity.ts` 的 `claimPersistentFrame`）。
        //
        //   ⚠️ 顺带算出这一轮的**发起方**（用户提问轮 / 后台回报轮）—— 帧自带
        //     `origin` 优先；没有 ⇒ 用「我发起过的轮」反推（判据同一处）。
        const claim = claimPersistentFrame(
          persistentTurnRef.current,
          chunk,
          ownTurnKeysRef.current,
        );
        if (claim.switched) {
          persistentTurnRef.current = claim.state;
          // ★ **切轮 ⇒ 本机那一行的身份要换**（否则归并层拿**上一轮**的 turnKey
          //   去配服务端那一行 ⇒ 配不上 ⇒ 两个一模一样的气泡）。
          //   ⚠️ **不**在这里撤本机的乐观 user 行（`pendingUserMsg`）—— 它会由
          //   `user_row_created` / 终态帧路径认亲退休；但**非本端发起的轮**必须复位
          //   「上一轮 assistant 流式行」的 per-turn 态，否则正文 / 阶段 / 计时漏给下一轮。
          if (claim.state.turnKey) {
            // ★ [T-451-pc] 复位前先看「上一轮是不是**本端还在跑**的轮」——
            //   断线重连 / T-447 重建订阅时服务端会按游标回放，**旧轮**的帧可能先到
            //   ⇒ 切到旧 turnKey ⇒ 不许把本端在飞的那一行清掉（已渲染的正文回放补不回来）。
            const prevTurnKey = streamingTurnKeyRef.current;
            // ★ [T-451-pc · M2] **按基键比较** —— 本端轮被补充切段后 `prevTurnKey`
            //   带 `#N`，而 `ownTurnKeysRef` 里是**基键** ⇒ 全等比较恒 false
            //   ⇒ 回放旧轮帧时误判「本端不在飞」⇒ 复位 ⇒ 丢掉已渲染的在飞正文。
            const ownInFlight =
              !!localRowIdRef.current &&
              setHasTurnIdentity(ownTurnKeysRef.current, prevTurnKey);
            streamingTurnKeyRef.current = claim.state.turnKey;
            setStreamingTurnKey(claim.state.turnKey);
            // ★ [T-451-pc] 判据只用「本端发起过的轮次身份集合」——
            //   `ownTurnSessionIdRef === chatId` 是**会话级**归属，从本轮 startStream
            //   一直保留到老路径 finally（常驻模式根本不进 finally）⇒ 会把服务端起轮 /
            //   安卓发起轮误判成「本端轮」⇒ 不复位 ⇒ 倒挂照旧。
            //   只有 `ownTurnKeysRef` 里的 turnKey 才是本端真正建过的轮。
            //   （判据在 `lib/foreign-turn.ts` 的 `shouldResetSubscribedTurn` ⇒ 可离线单测。）
            if (
              shouldResetSubscribedTurn({
                turnKey: claim.state.turnKey,
                ownTurnKeys: ownTurnKeysRef.current,
                ownTurnInFlight: ownInFlight,
              })
            ) {
              // ★ [T-451-pc] 同一 tick 内 state 还没 flush ⇒ 标记这一帧「不是迟到帧」。
              subscribedTurnFreshRef.current = true;
              beginSubscribedTurnRef.current?.();
            }
          }
          // 服务端起的一轮（后台作业回报 / agent 消息 / 定时任务）⇒ 服务端**自己写了**
          //   一条 user 行（系统注记）⇒ 刷一次历史让那行立刻出现。
          //   ⛔ 端侧**不合成**它（契约 §4.2 · 只渲染服务端写的那行）。
          //   ⛔ `agent_message` **不触发**后台任务横幅 / 计数（那是 pending-work API 驱动的）。
          //
          // ★ [T-089] ⛔ **只认帧顶层显式 `origin`**（服务端权威）——
          //   手机端普通用户轮在常驻流里没带帧 origin，反推会把它判成
          //   `work_unit_result` ⇒ 误刷 history；再叠加上 done 终态那次 ⇒ 整轮闪两遍。
          //   判据：`isMachineTurnOrigin(claim.origin)` 保留共享层口径（含 agent_message / cron），
          //   但**必须**同时 `readFrameOrigin(chunk) !== null`（帧显式给了 origin ⇒ 不是反推）。
          //   帧没带 origin（老服务端 / 手机端普通轮）⇒ 一律不在这里刷 history。
          const explicitOrigin = readFrameOrigin(chunk);
          if (isMachineTurnOrigin(claim.origin) && explicitOrigin !== null) {
            const refreshKey = `${chatId}|${claim.state.turnKey}`;
            if (!machineHistoryRefreshRef.current.has(refreshKey)) {
              machineHistoryRefreshRef.current.add(refreshKey);
              queryClient.invalidateQueries({ queryKey: ["history", chatId] });
            }
          }
        }
        // ⛔ 常驻观众不拥有轮次 ⇒ 用 "attach" 渲染语义（不建发起方本地行）。
        handleStreamChunkRef.current?.(chunk, "attach", null);
      },
      onError: (err) => {
        // 服务端不支持 / 多次断线 ⇒ 回落老路径（静默，不弹错）。
        console.warn("[订正32] 常驻订阅不可用 ⇒ 回落老路径:", err.message);
        // ★ [T-157] **断流也要补拉 history** —— 正常 done 路径有 T-121/T-138 的
        //   「延迟刷 history 等服务端落库」补丁，但断流（Socket closed / read loop error）
        //   那条路径整个不经过 done 分支 ⇒ 乐观 user 行已被认亲冻结退休、服务端行又没刷回来
        //   ⇒ 用户气泡凭空消失（真机 session 1191：22:29:23 断流 / 22:29:31 服务端落库）。
        //   ⇒ 这里延迟刷两次（1s/3s），跟 T-138 的节奏一致，不碰冻结行（history 自己就是权威）。
        for (const delay of [1000, 3000]) {
          const timer = window.setTimeout(() => {
            void queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          }, delay);
          terminalRefreshTimersRef.current.push(timer);
        }
        setPersistentOn(false);
        persistentSub.abort("navigate");
        try {
          window.localStorage?.removeItem("gacode:persistentStream");
        } catch {
          /* storage 不可用就算了 */
        }
        // 老路径的进场接回重新跑一遍（拿当前轮次真值）。
        setAttachEpoch((e) => e + 1);
      },
    });
    return () => {
      ac.abort();
      persistentSub.abort("navigate");
    };
    // ⚠️ 随 chatId（切会话重建）与 subscribeEpoch（T-447：首帧超时兜底判定
    //    「服务端还在跑」时 bump 重建，带原游标 ⇒ 服务端回放）变化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, subscribeEpoch]);

  // =========================================================================
  // ★ 进场接回 (契约 L-41 ~ L-46 / L-49 / L-50 / L-57 / L-60 / 任务书 P-9)
  //
  // 三端**统一**进场序列, 不得各自发明:
  //   ① GET  /sessions/:id/stream-state
  //        ├─ running === false (或 canAttach === false)
  //        │     ⇒ 走历史接口 (正文 + 交付物 + 审批历史) ⇒ 结束
  //        └─ running === true
  //              ⇒ POST /sessions/:id/chat/attach
  //                   ├─ 本机有该 session 的**合法**游标 ⇒ 带 Last-Event-ID
  //                   └─ 本机零状态                    ⇒ 带 X-Resume-Turn: 1
  //                       ⇒ 收首帧 attach_ok    ⇒ 渲染回放 + 继续收 live 帧
  //                       ⇒ 收首帧 attach_failed ⇒ 回落历史补拉 (静默, 不报错)
  //
  // ⛔ 本机痕迹 (游标) **只用于加速** (决定带不带 Last-Event-ID),
  //    「该不该接回」的判据**永远**是服务端的 stream-state (契约 L-58)。
  //
  // 这一段覆盖 PM 点名的 4 个场景:
  //   ① 刷新页面  ② 关掉重进  ③ 换台电脑打开同一会话
  //   ④ 从会话页跳去别的页面再回来
  // =========================================================================
  useEffect(() => {
    if (!chatId) return;
    // ★ [订正 32] 常驻订阅已接管所有轮次 ⇒ 不再走「进场接回 attach」(避免双流)。
    if (persistentOn) return;
    let cancelled = false;
    const ac = new AbortController();
    // ★ INV-2 / INV-3 —— 「能不能渲染」的判据在 `src/lib/sse/degrade.ts` 的
    //   `shouldRenderSnapshot` (两端共用一份) —— 宿主层**不许**自己再判一遍。
    // 进场期间先占住「正在思考」位 ⇒ 用户不能在接回途中误发新消息。
    setWaitingFirstFrame(true);

    (async () => {
      // ① 先问服务端「这会话现在有没有在跑的轮次」
      const state = await getStreamState(chatId);
      if (cancelled) return;
      if (!state) {
        // ★ **问不到** (网络失败 / 5xx) —— **不是**「没在跑」!
        //   ⇒ 回落历史补拉, **游标保留** (缺陷 A-3 / 断言 B6)。
        //   ⛔ 这里**不许**调 followController.stop(chatId) —— 它会把唯一游标删掉
        //      (断一次网就抹游标 ⇒ 回来只能整轮重放)。
        console.warn("[attach] stream-state 问不到, 回落历史补拉 (游标保留)");
        queryClient.invalidateQueries({ queryKey: ["history", chatId] });
        setWaitingFirstFrame(false);
        return;
      }
      if (!state.running || !state.canAttach) {
        // ⇒ 确实没有在跑的轮次 ⇒ 走历史接口即可 (historyQuery 已经在做)
        //   同时把本机的跟进记录清掉 (轮次已结束, 游标作废 —— 下一轮会重发)。
        //   ⚠️ **turn record 不删** —— 里面是这一轮已渲染的内容, 刷新后要先渲染它
        //      (架构 §5.3 / 断言 B7)。游标与内容在**同一条记录**里, 不许只删一半。
        await followController.stop(chatId);
        setWaitingFirstFrame(false);
        return;
      }

      // ★ v2 (契约订正 16): 记下**这一轮的身份** —— 接入流建的那一行要带上它,
      //   历史回来时才能精确判「本行和服务端行是同一轮」(空气泡根治点)。
      //   契约 D4: 它与 attach_ok 返回的那个 turnKey 是**同一个值**。
      if (state.turnKey) {
        streamingTurnKeyRef.current = state.turnKey;
        setStreamingTurnKey(state.turnKey);
      }

      // 服务端侧待审批真值 ⇒ 补进本地缓存 (契约 L-43 / D5)。
      //   本地表只是缓存, 服务端真值优先 ⇒ 这里 upsert 不会覆盖更新的数据。
      for (const p of state.pendingApprovals) {
        addPendingApproval({
          id: p.pending_id,
          pendingId: p.pending_id,
          tool: p.tool || "tool",
          title: p.title || "需要你的授权",
          detail: undefined,
          riskLevel: "medium",
        });
      }

      // ② 本机痕迹只用于加速 (契约 L-58): 决定带不带 Last-Event-ID
      const local = await followController.read(chatId);
      if (cancelled) return;
      const cursor = decideAttachCursor(local);
      // ★ RC-3 (契约订正 19): 本机记住的服务端**进程级** epoch ⇒ attach 时带回去
      //   ⇒ 服务端中途重启过就能回 `stale_epoch` (而不是笼统的 `not_running`)。
      //   ⚠️ 没有就不带 (老服务端 / 老数据 ⇒ 行为与改动前逐字一致)。
      const localRecord = await turnRecordStore.read(chatId);
      const localEpoch = localRecord?.epoch ?? null;

      // ③ 接回这一轮 —— 交给「端侧续传中枢」(src/lib/sse/entry.ts)。
      //   它管: 状态机 · 轮次记录落盘 · seq 幂等 · 降级闭环 · 终态分类。
      //   ⚠️ 探针结果**直接喂**已经问过的 state (不重复打网络)。
      await followController.start(chatId, cursor);
      const entry = createEntryController(
        chatId,
        {
          probe: async () => toProbe(state),
          loadRecord: (id) => turnRecordStore.read(id),
          saveRecord: (rec) => turnRecordStore.write(rec),
          attach: async (args) => {
            await stream.attach({
              sessionId: chatId,
              // ★ 游标由**状态机**决定 (取本机轮次记录里的 seq; 非法 ⇒ null ⇒
              //   服务端按 X-Resume-Turn 整轮接回)。本机痕迹只用于加速 (L-58)。
              cursor: args.cursor,
              // ★ RC-3: 带本机记住的服务端 epoch (有值才带 —— 见 `buildResumeHeaders`)。
              epoch: localEpoch,
              signal: ac.signal,
              onControl: (frame) => {
                // ⚠️ 控制帧是**判别联合** (attach_ok | attach_failed) ——
                //   各自的字段不一样 ⇒ 必须先按 type 收窄。
                if (frame.type === "attach_failed") {
                  // 契约 L-50: attach 失败**静默**回落历史补拉, 不报错给用户
                  console.warn("[attach] 接不回来, 回落历史补拉:", frame.reason);
                  void followController.stop(chatId);
                  queryClient.invalidateQueries({ queryKey: ["history", chatId] });
                  args.onControl?.({
                    type: "attach_failed",
                    reason: frame.reason ?? null,
                    // ★ v2 (订正 3): 老服务端没有 ⇒ null ⇒ 回落历史, 不报错。
                    snapshot: (frame.snapshot ?? null) as ServerSnapshotLike | null,
                  });
                  return;
                }
                args.onControl?.({
                  type: "attach_ok",
                  turnKey: frame.turnKey ?? null,
                  resumedFrom: frame.resumedFrom ?? null,
                  replayed: frame.replayed ?? null,
                  reason: frame.reason ?? null,
                  // ★ v2 (订正 13): 老服务端没有 ⇒ null ⇒ 走本地兜底。
                  summary: (frame.summary ?? null) as TurnSummaryLike | null,
                });
              },
              onChunk: (chunk, cur) => {
                // ★ [订正 28 · L-28r] **补充边界帧** —— 接入流（旁观别人那一轮）
                //   也可能收到 ⇒ 同样**先认**它（不依赖状态机的幂等判据：
                //   这一帧没有内容，老服务端下还不带 `id:` 行 ⇒ 会被判成「重复帧」）。
                //   ⚠️ 幂等由 `handledSupplementIdsRef` 兜（重放不会插两遍）。
                const supplement = parseSupplementBoundary(chunk);
                if (supplement) {
                  applySupplementBoundary(supplement);
                }
                args.onData?.(toTurnFrame(chunk), cur);
              },
              onCursor: (c) => {
                // 游标推进 —— 只接受纯十进制数字串 (非法值由控制器直接丢弃)
                args.onCursor?.(c);
                void followController.advanceCursor(chatId, c);
              },
              // ★ v2 (契约订正 17): attach 的响应头里也带这一轮的身份。
              onTurnKey: (tk) => {
                if (streamingTurnKeyRef.current) return;
                streamingTurnKeyRef.current = tk;
                setStreamingTurnKey(tk);
              },
              // ★ RC-3 (契约订正 19): attach 的响应头里也带服务端的进程级 epoch
              //   ⇒ 存进轮次记录 ⇒ 下次续传带回去。
              onTurnEpoch: (ep) => {
                entry.dispatch({ type: "epoch", epoch: ep });
              },
              // ★ [P2-2] 双发 ack（会话级）—— 接入流也是该 session 的 socket ⇒ 同样消费。
              onUserMessageProcessed: handleUserMessageProcessed,
              // ★ [PC-阶段4] user 行落库 ⇒ 按 clientMsgId 原地 upsert（老服务端不发 ⇒ 不触发）。
              onUserRowCreated: handleUserRowCreated,
            });
          },
        },
        {
          // ★ 本机读回来的轮次记录 ⇒ **先渲染它** (缺陷 D-1 / 断言 B7)。
          //   「刷新后正文没了」的老 bug 就是因为端上只存了游标、没存内容。
          //   ⚠️ 只有**尾随重放** (本机有合法游标) 才喂给渲染层 ——
          //   整轮重放 (无游标) 时服务端会把整轮再发一遍, 再叠本机快照就重复了。
          onLocalRecord: (rec) => {
            if (cancelled) return;
            // ★ INV-2 (缺陷 W-2): 本机快照**只在「本机游标合法」时**渲染。
            //   ⚠️ 判据与 onDegrade **同一个** (`shouldRenderSnapshot`, 在
            //     `src/lib/sse/degrade.ts` 里) —— 见 INV-3。
            const snap = rec.renderedSnapshot;
            // `plan: null` = 「这份内容纯粹是本机的」⇒ 只有本机游标合法才渲染。
            if (!shouldRenderSnapshot({ plan: null, localCursor: cursor })) return;
            if (!snap.content && snap.phases.length === 0) return;
            renderAttachSnapshot(
              snap.content,
              snap.phases as unknown as ExecutionPhase[],
              rec.turnKey ?? null,
            );
          },
          // 帧 —— 幂等结论由状态机给 (重复帧 / 跳号帧**不会**走到这里)。
          onFrame: (frame) => {
            if (cancelled) return;
            handleStreamChunk(toChatChunk(frame), "attach", null);
          },
          // ★ 降级闭环 (G-4): 有快照 ⇒ 先渲染快照; 没有 ⇒ 回落历史。**不弹错误**。
          onDegrade: (plan, session) => {
            const snap = session.record.renderedSnapshot;
            // ★ INV-3 (缺陷 W-2 的另一半): 渲染条件**与 onLocalRecord 同一口径**
            //   (`shouldRenderSnapshot` —— 两端共用一份, 在 `src/lib/sse/degrade.ts`)。
            //   · 服务端给了正文 (`plan.serverContentPresent`) ⇒ **必须渲染**
            //     (G-4 / T-08: 「接回来但内容没了」是绝对不允许的);
            //   · 只有本机内容 ⇒ 只在「本机游标合法」时渲染 ⇒ ⛔ 不许出现
            //     「onLocalRecord 跳过了、onDegrade 又把同一份旧快照渲染一遍」
            //     = 界面重复。
            if (
              snap.content &&
              shouldRenderSnapshot({ plan, localCursor: cursor })
            ) {
              renderAttachSnapshot(
                snap.content,
                snap.phases as unknown as ExecutionPhase[],
                session.record.turnKey ?? session.turnKey ?? null,
              );
            }
            queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          },
          // 回落历史 (正文 + 交付物 + 审批历史)。
          onHistory: () => {
            queryClient.invalidateQueries({ queryKey: ["history", chatId] });
          },
        },
      );
      // ★ RC-12: 标记「本端正在旁观这一轮」——
      //   跨端并发提问时用它判「要不要再接一次」(已经在旁观就别接, 否则同一 id 多一行)。
      attachLiveRef.current = true;
      try {
        await entry.start();
      } finally {
        attachLiveRef.current = false;
      }
      // ★ [T-416-pc] 流结束**不再拉历史真值**：帧路径已把冻结行转正为本地历史，
      //   服务端数据由异常降级路径刷新后走 diff 合并。
      //   ⚠️ **不删**跟进记录 —— 流结束可能是「上游断了」而不是「这轮结束了」,
      //   游标留着才能重连 (断言 B9)。下一轮开始时 start(chatId, null) 会重置它。
    })().catch((err) => {
      // 进场接回失败**不打扰用户** —— 静默回落历史补拉 (契约 L-39 / L-50 同款降级)
      console.warn("[attach] 进场接回失败, 回落历史补拉:", err);
    });

    return () => {
      cancelled = true;
      attachLiveRef.current = false;
      // 只掐**读流**, 不删跟进记录 (游标要留着 —— 跳走再回来才能续传)。
      // ⚠️ 契约 L-53: 中止不得掐全体 —— 接入流只是读, 掐它不影响服务端那一轮。
      ac.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, attachEpoch]);

  // =========================================================================
  // ★ [订正 30 · 2026-11-15] 「服务端起轮了」⇒ **自动 attach**（观众侧）
  //
  //   后台任务回报到达时**服务端自己起一轮**（主 agent 读到报告后继续推进）
  //   ⇒ 端侧**只当观众**（端侧不再起轮）：
  //     收到 `turn_started` 帧 + 帧里的 sessionId == 当前会话
  //     ⇒ **自动**接上那条在跑的轮次 ⇒ 实时看到主 agent 接着推进的全过程。
  //
  //   ⛔ **端侧不起轮**（不许用 work_unit_ref 发起 chat/stream ⇒ 双份）。
  //   ⛔ **不插本地气泡**（服务端已经写了 user 行 ⇒ 本地再插 ⇒ 刷新后重复）。
  //   ⛔ **不碰报告正文**（端侧只传 id）。
  //
  //   ⇒ 复用**现成的**「进场接回」那条路径（契约 L-57 / L-58）：
  //      bump `attachEpoch` ⇒ 那条路径重跑一遍（先问 stream-state ⇒ 在跑才接
  //      ⇒ attach）。⛔ **不重写** attach（`lib/chat-stream.ts` 的 `attach()`
  //      已经在）—— 这里只发一个「重跑令牌」。
  // =========================================================================
  useEffect(() => {
    if (!chatId) return;
    // ★ [订正 32] 常驻订阅流在收所有轮次的帧 ⇒ 后台回报轮也直接到 ⇒
    //    不再需要「turn_started 信号 ⇒ 自动 attach」（再接一次 = 双流重复渲染）。
    if (persistentOn) return;
    return subscribeTurnStarted((info) => {
      // 广播是**全局**的 ⇒ 这里按 sessionId **认领**（不是我的会话 ⇒ 不管）。
      if (!info.sessionId || info.sessionId !== chatId) return;
      // ⛔ 本端**正在跑自己那一轮**（本会话）⇒ 不许再接一次
      //   （同一轮两条流 ⇒ 重复渲染）。
      //   ⚠️ 判据是**会话级**的（`ownTurnSessionIdRef`）—— 不能用 `myTurnRef`:
      //   它跨会话存活且喊停时不复位 ⇒ 会误杀**别的会话**的自动 attach。
      if (ownTurnSessionIdRef.current === chatId) return;
      // ⛔ 已经在旁观这一轮 ⇒ 不许再接（同一 id 会多出一行 —— 契约 L-57）。
      if (attachLiveRef.current) return;
      console.log(
        `[turn-started] 服务端起轮了 (reason=${info.reason}) ⇒ 自动 attach: ${info.sessionId}`,
      );
      setAttachEpoch((e) => e + 1);
    });
    // ⚠️ [T-447] 补上 `persistentOn`：降级（true→false）后本 effect 要重跑才会重新
    //    订阅「服务端起轮了」去做自动 attach（原来只有 [chatId]，降级后监听一直是空的）。
  }, [chatId, persistentOn]);

  // =========================================================================
  // ★ 审批裁决 (契约 L-21 / L-22 / L-26 ~ L-30 / 任务书 P-10 / P-12 / P-14)
  //
  //   · 提交体只有 `{action}` —— ⛔ 两个端点都不收 snake 的 `pending_id`
  //     (它在 URL 路径上), 旧端点 `/yinian/approvals` 额外要求 `toolId` 必填
  //     ⇒ 新端点 `POST /sessions/:id/approvals/:pendingId/decision` 是唯一出口。
  //   · 乐观收卡: 提交**前**把**那一条**从本机列表里摘掉 (契约 L-32a) ——
  //     ⛔ 不整表清, 兄弟 pending 必须并存。
  //   · 409 (已被别的端裁决过): 契约 L-29 —— **收卡不报错**, 只提示「已由 X 端处理」。
  //   · 真失败 (网络 / 5xx): 把卡**放回去**, 用户还能再点一次。
  // =========================================================================
  const handleApprovalAction = useCallback(
    async (action: ApprovalAction, request: ApprovalRequest) => {
      if (!chatId) return;
      // ★ 身份**只**认 pending_id (契约 L-21 / 任务书 P-11):
      //   事件里的 id 是 tool_use_id —— 拿它兜底会把裁决提交到别的审批上。
      const pendingId = request.pendingId;
      if (!pendingId) {
        toast({
          message: "审批提交失败: 缺少 pending_id, 无法定位审批",
          variant: "danger",
          duration: 4000,
        });
        return;
      }
      // 乐观收卡 (跟 Android 一致, 点了立刻消失) —— 但**只删这一条**。
      removePendingApproval(pendingId);
      const outcome = await submitApprovalDecisionOutcome(
        chatId,
        pendingId,
        action,
      );
      // ★ 分类是**纯函数** (lib/chat-approval-decision.ts) —— 契约 L-27 / L-29
      //   / 任务书 P-14: 409 = 已被别的端裁决 ⇒ 迟到的人**不算错**,
      //   收卡 + 提示是谁处理的, 不弹错、不重试。
      const verdict = classifyApprovalDecision(outcome);
      if (verdict.kind === "ok") return;
      if (verdict.kind === "conflict") {
        toast({
          message: verdict.message,
          variant: "default",
          duration: 3000,
        });
        return;
      }
      // 真失败 (网络 / 5xx) ⇒ 把卡放回去, 用户还能再点一次。
      addPendingApproval(request);
      toast({
        message: `审批提交失败: action=${action} pendingId=${pendingId} err=${outcome.code || outcome.status}`,
        variant: "danger",
        duration: 4000,
      });
    },
    [chatId, toast, addPendingApproval, removePendingApproval],
  );

  // ────────────── 发送 / 停止 / 重试 / 重生 ──────────────

  // ────────────── chat-id-33 autoTitleSession (LLM 800ms delay) — gagaOS §⑤ ──────────────
  // 跟 web `chat/[id]/page.tsx:736-789` + 安卓 `ChatDetailViewModel.kt:1326` 同款。
  // 触发条件 (跟 web shouldRequestAutoTitle 同款):
  //   - title 为空 / 默认 '新对话' / 截断产物 '…' → 触发
  //   - 其他 (用户手动改 / LLM 已定型) → skip
  //
  // ★ [2026-11-13] **重写** —— PC 新建会话**不出 LLM 标题**的根因。
  //   旧写法是三个坑叠在一起 ⇒ auto-title 请求**根本发不出去**：
  //     ① `autoTitleFiredRef` 一次性 latch —— 第一次满足条件后，同一个会话
  //        **再也不会**重试（哪怕那次请求压根没发出去）。
  //     ② 等 `historyQuery.data.messages` 里有 user 消息才武装定时器 ——
  //        而 PC **发消息时不刷新 history**（history 只在终态帧之后 invalidate）
  //        ⇒ 定时器要等到**整轮跑完**才武装得上。
  //     ③ 武装之后 effect 重跑（deps 里的 `currentChat` 换对象 —— 终态帧后
  //        `invalidateQueries(["chats"])` 会换）⇒ cleanup 把定时器 `clearTimeout` 打死
  //        ⇒ ① 的 latch 又挡住重试 ⇒ 请求永远发不出去。
  //
  //   ⇒ 改成**跟安卓同款**：**发消息就武装**（服务端收到 stream 请求时
  //     已经落了 user 行 ⇒ 800ms 后服务端有内容可总结）；
  //     定时器存 ref ⇒ **不随 effect 重跑被清掉**；失败只 warn（下次发消息会再试）。
  const autoTitleTimerRef = useRef<number | null>(null);

  /**
   * 武装一次 auto-title（800ms 后发一次请求）。
   *
   * ⚠️ 定时器**存 ref** 而不是局部变量 —— 存局部变量的话，effect 重跑时的
   *    cleanup 会把它 `clearTimeout` 掉（这正是旧写法「请求发不出去」的根因）。
   */
  const armAutoTitle = useCallback(
    (targetChatId: string) => {
      if (autoTitleTimerRef.current != null) {
        window.clearTimeout(autoTitleTimerRef.current);
        autoTitleTimerRef.current = null;
      }
      autoTitleTimerRef.current = window.setTimeout(() => {
        autoTitleTimerRef.current = null;
        // 跟 web 同款: fetchQuery with staleTime: 0 拿 fresh title, 不被 stale chats cache 卡.
        queryClient
          .fetchQuery({ queryKey: ["chats"], queryFn: getChats, staleTime: 0 })
          .then((latest) => {
            const fresh = latest.chats.find((c) => c.id === targetChatId);
            const liveTitle = fresh?.title ?? "新对话";
            // 跟 web shouldRequestAutoTitle 同款守卫
            const shouldRequest =
              !liveTitle ||
              liveTitle.trim() === "" ||
              liveTitle === "新对话" ||
              liveTitle.endsWith("…");
            if (!shouldRequest) return;
            return autoTitleSession(targetChatId)
              .then(() => {
                queryClient.invalidateQueries({ queryKey: ["chats"] });
              })
              .catch((err) => {
                // eslint-disable-next-line no-console
                console.warn("[autoTitle] failed:", err);
              });
          })
          .catch((err) => {
            // eslint-disable-next-line no-console
            console.warn("[autoTitle] fetchQuery failed:", err);
          });
      }, 800);
    },
    [queryClient],
  );

  // 换会话 / 卸载 ⇒ 清掉待发的定时器（不许给别的会话发请求）。
  useEffect(() => {
    return () => {
      if (autoTitleTimerRef.current != null) {
        window.clearTimeout(autoTitleTimerRef.current);
        autoTitleTimerRef.current = null;
      }
    };
  }, [chatId]);

  // 进页面时补一次：会话**已经有内容**（跨端建的 / 之前失败过的）⇒ 也该起标题。
  useEffect(() => {
    if (!chatId) return;
    if (!historyQuery.data) return;
    const hasUser = historyQuery.data.messages.some(
      (m) => m.role === "user" && (m.content || "").trim().length > 0,
    );
    if (!hasUser) return;
    armAutoTitle(chatId);
  }, [chatId, historyQuery.data, armAutoTitle]);

  // ══════════════════════════════════════════════════════════════════
  // ★ [2026-11-14 · 订正 28 · W5] 队列 + 后台活：轮询 / 派生 / 动作
  // ══════════════════════════════════════════════════════════════════

  /** 刷一次服务端队列 + pending-work（静默失败 —— 读不到不影响聊天）。 */
  const refreshInbox = useCallback(async () => {
    if (!chatId) return;
    try {
      const [inbox, pending] = await Promise.all([
        listInbox(chatId),
        listPendingWork(chatId),
      ]);
      setInboxItems(Array.isArray(inbox) ? inbox : []);
      setPendingWork(Array.isArray(pending) ? pending : []);
      // 服务端确认了的 ⇒ 本地那条乐观项**收掉**（同内容匹配，先到先认）。
      setLocalQueue((prev) =>
        prev.length
          ? prev.filter(
              (l) =>
                !inbox.some(
                  (it) => (it.content || "").trim() === (l.content || "").trim(),
                ),
            )
          : prev,
      );
    } catch (e) {
      // 队列读不到（老服务端没这个端点 / 网络抖）⇒ 静默降级：
      // 队列条空着，但**聊天照常用**。
      console.warn("[inbox] 读队列失败:", e);
    }
  }, [chatId]);

  /** 终态帧的处理函数在**上面**定义 ⇒ 用 ref 把「刷队列」递过去。 */
  useEffect(() => {
    refreshInboxRef.current = refreshInbox;
  }, [refreshInbox]);

  /** 轮询服务端队列 + pending-work（窗口不可见时跳过 —— 别在后台空转）。 */
  useEffect(() => {
    if (!chatId) return;
    let alive = true;
    const tick = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!alive) return;
      await refreshInbox();
      // 超过 8 秒还没被服务端认领 ⇒ 标「未送达」（用户看得见、也能删）。
      setLocalQueue((prev) =>
        prev.map((l) =>
          l.state === "sending" && Date.now() - l.sentAt > QUEUE_UNCONFIRMED_MS
            ? { ...l, state: "unconfirmed" }
            : l,
        ),
      );
    };
    void tick();
    const timer = setInterval(() => {
      void tick();
    }, QUEUE_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [chatId, refreshInbox]);

  /** 本机的后台作业（老端桥上没有这些方法 ⇒ 静默跳过，不影响别的）。 */
  useEffect(() => {
    const bridge =
      typeof window !== "undefined" ? window.gacode?.clientTools : undefined;
    if (!bridge || typeof bridge.listJobs !== "function") return;
    let unsub: (() => void) | null = null;
    const refresh = async () => {
      try {
        const list = await bridge.listJobs();
        setLocalJobs(Array.isArray(list) ? list : []);
      } catch (_) {
        /* 读不到就留着上一份 */
      }
    };
    void refresh();
    if (typeof bridge.onJobs === "function") {
      try {
        unsub = bridge.onJobs((list) =>
          setLocalJobs(Array.isArray(list) ? list : []),
        );
      } catch (_) {
        /* 订阅失败就靠轮询 */
      }
    }
    const timer = setInterval(() => {
      void refresh();
    }, LOCAL_JOBS_POLL_MS);
    return () => {
      clearInterval(timer);
      try {
        unsub?.();
      } catch (_) {
        /* 退订失败不影响界面 */
      }
    };
  }, []);

  /**
   * ★ **本会话还在跑的后台活** —— 按钮状态机的判据之二（§3.7）。
   *
   * 两个来源取并集：
   *   ① 服务端 `pending-work`（**服务端给的** —— 手机/web 也能看见 PC 上的活）；
   *   ② 本机作业表里 `sessionId` = 本会话、还在跑的那些（服务端账本可能还没同步）。
   */
  const sessionBackgroundWork = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ id: string; tool: string | null; source: "server" | "local" }> = [];
    for (const p of pendingWork) {
      if (!p || !p.id || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push({ id: p.id, tool: p.tool ?? null, source: "server" });
    }
    for (const j of localJobs) {
      if (!j || !j.id) continue;
      // ★ [T-088] 已结束 / 终态（failed/return_failed/cancelled_by_user/lost/settled/
      //   succeeded）一律不计横幅 —— 历史作业列表仍可见，但"还在跑"里必须消失。
      //   ⚠️ 老账本里 `reported`/`cancelled` 也是终态（统一状态机里归一成
      //      succeeded / cancelled_by_user），这里兼容两种名字。
      const normalizedStatus =
        j.status === "reported"
          ? "succeeded"
          : j.status === "cancelled"
            ? "cancelled_by_user"
            : j.status;
      if (TERMINAL_BACKGROUND_STATUSES.has(normalizedStatus)) continue;
      if (j.status !== "running" && j.status !== "queued") continue;
      // ⚠️ 只算**本会话**的（老作业没有 sessionId ⇒ 不算）。
      if (!j.sessionId || j.sessionId !== chatId) continue;
      if (seen.has(j.id)) continue;
      seen.add(j.id);
      out.push({ id: j.id, tool: null, source: "local" });
    }
    return out;
  }, [pendingWork, localJobs, chatId]);

  /** 队列条要显示的条目（服务端行 + 端侧乐观行）。 */
  const queueEntries: QueueEntry[] = useMemo(() => {
    // ★ [T-118 · N1] **机器信不进「N 条排队中」**（老服务端不会挡 ⇒ 端侧再挡一层）。
    //   判据用 `kind`（**不用** `fromKind` —— 后者可能是错的：unified 的 deliverMessage
    //   默认 `fromKind='user'`，机器信没显式传就标成 user ⇒ 按 fromKind 判会漏）。
    //   ⇒ 机器回报 / 其他 agent 的来信一旦混进来，用户点它的按钮就等于
    //     **把机器的话当成自己的话发出去** ⇒ 模型会当成用户的新指令去执行。
    const server: QueueEntry[] = inboxItems
      .filter((it) => isUserLetter(it.kind))
      .map((it) => ({
        id: it.id,
        content: it.content || "",
        createdAt: it.createdAt,
        injectable: !!it.injectable,
        local: null,
        // ★ [P2-2] 服务端 ack 过的那条 ⇒ 标「已处理」（键 = **inboxId** = 服务端行 id）。
        processed: processedInboxIds.has(it.id),
        attachments: it.attachments ?? null,
      }));
    const local: QueueEntry[] = localQueue.map((l) => ({
      id: l.id,
      content: l.content,
      createdAt: l.createdAt,
      injectable: false,
      local: l.state,
      // ★ [P2-2] 端侧乐观行 ⇒ 靠**服务端给的 inboxId** 对上 ack 帧。
      processed: l.state === "processed",
      attachments: l.attachments ?? null,
    }));
    return [...server, ...local];
  }, [inboxItems, localQueue, processedInboxIds]);

  // ref 镜像（泵队列的回调里要读最新的一份 ⇒ 闭包会过期）。
  inboxItemsRef.current = inboxItems;

  /**
   * ★ [2026-11-14 · 订正 28 · W5] **泵队列（出队）**。
   *
   * ## 规则（PM 拍板）
   *
   *   **轮次自然结束** ⇒ 若队列非空 ⇒ 把**第一条**当**普通消息**发出去
   *   （走现有的发消息链路 ⇒ 正常建轮 + 正常订阅新流 ⇒ 服务端写 user 行）
   *   ⇒ 发完调 `consume` 把这条从队列里收掉 ⇒ 再看队列还有没有下一条。
   *
   * ## 三条纪律
   *
   *   ① **只有发起那一轮的本端负责泵**（别的设备只看得到队列 + 点「插入本轮」）
   *      ⇒ 旁观别人的轮次（跨端 attach）时**不许**泵（会跟对方重复发）。
   *   ② **已插队(injectable)的那条也照常泵** —— [T-041] 起服务端只置 `injectable=true`、
   *      行仍是 `held` ⇒ 若落在收尾窄窗口没被取走，跳过它会被永久搁浅；已并进去的
   *      会变 `delivered` 不在列表里 ⇒ 不会发两遍（详见 pumpQueue 内注释）。
   *   ③ **不许自己造 user 行** —— 正常发消息链路会写。
   */
  const pumpQueue = useCallback(async () => {
    if (!chatId) return;
    if (pumpBusyRef.current) return; // 已经在泵了
    pumpBusyRef.current = true;
    try {
      // ① 等上一条流**彻底收掉**（终态帧之后服务端还要等 ACK 才关流 ⇒ 有窗口）。
      for (let i = 0; i < 40 && streamBusyRef.current; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (streamBusyRef.current) return; // 还是占着 ⇒ 下一轮结束时再泵
      // ② **重读一次**队列（本地那份可能过期了 —— 别的设备可能刚把某条插队/消费掉）
      //    ⇒ 别把一条已经被别人处理的队列项再发一遍（⛔ 一条消息发两遍）。
      let items = inboxItemsRef.current;
      try {
        const fresh = await listInbox(chatId);
        if (Array.isArray(fresh)) {
          setInboxItems(fresh);
          items = fresh;
        }
      } catch (_) {
        /* 读不到就用本地那份 */
      }
      // ③ 队首那条。
      //
      // ★ [T-041 · 2026-11-18] **不再跳过 `injectable` 的那条** ——
      //   老注释说「插队的那条由正在跑的那一轮自己并入 ⇒ 本端跳过（否则一条消息发两遍）」，
      //   那在**旧语义**（插话）下是对的：服务端把行领走了（state=delivered）⇒ 根本不在列表里。
      //   ★ **新语义（T-041 插队）下服务端只置 `injectable=true`、state 仍是 held** ⇒
      //     它**仍在列表里** ⇒ 这里再跳过它 ⇒ 万一它落在「gaclaw 收尾心跳之后」的窄窗口里
      //     （那一轮没取走它）⇒ **这条消息被永久搁浅**（用户的话丢了）。
      //   ⇒ **照常泵它**：
      //     · 它已被并进去过（state=delivered）⇒ **不在列表里** ⇒ 泵不到 ⇒ 不会发两遍；
      //     · 它还没被并进去 ⇒ 泵它 = 真的把它发出去（兜底）⇒ 不丢；
      //     · 两边同时动（泵 + 取件）⇒ 服务端按 client_msg_id **幂等去重** ⇒ 只写一条 user 行。
      const head = items[0];
      if (!head) return;
      // ④ 当**普通消息**发出去（正常建轮 ⇒ 服务端写 user 行 ⇒ 气泡出现）。
      //    ★ **附件一起重发**（服务端 `bb46bd4` 把它们原样存进了收件箱行）
      //      ⇒ 排队中的消息附件**不丢**（端侧只取原样的 url / id，不解析签名 URL）。
      //    ★ **知识库引用一起重发**（服务端 `1bb8cd3`）⇒ 排队期间挂的引用不丢
      //      （端侧只传 id —— atom 原文由服务端建轮时解析）。
      pumpedItemIdRef.current = head.id;
      void startStream(
        head.content,
        pendingAttachmentsOf(head),
        head.knowledgeRefs,
        // ★ [T-040] **沿用队列项的客户端身份** ⇒ 服务端认出「同一条」.
        head.client_msg_id,
      );
    } finally {
      pumpBusyRef.current = false;
    }
  }, [chatId, startStream]);

  // 终态帧在**上面**定义 ⇒ 用 ref 把泵函数递过去（绕开定义顺序）。
  pumpQueueRef.current = () => {
    void pumpQueue();
  };

  /**
   * ★ [P2-2 · 2026-11-17] **双发 ack 的第二次告知** —— 「那条排队消息已被处理」。
   *
   *   ## 为什么两条路都要接
   *
   *     服务端把这一帧写给该 session 的**全部** socket（发起流 / 续传 / 只读接入 /
   *     **常驻订阅**）⇒ PC 端**发起流**（`chat-stream.ts`）与**常驻订阅**
   *     （`chat-subscribe.ts`）两条路都会收到 ⇒ 两边都调这一个回调。
   *
   *   ## 怎么认本地行
   *
   *     · **服务端行**：`inboxItems[].id` **就是** `inboxId` ⇒ 直接命中；
   *     · **端侧乐观行**：靠入队时服务端给的 `inboxId`（`enqueueUserMessage` 的
   *       `messageId`）对上 ⇒ 标成「已处理」。
   *     ⛔ **不许**拿 `eventId` 对（服务端给的是 `"inbox_<id>"` ⇒ 对不上）。
   */
  const handleUserMessageProcessed = useCallback(
    (ev: UserMessageProcessedEvent) => {
      const inboxId = String(ev?.inboxId ?? "").trim();
      if (!inboxId) return;
      setProcessedInboxIds((prev) => {
        if (prev.has(inboxId)) return prev;
        const next = new Set(prev);
        next.add(inboxId);
        return next;
      });
      // 端侧乐观行 ⇒ 标「已处理」（去掉「排队中」角标）。
      setLocalQueue((prev) =>
        prev.map((l) =>
          l.inboxId && l.inboxId === inboxId ? { ...l, state: "processed" } : l,
        ),
      );
    },
    [],
  );

  /**
   * ★ [PC-阶段4 · 2026-12-07] **user 行已落库**（服务端 `user_row_created`）⇒ 原地 upsert。
   *
   *   ## 为什么要消费它（这是「先双写后愈合」的根治点）
   *
   *     身份服务端早就给了（`client_msg_id` 幂等 + 这个事件精确回传 `serverId`），
   *     Android 收到就按身份插服务端那一行（无双写）；PC 之前**没有消费点**
   *     ⇒ 只能终态后整表重拉 history 再猜认亲 ⇒ 猜的窗口里屏幕上是两条。
   *
   *   ## 这里做什么（**不新增行**，只做「本地行确认 + 精准刷那一行」）
   *
   *     ① 用 `clientMsgId` 找到当前乐观行 ⇒ 标成已认亲（`pendingUserAdopted`）
   *        ⇒ 它立刻退休，后面的 history 抖动不会再把它加回来；
   *     ② **按身份精准拉那一行**（`getMessageByClientMsgId`）⇒ 服务端行到手，
   *        直接作为 base 里的真值出现 ⇒ 不需要「整表重拉 + 等落库」的窗口；
   *     ③ 拉不到（网络抖 / 老服务端没这接口）⇒ 静默：下面的 history 认亲兜底照常生效。
   *
   *   ★ [T-451-pc] **别的端发起的 user 行（带 clientMsgId）也走同一条路** ——
   *     原来 `!mine` 直接 return ⇒ 安卓发起的轮次在 PC 上看不到那条 user 消息。
   *     没 clientMsgId 的行（服务端写的系统注记）仍交给 history，行为逐字不变。
   *
   *   ⚠️ **老服务端不发这个事件** ⇒ 这个回调根本不会触发 ⇒ 老路径逐字不变。
   */
  const handleUserRowCreated = useCallback(
    (ev: UserRowCreatedEvent) => {
      const cid = (ev?.clientMsgId ?? "").trim();
      const serverId = (ev?.serverId ?? "").trim();
      if (!serverId || !chatId) return;
      // ★ [T-426-pc] 读 **ref 镜像**（不读闭包 state）——
      //   常驻订阅 effect 依赖只有 [chatId] ⇒ 它注册的是挂载时那一版闭包（当时
      //   pendingUserMsg=null）⇒ 读 state 会让 `mine` 恒 false ⇒ 事件被静默丢掉。
      //   ref 在每处 setter 同步写 ⇒ 永远是最新值。
      const pending = pendingUserMsgRef.current;
      // 只有「就是我这条乐观行」才认（本端那条要退休乐观行）。
      const mine =
        !!cid && !!pending?.clientMsgId && pending.clientMsgId === cid;
      // ★ [T-451-pc · 2026-12-23] **别的端（安卓 / web）发起的 user 行也必须上屏**。
      //   病根：原来 `!mine` 直接 return ⇒ 安卓发起的轮次，PC 停在会话页时**看不到那条 user 消息**，
      //   且常驻路径对「用户轮」不刷 history（帧不带 origin ⇒ T-089 口径）⇒ 只能等重进会话；
      //   终态时又拿本端**上一条**乐观行去定位 ⇒ 新回复被插到旧 user 行后面（顺序错乱）。
      //   口径：带 clientMsgId 的行 = 用户消息 ⇒ 按身份精准拉那一行 upsert 进缓存（与本端那条同一条路）；
      //         没 clientMsgId 的行（服务端写的系统注记）⇒ 仍交给 history，行为逐字不变。
      if (!mine && !cid) return;
      // ① 本地行确认 ⇒ 退休（服务端行才是真值）。别人的行没有本地乐观行可退休。
      if (mine) setPendingUserAdopted(true);
      // 本轮 turnKey（辅助定位 assistant 行，用于「user 插在 assistant 前」）。
      // ⚠️ 别人的行只用**事件自带**的 turnKey —— 不回落 `streamingTurnKeyRef`
      //   （它可能是上一轮 / 另一轮的身份，拿它定位会把行插到别的轮次前面）。
      const evTurnKey =
        (ev?.turnKey ?? "").trim() || (mine ? streamingTurnKeyRef.current : null) || null;
      // ★ [T-451-pc] 记下「这一轮的 user 行是哪个 cid」⇒ 终态转正 assistant 时按它定位
      //   （别端轮没有本端乐观行可当锚点）。
      //   ★ [T-451-pc · M1] **按基键存** —— 事件里的 turnKey 可能是段锚点
      //   （`tk#N`，服务端切段回写锚点时广播的）⇒ 存基键，终态用段锚点也能查到。
      if (cid && evTurnKey) {
        turnUserCidRef.current.set(turnIdentityOf(evTurnKey) ?? evTurnKey, cid);
      }
      // ② 按身份精准拉那一行 ⇒ 真值立刻上屏（不等整表重拉）。
      void (async () => {
        try {
          const fetched = await getMessageByClientMsgId(chatId, cid);
          // 拉不到（网络抖 / 老服务端没这接口）⇒ 用本端乐观行兜底构造一条本地 user 行，
          // 仍然按身份 upsert 进缓存（⛔ 不能静默丢 —— 丢了 user 行就不在缓存里 ⇒ 倒挂）。
          let row: ChatMessage | null = fetched;
          if (!row && pending && mine) {
            // 本端那条：乐观行的正文 / 附件 / 落库时间。
            row = {
              id: serverId,
              role: "user",
              content: pending.content,
              createdAt: ev?.createdAt ?? pending.createdAt,
              clientMsgId: cid,
              imageUrls: pending.imageUrls,
              attachedFileIds: pending.attachedFileIds,
              attachedFileNames: pending.attachedFileNames,
            };
          }
          if (!row && ev?.content != null) {
            // ★ [T-451-pc] 别人的行没有乐观行可兜底 ⇒ 用事件自带的正文 / 落库时间
            //   （服务端 `emitUserRowCreated` 本来就带 content / createdAt）。
            row = {
              id: serverId,
              role: "user",
              content: ev.content,
              createdAt: ev.createdAt ?? new Date().toISOString(),
              clientMsgId: cid,
            };
          }
          if (!row) return;
          // ★ [T-426-pc] 把 user 行按身份**就地 upsert** 进 history 缓存：
          //   · 已有同 clientMsgId 行 ⇒ 原地替换（不重复）；
          //   · 本轮 assistant 行已在缓存（同 turnKey 基键）⇒ 插在它**前面**；
          //   · 否则追加末尾（老行为；稍后 done 分支转正 assistant 时按同 cid 排在它后面）。
          queryClient.setQueryData<{
            messages: ChatMessage[];
            nextCursor: string | null;
            oldestMessageId: string | null;
          }>(["history", chatId], (prev) => {
            if (!prev) return prev;
            const existing = prev.messages ?? [];
            const nextMessages = upsertHistoryRow(existing, row, {
              turnKey: evTurnKey,
              clientMsgId: cid,
            });
            if (nextMessages === existing) return prev;
            return { ...prev, messages: nextMessages };
          });
        } catch {
          /* 静默：history 认亲兜底照常生效（老服务端没这接口也不影响） */
        }
      })();
    },
    // ★ [T-426-pc] 不再依赖 `pendingUserMsg?.clientMsgId` ⇒ 回调引用稳定，
    //   消费方（常驻订阅 / 发起流 / 接入流）不会拿到过期闭包。
    [chatId, queryClient],
  );

  /**
   * ★ [PC-阶段4] 冻结行的**身份化撤除**（与乐观 user 行同一套判据）。
   *
   *   原来靠「服务端同 turnKey 的行正文非空」+ 三次递增重试来猜撤除时机；
   *   现在只要 `historyHasSameAssistant`（身份逐字相等）成立就撤 —— 早了不撤、
   *   到了就撤，且保留 T-138 的超时兜底（见终态路径）。
   */
  useEffect(() => {
    if (!historyHasSameAssistant) return;
    // ★ [T-399] 被停止那一轮：服务端 writeDb 会把已落库行的正文**清空**
    //   （打断=丢弃产出，terminalReason='cancelled'）。本地冻结行是用户刚看到的
    //   半截正文 ⇒ 不能因为「服务端同身份行到了」就撤掉它（否则 ~3s 后正文消失）。
    //   判据：服务端那一行正文比冻结行短 ⇒ 保留冻结行（正文不倒退）。
    const frozenKey = mergeKeyOf(frozenAssistantRow);
    const matched = frozenKey
      ? baseWithoutSplitTurn.find((m) => mergeKeyOf(m) === frozenKey)
      : undefined;
    const frozenLen = frozenAssistantRow?.content.trim().length ?? 0;
    const serverLen = matched ? matched.content.trim().length : 0;
    if (frozenKey && matched && frozenLen > serverLen) return;
    setFrozenAssistantRow((cur) => {
      if (!cur) return cur;
      // 只在「同一身份」时撤（不同 turnKey 的冻结行不该被别的轮撤掉）。
      return mergeKeyOf(cur) === mergeKeyOf(frozenAssistantRow) ? null : cur;
    });
  }, [historyHasSameAssistant, frozenAssistantRow, baseWithoutSplitTurn]);

  /**
   * ★ [T-399] 服务端补充行到位 ⇒ 撤掉本机草稿（按 `supp:` 身份认亲，不靠正文）。
   *   服务端那条已经在 `baseMessages` 里被合成 id `supplement:<inbox_id>`，
   *   `dedupeByIdKeepingRicher` 会留一条；这里只负责把落盘草稿清掉，免得下次刷新又冒出来。
   */
  useEffect(() => {
    if (!chatId || supplementDraftsRef.current.length === 0) return;
    // 服务端行的 id 已被 baseMessages 归一成 `supplement:<inbox_id>` ⇒ 逐字相等即为同一条。
    const serverRowIds = new Set(baseWithoutSplitTurn.map((m) => m.id));
    let remaining = supplementDraftsRef.current;
    for (const d of supplementDraftsRef.current) {
      if (serverRowIds.has(d.id)) remaining = removeSupplementDraft(remaining, d.id);
    }
    if (remaining.length === supplementDraftsRef.current.length) return;
    supplementDraftsRef.current = remaining;
    saveSupplementDrafts(chatId, remaining);
    const remainingIds = new Set(remaining.map((d) => d.id));
    setCutRows((prev) => prev.filter((r) => r.kind !== "supplement" || remainingIds.has(r.id)));
    // 上一轮的新一轮开启时草稿可能被暂存区接走 ⇒ 同步清掉暂存区里的旧草稿。
    retiredCutRowsRef.current = retiredCutRowsRef.current.filter(
      (r) => r.kind !== "supplement" || remainingIds.has(r.id),
    );
  }, [chatId, baseWithoutSplitTurn]);

  /**
   * ★ 「发送」进队列 —— 轮次在跑时，消息**不打断**、**不立即发**（§3.6）。
   *
   * ⚠️ 入队**没有**独立的用户端点 ⇒ 走**同一个** `POST /chat/stream`，
   *   由服务端判断「排队还是起新轮」（W3-①）⇒ 端侧**不消费**它的响应体。
   * ⚠️ 服务端没排上（409）⇒ **把文字退回输入框**（⛔ 不许吞掉用户写的话）。
   */
  const enqueueIntoQueue = useCallback(
    async (text: string, attachments: PendingAttachment[]) => {
      if (!chatId) return;
      const content = (text || "").trim();
      if (!content) return;
      const localId = `local:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      // ① 附件（服务端会按 url / fileId **原样**收 ⇒ 排队消息附件不丢）。
      const imageUrls = attachments
        .filter((a) => !!a.url && !a.fileId)
        .map((a) => a.url as string);
      const fileIds = attachments
        .filter((a) => !!a.fileId)
        .map((a) => a.fileId as string);
      const localAttachments: InboxAttachments = {
        image_urls: imageUrls,
        attached_file_ids: fileIds,
      };
      // ★ 知识库条目 id（服务端 `1bb8cd3`）—— 跟正常发消息**同款口径**：
      //   ① 输入栏挂的 chip ② 正文里的 marker `@[library:id] title`
      //   （端侧**只传 id** —— atom 原文由服务端建轮时解析）。
      const knowledgeRefs = collectKnowledgeRefs(
        text,
        pendingKnowledgeRefs.map((r) => r.id),
      );
      // ② 乐观上屏（用户马上看得见「排进队列了」）。
      setLocalQueue((prev) => [
        ...prev,
        {
          id: localId,
          content,
          createdAt: new Date().toISOString(),
          state: "sending",
          sentAt: Date.now(),
          attachments:
            imageUrls.length || fileIds.length ? localAttachments : null,
        },
      ]);
      // ③ 发给服务端（它负责排队）。
      //   ★ [T-040 · 2026-11-18] **带上客户端身份** ⇒ 服务端原样存进收件箱行
      //   ⇒ 后面「fold 插入本轮」/「泵队列」把它当普通消息再发时, 服务端认出「同一条」
      //   ⇒ **不写第二条 user 行** ⇒ 不出两个气泡、不跑两轮。
      const enqueueClientMsgId = generateClientMsgId();
      const res = await enqueueUserMessage(chatId, {
        message: content,
        ...(imageUrls.length ? { image_urls: imageUrls } : {}),
        ...(fileIds.length ? { attached_file_ids: fileIds } : {}),
        ...(knowledgeRefs && knowledgeRefs.length
          ? { knowledge_refs: knowledgeRefs }
          : {}),
        client_msg_id: enqueueClientMsgId,
      });
      if (!res.ok) {
        // 没排上 ⇒ 收掉乐观项 + **把文字退回输入框** + 如实说。
        setLocalQueue((prev) => prev.filter((l) => l.id !== localId));
        toast({
          message: res.error || "没排进队列",
          variant: "danger",
        });
        inputBarRef.current?.insertText(content);
        return;
      }
      // ★ [P2-1 · 2026-11-17] 服务端**明说**这条消息去了哪（老服务端没有 ⇒ null）。
      //   · `'queued'`  —— 排进队列了 ⇒ 乐观行**留着**（它就是队列项）+
      //     记下服务端的 `inboxId` ⇒ 后面 ack 帧能对上（键 = **inboxId**）。
      //   · `'started'` —— 服务端**起了新轮**（不是排队！）⇒ 这条**不是队列项**
      //     ⇒ 收掉乐观队列行，改成一条**用户气泡**（消息一条都不许少）。
      if (res.disposition === "started") {
        setLocalQueue((prev) => prev.filter((l) => l.id !== localId));
        // ★ [T-426-pc] 同步写 ref 镜像（同 startStream 那一处）。
        const nextPendingUser = {
          id: `pending-user-${Date.now()}`,
          role: "user" as const, // ★ [T-399] 同上：cid 认亲的前提
          content: text,
          // ★ [T-040] 这条消息的客户端身份（跟服务端那一行对上 ⇒ 精确认亲）.
          clientMsgId: enqueueClientMsgId,
          imageUrls: imageUrls.length ? imageUrls : undefined,
          attachedFileIds: fileIds.length ? fileIds : undefined,
          attachedFileNames: attachments.length
            ? attachments.map((a) => ({
                fileId: a.fileId ?? a.url ?? "",
                name: a.name ?? "文件",
              }))
            : undefined,
          createdAt: new Date().toISOString(),
        };
        pendingUserMsgRef.current = nextPendingUser;
        setPendingUserMsg({
          ...nextPendingUser,
        });
        void refreshInbox();
        return;
      }
      // ④ 排上了 ⇒ 用服务端回传的附件（**原样**）补齐本地项 + 记下 `inboxId`。
      setLocalQueue((prev) =>
        prev.map((l) =>
          l.id === localId
            ? {
                ...l,
                ...(res.attachments ? { attachments: res.attachments } : {}),
                // ★ [P2-2] 服务端给的收件箱行 id ⇒ ack 帧按它对上。
                ...(res.messageId ? { inboxId: res.messageId } : {}),
              }
            : l,
        ),
      );
      void refreshInbox();
    },
    // ⚠️ `pendingKnowledgeRefs` 在 deps 里 —— 入队要带上这一轮挂的知识库条目
    //   （服务端 `1bb8cd3`：排队期间挂的引用不丢）。
    [chatId, refreshInbox, toast, pendingKnowledgeRefs],
  );

  /**
   * ★ 「flush」= 插队（§3.6）—— 服务端标 `injectable` ⇒
   *   agent 在**下一个工具调用边界**就并入当前这一轮 ⇒ **不打断**当前轮。
   *   ⚠️ [T-139] 起队列条上的「⏫ 立即发送」按钮已取消 ⇒ **本函数当前无 UI 调用点**
   *      （保留供旧断言/未来复用；UI 动作是 `foldQueueItem`）。
   */
  const flushQueueItem = useCallback(
    async (id: string) => {
      if (!chatId) return;
      // 本地乐观项还没有服务端 id ⇒ 插不了队（等它被认领）。
      if (id.startsWith("local:")) return;
      setFlushingId(id);
      try {
        const flushed = await flushInboxMessage(chatId, id);
        // ★ [T-041 · 2026-11-18] 服务端**明说**这一条去了哪 ——
        //   · inserted=true  ⇒ 插队（并入当前这一轮）
        //   · inserted=false ⇒ 那一刻没有活跃轮 ⇒ 已降级起新轮
        //   ⛔ 降级那条**绝不能**也说「已插队」（那是在撒谎：用户会等一个不会来的并入）。
        toast({
          message:
            flushed?.inserted === false
              ? "当前没有正在跑的对话，已直接发出并开始新一轮"
              : "已插队：agent 会在下一个工具边界就并入当前这一轮",
          variant: "default",
        });
        void refreshInbox();
      } catch (e) {
        toast({
          message: `插队失败: ${e instanceof Error ? e.message : String(e)}`,
          variant: "danger",
        });
      } finally {
        setFlushingId(null);
      }
    },
    [chatId, refreshInbox, toast],
  );

  /**
   * ★ [T-118 · 段二/段三 · 2026-11-23] 三段式的两个新动作。
   *
   *   · **插入本轮**（fold）—— **不打断**：服务端只把这条标成可注入
   *     ⇒ 正在跑的那一轮在**下一个工具边界**取走它 ⇒ 并进**当前轮**（模型在当前轮里读到）。
   *   · **打断并发送**（interrupt）—— **硬停**当前轮（秒级）+ 立刻起新轮带这条。
   *
   * ⚠️ **文案必须如实**（这是本条的重点）：
   *   · fold 返回 `folded:false, reason:'no_active_turn'` ⇒ **不能说"已插入本轮"**
   *     （那一刻没有轮在跑 ⇒ 它还排在队里）⇒ 要说"当前没有正在跑的对话，已按排队处理"。
   *   · interrupt 返回 `stopped:false` ⇒ **不能说"已打断"**（旧轮还在收尾）⇒
   *     要说"已发出，但上一轮还在收尾"。
   */
  const foldQueueItem = useCallback(
    async (id: string, action: "fold" | "interrupt") => {
      if (!chatId) return;
      if (id.startsWith("local:")) return;   // 端侧乐观行没有服务端 id
      if (action === "fold") setFoldingId(id);
      else setInterruptingId(id);
      try {
        if (action === "fold") {
          const r = await foldInboxMessage(chatId, id);
          // ★ [PC-20261207-14] **乐观上屏**（对齐安卓 `OptimisticUserBubble` / T-315）。
          //
          //   ## 为什么要有这一步
          //
          //     安卓点「插入本轮」后**立刻**插一条 `supplement:<inboxId>` 的乐观 user 气泡，
          //     并落 Room 带 `metadata.inbox_id`。PC 之前只 toast + 刷队列 ⇒
          //     用户点了「插入本轮」，**看不到那句话**，要等服务端 SSE 推
          //     `supplementBoundary` 帧或 history 刷新才出现。
          //
          //   ## 只在「真的并进本轮」时插
          //
          //     · `folded === false`（没有活跃轮）⇒ 消息还在排队，**不该**插进对话流；
          //     · `escalated`（服务端降级为硬停+起新轮）⇒ 那条会作为新轮第一句进来，
          //       走的是正常 user 行路径 ⇒ 这里也不用插（插了会重复）。
          //     ⇒ 只有 `folded === true` 且没 escalated 才插。
          //
          //   ## id 用 `supplement:<inboxId>`（与服务端历史行同源）
          //
          //     服务端补写的 user 行带 `metadata.inbox_id` ⇒ `baseMessages` 里会算成
          //     **同一个 id** ⇒ 刷新前后只显示一遍（跟直播插入那条同款机制）。
          if (r?.folded === true && !r?.escalated) {
            const item = inboxItemsRef.current.find((it) => it.id === id);
            const content = item?.content ?? "";
            if (content) {
              const rowId = supplementRowId(id);
              const now = Date.now();
              setCutRows((prev) =>
                prev.some((c) => c.id === rowId)
                  ? prev
                  : [
                      ...prev,
                      {
                        kind: "supplement",
                        id: rowId,
                        role: "user",
                        content,
                        createdAt: new Date(now).toISOString(),
                        // 段序锚点由服务端在真落库时补；这里先不写 ⇒ 走墙钟排序
                        turnKey: null,
                      },
                    ],
              );
              // ★ [T-399] 落本机草稿（localStorage，按会话分键）——
              //   服务端到下一个工具边界才把补充写进 history，这中间刷新页面
              //   原本会让乐观行凭空消失；hydrate 时按同一 id 装回 cutRows。
              supplementDraftsRef.current = addSupplementDraft(supplementDraftsRef.current, {
                id: rowId,
                role: "user" as const,
                kind: "supplement" as const,
                content,
                createdAt: new Date(now).toISOString(),
                turnKey: null,
              });
              saveSupplementDrafts(chatId, supplementDraftsRef.current);
              // 标记已处理，避免服务端 SSE 推 supplementBoundary 时**再插一条**
              // （那边用同一个 `handledSupplementIdsRef` 做幂等）。
              handledSupplementIdsRef.current.add(rowId);
            }
          }
          toast({
            message:
              // ★ [T-139] 服务端在「没有活跃轮」时**自动降级为第三段**（硬停 + 起新轮）
              //   ⇒ 如实说「已停轮并发出」，**不能**说「已插入本轮」（那就是撒谎）。
              r?.escalated
                ? "已停掉当前这一轮并把这条发出去了"
                : r?.folded === false
                  ? "当前没有正在跑的对话，已按排队处理"
                  : "已插入本轮：agent 会在下一次工具调用时看到",
            variant: "default",
          });
        } else {
          const r = await interruptAndSendInboxMessage(chatId, id);
          const it = r?.interrupt;
          toast({
            message:
              it?.started === false
                ? "打断失败，消息已退回队列"
                : it?.stopped === false
                  ? "已发出，但上一轮还在收尾"
                  : "已打断并发出",
            variant: "default",
          });
        }
        void refreshInbox();
      } catch (e) {
        toast({
          message: `${action === "fold" ? "插入本轮" : "打断并发送"}失败: ${e instanceof Error ? e.message : String(e)}`,
          variant: "danger",
        });
      } finally {
        if (action === "fold") setFoldingId(null);
        else setInterruptingId(null);
      }
    },
    [chatId, refreshInbox, toast],
  );

  /**
   * ★ **删掉一条排队消息**（★ 2026-11-14 · 队列删除 · 服务端 `ded3da2`）。
   *
   *   服务端行 ⇒ `DELETE /yinian/sessions/:sessionId/inbox/:messageId`
   *     ⇒ 那条队列项标成 `deleted` ⇒ 它**再也不会被发出去**
   *        （泵队列/列表里不再有它 —— 服务端标 deleted 后不再投递）。
   *   ⛔ **不动已经发出去的消息**（那是历史里的 user 行 ⇒ 走撤回/删除那条路）。
   *
   *   ⚠️ 端侧乐观行（`local:` 前缀）⇒ 服务端还没认领 ⇒ **没有 id 可删** ⇒ 端侧直接收掉。
   *   ⚠️ **不乐观删** —— 先等服务端说删成功了，再刷队列
   *     （失败 ⇒ **如实**报错，队列原样不动；⛔ 不许假装删掉了）。
   */
  const deleteQueueItem = useCallback(
    async (id: string) => {
      if (!chatId) return;
      // ① 端侧乐观行（还没被服务端认领）⇒ 端侧直接收掉（没有服务端 id 可删）。
      if (id.startsWith("local:")) {
        setLocalQueue((prev) => prev.filter((l) => l.id !== id));
        return;
      }
      // ② 服务端行 ⇒ 走 DELETE 端点（防连点：请求在飞时按钮转「处理中」）。
      setDeletingId(id);
      try {
        await deleteInboxMessage(chatId, id);
        // 服务端那一条没了 ⇒ 本地那一份也收掉。
        //   ⚠️ 按 **id 或 正文** 收（正文相同的那条乐观项 = 同一条消息的乐观副本）
        //     ⇒ 不许「删了又冒出来」（泵队列会把冒出来的那条发出去）。
        const target = inboxItemsRef.current.find((it) => it.id === id);
        const targetContent = (target?.content || "").trim();
        setLocalQueue((prev) =>
          prev.filter(
            (l) =>
              l.id !== id &&
              !(targetContent && (l.content || "").trim() === targetContent),
          ),
        );
        toast({
          message: "已从队列里删掉（它不会再被发出去）",
          variant: "default",
        });
        void refreshInbox();
      } catch (e) {
        toast({
          message: `删不掉: ${e instanceof Error ? e.message : String(e)}`,
          variant: "danger",
        });
      } finally {
        setDeletingId(null);
      }
    },
    [chatId, refreshInbox, toast],
  );

  /**
   * ★ [2026-11-14 · 订正 28] **「停止」的作用域 = 本会话的一切**（§3.8）。
   *
   *   停**所有**后台工作单元（PC 作业 / 云端子 agent）—— 一视同仁。
   *   ⚠️ 范围由**会话**限定 ⇒ 不碰别的会话 / 别的账号。
   *   ⚠️ 本机那边走 `stopJob`（杀进程树 + 回传「已被用户停止」）。
   */
  const stopBackgroundWork = useCallback(async () => {
    // ⚠️ 先看「有没有活要停」—— 没有就**静默**返回（⛔ 别每次按停止都弹一句「停不掉」）。
    if (sessionBackgroundWork.length === 0) return;
    // ★ [T-044 · 2026-11-18] `chatId` 是可选的（会话 id 还没拿到时是 undefined）
    //   ⇒ 发 DELETE 前必须有守卫（否则 `sendCancelDelete` 拿到 undefined ⇒ 打到错的路径）。
    if (!chatId) return;
    // ★ [T-030 · 2026-11-17] **通知服务端停后台活** ——
    //   本机桥 `stopJob` 只能停**这台电脑上**的作业；**服务端自己跑的后台子 agent**
    //   （`cloud_agent`）停不掉 ⇒ 必须发一条带 `stop_background` 意图的 DELETE，
    //   服务端据此 `backgroundAgent.stopAllForSession()`（gaclaw 侧）。
    //   ⚠️ **不能**复用 `USER_STOP`（会武装 pending cancel ⇒ 掐死队列里排着的下一条）。
    sendCancelDelete(chatId, "STOP_BACKGROUND");
    const bridge =
      typeof window !== "undefined" ? window.gacode?.clientTools : undefined;
    if (!bridge || typeof bridge.stopJob !== "function") {
      toast({
        message: "停不掉",
        description: "这个版本还不支持停后台任务。",
        variant: "warning",
      });
      return;
    }
    setStoppingBackground(true);
    try {
      for (const w of sessionBackgroundWork) {
        try {
          await bridge.stopJob(w.id);
        } catch (e) {
          console.warn("[inbox] 停后台活失败:", w.id, e);
        }
      }
      toast({
        message: "已停止本会话的后台任务",
        variant: "default",
      });
      void refreshInbox();
    } finally {
      setStoppingBackground(false);
    }
  }, [sessionBackgroundWork, refreshInbox, toast]);

  /**
   * ★ [P2-3′ · 2026-11-17] **停掉本会话正在跑的「端侧执行」**（设备通道那条线）。
   *
   *   ## 为什么软停也要做这件事
   *
   *     旧口径下服务端只在**硬掐**（`intent=USER_STOP`）时才会通知设备通道停活
   *     （unified-api `yinian.chat.routes.js`：`if (shouldMarkCancelled) { … }`
   *     ⇒ `intent=interrupt` ⇒ `shouldMarkCancelled === false` ⇒ **不通知**）。
   *     ⇒ 软停下**必须由本端自己停** ⇒ 别把 PC 上的进程留活（界面说停了、
   *     进程还在改用户的代码 —— 那是最糟的一种不一致）。
   *
   *   ⚠️ 现行「停止」按钮走 `stop_turn`（[T-044]）；本函数当前唯一的调用点是
   *     `handleStop` 里那条**不可达的 INTERRUPT 保险丝分支**（`resolveStopIntent`
   *     恒返回 STOP_TURN）—— 即现行停止键不会调它。
   *
   *   ## 范围
   *
   *     只停**本会话**的（`task.sessionId === chatId`）⇒ 不碰别的会话的活。
   */
  const stopLocalClientTools = useCallback(async () => {
    const bridge =
      typeof window !== "undefined" ? window.gacode?.clientTools : undefined;
    if (!bridge || typeof bridge.runningTasks !== "function") return;
    if (typeof bridge.stopTask !== "function") return;
    try {
      const tasks = await bridge.runningTasks();
      if (!Array.isArray(tasks)) return;
      for (const t of tasks) {
        if (!t || !t.pendingId) continue;
        if (t.sessionId !== chatId) continue; // ⛔ 只停本会话的
        try {
          await bridge.stopTask(t.pendingId);
        } catch (e) {
          console.warn("[stop] 停端侧执行失败:", t.pendingId, e);
        }
      }
    } catch (e) {
      console.warn("[stop] 读端侧执行列表失败:", e);
    }
  }, [chatId]);

  const handleSubmit = useCallback(
    (text: string, attachments: PendingAttachment[]): boolean => {
      if (!chatId) return false;
      // ★ RC-5: `stalled` 的那一轮**已经不等了** ⇒ 允许用户发下一条
      //   (否则输入框永久锁死, 用户以为应用卡死)。
      // ★ [2026-11-14 · 订正 28] 轮次**还在跑** ⇒ 消息**进队列**
      //   （不打断、不立即发；§3.6）⇒ 输入框照常清空（消息没丢，在队列里）。
      // ★ [2026-11-17 · PC 后台任务显示顺序修复] 判据必须与输入框状态机
      //   （`resolveChatAction({ turnRunning: isStreaming, pendingWork: hasPendingWork })`）
      //   完全一致：后台活还在跑、主轮次已结束时也要**直接入队**。
      //   病根：只看 `streamingAssistantId` ⇒ 后台活跑着但主轮已结束时走 startStream
      //   ⇒ 服务端 202 queued ⇒ 本地先造了一个 LLM 占位行再 clearLocalRow ⇒
      //   用户的乐观气泡只留在 QueueBar，要等队列泵出才进消息列表 ⇒
      //   用户感觉「要等 LLM 气泡先出现，自己的气泡才出现」。
      //   ⇒ 这里提前分流，别先发一次注定 202 的 POST。
      if (
        (streamingAssistantId && !streamingStalled) ||
        sessionBackgroundWork.length > 0
      ) {
        void enqueueIntoQueue(text, attachments);
        return true;
      }
      if (waitingFirstFrame) return false; // 正在等首帧 / 正在接回, 拒绝并发
      lastUserTextRef.current = text;
      lastUserAttachmentsRef.current = attachments;
      void startStream(text, attachments);
      // ★ [2026-11-13] **发消息就武装 auto-title**（跟安卓 `ChatDetailViewModel.kt:1769` 同款）。
      //   服务端收到 stream 请求时就已经落了 user 行 ⇒ 800ms 后服务端有内容可总结。
      //   ⚠️ 旧写法等「客户端 history 里有 user 消息」才武装 ⇒ PC 发消息时不刷 history
      //     ⇒ 定时器要等整轮跑完才武装得上 ⇒ 标题出不来（见上面 armAutoTitle 的注释）。
      armAutoTitle(chatId);
      return true;
    },
    [
      chatId,
      streamingAssistantId,
      streamingStalled,
      sessionBackgroundWork.length,
      waitingFirstFrame,
      startStream,
      armAutoTitle,
      enqueueIntoQueue,
    ],
  );

  const handleStop = useCallback(() => {
    // ★ [P2-3′′ · 2026-11-17 · PM 拍板（**最新口径，以本段为准**）]
    //   「用户按停止」= **硬打断**。
    //
    //   PM 原话：「用户侧的停止按钮，应该和之前一样，就是直接打断。」
    //   ⇒ 掐上游 + 这一轮的产出（正文 / 工具成果 / 思考）**全部丢弃**
    //     —— 这段是 2026-11-17 的历史口径（`intent=USER_STOP`）；现行 [T-044] 改发
    //     `STOP_TURN`（只停当前这一轮，不武装 pending cancel / 不停后台活），
    //     产出照样丢弃。
    //
    //   ## 那 `INTERRUPT`（软停）还有用吗？
    //
    //     有 —— 但**不是停止按钮**用它。PM 澄清：「软停是**插话**的语义 ——
    //     有新内容插进来（用户发起 / 后端任务发起）时，服务端软停把上一轮收掉
    //     （产出保留），然后带新内容开下一轮。**这条路由服务端自己发起，
    //     端侧不需要发软停指令。**」
    //     ⇒ 端侧只**保留**这个意图的字面与线上字节（将来插话路径可能从这儿发）。
    //
    //   ## 下面那条 INTERRUPT 分支 = **保险丝**（当前**不可达**）
    //
    //     `lib/p2-features.ts::resolveStopIntent` 恒返回 `"STOP_TURN"`
    //     ⇒ 这里永远进不去 ⇒ 「停止」的行为恒定 = 只停当前这一轮（STOP_TURN，硬打断）。
    //     ⇒ 保留它是为了**将来插话路径**能从这儿发（⛔ 别删）。
    const intent = resolveStopIntent(readP2Flags());
    if (intent === "INTERRUPT") {
      // ⚠️ **保险丝**（当前**不可达** —— `resolveStopIntent` 恒返回 `"STOP_TURN"`）。
      //   保留这条分支是为了**将来的插话 / 软停路径**（那时服务端自己发起软停，
      //   端侧**不**需要发 ⇒ 这里是给端侧主动发软停留的口子）。
      // ⚠️ 常驻订阅模式下**没有本地流**可掐 ⇒ 这一发必须由**宿主层**发
      //   （`stream.abort("user")` 在常驻模式下什么也不做 —— 没有 active 流）。
      // ★ [T-387] 插话软停也按 key 精确指向当前轮（拿不到 ⇒ 旧逻辑）。
      if (chatId) sendCancelDelete(chatId, "INTERRUPT", streamingTurnKeyRef.current);
      // 端侧执行的活照旧要停（服务端在 interrupt 下不通知设备通道）。
      void stopLocalClientTools();
      // 后台活照旧要停（§3.8「停止」的作用域 = 本会话的一切）。
      void stopBackgroundWork();
      // 如实告诉用户**这一轮会发生什么**（老行为是「产出全丢」⇒ 语义变了 ⇒ 要说清楚）。
      toast({
        message: "已请求在安全边界停止",
        description: "这一轮跑到安全边界就停，已经生成的正文会保留。",
        variant: "default",
      });
      return;
    }
    // ★ RC-7: 用户按了停止 ⇒ 这一轮的叫停开关也要断 (否则重连状态机会接着跑)。
    turnAcRef.current?.abort();
    // ★ [T-044 · 2026-11-18] **红色停止键 = 只停当前这一轮**（PM 口径①，对齐安卓端）。
    //
    //   ## 改了什么
    //
    //   · `stream.abort("user")` ⇒ 内部发 `DELETE ?intent=STOP_TURN`（**不是** USER_STOP）
    //     ⇒ 服务端**只**掐当前这一轮（打取消标记 ⇒ 这一轮产出丢弃 = 硬打断的老语义 ✔）
    //     ⇒ **不**武装 pending cancel ⇒ 队列里排着的下一条**不被**误杀（v1.2.61 同款故障）✔
    //   · ⛔ **不再**调 `stopBackgroundWork()` ⇒ **后台活不动**。
    //     旧实现在这里连带停后台活 ⇒ 用户只想停当前这一轮，却把后台调研全杀了
    //     （真机 session 1050 · 11:10:24 · 服务端 `stopped: 2` ⇒ 两个后台调研被杀、结果不回来）。
    //   · 停后台活 = **「等待后台任务」横幅上那个独立按钮**（`stopBackgroundWork`）——
    //     它发 `origin=STOP_BACKGROUND` ⇒ 服务端只停后台活、**不碰当前轮**（T-044 服务端侧）。
    //
    //   ⚠️ 「只有后台活在跑、**没有**当前轮」时，**红色停止键根本不出现**
    //     （`resolveChatAction` 只看 `turnRunning`）⇒ 那个按钮是**置灰的发送键**。
    // ★ [T-175] **常驻订阅模式下的特殊处理**（修「停止按钮点了没反应」）。
    //
    //   ## 病根（gaga 2026-11-27 报障）
    //
    //     `stream.abort("user")` 的第一行是
    //       `const active = activeRef.current ?? attachRef.current; if (!active) return;`
    //     而**常驻订阅模式**（`persistentStreamEnabled()` 默认开 ⇒ 现网绝大多数用户走这条）
    //     下**没有本地流** ⇒ `activeRef`/`attachRef` 都是 null
    //     ⇒ `abort()` **直接 return，什么都不做** ⇒ **停止按钮点了跟没点一样**。
    //
    //   ## 修法
    //
    //     常驻模式下**直接发** `STOP_TURN`（服务端 `yinian.chat.routes.js` 的
    //     `STOP_TURN_INTENT_ALIASES` + `cancelIntentKind === 'stop_turn'`
    //     ⇒ **只**掐当前这一轮）。
    //     ⚠️ **停的是「轮」，不是「常驻流」** —— 常驻流继续活着等下一轮
    //        （这正是常驻流的设计：跨轮存活、终态不下线）。
    //     ⚠️ 常驻流**不能** abort（那会把整条订阅断掉 ⇒ 后面所有轮次都收不到）。
    if (persistentOn) {
      // ★ [T-387] 常驻模式下也要按 key 精确停这一轮（这正是绝大多数现网用户走的路）。
      //   身份来源（同一轮从最早到最晚）：
      //     · `sendNoStream` 的 JSON 应答 turnKey ⇒ 存进 ownTurnKeysRef（建轮那一刻就到）；
      //     · 常驻帧顶层 turnKey ⇒ streamingTurnKeyRef；
      //     · 老服务端 / 首帧未到 ⇒ ref 为 null ⇒ 不传 ⇒ 走旧逻辑（行为不变）。
      //   ⛔ 必须在 clearLocalRow() **之前**读 —— 它会把 streamingTurnKeyRef 清成 null。
      //   ⛔ 不读 persistentTurnRef：它跨轮存活、终态后不清，带旧 key 会被服务端判 no-op。
      const stopTurnKey = streamingTurnKeyRef.current;
      if (chatId) sendCancelDelete(chatId, "STOP_TURN", stopTurnKey);
      // 本地流式态收口（服务端会推终态帧，这里先乐观收掉，避免按钮一直红着）。
      // ★ [T-399] 先把已输出正文冻成一条行 + 落 cancelled 终态，再清流式行 ——
      //   否则清行后正文整段消失、徽章也永远不显示；服务端随后推来的取消帧
      //   会再次按同一身份冻结（幂等覆盖），不会重复出气泡。
      // ★ [T-402] A 口径：这一轮**零产出**时 freezeLocalRow **不建冻结行**
      //   ⇒ 清掉流式行后屏幕上不留空气泡（用户拍板 2026-12-18）。
      finishTurnTiming();
      flushStreamingContent();
      freezeLocalRow("cancelled");
      clearLocalRow();
      diagLog(
        'stop',
        `红色停止键（常驻模式）⇒ intent=STOP_TURN（只停当前轮，常驻流继续）` +
          ` pendingWork=${sessionBackgroundWork.length}`,
      );
      return;
    }
    stream.abort("user");
    // ★ [T-044 · 2026-11-18] 落盘：红色停止键发了什么、后端还有几件后台活。
    diagLog(
      'stop',
      `红色停止键 ⇒ intent=STOP_TURN（只停当前轮）pendingWork=${sessionBackgroundWork.length} ` +
        `streaming=${turnAcRef.current != null}`,
    );
  }, [chatId, stream, stopLocalClientTools, toast, persistentOn, sessionBackgroundWork.length, finishTurnTiming, clearLocalRow, flushStreamingContent, freezeLocalRow]);

  const handleRetry = useCallback(() => {
    if (!streamError) return;
    setStreamError(null);
    let text = lastUserTextRef.current;
    let attachments = streamError.userAttachments;
    if (!text) {
      // ★ ref 是本次会话内提交时记的; 页面重载后为空 ⇒ 从历史末尾反向扫 user 消息重构
      //   (原来只有「重新生成」按钮用这个helper, 删掉那个按钮后留给**真·错误重试**用)
      const last = reconstructLastUserSubmission(baseMessages);
      if (!last || !last.text.trim()) return;
      text = last.text;
      attachments = last.attachments;
      lastUserTextRef.current = text;
      lastUserAttachmentsRef.current = attachments;
    }
    void startStream(text, attachments);
  }, [streamError, startStream, baseMessages]);

  // ★ [2026-11-04 · gaga 拍板删除] 原 chat-id-19 `handleRerun` (输入框右侧 ↺ 「重新生成」):
  //   它在「最后一条是 assistant」时顶掉发送键 ⇒ 每轮答完输入框永远停在"重试"态。
  //   判据 = web / 安卓 (都没这个入口) ⇒ 连同 canRerun 一起删除。

  // ────────────── 头部操作 (重命名 / 固定 / 删除) ──────────────

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const deleteMutation = useMutation({
    mutationFn: () => deleteSessions([chatId!]),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chats"] });
      toast({ message: "已删除对话", variant: "success" });
      // ★ [2026-11-12] 「对话列表页」(/chat) 已下线 ⇒ 删完回 HOME。
      navigate("/");
    },
    onError: (err) => {
      toast({
        message: `删除失败: ${err instanceof Error ? err.message : String(err)}`,
        variant: "danger",
      });
    },
  });

  // 重命名: ConfirmDialog + Input 子组件 (对应 ChatList 已有 dialogue 同款).
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  const renameMutation = useMutation({
    mutationFn: (title: string) => renameChat(chatId!, title),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] });
      toast({
        message: `已重命名为 "${updated.title || "新对话"}"`,
        variant: "success",
      });
      setRenameOpen(false);
    },
    onError: (err) => {
      toast({
        message: `重命名失败: ${err instanceof Error ? err.message : String(err)}`,
        variant: "danger",
      });
    },
  });

  // 置顶 mutation — header ⋮ 菜单按 web 只保留「重命名 / 删除会话」两项,
  // 这里保留 hook 供 chat 列表页 / 后续入口复用 (web 对标: Header.tsx:227-239).
  const pinMutation = useMutation({
    mutationFn: (next: boolean) => setSessionPin(chatId!, next),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: ["chats"] });
      toast({
        message: updated.pinned ? "已固定到顶部" : "已取消固定",
        variant: "success",
      });
    },
    onError: (err) => {
      toast({
        message: `操作失败: ${err instanceof Error ? err.message : String(err)}`,
        variant: "danger",
      });
    },
  });

  // 阶段 8 — 消息操作回调 (来自 MessageMenu → MessageList → 这里).
  // 成功后 invalidateQueries 拿 server 流回的最新数据 (recalled/recalledAt 字段会更新,
  //   recalled 占位气泡自动出现; 软删的消息彻底从 history 里消失).
  const handleMessageAction = useCallback(
    (_msg: ChatMessageModel, action: string, ok: boolean) => {
      if (!ok) return;
      // 'copy' 不需要刷 history, 其余都刷
      if (action !== "copy") {
        queryClient.invalidateQueries({ queryKey: ["history", chatId] });
      }
    },
    [chatId, queryClient],
  );

  // ★ [2026-11-12 · gaga 拍板] 原 `/new` slash 命令用的 createChat mutation **已删** ——
  //   「新建对话」统一走 HOME 页 (只有在那里发出第一条消息才建会话) ⇒ 这里不再建会话。

  // 组件卸载 → abort 但不 userStopped (跟 web 一致, 让流自然跑完落库)
  useEffect(() => {
    return () => {
      stream.abort("navigate");
      // ★ RC-7: 卸载 ⇒ 重连状态机也别再跑了 (铁律三: 用户停 = 真停)。
      turnAcRef.current?.abort();
      // ★ [T-447] 组件卸载 ⇒ 首帧超时看门狗作废（不许卸载后 setState）。
      cancelFirstFrameWatchdog();
      // ★ [批 G8] 延迟刷会话列表的定时器也要清 (别在卸载后还去 invalidate)。
      if (chatsRefreshTimerRef.current != null) {
        window.clearTimeout(chatsRefreshTimerRef.current);
        chatsRefreshTimerRef.current = null;
      }
      // ★ [T-138] 终态递增刷新定时器 + 冻结行清理（卸载后不许再 setState）。
      terminalRefreshTimersRef.current.forEach((t) => window.clearTimeout(t));
      terminalRefreshTimersRef.current = [];
      setFrozenAssistantRow(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ────────────── home-13 firstMessage 自动 send ──────────────
  // Home worker (f93e98e 0.7.2) 写入 sessionStorage 两个 key 后 navigate('/chat/:id').
  // ChatDetail mount 时消费: 拿到 chatId 后读 storage → 拼 attachments + 文本
  // → 调 handleSubmit 启动流式 → 清 storage (避免重入). 5 行核心 + 防御.
  const autoSendFiredRef = useRef(false);
  useEffect(() => {
    if (!chatId) return;
    if (autoSendFiredRef.current) return;
    if (typeof window === "undefined" || !window.sessionStorage) return;
    let firstMessage: string | null = null;
    let attachments: HomeAttachments | null = null;
    try {
      firstMessage = window.sessionStorage.getItem(HOME_FIRST_MESSAGE_KEY);
      const rawAtt = window.sessionStorage.getItem(HOME_ATTACHMENTS_KEY);
      if (rawAtt) attachments = JSON.parse(rawAtt) as HomeAttachments;
    } catch {
      /* storage 不可用 — 静默, 不阻断 */
    }
    if (!firstMessage || firstMessage.trim().length === 0) return;
    autoSendFiredRef.current = true;
    try {
      window.sessionStorage.removeItem(HOME_FIRST_MESSAGE_KEY);
      window.sessionStorage.removeItem(HOME_ATTACHMENTS_KEY);
    } catch {
      /* ignore */
    }
    queueMicrotask(() => {
      const pending: PendingAttachment[] = [];
      if (attachments) {
        for (const url of attachments.imageUrls ?? []) {
          pending.push({ url, name: "图片" });
        }
        for (const fileId of attachments.attachedFileIds ?? []) {
          const found = attachments.attachedFileNames?.find((n) => n.fileId === fileId);
          pending.push({ fileId, name: found?.name ?? "附件" });
        }
      }
      const ok = handleSubmit(firstMessage!, pending);
      if (ok === false) {
        autoSendFiredRef.current = false;
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  // ★ [T-335-pc · 回归修复 2026-12-08] 面板改成**绝对定位贴右侧**之后，根节点要自己
  //   把那块宽度**让**出来（paddingRight），聊天列才能既不被面板盖住、又不改变排版结构。
  //   ⚠️ 判据跟面板组件的 `return null` 必须是同一个（`isOpen`）⇒ 面板不渲染时这里也不让位。
  //   ⚠️ 两个面板互斥（store 的 `openTab` 落账）⇒ 同一时刻最多一个开着；
  //     真出现两个都开（异常态）时按 workspace 优先，面板本身照常各画各的。
  //   ⚠️ hook 必须放在下面 `if (!chatId) return …` **之前**（React #310，hooks 不能有条件）。
  const { state: sessionPanels, panelWidths: sessionPanelWidths } =
    useSessionPanels(chatId ?? null);
  const openPanelWidth = sessionPanels.workspace.isOpen
    ? sessionPanelWidths.workspace
    : sessionPanels.sidebar.isOpen
      ? sessionPanelWidths.sidebar
      : 0;


  // ────────────── 渲染 ──────────────

  if (!chatId) {
    return <div className="p-8 text-fg-muted">无效的对话 id</div>;
  }

  // ★ [B4] 「我的 Cody」会话的标题是**本地常量**「我的 Cody」（不渲染服务端 title）。
  const title = chatTitle;
  // ★ RC-5: `stalled` ⇒ 这一轮**已经不等了** ⇒ 不算「在流式」
  //   (输入框恢复可用, 不挂秒表「正在跑」态, 不挂 pulse 光标)。
  const isStreaming = !!streamingAssistantId && !streamingStalled;

  // ★ [T-405-pc] 流式交错段（思考 → 正文 → 工具 → 正文，按帧到达顺序）—— **只给正在流的
  //   那一行**用；MessageList 里还会核对「段的正文 == 该行正文」才真正启用。
  //   交付物被服务端删掉的事件不进段（与 richEvents / phases 同一道判据）。
  const visibleStreamSegments = useMemo(() => {
    if (!streamingSegments) return null;
    if (!deletedDeliverableIds || deletedDeliverableIds.size === 0) {
      return streamingSegments;
    }
    return streamingSegments.filter(
      (s) =>
        s.kind !== "tool" ||
        !isDeletedDeliverable(
          s.event as unknown as RichEventBase,
          deletedDeliverableIds,
        ),
    );
  }, [streamingSegments, deletedDeliverableIds]);

  // Header ⋮ DropdownMenu items — 阶段 8 chat-id-1
  // 对齐 web `Header.tsx:227-239`: 只有「重命名 / 删除会话」两项.
  const headerMenuItems: DropdownMenuItem[] = [
    {
      label: "重命名",
      onClick: () => {
        setRenameValue(title === "新对话" ? "" : title);
        setRenameOpen(true);
      },
    },
    {
      label: "删除会话",
      destructive: true,
      // 2026-10-26: 分隔线 — 对齐 web `components/layout/Header.tsx:231`
      //   (<DropdownMenuSeparator /> 夹在「重命名」与「删除会话」之间)
      separator: true,
      onClick: () => setConfirmDeleteOpen(true),
    },
  ];

  // ────────────── 知识库挂载 — chat-id-30 ──────────────
  // 0.7.5 hotfix 2 — ChatDetail 自管 KnowledgeAttachSheet open 状态 (不再让
  //   ChatInputBar 内部持有). 选中 item.id 累积到 pendingKnowledgeRefs
  //   (chip 提示 user 已挂载, 跟 web 同款). PlusActionsSheet → knowledge action
  //   → setKnowledgeOpen(true) → KnowledgeAttachSheet onPick → 这里.
  /** 多选确认 — web 语义: 点「完成 (N)」一次性回传本次勾选的 items */
  const handleKnowledgeConfirm = useCallback(
    (items: LibraryItem[]) => {
      setPendingKnowledgeRefs((prev) => {
        const next = [...prev];
        for (const it of items) {
          if (!next.some((r) => r.id === it.id)) {
            next.push({ id: it.id, title: it.title || "" });
          }
        }
        return next;
      });
      // A2-D3-02 — 把知识库 marker 注入输入框
      //   2026-10-27 订正: 服务端**不仅支持** knowledge_refs, 还把它落进 user message
      //   的 metadata (unified-api yinian.chat.routes.js:1248-1263, commit 45fa31b,
      //   2026-10-26 已上线) ⇒ PC 现在**发送侧也发** (src/lib/sse.ts 走 knowledgeRefs 字段),
      //   与 web api.ts:797-799 / chat/[id]/page.tsx:759-774 同口径。
      //   marker 注入**仍保留** —— 它是「用户直接在输入框粘 marker」的兜底通道,
      //   且发送侧会同时从文本里解析 marker id 合并进 knowledge_refs (web 同款两路合并)。
      //   对齐 web `src/app/(main)/chat/[id]/page.tsx:1124-1129` (chatInputRef.insertText
      //   → 多个 marker 换行分隔, 用户后续可在输入框编辑).
      //   PC 的 ChatInputBar handle 暴露 insertText (与 insertEmoji 同实现, 按光标插入)。
      if (items.length > 0) {
        const markerText = items
          .map((it) => `@[library:${it.id}] ${it.title || "未命名"}`)
          .join("\n");
        inputBarRef.current?.insertText(markerText);
      }
      toast({
        message: `已挂载 ${items.length} 条知识库`,
        variant: "default",
      });
    },
    [toast],
  );

  /** 移除一条已挂载的知识库引用 */
  const handleRemoveAttachedRef = useCallback((id: string) => {
    setPendingKnowledgeRefs((prev) => prev.filter((r) => r.id !== id));
  }, []);

  // ────────────── 0.7.5 hotfix 2 — PlusActionsSheet 派发 + 文件上传 ──────────────
  // 选中 PlusActionsSheet 某项 → handlePlusAction(kind):
  //   - image     → 触发 image file input → 上传 (mode=image) → chip 加进 ChatInputBar
  //   - document  → 触发 document file input → 上传 (mode=document) → chip 加进 ChatInputBar
  //   - camera    → 触发 camera file input (capture=environment) → 上传 (mode=image)
  //   - emoji     → 弹 EmojiPicker → 选中 → inputBarRef.current.insertEmoji(emoji)
  //   - knowledge → 弹 KnowledgeAttachSheet → 选中 → handleKnowledgePick 累积
  //   - template  → toast "模板功能即将推出" (electron 端未实现, 跟 web 同款)
  const triggerUpload = useCallback(
    (kind: "image" | "document" | "camera") => {
      if (streamingAssistantId) {
        toast({
          message: "流式生成中,无法上传新附件,请等上一轮结束",
          variant: "warning",
        });
        return;
      }
      pendingUploadKindRef.current =
        kind === "document" ? "document" : "image";
      // 80ms delay 让 sheet 先关, 再 click file input (避免同时两个 dialog 抢焦点)
      window.setTimeout(() => {
        const ref =
          kind === "image"
            ? imageInputRef
            : kind === "document"
            ? documentInputRef
            : cameraInputRef;
        ref.current?.click();
      }, 80);
    },
    [streamingAssistantId, toast],
  );

  const handlePlusAction = useCallback(
    (kind: PlusActionKind) => {
      // PlusActionsSheet 自己关闭 onClose (BottomSheet 内置), 这里 dispatch
      switch (kind) {
        case "image":
          triggerUpload("image");
          break;
        case "document":
          triggerUpload("document");
          break;
        case "camera":
          triggerUpload("camera");
          break;
        case "emoji":
          window.setTimeout(() => {
            setEmojiOpen(true);
            // 关 sheet 后拿回 textarea 焦点
            inputBarRef.current?.focus();
          }, 80);
          break;
        case "knowledge":
          window.setTimeout(() => {
            setKnowledgeOpen(true);
            inputBarRef.current?.focus();
          }, 80);
          break;
        case "template":
          toast({ message: "模板功能即将推出", variant: "default" });
          break;
      }
    },
    [triggerUpload, toast],
  );

  // 文件 input change handler — 上传 → 调 inputBarRef.current.addAttachment(att)
  //   让 ChatInputBar 把 chip 渲染出来 (ChatInputBar 仍持有 chips/状态/progress).
  //   image/document 走 upload.ts 的 uploadAttachment, 复用 web gacode-web 同条路径.
  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const f = e.target.files?.[0];
      // 清 value 让同名文件二次选择仍能触发
      e.target.value = "";
      if (!f) return;
      if (streamingAssistantId) {
        toast({
          message: "流式生成中,无法上传新附件,请等上一轮结束",
          variant: "warning",
        });
        return;
      }
      const mode = pendingUploadKindRef.current ?? deriveUploadMode(f);
      pendingUploadKindRef.current = null;
      // uploadAttachment 的 50MB 校验是同步 throw (不在 promise 链内), 必须前置拦截,
      // 否则异常冒出 handleFileChange 走不到 .catch → toast 不显示 (点了没反应).
      if (f.size > MAX_ATTACHMENT_BYTES) {
        toast({
          message: `文件超过 50MB 上限 (${Math.round(f.size / 1024 / 1024)}MB)`,
          variant: "danger",
        });
        return;
      }
      try {
        uploadAttachment(f, { mode })
          .promise.then((res) => {
            if (!res.url && !res.fileId) {
              toast({ message: "未拿到附件信息", variant: "danger" });
              return;
            }
            inputBarRef.current?.addAttachment({
              url: res.url,
              fileId: res.fileId,
              name: f.name,
            });
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === "aborted" || msg.includes("aborted")) return;
            // upload.ts 已按 mode 输出人话文案 ("图片上传失败: ..."), 这里不再二次加前缀
            toast({ message: msg, variant: "danger" });
          });
      } catch (err) {
        // 同步 throw 兜底 (uploadAttachment 在建 XHR 前的校验), 同样透传人话文案
        toast({
          message: err instanceof Error ? err.message : String(err),
          variant: "danger",
        });
      }
    },
    [streamingAssistantId, toast],
  );

  // EmojiPicker 选中 → 调 inputBarRef.current.insertEmoji(emoji) 让 ChatInputBar
  //   在 textarea 光标处插入 (不破坏现有 selection, 跟 web 同款).
  const handleEmojiSelect = useCallback((emoji: string) => {
    inputBarRef.current?.insertEmoji(emoji);
    setEmojiOpen(false);
  }, []);

// ────────────── Slash 命令派发 (chat-id-25) ──────────────
  // 13 条命令的客户端路由:
  //   - translate / summary → 已由 ChatInputBar 自处理 (insert 中文模板)
  //   - clear              → 已由 ChatInputBar 自处理 (清 chips)
  //   - image / file / camera / knowledge → 0.7.5 hotfix 2: 路由到 handlePlusAction,
  //     跟 `+` 按钮流程同源 (触发 file input 或弹对应 sheet).
  //   - search / template / voice → 保留 no-op / SlashMenu 自带 supported=false 占位
  //   - new → 跳 HOME 页 (★ [2026-11-12] 不再直接 createChat ——
//     「新建对话」只在 HOME 里发出第一条消息时才建会话)
  //   - save → 把最近一条 assistant 消息保存到知识库 (chat-id-15 fallback 路径)
  const handleSlashCommand = useCallback(
    (cmd: SlashCommand) => {
      switch (cmd) {
        case "image":
          // 0.7.5 hotfix 2: `/image` 走 handlePlusAction("image") 走 file input
          handlePlusAction("image");
          break;
        case "file":
          // `/file` 走 handlePlusAction("document") 走 file input
          handlePlusAction("document");
          break;
        case "camera":
          // `/camera` 走 handlePlusAction("camera") 走 capture file input
          handlePlusAction("camera");
          break;
        case "knowledge":
          // `/knowledge` 走 handlePlusAction("knowledge") 弹 KnowledgeAttachSheet
          handlePlusAction("knowledge");
          break;
        case "new":
          // ★ [2026-11-12] 「新建对话」统一跳 HOME ——
          //   只有 HOME 里发出第一条消息时才真的建会话 (跟顶部「+ 新建聊天」同一口径)。
          //   旧行为 = 直接 createChat ⇒ 会留下空会话, 而「对话列表页」已下线 ⇒ 没法清理。
          navigate("/");
          break;
        case "save": {
          // 找最近一条 assistant 消息, 调 createLibraryItem (跟 MessageMenu.handleSaveToKnowledge
          // 同款). 失败 toast, 成功 toast.
          const lastAssistant = [...messages]
            .reverse()
            .find((m) => m.role === "assistant" && m.content && !m.recalled);
          if (!lastAssistant) {
            toast({ message: "暂无可保存的助手消息", variant: "warning" });
            return;
          }
          const titleBase =
            lastAssistant.content.trim().slice(0, 30) || "未命名消息";
          createLibraryItem({
            type: "doc",
            title: titleBase,
            tags: ["from-chat"],
          })
            .then(() => {
              toast({ message: "已保存到知识库", variant: "success" });
            })
            .catch((err) => {
              toast({
                message: `保存失败: ${err instanceof Error ? err.message : String(err)}`,
                variant: "danger",
              });
            });
          break;
        }
        case "search":
        case "template":
        case "voice":
        case "clear":
        case "translate":
        case "summary":
          // 已在 ChatInputBar / SlashMenu 内部处理, 这里兜底 no-op
          break;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, toast, navigate, handlePlusAction],
  );

  // gagaOS §②④ hotfix 2 — `+` 按钮 + 弹层流程全部由 ChatDetail 自管 (PlusActionsSheet /
  //   EmojiPicker / KnowledgeAttachSheet). pendingKnowledgeRefs chip 提示保留在
  //   ChatDetail 渲染层 (输入栏上方), 由 KnowledgeAttachSheet onPick → handleKnowledgePick
  //   把 item.id 累积到这里.

  return (
    // ★ [T-335-pc · 回归修复 2026-12-08] 根节点**恢复成官方 1.0.7 的原样** `flex flex-col`
    //   （第一阶段改成的横向 flex + 那层 `flex-1 min-w-0 min-h-0 flex flex-col` 包裹壳**已删**
    //   ⇒ 聊天列不再多一层壳，左侧截断消失）。
    //   外加一个 `relative`：给两个**绝对定位**的面板当包含块。
    //   ⚠️ `position: relative` 对 in-flow 子元素是**布局中性**的（不建 flex/grid 上下文、
    //     z-index: auto 也不建层叠上下文）⇒ 聊天列排版与官方版逐像素一致。
    //   ⚠️ paddingRight **只在有面板开着时**才写（`openPanelWidth > 0`）；全关 ⇒ `undefined`
    //     ⇒ 根节点没有任何 padding-right。
    <div
      className="h-full flex flex-col bg-bg-base relative"
      style={
        openPanelWidth > 0
          ? { paddingRight: `${openPanelWidth}px` }
          : undefined
      }
    >
      {/* 头部 — 阶段 8 chat-id-1: 重命名 + 完整 ⋮ 菜单
          对齐 web `Header.tsx:174` — h-14 sticky + border-b + bg-background
          ★ [2026-11-12] ModelChips (顶部 model 切换) **已删** ——
            PC 端只有 gawen 一种模型, 后端模型切换不上前端。 */}
      <div className="shrink-0 h-14 px-4 bg-background border-b border-border flex items-center gap-2">
        <div className="flex-1 truncate font-medium min-w-0" title={title}>
          {title}
        </div>
        {/* ★ [T-335-pc] 面板开合入口（工作区 / 侧边栏）。
            组件自己订阅面板账本 ⇒ 这里只传 sessionId。 */}
        <SessionPanelToggles sessionId={chatId ?? null} />
        {/* ★ [2026-11-12 · gaga 拍板] 「+ 新建聊天」**不再直接建会话** ——
            改为跳 HOME 页; 只有在 HOME 里真的发出第一条消息时, 才建新会话
            (Home.handleSubmit → createChat → /chat/:id)。
            ⚠️ 旧行为 (直接 createChat) 会留下一堆空会话, 且「对话列表页」已下线
              ⇒ 空会话在侧栏里没法清理。 */}
        <button
          type="button"
          aria-label="新建聊天"
          onClick={() => navigate("/")}
          className="w-9 h-9 rounded-full text-fg-muted hover:bg-bg-elevated transition-colors duration-150 inline-flex items-center justify-center"
        >
          <PlusIcon className="w-5 h-5" />
        </button>
        <DropdownMenu
          trigger={
            <button
              type="button"
              aria-label="对话操作"
              className="w-9 h-9 inline-flex items-center justify-center rounded hover:bg-bg-sunken text-fg-muted hover:text-fg transition-colors duration-150"
              data-testid="chat-header-more"
            >
              <MoreIcon />
            </button>
          }
          items={headerMenuItems}
          align="right"
        />
      </div>

      {/* 0.7.5 chat-id-28: 顶部 banner — 断网 / 网关版本不一致 */}
      <ChatTopBanner />

      {/* 错误 banner */}
      {streamError ? (
        <StreamingErrorBanner
          kind={streamError.kind}
          message={streamError.message}
          onRetry={handleRetry}
          onDismiss={() => setStreamError(null)}
        />
      ) : null}

      {/* 消息区 */}
      <div className="flex-1 min-h-0">
        {historyQuery.isLoading ? (
          <div className="max-w-3xl mx-auto space-y-4">
            <div className="flex justify-start">
              <div className="animate-pulse rounded-2xl bg-muted h-20 w-3/4" />
            </div>
            <div className="flex justify-end">
              <div className="animate-pulse rounded-2xl bg-muted h-16 w-1/2" />
            </div>
            <div className="flex justify-start">
              <div className="animate-pulse rounded-2xl bg-muted h-24 w-2/3" />
            </div>
            <div className="flex justify-start">
              <div className="animate-pulse rounded-2xl bg-muted h-12 w-1/3" />
            </div>
          </div>
        ) : (
          <MessageList
            messages={messages}
            // ★ [T-175] 切会话判据 —— 首帧「瞬时钉底」只在换会话时做一次。
            chatId={chatId ?? null}
            streamingAssistantId={streamingAssistantId}
            // ★ [T-405-pc → T-423-pc] 流式行的交错段（历史行走模型里的 segments）。
            streamSegments={visibleStreamSegments}
            onMessageAction={handleMessageAction}
            stripImageUrls={userImageUrls}
            // ★ [B9] 会话内「交给 Cody 的卡片」⇒ 真卡片渲染（与聚合页视觉同源）。
            cardRefMap={cardRefMap}
            onCardRefClick={handleCardRefClick}
            // ★ [T-156] 增量历史 —— 滚到顶 / 点按钮加载更早的消息。
            onLoadOlder={loadOlder}
            hasOlder={!!olderCursor}
            loadingOlder={loadingOlder}
            previousFirstId={olderScrollAnchor?.firstId ?? null}
            previousScrollHeight={olderScrollAnchor?.scrollHeight ?? null}
            // ★ [T-175] 展开时按需拉思考/工具明细（首屏不下载思考正文）。
            onExpandPhases={(messageId) => void loadPhasesFor(messageId)}
            phasesLoadingIds={phasesLoadingIds}
          />
        )}
      </div>

      {/* 阶段 8 chat-id-13 — ApprovalBanner sticky 在输入栏上方
          ⚠️ 契约 L-32a / L-32b / 任务书 P-12: 批掉一条只删**那一条**
             (handleApprovalAction 内部按 pending_id 精确删), 兄弟 pending 必须并存。
          ⚠️ 契约 L-29 / 任务书 P-14: 409 (已被别的端裁决) ⇒ 收卡 + 提示
             「已由 X 端处理」, 不报错、不重试。 */}
      <ApprovalBanner
        requests={pendingApprovals}
        onAction={(action, request) => {
          void handleApprovalAction(action, request);
        }}
      />

      {/* ★ [2026-11-14 · 订正 28 · W5] 「等待后台任务完成…」横幅（**会话级**）
          ⚠️ §3.10：这是**会话级**的（依据 = 会话有未完成工作单元），**不是**轮次相位
             ⇒ 轮次该结束就结束（不锁会话 ⇒ 沿用 L-27k）。
          ⚠️ §3.7 的交互缺口：输入框有字时按钮变「发送」⇒ 没有「停止」入口
             ⇒ 这里给**单独一个「停止后台任务」**入口（另一条路是清空输入框）。 */}
      <BackgroundWorkBanner
        count={sessionBackgroundWork.length}
        onStop={() => {
          void stopBackgroundWork();
        }}
        stopping={stoppingBackground}
      />

      {/* ★ [2026-11-14 · 订正 28 · W5] **队列条**（输入框上方）
          左「N 条排队中 ⌄」（可展开看每条正文）+ 右「⤵」（插入本轮 = fold；[T-139] 起
          取代「⏫ 立即发送」）+ 每条一个「🗑」（删掉这条 ⇒ 它再也不会被发出去）。
          ⚠️ 数据源 = **服务端**（跨端共享：手机上排的队 PC 看得见）。 */}
      <QueueBar
        items={queueEntries}
        expanded={queueExpanded}
        onToggle={() => setQueueExpanded((v) => !v)}
        // ★ [T-139] 「⏫ 立即发送」按钮取消（与安卓对齐）⇒ 不再传 onFlush / flushingId.
        onRemove={(id) =>
          setLocalQueue((prev) => prev.filter((l) => l.id !== id))
        }
        // ★ 队列删除：服务端行 ⇒ DELETE 端点；`local:` 乐观行 ⇒ 端侧直接收掉。
        onDelete={(id) => {
          void deleteQueueItem(id);
        }}
        deletingId={deletingId}
        // ★ [T-118 · 段二/段三] 三段式的两个新动作
        //   ⚠️ 放在 onDelete/deletingId **之后**：既有断言「<QueueBar 之后 600 字符内要有
        //   onDelete={」靠的是**位置** ⇒ 把新 props 插在前面会把那个窗口顶掉。
        onFold={(id, action) => {
          void foldQueueItem(id, action);
        }}
        foldingId={foldingId}
        interruptingId={interruptingId}
      />

      {/* gagaOS §② — 知识库挂载 chip — 对齐 web chat/[id]/page.tsx:1311-1331:
          brand-cyan 描边 chip + 逐条可移除 */}
      {pendingKnowledgeRefs.length > 0 ? (
        <div className="mx-auto max-w-3xl w-full px-4 pb-2">
          <div className="flex flex-wrap gap-2">
            {pendingKnowledgeRefs.map((r) => (
              <span
                key={r.id}
                data-testid="attached-knowledge-ref"
                data-ref-id={r.id}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-brand-cyan/40 bg-brand-cyan/10 text-xs text-brand-cyan"
                title={r.title || r.id}
              >
                <span className="font-medium">📚</span>
                <span className="max-w-[160px] truncate">{r.title || r.id}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveAttachedRef(r.id)}
                  aria-label={`移除已挂载条目 ${r.title || r.id}`}
                  data-testid="attached-knowledge-ref-remove"
                  className="ml-1 inline-flex items-center justify-center w-4 h-4 rounded text-brand-cyan/70 hover:text-brand-cyan hover:bg-brand-cyan/20 transition-colors"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {/* 输入栏 — 0.7.5 hotfix 2 — 单一 `+` 按钮
          替代原本 4 个 inline 附件按钮. `+` → onPlusClick → ChatDetail 弹 PlusActionsSheet.
          ChatInputBar 通过 ref 暴露 insertEmoji / addAttachment / focus.
          外层容器对齐 web ChatInput.tsx:63-84 — 底边线 + p-4 + bg-background, 内部限宽居中. */}
      <div className="border-t border-border p-4 bg-background">
        <div className="max-w-3xl mx-auto">
          {/* H-16 (对齐 web): web 的 chat 页**没有**「部分附件上传失败」这条 toast ——
              它只存在于 web 的 Home 页 ⇒ PC chat 页也不接 onSubmitNotice.
              (上传中拦截因此回落到上面的 onAttachmentError, 与改动前行为一致.) */}
          <ChatInputBar
            ref={inputBarRef}
            isStreaming={isStreaming}
            // ★ [2026-11-14 · 订正 28] 判据之二：本会话还有没有在跑的后台活
            //   （服务端 pending-work + 本机作业表）⇒ 主 agent 停了但后台活还在跑时，
            //   按钮**仍然是「停止」**（§3.7 第三行）。
            hasPendingWork={sessionBackgroundWork.length > 0}
            onStop={handleStop}
            onSubmit={handleSubmit}
            onPlusClick={() => setPlusOpen(true)}
            onSlashCommand={handleSlashCommand}
            onAttachmentError={(msg) =>
              toast({ message: `上传失败: ${msg}`, variant: "danger" })
            }
          />
        </div>
      </div>

      {/* 0.7.5 hotfix 2 — `+` 按钮触发 6 项 action sheet (image / document / emoji /
          knowledge / camera / template). 选中 → handlePlusAction(kind) 派发. */}
      <PlusActionsSheet
        open={plusOpen}
        onClose={() => setPlusOpen(false)}
        onAction={handlePlusAction}
      />

      {/* 0.7.5 hotfix 2 — EmojiPicker 浮层 (复用 components/home/EmojiPicker.tsx).
          选中 → handleEmojiSelect → inputBarRef.current.insertEmoji(emoji)
          在 textarea 光标处插入. */}
      <EmojiPicker
        open={emojiOpen}
        onClose={() => {
          setEmojiOpen(false);
          inputBarRef.current?.focus();
        }}
        onSelect={handleEmojiSelect}
      />

      {/* 0.7.5 hotfix 2 — KnowledgeAttachSheet 浮层 (复用 components/chat/KnowledgeAttachSheet.tsx).
          选中 → handleKnowledgePick 累积 item.id 到 pendingKnowledgeRefs. */}
      <KnowledgeAttachSheet
        open={knowledgeOpen}
        onClose={() => {
          setKnowledgeOpen(false);
          inputBarRef.current?.focus();
        }}
        onConfirm={handleKnowledgeConfirm}
      />

      {/* 0.7.5 hotfix 2 — 三个隐藏 file input, 触发走 handleFileChange.
          accept 跟 PlusActionsSheet 描述对齐 (PLUS_ACTION_ACCEPT). */}
      <input
        ref={imageInputRef}
        type="file"
        hidden
        accept={PLUS_ACTION_ACCEPT.image}
        onChange={handleFileChange}
        data-testid="file-input-image"
      />
      <input
        ref={documentInputRef}
        type="file"
        hidden
        accept={PLUS_ACTION_ACCEPT.document}
        onChange={handleFileChange}
        data-testid="file-input-document"
      />
      <input
        ref={cameraInputRef}
        type="file"
        hidden
        accept={PLUS_ACTION_ACCEPT.camera}
        // capture="environment" → Electron Chromium 调起相机 (Windows 多 fallback 到 image picker)
        capture="environment"
        onChange={handleFileChange}
        data-testid="file-input-camera"
      />

      {/* 首帧等待占位: 在 MessageList 内部已经能做 typing dots, 这里留作 future use */}
      {waitingFirstFrame && isStreaming ? (
        <span className="sr-only" aria-live="polite">
          等待流式首帧…
        </span>
      ) : null}

      {/* 删除对话二次确认 */}
      {confirmDeleteOpen ? (
        <ConfirmDialog
          title="删除会话?"
          message={`将删除「${title || "新对话"}」及其全部消息, 此操作不可撤销.`}
          confirmLabel="删除"
          cancelLabel="取消"
          confirmVariant="danger"
          loading={deleteMutation.isPending}
          onCancel={() => setConfirmDeleteOpen(false)}
          onConfirm={() => {
            deleteMutation.mutate();
            setConfirmDeleteOpen(false);
          }}
        />
      ) : null}

      {/* 重命名对话框 */}
      {renameOpen ? (
        <ConfirmDialog
          title="重命名会话"
          message="修改当前对话的标题, 影响侧边栏列表和顶部标题显示。"
          confirmLabel="保存"
          cancelLabel="取消"
          loading={renameMutation.isPending}
          onCancel={() => setRenameOpen(false)}
          onConfirm={() => {
            const v = renameValue.trim();
            if (!v) {
              toast({ message: "标题不能为空", variant: "warning" });
              return;
            }
            renameMutation.mutate(v);
          }}
        >
          <Input
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            maxLength={64}
            placeholder="输入新标题"
            autoFocus
            data-testid="rename-input"
          />
        </ConfirmDialog>
      ) : null}

      {/* ★ [T-335-pc · 回归修复 2026-12-08] 两个**绝对定位贴右侧**的面板浮层
          （`absolute right-0 top-0 bottom-0` + 内联宽度）——不占 flex 排版，
          根节点用 paddingRight 给它们让位；关闭时各自返回 null ⇒ 不渲染、也不让位。 */}
      <WorkspacePanel sessionId={chatId ?? null} />
      <SidebarPanel sessionId={chatId ?? null} />
    </div>
  );

  // 消除 unused import 警告 (Button / CancelIntent 模块引用, 留作未来扩展点)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  void Button;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  void ({} as CancelIntent);
}

// ────────────────────────────────────────────────────────────
// gagaOS 2026-10-20 §B — PlusActionsSheet 已重新引入, 由 ChatDetail 自管, 通过
//   inputBarRef + onPlusClick 跟 ChatInputBar 协同. PlusGlyph 现在住在 ChatInputBar
//   内部 (`+` 按钮的图标), 不再在 ChatDetail 这边.