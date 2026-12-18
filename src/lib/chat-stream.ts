/**
 * lib/chat-stream.ts — SSE 流式客户端 + useChatStream hook（原文件名 lib/sse.ts，后改名）
 *
 * 目标: 接收 `/yinian/sessions/{id}/chat/stream` (POST) 返回的 text/event-stream,
 *        按 \n\n 切完整 event, 每个 event 里 data: 行 JSON.parse → ChatChunk,
 *        通过回调分发给上层。
 *
 * ---------------------------------------------------------------------------
 * 2026-10-28 · 任务书 04 · 契约 §8 / §9 / §10 / §14.5 (P1 / P2 / P4) 改动
 * ---------------------------------------------------------------------------
 * 1. **游标 (契约 L-33 / L-34 / 任务书 P-1)**
 *    之前这段只认 `data:` 行, 显式丢掉 `id:` ⇒ 游标永远拿不到 ⇒ 断线后只能
 *    整轮重放。现在读帧走**共享零件** `lib/chat-sse.ts` 的 `readChatSse`
 *    —— 它复用通知流那套**跑在生产上**的增量解析器 (`SseFrameParser`), 并把
 *    `id:` 行当游标 (`advanceEventCursor`, 严格 `/^\d+$/`)。游标经 `onCursor`
 *    交给调用方落盘 (契约 L-40)。
 *    ⛔ 不在本文件另写一套帧解析器 (契约 §11.4 P3「禁止写第三遍」)。
 *
 * 2. **续传头 (契约 L-35 / L-36 / 任务书 P-2)**
 *    断线重连 / attach 时必须带 `Last-Event-ID` (有合法游标) 或 `X-Resume-Turn: 1`
 *    (无游标但要接回本轮), 且 **body 必须留空** —— body 里带内容会被服务端当成
 *    「建新轮次」(重复投喂用户消息)。头由 `buildResumeHeaders` 生成, 与 web
 *    定稿版同一份实现。
 *
 * 3. **退避 + watchdog (契约 §14.5 P2 / 任务书 P-7)**
 *    退避算术与 watchdog 判据在 `lib/sse-reconnect.ts` —— 通知流
 *    (`lib/notifications-sse.ts`) 与本文件**共用同一份** (P2「同一实现」)。
 *
 * 4. **abort 真的中止 (契约 §14.5 P4 / 任务书 P-5)**
 *    之前 `active` 是**函数级局部变量** ⇒ `useChatStream()` 每次渲染都造一个新
 *    `active = null` ⇒ `abort()` 永远看不到在跑的流 ⇒ 「停止」按钮点了跟没点
 *    一样。现在 `active` 挂在 `useRef` 上, handle 本身也用 `useMemo` 固定住
 *    (身份稳定 ⇒ ChatDetail 的 `useCallback` 依赖不会每次渲染都变)。
 *
 * 5. **接回 (契约 L-41 / L-46 / L-49 / L-50 / 任务书 P-9)**
 *    `attach()` 走 `POST /yinian/sessions/:id/chat/attach` —— 只读接入一条
 *    在跑的轮次, **不建轮次**、不写消息行。首帧恒为控制帧
 *    (`attach_ok` / `attach_failed`) ⇒ 端侧**静默**处理, 不给用户报错。
 *
 * 严格按 gacode-web/src/lib/api.ts:725-887 (sendMessageStream) 的契约:
 *
 *   1. SSE 标准事件分隔符 = \n\n; 按 \n 切不规范, 移动 Chromium 会丢最后一帧。
 *   2. 循环结束后 flush 残留 buffer (server 不补 \n\n 就 close 那条路径仍要吃掉).
 *   3. done 帧有两类, 必须按 `done && messageId != null` 才是轮次终态。
 *   4. 收尾路径**只在 finally**, 不在循环内: 避免 reader loop 没退出就启动第二个 fetch 抢 socket。
 *   5. cancel 投递条件互斥 (现行字节见 finally 分支):
 *        - 用户 abort + turnState.userStopped → STOP_TURN (T-044 起; 让服务端只停当前这一轮)
 *        - 收到轮次终态 + 没收到 cancel 帧 → ACK_DONE (收尾 ACK)
 *        - 其他情况 → 不发 (凭猜发任何一种都会误杀服务端 pending cancel)
 *   6. fetch signal 传 — 跟 web 同款恢复, 不依赖 err.name 区分 abort 和网络错。
 *
 * 不引第三方; 用 fetch + ReadableStream + TextDecoder (Electron Chromium 全支持)。
 */

import { useCallback, useMemo, useRef } from "react";
import {
  ChatChunk,
  isCancelFrame,
  isTerminalDone,
  sendCancelDelete,
  UserAbortError,
} from "./cancel";
// ★ [2026-11-18 · T-039] 401 续期统一走 `sse/auth-retry.ts`（带 token + 单飞续期 + 专用错误）
import { fetchWithAuthRetry } from "./auth-retry";
import {
  buildResumeHeaders,
  normalizeChatChunk,
  readChatSse,
  type AttachControlFrame,
} from "./chat-sse";
// ★ RC-13 (契约 L-28 / D3): 端标识 + 聊天流三条路的请求头构造 —— **一处真值**
//   (与 web 的 `src/lib/sse/client-id.ts` 逐字节相同)。
import { buildChatStreamHeaders, CLIENT_ID_PC } from "./sse/client-id";
// ★ [P3 · 2026-11-12] 端侧能力声明 (契约附录 订正 24 §3)。
import { clientCapabilityHeader, initClientCapabilities } from "./client-capabilities";
import { createSseBackoff, createSseWatchdog } from "./sse-reconnect";
// ★ [PC-20261207-17] **启动看门狗**（建连后一个字节都没收到 ⇒ 30s 判死）。
//   与静默看门狗是两件事，判据见该文件头。
import { shouldJudgeStartTimeout } from "./sse/start-timeout";
// ★ [P2-1/P2-2 · 2026-11-17] 服务端「消息去向」+「会话级 ack」的**唯一判据**
//   （零依赖模块 ⇒ `node --test` 能直接跑；判据只写一遍）。
import {
  readDisposition,
  readUserMessageProcessed,
  readUserRowCreated,
  type ChatDisposition,
  type UserMessageProcessedEvent,
  type UserRowCreatedEvent,
} from "./session-events";
// ★ [P2-4′ · 2026-11-17] 看门狗的**分级 + 休眠抑制**开关（PM 拍板：新路就是默认路）。
import { readP2Flags } from "./p2-features";
// ★ v2 (契约订正 17): 轮次身份从**响应头**取 (判据只有这一份, 跟 web 同一份)。
// ★ RC-3 (契约订正 19): 进程级 epoch 也从**响应头**取 (同一个文件, 同一份判据)。
import { readTurnKeyHeader, readTurnEpochHeader } from "./sse/turn-key-header";
// ★ RC-6 (F3c): 「流结束但没有终态帧」的可识别错 + 判据 (共享层, 与 web 那份逐字节相同)。
// ★ RC-5: 「本端续传接不回来」帧的判据 (同一个共享层文件, 与 web 那份逐字节相同)。
import {
  isResumeFailedFrame,
  shouldReportMissingTerminal,
  StreamEndedWithoutTerminal,
} from "./sse/terminal";
// ★ RC-12: 跨端并发提问 (409 TURN_ALREADY_RUNNING) 的**共享层**判据 + 错误信封解析
//   (与 web 那份逐字节相同)。
import { readErrorEnvelope, readConcurrentTurnError } from "./sse/concurrent";

// =========================================================================
// SSE 解析 (纯函数, 单测可注入)
// =========================================================================

// =========================================================================
// 发送选项
// =========================================================================

export interface UseChatStreamOptions {
  /** 用户消息正文 */
  message: string;
  /** chat session id (大整数 → 字符串) */
  sessionId: string;
  /** 已上传图片 url 列表 (走 /yinian/upload 拿到的 URL) */
  imageUrls?: string[];
  /** 已上传文档 file_id 列表 (走 /yinian/documents 拿到的 file_id) */
  attachedFileIds?: string[];
  /**
   * 知识库引用 id 列表 (atom id, **字符串形式的 BigInt**) —— 跟 web
   * `src/lib/api.ts:797-799` 同口径, 也跟安卓 `StreamChatRequest.kt:86-94`
   * 一致 (id 超 2^53 会在 JS 侧丢精度 ⇒ 必须传字符串).
   * server 端会把它落进 user message 的 `metadata.knowledge_refs`
   * (存的是**实际生效**的 atom id), 端侧再从 metadata 读回来渲染折叠条.
   */
  knowledgeRefs?: string[];
  /**
   * ★ [T-040 · 2026-11-18] **这条消息的客户端身份**（ULID，26 字符）。
   *
   * 服务端按 `(user_id, client_msg_id)` **幂等去重** ⇒ 重发 / 网络抖动重试
   * **不新建** ⇒ 服务端那边**只有一条** user 行 ⇒ 不会出两个气泡。
   *
   * ⛔ **续传时必须清空** —— 续传 body 整个是空的（见下面 `opts.resume ? undefined : ...`）
   *   ⇒ 天然不带 ⇒ 不会被服务端判成「重复」⇒ 这一轮接不回来。
   */
  clientMsgId?: string;
  /** 主动中止回调 (取消按钮 / 组件卸载) */
  signal?: AbortSignal;
  /**
   * chunk 回调 (任意先后顺序)。
   *
   * ★ v2 (R2-PC): 第二个参数是**这一帧的游标** (纯十进制数字串 / null)。
   *   帧本身带 `id:` 时才有 ⇒ 没有的帧给 null (游标保持不变, 不回退)。
   *   「端侧续传中枢」要靠它把帧与 seq 对上 (T-09 幂等) —— 所以必须透出。
   */
  onChunk: (chunk: ChatChunk, cursor: string | null) => void;
  /** 可选: 错误回调 (区别 user abort vs network error) */
  onError?: (err: Error) => void;
  /**
   * ★ 游标推进回调 (契约 L-33 / L-34 / 任务书 P-1)。
   *
   * 服务端只在**帧带 lastEventId** 时才下发 `id:` 行 ⇒ 有些帧没有 `id:`
   * ⇒ 那些帧**不触发**本回调 (游标保持不变, 不得清空、不得回退)。
   * 回调给出的游标永远是**纯十进制数字串**。
   */
  onCursor?: (cursor: string) => void;
  /** ★ attach 控制帧 (契约 L-50 / D2) —— `attach_ok` / `attach_failed`。 */
  onControl?: (frame: AttachControlFrame) => void;
  /**
   * ★ v2 (契约订正 17 · 2026-10-30): 响应头 `X-Turn-Key` 的接收口 ——
   * **轮次身份在响应头就到**, 不用等第一个数据帧.
   *
   * 服务端**在模型出字之前不发任何数据帧** (TTFT 3~20s) ⇒ 这段窗口里客户端
   * 被杀掉就「知道有这一轮, 不知道是哪一轮」⇒ 历史回来认不出亲 ⇒ 空气泡 +
   * 停止键常亮。服务端在 `reply.hijack()` 之后立刻把 `X-Turn-Key` 写进响应头
   * (毫秒级) ⇒ 这个窗口被彻底堵上。
   *
   * ⚠️ Electron renderer 是**跨源**的 ⇒ 浏览器只放行「被 expose 的」响应头
   *   ⇒ 服务端必须带 `Access-Control-Expose-Headers: X-Turn-Key`
   *   (unified-api 的 fastify-cors 已配 `exposedHeaders`)。
   * ⚠️ 老服务端没有这个头 ⇒ 回调不触发 ⇒ 回落「帧顶层 turnKey」, 行为不变。
   */
  onTurnKey?: (turnKey: string) => void;
  /**
   * ★ RC-3 (契约订正 19 · 2026-10-31): 响应头 `X-Turn-Epoch` 的接收口 ——
   * 服务端的**进程级** epoch。
   *
   *   服务端**重启** ⇒ 内存里的轮次没了 ⇒ 端侧带着旧游标回来只会拿到笼统的
   *   `not_running` (端侧根本不知道「是服务端重启了」还是「这轮真结束了」)。
   *   ⇒ 端侧把上次的 epoch 带回去 ⇒ 服务端一比 ⇒ `stale_epoch` ⇒ 端侧能**明确**
   *   地告诉用户「服务端重启了, 这一轮没了」。
   *
   * ⚠️ 老服务端没有这个头 ⇒ 回调不触发 ⇒ 端侧不带 epoch ⇒ 行为与改动前逐字一致。
   */
  onTurnEpoch?: (epoch: string) => void;
  /**
   * ★ [P2-2 · 2026-11-17] **双发 ack 的第二次告知**（「那条排队消息已被处理」）。
   *
   *   服务端把这一帧写给该 session 的**全部** socket（发起流 / 续传 / 只读接入 /
   *   常驻订阅）⇒ **两条路都要消费**（发起流在这里，常驻订阅在 `chat-subscribe.ts`）。
   *
   *   ⚠️ 这一帧会被 `normalizeChatChunk` 的「未知 type 跳过」规则**丢掉**
   *   （`user_message_processed` 不是富事件）⇒ **必须在归一之前读**（见 `runStream`）。
   */
  onUserMessageProcessed?: (ev: UserMessageProcessedEvent) => void;
  /**
   * ★ [PC-阶段4 · 2026-12-07] **新轮 user 行刚落库**（服务端 `user_row_created`）。
   *
   *   端侧按 `clientMsgId` 与乐观行做 upsert（原地顶替，不删不插）。
   *   ⚠️ 老服务端不发这个事件 ⇒ 回调不触发 ⇒ 走现有 history 认亲兜底，行为不变。
   *   ⚠️ 与 ack 一样**必须在归一之前读**（它不是富事件，归一会丢掉它）。
   */
  onUserRowCreated?: (ev: UserRowCreatedEvent) => void;
  /**
   * ★ [P2-1 · 2026-11-17] 服务端把这条消息**排进队列**了（202 ⇒ `disposition:'queued'`）。
   *
   *   · 这一轮**没有**被发起 ⇒ 不会有帧来 ⇒ 宿主层据此收掉「等首帧」的流式行
   *     （**用户那条乐观气泡留着** —— 消息没丢）；
   *   · `inboxId` = 服务端给的收件箱行 id ⇒ 宿主层拿它跟 ack 帧对上。
   */
  onQueued?: (info: {
    disposition: ChatDisposition | null;
    inboxId: string | null;
  }) => void;
  /**
   * ★ v2 (R2-PC): 续传模式 (契约 L-35 / L-36)。
   *
   *   传了这个字段 ⇒ **第一次请求**就走续传形态:
   *     · `cursor` 合法 ⇒ 发 `Last-Event-ID: <cursor>`;
   *     · 否则 ⇒ 发 `X-Resume-Turn: 1` (接回本轮, 不建新轮次);
   *     · ⚠️ 两种情况 **body 都留空** —— body 带内容会被服务端当成「建新轮次」
   *       (契约 L-36: 空 body 豁免「body 不能全空」的 400 守卫)。
   *     · ★ RC-3: `epoch` 有值 ⇒ 再带 `X-Turn-Epoch` ⇒ 服务端能判 stale_epoch。
   *
   *   传了 ⇒ `message` 参数被忽略 (续传不重建轮次)。
   */
  resume?: { cursor?: string | null; epoch?: string | null } | null;
}

/** attach (只读接入一条在跑的轮次) 的入参。 */
export interface AttachChatStreamOptions {
  /** chat session id (大整数 → 字符串) */
  sessionId: string;
  /**
   * 续传游标 (纯十进制数字串)。
   *   · 合法 ⇒ 发 `Last-Event-ID`
   *   · 缺失 / 非法 ⇒ 发 `X-Resume-Turn: 1` (契约 L-35)
   */
  cursor?: string | null;
  /** 主动中止 (组件卸载 / 切会话) */
  signal?: AbortSignal;
  /** chunk 回调 (★ v2: 第二个参数 = 这一帧的游标, 见 UseChatStreamOptions) */
  onChunk: (chunk: ChatChunk, cursor: string | null) => void;
  /** 可选: 错误回调 */
  onError?: (err: Error) => void;
  /** 游标推进 (契约 L-33 / L-34) */
  onCursor?: (cursor: string) => void;
  /** 控制帧 (契约 L-50 / D2) */
  onControl?: (frame: AttachControlFrame) => void;
  /**
   * ★ v2 (契约订正 17): 响应头 `X-Turn-Key` —— 这一轮的身份 (attach 也在响应头就给).
   * 见 [UseChatStreamOptions.onTurnKey] 的完整说明。
   */
  onTurnKey?: (turnKey: string) => void;
  /**
   * ★ RC-3 (契约订正 19): 响应头 `X-Turn-Epoch` —— 服务端的**进程级** epoch。
   * 见 [UseChatStreamOptions.onTurnEpoch] 的完整说明。
   */
  onTurnEpoch?: (epoch: string) => void;
  /**
   * ★ [P2-2 · 2026-11-17] 双发 ack 的第二次告知（接入流也是该 session 的一个 socket
   *   ⇒ 服务端**也会**把 ack 帧推给它）⇒ 同样要消费。
   */
  onUserMessageProcessed?: (ev: UserMessageProcessedEvent) => void;
  /**
   * ★ [PC-阶段4 · 2026-12-07] **新轮 user 行刚落库**（服务端 `user_row_created`）。
   *
   *   端侧按 `clientMsgId` 与乐观行做 upsert（原地顶替，不删不插）。
   *   ⚠️ 老服务端不发这个事件 ⇒ 回调不触发 ⇒ 走现有 history 认亲兜底，行为不变。
   *   ⚠️ 与 ack 一样**必须在归一之前读**（它不是富事件，归一会丢掉它）。
   */
  onUserRowCreated?: (ev: UserRowCreatedEvent) => void;
  /**
   * ★ RC-3 (契约订正 19): 端侧记住的服务端**进程级** epoch ⇒ attach 时带回去。
   * 有值 ⇒ 请求带 `X-Turn-Epoch`; 没有 ⇒ 不带 (行为与改动前逐字一致)。
   */
  epoch?: string | null;
}

// =========================================================================
// useChatStream — 主入口
//
// 设计目标:
//   - fetch POST + signal 中止 (signal abort 后, 服务端会 SIGTERM 流)
//   - 一律持 AbortController 句柄, 调用方拿 abort() 即可停 (不需要每次自己 new)
//   - 收尾 ACK 走 cancel.ts::sendCancelDelete, 不在这里重复拼 query/header
// =========================================================================

const API_BASE = "https://www.gaga.sale/api/v1";
const STREAM_PATH = (id: string) => `/yinian/sessions/${id}/chat/stream`;
const ATTACH_PATH = (id: string) => `/yinian/sessions/${id}/chat/attach`;

/**
 * 断流后的最大重连次数 (退避 1s → 2s → 4s, 最多 3 次)。
 *
 * ⚠️ 重连走**续传模式** (空 body + 续传头) ⇒ 不会重复投喂用户消息, 也不会
 *    建新轮次 (契约 L-36)。超过上限 ⇒ 抛错给上层 (ChatDetail 的 banner 处理)。
 */
const MAX_RECONNECT_ATTEMPTS = 3;

/**
 * 阶段 0/1 没装 zustand, 阶段 2 仍然不引新依赖,
 * useChatStream 这层只是"发一次请求 + 流式回调" — 不需要全局状态,
 * 直接是裸 React hook 也行, 但跟 gacode-web 风格保持一致, 这里
 * 也用 hook 命名 (返回 ref, 不返回 state; 调用方拿到 promise 即可).
 *
 * 返回 useChatStreamOptions sessionId 决定的 start 函数 + abort 句柄。
 * 调用方: const { start, abort } = useChatStream(); start({...});
 */

/**
 * ★ [P2-1 · 2026-11-17] `sendNoStream` 的应答（**服务端明说这条消息去了哪**）。
 *
 *   · `disposition === 'started'` —— 这一轮**已经起了**（消息直接进模型）；
 *   · `disposition === 'queued'`  —— 这条**进了会话收件箱**（排队中）⇒
 *     **这一轮没有被发起** ⇒ 不会有帧来 ⇒ 宿主层别傻等首帧；
 *   · `disposition === null`     —— 老服务端没这个字段 ⇒ 落回老启发式。
 *   · `inboxId` —— 服务端给的收件箱行 id（**只有排队时才有**）
 *     ⇒ 宿主层拿它跟 ack 帧（`user_message_processed.inboxId`）对上。
 */
export interface SendNoStreamResult {
  /** 服务端收下了吗。 */
  ok: boolean;
  /** 这一轮的身份（`disposition === 'started'` 时有）。 */
  turnKey: string | null;
  /** 服务端说的「这条消息去了哪」（老服务端 ⇒ null）。 */
  disposition: ChatDisposition | null;
  /** 服务端给的收件箱行 id（= ack 帧里的 `inboxId`；没有 ⇒ null）。 */
  inboxId: string | null;
}

export interface ChatStreamHandle {
  /** 发起一轮新的对话 (body 带 message ⇒ 服务端建新轮次)。 */
  start: (opts: UseChatStreamOptions) => Promise<void>;
  /**
   * ★ 接回一条**在跑的**轮次 (只读, 不建轮次) —— 契约 L-46 / L-49。
   *   端点 `POST /yinian/sessions/:id/chat/attach`; 首帧恒为控制帧。
   */
  attach: (opts: AttachChatStreamOptions) => Promise<void>;
  /**
   * ★ [订正 32] **建轮不建流** —— `X-Stream-Mode: none`。
   *
   *   在「一条流」常驻订阅模式下发消息用：POST /chat/stream 带
   *   `X-Stream-Mode: none` ⇒ 服务端建轮跑轮，但**不返回 SSE 流**，
   *   只返回 JSON `200 { ok, sessionId, turnKey, terminalReason }`。
   *   ⇒ 帧由**常驻订阅流**（lib/chat-subscribe.ts 的 usePersistentSubscribe）
   *     广播回来 ⇒ 本方法**不建本地连接、不收尾 ACK**（常驻流收终态帧）。
   *
   *   ⚠️ 与 `start` 的区别：start = 一轮一连接（自己读流 + 收尾 ACK）；
   *     sendNoStream = 只发不接（帧从常驻流来）。
   *
   *   @returns 服务端应答（含 turnKey / disposition）。失败抛错。
   */
  sendNoStream: (opts: UseChatStreamOptions) => Promise<SendNoStreamResult>;
  /**
   * 中止当前流. reason:
   *   - "user"     用户主动按停止 → 走 STOP_TURN（只停当前这一轮）
   *   - "navigate" 组件卸载 / 切对话 → 仅 abort fetch, 不发取消意图
   */
  abort: (reason?: "user" | "navigate") => void;
}

/** 在跑的那条流的状态 (挂在 ref 上 ⇒ abort 才找得到)。 */
interface ActiveStream {
  /** 整条流的 AbortController (用户停止 / 组件卸载 abort 它)。 */
  ac: AbortController;
  /** 本轮的可变停止状态 (只有用户按停止才置 true)。 */
  turnState: { userStopped: boolean };
  /** 最近一次**合法**游标 (纯十进制数字串) —— 断线重连时用。 */
  cursor: string | null;
  /**
   * ★ RC-3 (契约订正 19): 服务端的**进程级** epoch (响应头 `X-Turn-Epoch`)。
   *
   *   · 首次请求前 = null (还没问过服务端 ⇒ 无从知道);
   *   · 收到响应头后 = 服务端给的值 ⇒ **下一次**续传带回去
   *     ⇒ 服务端重启过就能回 `stale_epoch` 而不是笼统的 `not_running`。
   */
  epoch: string | null;
  /**
   * ★ [批 G13-4 · 2026-11-08] 本轮所属会话 —— 中止时发 DELETE 要用.
   *   (attach 那一轮是**别的端**起的, 但中止它照样要能掐上游那一轮 ⇒ 需要知道 sessionId.)
   */
  sessionId: string;
  /** 本端是否**拥有**这一轮 (attach 只读 ⇒ 不拥有 ⇒ 收尾 ACK 走别的路径)。 */
  ownsTurn: boolean;
  /**
   * ★ [T-387 · 2026-12-18] **当前这一轮的身份** (`tk_xxx`) —— 用户按停止时随 DELETE 带上
   *   ⇒ 服务端按 key **精确**停那一轮 (不再靠「本 session 当前轮 + 迟到窗口」去猜)。
   *
   *   · 来源 ①：响应头 `X-Turn-Key`（`onTurnKey`，最早，毫秒级）；
   *   · 来源 ②：帧顶层的 `turnKey`（老服务端没有响应头时兜底）；
   *   · 来源 ③：attach 的 `attach_ok` 控制帧 `turnKey`。
   *   · `null` = 还不知道（老服务端 / 首帧还没到）⇒ **不带** turnKey，走旧逻辑。
   */
  turnKey: string | null;
  /**
   * ★ [2026-11-18 · T-040] 这条流被**新流取代**了（本地残留 ⇒ 收掉）。
   *
   *   ⇒ 它 abort 时**不要**抛 `UserAbortError`（那是「用户按了停止」的语义）
   *   ⇒ 否则上一条流的收尾会被当成「用户停掉了当前轮」⇒ UI 误报「生成中断」。
   */
  superseded?: boolean;
}

export function useChatStream(): ChatStreamHandle {
  // ★ P4 / 任务书 P-5 —— 之前 `active` 是函数级局部变量 ⇒ 每次渲染都重置成
  //   null ⇒ `abort()` 永远看不到在跑的流 ⇒「停止」按钮点了跟没点一样。
  //   现在挂在 ref 上, 且 handle 用 useMemo 固定身份。
  //
  // ⚠️ 发起流与**只读接入流**分两个 ref:
  //   · `activeRef` = 本端**拥有**的那一轮 (自己发起的) ⇒ "user" 中止会发 STOP_TURN;
  //   · `attachRef` = 本端**只读**接入的那一轮 (别的端起的) ⇒ "user" 中止**照样**发 STOP_TURN.
  //
  // ★ [批 G13-4 · 2026-11-08] 这里曾经写着「中止只掐本地读流, 绝不得掐服务端那一轮
  //   (契约 L-53)」—— **那是误读契约**:
  //     · L-53「暂停」= 中止当前这一轮;
  //     · **L-54「任何在线端 (含只读接入端) 都能中止」**;
  //     · **L-55(1) 中止必须「掐上游」(gaclaw 那一轮停)**, 且
  //       L-55(2) 豁免的是「别的端中止时**别掐我的连接**」, 不是「接入端不许中止」。
  //   ⇒ 只读接入端按停止 ⇒ 发 DELETE intent=STOP_TURN ⇒ 服务端掐上游 + 广播终态帧
  //     ⇒ 别的端也看得到「这一轮被停了」(L-55.3/4)。
  //   ⛔ 不发的话 = 服务端继续烧 token 跑完整轮并落库, 而界面显示已停 ⇒ 界面骗人。
  const activeRef = useRef<ActiveStream | null>(null);
  const attachRef = useRef<ActiveStream | null>(null);

  const abort = useCallback((reason: "user" | "navigate" = "user"): void => {
    const active = activeRef.current ?? attachRef.current;
    if (!active) return;
    if (reason === "user") {
      if (active.ownsTurn) {
        // 发起流: 置 userStopped ⇒ 它自己的收尾路径 (finally) 会发 STOP_TURN。
        active.turnState.userStopped = true;
      } else {
        // ★ 只读接入流 (attach): 没有收尾路径 ⇒ **这里直接发** STOP_TURN
        //   (契约 L-54 / L-55 —— 任何在线端都能中止, 且中止必须掐上游那一轮)。
        // ★ [T-044 · 2026-11-18] **STOP_TURN**（只停当前这一轮）—— 理由同上。
        // ★ [T-387] 带上当前轮身份（有就传，没有 ⇒ undefined ⇒ 服务端走旧逻辑）。
        sendCancelDelete(active.sessionId, "STOP_TURN", active.turnKey);
      }
    }
    // 立即 abort fetch + reader.read()
    active.ac.abort();
  }, []);

  /**
   * 发一次请求并把流读完。
   *
   * @param opts.sessionId  会话 id
   * @param body            新轮次的 body (续传模式下**留空** —— 契约 L-36)
   * @param cursor          续传游标 (合法 ⇒ Last-Event-ID; 否则 X-Resume-Turn)
   * @param resume          true = 续传模式 (空 body + 续传头)
   */
  const runStream = useCallback(
    async (
      opts: {
        sessionId: string;
        body: Record<string, unknown> | null;
        cursor: string | null;
        resume: boolean;
        signal?: AbortSignal;
        onChunk: (chunk: ChatChunk, cursor: string | null) => void;
        onCursor?: (cursor: string) => void;
        onControl?: (frame: AttachControlFrame) => void;
        // ★ v2 (契约订正 17): 响应头 `X-Turn-Key` —— 这一轮的身份, 在第一个数据帧之前就到。
        onTurnKey?: (turnKey: string) => void;
        // ★ RC-3 (契约订正 19): 进程级 epoch 也从响应头取。
        onTurnEpoch?: (epoch: string) => void;
        // ★ RC-3: 端侧记住的服务端 epoch ⇒ 续传时带回去 (有值才带)。
        epoch?: string | null;
        // ★ [P2-2]: 双发 ack（会话级）—— 这一帧**必须在归一之前**读。
        onUserMessageProcessed?: (ev: UserMessageProcessedEvent) => void;
  /**
   * ★ [PC-阶段4 · 2026-12-07] **新轮 user 行刚落库**（服务端 `user_row_created`）。
   *
   *   端侧按 `clientMsgId` 与乐观行做 upsert（原地顶替，不删不插）。
   *   ⚠️ 老服务端不发这个事件 ⇒ 回调不触发 ⇒ 走现有 history 认亲兜底，行为不变。
   *   ⚠️ 与 ack 一样**必须在归一之前读**（它不是富事件，归一会丢掉它）。
   */
  onUserRowCreated?: (ev: UserRowCreatedEvent) => void;
        // ★ [P2-1]: 服务端把这条排进队列了（202）。
        onQueued?: (info: {
          disposition: ChatDisposition | null;
          inboxId: string | null;
        }) => void;
        // ★ [P2-4′]: 字节口径的活跃度（心跳/半截帧也算有动静）。
        onBytes?: () => void;
      },
      ac: AbortController,
      /**
       * ★ [T-387] **本轮身份的写入口** —— `runStream` 在响应头 / 帧 / 控制帧拿到
       *   turnKey 时写进来，调用方（start / attach）直接把 `active` 传进来
       *   ⇒ 用户按停止时 abort() 能从 `active.turnKey` 按 key 精确停这一轮。
       *   ⚠️ 必须是**对象**而非值：字符串按值传递，写进局部变量调用方看不到。
       */
      active: { turnKey: string | null },
    ): Promise<void> => {
      const fetchStream = async (
        accessToken: string | null,
      ): Promise<Response> => {
        // ★ 发起 / 续传两条路的请求头 —— 共享构造器 (RC-13 · 契约 L-28 / D3 / L-36)。
        //   续传模式没有 body ⇒ 不带 Content-Type (契约 L-36);
        //   三条路**恒带** `X-Client-Id: pc` (服务端日志里的 clientId 不再是 unknown)。
        // ★ [T-044] **发请求前确保能力探测已完成**（幂等：探过就立即返回）——
        //   否则 App 刚启动的头几秒发的消息**不带**能力头 ⇒ 服务端不下发 pc_* ⇒
        //   「LLM 找不到 Claude Code 工具」（真机 2026-11-18 · PC 重启后立刻发消息）。
        await initClientCapabilities();
        const headers = buildChatStreamHeaders({
          path: opts.resume ? "resume" : "start",
          clientId: CLIENT_ID_PC,
          authorization: accessToken,
          accept: "text/event-stream",
          // ★ 续传头 (契约 L-35) —— 与 web 定稿版同一份 `buildResumeHeaders`。
          //   ★ RC-3: 额外带 `X-Turn-Epoch` (有 epoch 才带 —— 没值就一个字节都不加)。
          resumeHeaders: opts.resume
            ? buildResumeHeaders(opts.cursor, opts.epoch ?? null)
            : null,
          // ★ [P3 · 2026-11-12] 端侧能力声明 (契约附录 订正 24 §3)。
          //   服务端按这个头裁剪 `pc_*` 工具; 没探到能力就不带 ⇒ 服务端不下发。
          clientCapabilities: clientCapabilityHeader(),
        });
        return fetch(`${API_BASE}${STREAM_PATH(opts.sessionId)}`, {
          method: "POST",
          headers,
          credentials: "include",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          // ⚠️ 续传 body 必须留空 —— body 带内容 = 服务端建新轮次 (L-36)
          body: opts.resume ? undefined : JSON.stringify(opts.body ?? {}),
          signal: ac.signal,
        });
      };

      // ★ [2026-11-18 · T-039] **第一次就带当前 accessToken** + 401 自动续期重试
      //   （旧写法是 `fetchStream(null)` 起手 ⇒ 压根不带 Authorization ⇒ 靠 cookie
      //    ⇒ 闲置后第一条消息必然 401 → refresh → 重试，且新 token 只用于那一次）。
      const res = await fetchWithAuthRetry(fetchStream, { label: "chat stream" });

      if (!res.ok) {
        // ★ RC-12: 409 的**机器可读码**必须带上来 ——
        //   「这一轮正在另一台设备上跑」(TURN_ALREADY_RUNNING) 只有码能认。
        //   ⚠️ message **逐字不变** ⇒ 既有的状态码判断不受影响。
        let errBody: unknown = null;
        try {
          errBody = await res.json();
        } catch {
          // body 不是 JSON ⇒ 留 null (码认不出来 ⇒ 走原路径)
        }
        const env = readErrorEnvelope(errBody);
        throw new SseHttpError(
          res.status,
          `SSE HTTP ${res.status} ${res.statusText}`,
          {
            code: env.code,
            decidedBy: env.decidedBy,
            body: errBody,
          },
        );
      }

      if (!res.body) {
        // 带状态码 —— 重连决策要区分「4xx 重试没用」与「连接断了可重试」。
        throw new SseHttpError(
          res.status,
          `SSE HTTP ${res.status} ${res.statusText}`,
        );
      }

      // ★ [P2-1 · 2026-11-17] **202 = 服务端把这条排进队列了**（不是起新轮）。
      //
      //   服务端在「这一轮还在跑」时把消息收进**会话收件箱** ⇒ 回 **202 JSON**
      //   `{ok:true, queued:true, disposition:'queued', eventId, acceptedAt, inboxId, …}`
      //   ⇒ **这一轮没有被发起** ⇒ 后面**不会有任何帧** ⇒ 读流是错的 ⇒ 这里直接收工。
      //
      //   ⚠️ 老服务端没有 202 这条路（要么 409 要么 200 SSE）⇒ 判据是状态码，行为不变。
      if (res.status === 202) {
        let queuedBody: Record<string, unknown> = {};
        try {
          const raw = (await res.json()) as Record<string, unknown>;
          queuedBody =
            (raw && (raw.data as Record<string, unknown>)) || raw || {};
        } catch {
          /* body 不是 JSON ⇒ 后面按「读不到 disposition」处理 */
        }
        const disposition = readDisposition(queuedBody);
        const inboxId = queuedBody.inboxId != null ? String(queuedBody.inboxId) : null;
        try {
          opts.onQueued?.({ disposition, inboxId });
        } catch (e) {
          console.warn("[gacode-sse] onQueued 回调抛异常 (忽略)", e);
        }
        return;
      }

      // ★ v2 (契约订正 17): **轮次身份在响应头就到** —— 不用等第一个数据帧。
      //   服务端建轮那一刻就把 `X-Turn-Key` 写进响应头 (毫秒级), 而第一个数据帧
      //   要等模型出字 (TTFT 3~20s) ⇒ 这段窗口里客户端被杀就永远认不出亲。
      //   ⚠️ 跨源 ⇒ 需要服务端带 `Access-Control-Expose-Headers: X-Turn-Key`。
      const headerTurnKey = readTurnKeyHeader(res.headers);
      if (headerTurnKey) {
        console.log(`[gacode-sse] X-Turn-Key=${headerTurnKey}`);
        // ★ [T-387] 用户按停止要按 key 精确停这一轮 ⇒ 先记到 active.turnKey
        //   （宿主回调拿不到本 hook 的 `active`，只有这里能写）。
        active.turnKey = headerTurnKey;
        try {
          opts.onTurnKey?.(headerTurnKey);
        } catch (e) {
          console.warn("[gacode-sse] onTurnKey 回调抛异常 (忽略)", e);
        }
      }

      // ★ RC-3 (契约订正 19): **进程级** epoch 也从响应头取 ——
      //   端侧存下来 ⇒ 下次重连带回去 ⇒ 服务端重启时端侧能知道
      //   (⇒ 服务端回 `stale_epoch`, 而不是笼统的 `not_running`)。
      //   ⚠️ 老服务端没有这个头 ⇒ 读出来 null ⇒ 回调不触发 ⇒ 不带 ⇒ 行为不变。
      const headerEpoch = readTurnEpochHeader(res.headers);
      if (headerEpoch) {
        try {
          opts.onTurnEpoch?.(headerEpoch);
        } catch (e) {
          console.warn("[gacode-sse] onTurnEpoch 回调抛异常 (忽略)", e);
        }
      }

      // ★ 读帧走共享零件 (契约 P1 / §11.4 P3) ——
      //   `readChatSse` 复用通知流的增量解析器, 并把 `id:` 行当游标。
      await readChatSse(res.body, {
        onData: (payload, cur) => {
          if (!payload || typeof payload !== "object") return;
          // ★ [T-387] 身份兜底: 老服务端没有 X-Turn-Key 响应头 ⇒ 从**帧顶层** turnKey 取
          //   （与 cancel.ts::ChatChunk.turnKey 同一个字段）。响应头已经给过就不再覆盖。
          if (!active.turnKey) {
            const rawTk = (payload as { turnKey?: unknown }).turnKey;
            if (typeof rawTk === "string" && rawTk.trim()) active.turnKey = rawTk.trim();
          }
          // ★ [P2-2 · 2026-11-17] **双发 ack 必须在归一之前读** ——
          //   `user_message_processed` 不是富事件 ⇒ `normalizeChatChunk` 的
          //   「未知 type 跳过」会把它**丢掉** ⇒ 读晚了就永远收不到。
          //   这一帧**只有** ack（没有 content / done）⇒ 消费掉，不喂渲染层。
          // ★ [PC-阶段4] user 行落库事件 —— 同样必须在归一之前读。
          const created = readUserRowCreated(payload);
          if (created) {
            try {
              opts.onUserRowCreated?.(created);
            } catch (e) {
              console.warn("[gacode-sse] onUserRowCreated 回调抛异常 (忽略)", e);
            }
            return;
          }
          const ack = readUserMessageProcessed(payload);
          if (ack) {
            try {
              opts.onUserMessageProcessed?.(ack);
            } catch (e) {
              console.warn("[gacode-sse] onUserMessageProcessed 回调抛异常 (忽略)", e);
            }
            return;
          }
          // ★ 过归一层 (契约 L-8 ~ L-12) —— 未知 / 死类型逐条跳过 (L-9 / L-11),
          //   `pending_id` 的 snake / camel 别名在这里统一解析好 (L-21)。
          // ★ v2: 游标一起透出 (T-09 幂等要靠它把帧与 seq 对上)。
          opts.onChunk(normalizeChatChunk(payload as ChatChunk), cur ?? null);
        },
        onCursor: (cursor) => {
          if (!cursor) return;
          opts.onCursor?.(cursor);
        },
        onControl: (frame) => {
          // ★ [T-387] attach 的身份也可能在 `attach_ok` 控制帧里才到（老服务端无响应头）
          if (!active.turnKey && frame.type === "attach_ok" && frame.turnKey) {
            active.turnKey = frame.turnKey;
          }
          opts.onControl?.(frame);
        },
        // ★ [P2-4′] **字节**口径的活跃度 ⇒ 看门狗重新计时（心跳也算有动静）。
        onBytes: () => opts.onBytes?.(),
      });
    },
    [],
  );

  /**
   * ★ [2026-11-18 · T-040] **本地残留的流不许把用户挡在门外**。
   *
   *   ## 现象（真机，用户原话）
   *     「还是出现生成失败 已有流在进行中，可是我已经没有流了啊」
   *     ⇒ banner 文案 = `生成失败: 已有流在进行中, 请先停止或等待`
   *     ⇒ **这句话是端侧自己抛的**（`start()` / `attach()` 的守卫），**不是**服务端 409。
   *     ⇒ 而且「退出 session 重进才好」⇒ 本地 ref 残留（hook 实例活着，ref 没复位）。
   *
   *   ## 为什么该收掉而不是拦下
   *     服务端口径：**同一 session 同一时刻只有一轮，新的一轮会 pre-abort 旧的一轮**
   *     （unified 的 pre-abort）⇒ 端侧本地残留的流**不是冲突**，只是**上一条流的尾巴**
   *     ⇒ 直接本地收掉（**不发 USER_STOP**：服务端那一轮由 pre-abort 收，客户端不要越权）。
   *   ⛔ 保留「拦下」只有一种场合：同一端**同时**要接两条流（attach 又 attach）。
   */
  const supersedeLocalStreams = useCallback(() => {
    const a = activeRef.current;
    const b = attachRef.current;
    if (a) {
      console.warn(
        "[gacode-sse] 本地还有上一条流 ⇒ 先收掉再继续（服务端那一轮由 pre-abort 收）",
      );
      a.superseded = true;
      try { a.ac.abort(); } catch { /* ignore */ }
      activeRef.current = null;
    }
    if (b) {
      b.superseded = true;
      try { b.ac.abort(); } catch { /* ignore */ }
      attachRef.current = null;
    }
  }, []);

  const start = useCallback(
    async (opts: UseChatStreamOptions): Promise<void> => {
      // ★ [T-040] 上一个流还没结束 ⇒ **收掉它**（不是拒绝用户）。
      //   旧行为：直接 throw「已有流在进行中」⇒ 用户被本地状态锁死，
      //   而服务端其实允许新轮次 pre-abort 旧轮次 ⇒ 用户只能退出重进。
      supersedeLocalStreams();

      const ac = new AbortController();
      const turnState = { userStopped: false };
      const active: ActiveStream = {
        ac,
        turnState,
        // ★ v2 (R2-PC): 续传模式 ⇒ 起始游标就是 `resume.cursor`
        //   (合法 ⇒ Last-Event-ID; 非法/null ⇒ X-Resume-Turn)。
        cursor: opts.resume?.cursor ?? null,
        // ★ RC-3: 续传时端侧可能已经知道 epoch (上一轮记下的) ⇒ 先填上;
        //   新轮次 (非续传) ⇒ null ⇒ 首个请求不带这个头 (服务端会回一个给我们)。
        epoch: opts.resume?.epoch ?? null,
        ownsTurn: true,
        // ★ [批 G13-4] 中止时要按 sessionId 发 DELETE ⇒ 记着。
        sessionId: opts.sessionId,
        // ★ [T-387] 身份尚未到（响应头 / 首帧）⇒ null ⇒ 停止时不带 turnKey，走旧逻辑。
        turnKey: null,
      };
      activeRef.current = active;

      // 把 caller 传入的 signal 链到我们的 controller
      if (opts.signal) {
        if (opts.signal.aborted) {
          ac.abort();
        } else {
          opts.signal.addEventListener("abort", () => ac.abort());
        }
      }

      let sawDone = false;
      let sawCancel = false;
      // ★ [P2-1 · 2026-11-17] 服务端把这条**排进队列**了（202）吗？
      //   ⇒ 这一轮**没有被发起** ⇒ 不存在「终态帧」⇒ **不许**报「没有终态帧」
      //   （那会让宿主层弹降级/重试条 —— 而其实只是「它在排队」）。
      let sawQueued = false;
      // ★ RC-5: 见过「本端续传接不回来」的失败帧吗。
      //   ⛔ **不许**把它并进 `sawDone` —— `sawDone` 驱动收尾的 `ACK_DONE` DELETE,
      //     而服务端那一轮**可能还在跑** (失败帧只是「你接不回来」, 不是「这一轮结束了」)
      //     ⇒ 发 ACK_DONE 会把还在跑的推理**误杀**。
      let sawFailed = false;
      // ★ [批 G8 · 2026-11-02] ACK_DONE 的发送时机 —— 从「流结束之后」提前到「见到终态帧就发」。
      //
      // 病根 (**死等**, 生产日志实证):
      //   · 服务端 v2: 终态帧广播完**不关流**, 等 client 的 ACK_DONE 才 close
      //     (v3.0.x done-frame-lost: 立即 close 会把 done 帧被 RST 截掉)。
      //   · 旧实现: ACK_DONE 只在 finally 里发 —— 而 finally = 响应结束之后。
      //   ⇒ 流不结束 ⇒ 不发 ACK ⇒ 服务端不关流 ⇒ 流不结束
      //   ⇒ 本端还多一层: watchdog 判「长时间无事件」⇒ 掐流重连 ⇒ 这一轮已结束、
      //     重连接不上 ⇒ 弹**重试条** ⇒ 用户重试还是死等 ⇒ 一直让重试。
      //
      // ACK 的语义是「**这一轮我收齐了**」⇒ 见到轮次终态帧就该发, 不必等流结束。
      // ⚠️ 只能发一次 (finally 里还有一条兜底路径) ⇒ 用 ackDoneSent 闸住。
      let ackDoneSent = false;
      const sendAckDoneOnce = () => {
        if (ackDoneSent) return;
        // 用户中止 ⇒ 那是 STOP_TURN 的事, 不许发 ACK (否则等于把「我停了」说成「这轮完了」)。
        if (ac.signal.aborted) return;
        // 收到过取消帧 ⇒ 这一轮是「被取消」的, 不发 ACK。
        if (sawCancel) return;
        ackDoneSent = true;
        sendCancelDelete(opts.sessionId, "ACK_DONE");
      };
      /** 已重连次数 (0 = 首次请求)。超过 MAX_RECONNECT_ATTEMPTS ⇒ 放弃。 */
      let attempt = 0;

      const body: Record<string, unknown> = { message: opts.message };
      // 跟 web api.ts:746-754 对齐 — 字段确实存在才发, 缺字段直接不写入 (server 拿到 undefined 走原路径).
      if (opts.imageUrls && opts.imageUrls.length > 0) {
        body.image_urls = opts.imageUrls;
      }
      if (opts.attachedFileIds && opts.attachedFileIds.length > 0) {
        body.attached_file_ids = opts.attachedFileIds;
      }
      // M3 3B: 知识库引用 id 列表 (server 端按 id 查 atom 原文, 走 RAG 排除双写).
      //   跟 web api.ts:797-799 同一 spread 模式, 缺失时 (legacy 客户端) server
      //   拿到 undefined 走原路径. id 用字符串形式的 BigInt (安卓同款).
      if (opts.knowledgeRefs && opts.knowledgeRefs.length > 0) {
        body.knowledge_refs = opts.knowledgeRefs;
      }

      // ★ [T-040 · 2026-11-18] **客户端身份** ⇒ 服务端按 (user_id, client_msg_id) 幂等去重
      //   ⇒ 重发 / 网络抖动重试**不新建** ⇒ 服务端那边**只有一条** user 行.
      //   ⚠️ 续传那条路 body 是 undefined ⇒ **天然不带** ⇒ 不会被服务端判成「重复」
      //      （续传接的是上一轮 ⇒ 命中就回 200 ⇒ 那一轮永远接不回来）.
      if (opts.clientMsgId) {
        body.client_msg_id = opts.clientMsgId;
      }

      // ── 断线重连 (契约 P2 / 任务书 P-7) ─────────────────────────────
      //   退避算术 + watchdog 判据在 `lib/sse-reconnect.ts` (通知流同一份)。
      //   重连走**续传模式**: 空 body + 续传头 ⇒ 不建新轮次、不重复投喂消息。
      const backoff = createSseBackoff();
      const lastEventAt = { current: Date.now() };
      let attemptAc: AbortController | null = null;
      // ★ [PC-20261207-17] **per-attempt** 的启动时刻与活动时刻（启动看门狗用）。
      //   ⚠️ 必须每次 attempt 重置（见下面 `for (;;)` 开头）。
      let attemptStartMs = Date.now();
      let attemptActivityMs = 0;
      // ★ [P2-4′ · 2026-11-17] 看门狗的**分级 + 休眠抑制**开关
      //   （PM 拍板：新路就是默认路 ⇒ 三个开关默认全开；判据在 `lib/p2-features.ts`）。
      const p2 = readP2Flags();
      const watchdog = createSseWatchdog({
        lastEventAt: () => lastEventAt.current,
        isActive: () => !ac.signal.aborted,
        // ★ 分级阶梯（15s / 30s / 60s 各记一条 warn ⇒ **120s 才判死**）
        //   —— 比老口径（单档 60s 判死）更宽容 ⇒ 不误杀「模型在想很久」的轮次。
        graded: p2.watchdogGraded,
        sleepSuppression: p2.watchdogSleepSuppression,
        judgeDead: p2.watchdogJudgeDead,
        onWarn: (info) => {
          // ⚠️ warn **不算错** ⇒ 只是可观测（不触发失败路径）。
          if (info.reason === "suspended") {
            console.warn(
              `[gacode-sse] 会话流疑似休眠/挂起 (档位 ${info.grade}, 阈值 ${Math.round(info.thresholdMs / 1000)}s) ⇒ 重新武装, 不判死`,
            );
            return;
          }
          console.warn(
            `[gacode-sse] 会话流静默 ${Math.round(info.idleMs / 1000)}s (档位 ${info.grade}, 阈值 ${Math.round(info.thresholdMs / 1000)}s) ⇒ 继续等`,
          );
        },
        onTimeout: (idle) => {
          console.warn(
            `[gacode-sse] 会话流 ${Math.round(idle / 1000)}s 无事件, 断线重连`,
          );
          // 只掐**本次请求**, 不掐整条流 (否则没法重连)
          try {
            attemptAc?.abort();
          } catch {
            /* ignore */
          }
        },
      });
      watchdog.arm();

      // ★ [PC-20261207-17] **启动看门狗**（对齐安卓 `armStartTimeoutJob`）。
      //
      //   与静默看门狗是**两件事**：
      //     · 静默 = 流跑一半不出声 ⇒ 15/30/60/120s 分级，最后一档才判死（宽容）；
      //     · 启动 = 建连后**一个字节都没收到** ⇒ 30s 就判（连上了却没动静，
      //       几乎一定是网络/反代/建连问题，白等 120s 没意义）。
      //
      //   每 5s 检查一次（安卓是每 1s，但 JS 里没必要那么密）。
      const startTimer = setInterval(() => {
        const dead = shouldJudgeStartTimeout({
          attemptInFlight: attemptAc != null && !attemptAc.signal.aborted,
          attemptSeqIsCurrent: true, // 单 for 循环串行 ⇒ 定时器天然属于当前 attempt
          attemptStartMs,
          attemptActivityMs,
          nowMs: Date.now(),
        });
        if (!dead) return;
        console.warn("[gacode-sse] 建连 30s 无任何数据 ⇒ 判启动超时，收网重连");
        try {
          attemptAc?.abort();
        } catch {
          /* ignore */
        }
      }, 5000);
      if (typeof startTimer === "object" && startTimer && "unref" in startTimer) {
        (startTimer as { unref?: () => void }).unref?.();
      }

      try {
        for (;;) {
          // 本次请求的 controller —— 挂在总 controller 上, 用户停止能立刻掐掉它
          const localAc = new AbortController();
          attemptAc = localAc;
          // ★ [PC-20261207-17] **本次 attempt 的活动时间戳**（per-attempt）。
          //   启动看门狗判「这一次一个字节都没收到」必须用它，不能用全局 `lastEventAt`
          //   （那会把上一次 attempt 收到的数据算进这一次 ⇒ 启动超时永远判不出来）。
          attemptStartMs = Date.now();
          attemptActivityMs = 0;
          const onOuterAbort = () => localAc.abort();
          if (ac.signal.aborted) localAc.abort();
          else ac.signal.addEventListener("abort", onOuterAbort, { once: true });

          try {
            await runStream(
              {
                sessionId: opts.sessionId,
                body,
                cursor: active.cursor,
                // ★ v2 (R2-PC): 显式续传模式 ⇒ **第一次**请求就是续传形态
                //   (空 body + 续传头); 之后的自动重连当然也是续传形态。
                resume: attempt > 0 || !!opts.resume,
                signal: opts.signal,
                onChunk: (chunk, cur) => {
                  lastEventAt.current = Date.now();
                  // ★ [PC-20261207-17] per-attempt 活动时间戳（启动看门狗用）。
                  attemptActivityMs = lastEventAt.current;
                  if (isTerminalDone(chunk)) {
                    sawDone = true;
                    // ★ [批 G8] 见到轮次终态帧 ⇒ **立刻** ACK (不等流结束) ⇒ 服务端立刻关流
                    //   ⇒ 读流退出 ⇒ finally ⇒ 本端流式态收口 (不再卡在重试条上)。
                    sendAckDoneOnce();
                  } else if (isCancelFrame(chunk)) {
                    sawCancel = true;
                  } else if (isResumeFailedFrame(chunk)) {
                    // ★ RC-5: 失败帧 ⇒ 「这一轮接不回来了」⇒ **不算**「流结束但没终态帧」
                    //   (⇒ 不进重连循环 —— 重连也接不回来, 白烧预算)。
                    sawFailed = true;
                  }
                  opts.onChunk(chunk, cur);
                },
                onCursor: (cursor) => {
                  active.cursor = cursor;
                  opts.onCursor?.(cursor);
                },
                onControl: (frame) => opts.onControl?.(frame),
                // ★ [P2-1] 服务端把这条**排进队列**了（202）⇒ 这一轮不会被发起。
                onQueued: (info) => {
                  sawQueued = true;
                  try {
                    opts.onQueued?.(info);
                  } catch (e) {
                    console.warn("[gacode-sse] onQueued 回调抛异常 (忽略)", e);
                  }
                },
                // ★ [P2-2] 双发 ack（会话级）—— 这一帧必须在归一之前读。
                onUserMessageProcessed: (ev) => {
                  try {
                    opts.onUserMessageProcessed?.(ev);
                  } catch (e) {
                    console.warn(
                      "[gacode-sse] onUserMessageProcessed 回调抛异常 (忽略)",
                      e,
                    );
                  }
                },
                // ★ [PC-阶段4] user 行落库（服务端 user_row_created）—— 透传给宿主层。
                onUserRowCreated: (ev) => {
                  try {
                    opts.onUserRowCreated?.(ev);
                  } catch (e) {
                    console.warn("[gacode-sse] onUserRowCreated 回调抛异常 (忽略)", e);
                  }
                },
                // ★ [P2-4′] **字节**口径的活跃度 ⇒ 看门狗重新计时。
                //   ⚠️ 服务端每 ≤5s 一条 `: keepalive` **注释帧** ⇒ 解析器跳过它
                //   ⇒ 只看「帧」会把「一直有流量」误判成停滞 ⇒ 必须按字节计时。
                onBytes: () => watchdog.notifyBytes(),
                // ★ v2 (契约订正 17): 身份从响应头透出 (比第一个数据帧早 3~20s)。
                onTurnKey: (turnKey) => opts.onTurnKey?.(turnKey),
                // ★ RC-3 (契约订正 19): 进程级 epoch 从响应头透出 + 续传时带回去。
                //   ⚠️ 收到就**存进 active** ⇒ 同一条流里的后续重连请求会带上它
                //     ⇒ 服务端中途重启过, 重连时就能回 `stale_epoch`。
                onTurnEpoch: (epoch) => {
                  active.epoch = epoch;
                  opts.onTurnEpoch?.(epoch);
                },
                epoch: active.epoch,
              },
              localAc,
              active,
            );
          } catch (err) {
            // 用户主动中止 → 立刻退出, 不重连
            if (ac.signal.aborted) throw new UserAbortError();
            // 4xx (除 401) 是**请求本身**不合法 (比如续传时服务端已无在跑轮次
            // ⇒ 空 body 撞 400 守卫) ⇒ 重试也没用, 直接抛给上层。
            if (err instanceof SseHttpError && err.status >= 400 && err.status < 500) {
              throw err;
            }
            if (attempt >= MAX_RECONNECT_ATTEMPTS) {
              const e = err instanceof Error ? err : new Error(String(err));
              if (opts.onError) opts.onError(e);
              throw e;
            }
            console.warn(
              `[gacode-sse] 会话流中断, ${backoff.current}ms 后续传 (第 ${attempt + 1} 次):`,
              err,
            );
            await delay(backoff.next());
            attempt += 1;
            continue;
          } finally {
            ac.signal.removeEventListener("abort", onOuterAbort);
            attemptAc = null;
          }

          // 流正常结束 (服务端关流):
          //   · 收到轮次终态 / 取消帧 ⇒ 这一轮完了, 不重连。
          //   · ★ RC-5: 收到「续传接不回来」帧 ⇒ 这一轮**接不回来了**
          //     ⇒ 也不重连 (重连也接不回来, 白烧预算)。
          //   · ★ [P2-1] 服务端把它**排进队列**了（202）⇒ 这一轮**压根没起**
          //     ⇒ 没有流可续 ⇒ 不重连 (重连只会再排一次队)。
          //   · 否则 = **异常断流** (服务端半路断了) ⇒ 退避后走续传模式接回。
          if (sawDone || sawCancel || sawFailed || sawQueued) break;
          if (attempt >= MAX_RECONNECT_ATTEMPTS) break;
          console.warn(
            `[gacode-sse] 会话流提前结束, ${backoff.current}ms 后续传 (第 ${attempt + 1} 次)`,
          );
          await delay(backoff.next());
          attempt += 1;
        }

        // -- 收尾 cancel 投递见下面的 finally 块 --
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if (ac.signal.aborted) {
          // ★ [T-040] 被**新流取代**（不是用户按停止）⇒ 安静退出，
          //   绝不抛 UserAbortError（那会让上层以为「用户停了这一轮」⇒ UI 误报生成中断）。
          if (active.superseded) return;
          // 主动 abort → 抛 UserAbortError sentinel, 让上层用 isUserAbortError 唯它判
          throw new UserAbortError();
        } else {
          // ★ RC-12: 跨端并发提问 (409 TURN_ALREADY_RUNNING) ⇒ **不弹错**
          //   (转成跨端 attach ⇒ 旁观那一轮) ⇒ 不走 onError (那会弹错误 banner)。
          //   ⛔ 审批 409 (带 decidedBy) 进不来这里 (共享层判据直接排除, 断言 RC-W23)。
          if (!readConcurrentTurnError(e) && opts.onError) opts.onError(e);
          throw e;
        }
      } finally {
        watchdog.disarm();
        // ★ [PC-20261207-17] 启动看门狗也要停（它自己不会随 attempt 结束而停）。
        clearInterval(startTimer);
        // ★ 收尾 cancel 投递 —— **必须在 finally 里** (照抄 web 定稿版 api.ts:1002-1021)。
        //   之前这段放在 try 体末尾 ⇒ 用户按「停止」时读流抛错直接跳过了它 ⇒
        //   停止意图 **从来没发出去过** ⇒ 服务端照样把这一轮跑完并落库,
        //   界面骗人 (web 侧 2026-10-14「停止按钮真停」修的就是这个)。
        //   跟 web 互斥路径完全一致:
        //     ① user abort + 自己按了停止 → 发 STOP_TURN (让服务端真的停) [T-044 起]
        //     ② 收到终态 + 没收到 cancel 帧 → 发 ACK_DONE (收尾 ack)
        //     ③ 其他情况 → 不发 (凭猜发任何一种都误杀)
        if (ac.signal.aborted && turnState.userStopped) {
          // ★ [T-044 · 2026-11-18] **STOP_TURN**（只停当前这一轮）—— 不是 USER_STOP。
          //   USER_STOP ① 会武装 pending cancel ⇒ 掐死队列里排着的下一条（v1.2.61 同款故障）；
          //   ② **连带**停后台活 ⇒ 用户只想停当前这一轮，却把后台调研全杀了（真机 session 1050）。
          // ★ [T-387] 带当前轮身份；没拿到 ⇒ 旧逻辑。
          sendCancelDelete(opts.sessionId, "STOP_TURN", active.turnKey);
        } else if (!ac.signal.aborted && sawDone && !sawCancel) {
          // ★ [批 G8] 兜底: 终态帧那一路已经发过 ACK ⇒ 这里不会重发 (闸口在
          //   sendAckDoneOnce 里)。留这条是为了「终态帧在 flush 路径才到」的场合。
          sendAckDoneOnce();
        }
        // 让新一轮可以发, 即使上一轮因异常提前退出
        activeRef.current = null;
      }

      // ★ RC-6 (F3c): 流结束了但**没有终态帧** ⇒ 服务端提前关流 ⇒ 抛可识别错。
      //
      //   ⚠️ 三个排除项缺一不可 (判据在共享层 `shouldReportMissingTerminal`):
      //     · `ac.signal.aborted` —— 用户主动中止 (我们自己掐断的流);
      //     · `sawCancel`        —— 收到过取消帧 (用户按停止 / 上游早退);
      //     · `sawDone`         —— 见过轮次终态帧 (正常完成);
      //     · ★ RC-5 `sawFailed` —— 见过「续传接不回来」帧 (这一轮**接不回来了**,
      //       再重连也是白试 ⇒ 不进重连循环)。
      //   ⇒ 剩下的唯一情形 = 「服务端半路关流」⇒ 抛 `STREAM_NO_TERMINAL`,
      //     由宿主层接进**降级闭环** (保留已渲染内容 + 回落历史) ⇒ **不弹错** (G-4)。
      //
      //   ⛔ 放在 try/catch **外面** ⇒ 本地那个 catch 不会把它当「网络错误」
      //     (它会调 opts.onError ⇒ 宿主层弹错条) —— 降级**不弹错**是硬要求。
      //
      // ★ [P2-1] **排队（202）不是「没有终态帧」** ⇒ 这一轮压根没起 ⇒ 直接收工
      //   （⛔ 不许报「没有终态帧」—— 那会让宿主层弹降级/重试条，而它只是「在排队」）。
      if (sawQueued) return;
      if (
        shouldReportMissingTerminal({
          aborted: ac.signal.aborted,
          cancelled: sawCancel,
          sawTerminal: sawDone || sawFailed,
        })
      ) {
        throw new StreamEndedWithoutTerminal();
      }
    },
    [runStream],
  );

  /**
   * ★ attach —— 只读接入一条在跑的轮次 (契约 L-46 / L-49 / L-50)。
   *
   *   · 端点 `POST /yinian/sessions/:id/chat/attach` (POST 而非 GET ——
   *     GET 挂 SSE 在 nginx 上要额外配 proxy_buffering off, 易踩「挂住但不实时」)。
   *   · **不建轮次**、不写消息行、不落交付物。
   *   · 首帧恒为控制帧 `attach_ok` / `attach_failed` ⇒ 端侧**静默**处理,
   *     不给用户报错 (契约 L-50)。
   *   · ⛔ attach 只是「读」—— 收尾**不**发 ACK_DONE (那一轮不是本端发起的 ⇒ 本端没资格
   *     替它收尾; 它的发起端会自己 ACK)。
   *   · ⚠️ 但**用户按「停止」**要发 STOP_TURN (契约 L-54「任何在线端 (含只读接入端)
   *     都能中止」+ L-55(1)「中止必须掐上游那一轮」) ⇒ 见 abort()。
   */
  const attach = useCallback(
    async (opts: AttachChatStreamOptions): Promise<void> => {
      // ★ [T-040] 同 start()：本地残留的流**收掉**，不拦用户
      //   （服务端口径 = 新轮次 pre-abort 旧轮次 ⇒ 本地尾巴不算冲突）。
      supersedeLocalStreams();
      const ac = new AbortController();
      const active: ActiveStream = {
        ac,
        turnState: { userStopped: false },
        cursor: opts.cursor ?? null,
        // ★ RC-3: attach 时端侧可能已经知道 epoch ⇒ 带回去让服务端判 stale。
        epoch: opts.epoch ?? null,
        // ★ attach 只读 ⇒ 本端**不拥有**这一轮 ⇒ 收尾 ACK 走别的路径。
        //   ⚠️ 但**中止**照样能掐上游那一轮 (契约 L-54/L-55) —— 见 abort()。
        ownsTurn: false,
        // ★ [批 G13-4] 中止时要按 sessionId 发 DELETE ⇒ 记着。
        sessionId: opts.sessionId,
        // ★ [T-387] attach 的身份等 attach_ok / 响应头 ⇒ 先 null（不带 turnKey）。
        turnKey: null,
      };
      // 挂到只读槽位 ⇒ 用户按「停止」能掐掉本地读流 + 掐上游那一轮。
      attachRef.current = active;

      if (opts.signal) {
        if (opts.signal.aborted) {
          ac.abort();
        } else {
          opts.signal.addEventListener("abort", () => ac.abort());
        }
      }

      try {
        const fetchAttach = async (
          accessToken: string | null,
        ): Promise<Response> => {
          // ★ 只读接入路 (attach) 的请求头 —— 共享构造器 (RC-13 · 契约 L-28 / D3)。
          // ★ [T-044] **发请求前确保能力探测已完成**（幂等：探过就立即返回）——
          //   否则 App 刚启动的头几秒发的消息**不带**能力头 ⇒ 服务端不下发 pc_* ⇒
          //   「LLM 找不到 Claude Code 工具」（真机 2026-11-18 · PC 重启后立刻发消息）。
          await initClientCapabilities();
          const headers = buildChatStreamHeaders({
            path: "attach",
            clientId: CLIENT_ID_PC,
            authorization: accessToken,
            accept: "text/event-stream",
            // ★ 续传头 (契约 L-35 / L-47)
            //   ★ RC-3: 额外带 `X-Turn-Epoch` (有 epoch 才带)。
            resumeHeaders: buildResumeHeaders(
              opts.cursor ?? null,
              opts.epoch ?? null,
            ),
            // ★ [P3 · 2026-11-12] 端侧能力声明 (契约附录 订正 24 §3)。
            clientCapabilities: clientCapabilityHeader(),
          });
          return fetch(`${API_BASE}${ATTACH_PATH(opts.sessionId)}`, {
            method: "POST",
            headers,
            credentials: "include",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            // ⚠️ body 必须留空 (契约 L-36) —— 带内容会被当成新轮次
            body: undefined,
            signal: ac.signal,
          });
        };

        // ★ [2026-11-18 · T-039] 同上：第一次带 token + 401 自动续期
        const res = await fetchWithAuthRetry(
          (t) => fetchAttach(t),
          { label: "chat attach" },
        );
        if (!res.ok || !res.body) {
          throw new SseHttpError(
            res.status,
            `attach HTTP ${res.status} ${res.statusText}`,
          );
        }

        // ★ v2 (契约订正 17): attach 的响应头里也带 `X-Turn-Key` ——
        //   「无游标续传」时端上本来就不知道是哪一轮 (没有 attach_ok 帧可看? 有, 但
        //   attach_ok 是**控制帧**, 排在数据帧后面才到) ⇒ 响应头这条是**最早**的通道。
        const headerTurnKey = readTurnKeyHeader(res.headers);
        if (headerTurnKey) {
          console.log(`[gacode-sse] attach X-Turn-Key=${headerTurnKey}`);
          // ★ [T-387] 只读接入端按停止也要按 key 精确停 ⇒ 存进 active（见 abort()）。
          active.turnKey = headerTurnKey;
          try {
            opts.onTurnKey?.(headerTurnKey);
          } catch (e) {
            console.warn("[gacode-sse] attach onTurnKey 回调抛异常 (忽略)", e);
          }
        }

        // ★ RC-3 (契约订正 19): attach 的响应头里也带 `X-Turn-Epoch` ——
        //   端侧存下来 ⇒ 下次续传带回去 ⇒ 服务端重启过就能回 `stale_epoch`。
        const headerEpoch = readTurnEpochHeader(res.headers);
        if (headerEpoch) {
          active.epoch = headerEpoch;
          try {
            opts.onTurnEpoch?.(headerEpoch);
          } catch (e) {
            console.warn("[gacode-sse] attach onTurnEpoch 回调抛异常 (忽略)", e);
          }
        }

        await readChatSse(res.body, {
          onData: (payload, cur) => {
            if (!payload || typeof payload !== "object") return;
            // ★ [T-387] 身份兜底: 帧顶层 `turnKey`（老服务端无响应头时）。
            if (!active.turnKey) {
              const rawTk = (payload as { turnKey?: unknown }).turnKey;
              if (typeof rawTk === "string" && rawTk.trim()) active.turnKey = rawTk.trim();
            }
            // ★ [P2-2] 双发 ack —— 接入流也是该 session 的 socket ⇒ 服务端**也**推它
            //   ⇒ 同样**必须在归一之前**读（否则被「未知 type 跳过」丢掉）。
            // ★ [PC-阶段4] user 行落库事件 —— 同样必须在归一之前读。
          const created = readUserRowCreated(payload);
          if (created) {
            try {
              opts.onUserRowCreated?.(created);
            } catch (e) {
              console.warn("[gacode-sse] onUserRowCreated 回调抛异常 (忽略)", e);
            }
            return;
          }
          const ack = readUserMessageProcessed(payload);
            if (ack) {
              try {
                opts.onUserMessageProcessed?.(ack);
              } catch (e) {
                console.warn(
                  "[gacode-sse] onUserMessageProcessed 回调抛异常 (忽略)",
                  e,
                );
              }
              return;
            }
            // ★ 与发起流**同一份**归一层 (契约 L-8 ~ L-12) —— 不写第二遍。
            // ★ v2: 游标一起透出 (T-09 幂等要靠它把帧与 seq 对上)。
            opts.onChunk(normalizeChatChunk(payload as ChatChunk), cur ?? null);
          },
          onCursor: (cursor) => {
            if (!cursor) return;
            active.cursor = cursor;
            opts.onCursor?.(cursor);
          },
          onControl: (frame) => {
            // ★ [T-387] attach_ok 控制帧的 turnKey 也是身份来源（D4: 与响应头同值）。
            if (!active.turnKey && frame.type === "attach_ok" && frame.turnKey) {
              active.turnKey = frame.turnKey;
            }
            opts.onControl?.(frame);
          },
        });
      } catch (err) {
        if (ac.signal.aborted) {
          // ★ [T-040] 被新流取代 ⇒ 安静退出（不抛 UserAbortError）
          if (active.superseded) return;
          throw new UserAbortError();
        }
        const e = err instanceof Error ? err : new Error(String(err));
        if (opts.onError) opts.onError(e);
        throw e;
      } finally {
        // 释放只读槽位 —— 下一轮才能再接。
        if (attachRef.current === active) attachRef.current = null;
      }
    },
    [],
  );

  /**
   * ★ [订正 32] **建轮不建流** —— `X-Stream-Mode: none`。
   *
   *   在「一条流」常驻订阅模式下发消息用。POST /chat/stream 带
   *   `X-Stream-Mode: none` ⇒ 服务端建轮跑轮但**不返回 SSE 流**，只回
   *   JSON `200 { ok, sessionId, turnKey, terminalReason }`。
   *   帧由**常驻订阅流**（lib/chat-subscribe.ts）广播回来 ⇒ 本方法不建本地
   *   连接、不收尾 ACK、不重连。
   *
   *   ⚠️ 只接受 `message` / `image_urls` / `attached_file_ids` /
   *      `knowledge_refs` —— 与 `start` 的 body 构造一致。
   */
  const sendNoStream = useCallback(
    async (opts: UseChatStreamOptions): Promise<SendNoStreamResult> => {
      const body: Record<string, unknown> = { message: opts.message };
      if (opts.imageUrls && opts.imageUrls.length > 0) {
        body.image_urls = opts.imageUrls;
      }
      if (opts.attachedFileIds && opts.attachedFileIds.length > 0) {
        body.attached_file_ids = opts.attachedFileIds;
      }
      if (opts.knowledgeRefs && opts.knowledgeRefs.length > 0) {
        body.knowledge_refs = opts.knowledgeRefs;
      }

      // ★ [T-040 · 2026-11-18] **客户端身份** ⇒ 服务端按 (user_id, client_msg_id) 幂等去重
      //   ⇒ 重发 / 网络抖动重试**不新建** ⇒ 服务端那边**只有一条** user 行.
      //   ⚠️ 续传那条路 body 是 undefined ⇒ **天然不带** ⇒ 不会被服务端判成「重复」
      //      （续传接的是上一轮 ⇒ 命中就回 200 ⇒ 那一轮永远接不回来）.
      if (opts.clientMsgId) {
        body.client_msg_id = opts.clientMsgId;
      }

      const doFetch = async (token: string | null): Promise<Response> => {
        // ★ [T-044] **发请求前确保能力探测已完成**（幂等：探过就立即返回）——
        //   否则 App 刚启动的头几秒发的消息**不带**能力头 ⇒ 服务端不下发 pc_* ⇒
        //   「LLM 找不到 Claude Code 工具」（真机 2026-11-18 · PC 重启后立刻发消息）。
        await initClientCapabilities();
        const headers = buildChatStreamHeaders({
          path: "start",
          clientId: CLIENT_ID_PC,
          authorization: token,
          accept: "application/json",
          clientCapabilities: clientCapabilityHeader(),
        });
        // ⛔ 建轮不建流：告诉服务端「这一轮只跑，不另开 SSE 响应（帧走常驻订阅）」
        headers["X-Stream-Mode"] = "none";
        return fetch(`${API_BASE}${STREAM_PATH(opts.sessionId)}`, {
          method: "POST",
          headers,
          credentials: "include",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          body: JSON.stringify(body),
        });
      };

      // ★ [2026-11-18 · T-039] 同上：第一次带 token + 401 自动续期
      const res = await fetchWithAuthRetry((t) => doFetch(t), {
        label: "chat/stream none",
      });
      if (!res.ok) {
        throw new SseHttpError(res.status, `chat/stream none HTTP ${res.status}`);
      }
      // ★ [P2-1 · 2026-11-17] 应答体（两种形状）：
      //   · 200 `{ok:true, sessionId, turnKey, terminalReason, disposition:'started'}`
      //     ⇒ 这一轮**已经起了**；
      //   · 202 `{ok:true, queued:true, disposition:'queued', eventId, acceptedAt,
      //          inboxId, seq, content, attachments}`
      //     ⇒ 这条**进了会话收件箱**（排队中）⇒ 这一轮**没有被发起**。
      const raw = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const data =
        (raw && (raw.data as Record<string, unknown>)) || raw || {};
      // ⚠️ **优先读 `disposition`**（服务端明说这条消息去了哪）；
      //   读不到（老服务端）⇒ null ⇒ 调用方落回老启发式。
      const disposition = readDisposition(data) ?? readDisposition(raw);
      const turnKey =
        typeof data.turnKey === "string"
          ? data.turnKey
          : typeof raw.turnKey === "string"
            ? raw.turnKey
            : null;
      const inboxId =
        data.inboxId != null ? String(data.inboxId) : raw.inboxId != null ? String(raw.inboxId) : null;
      return {
        ok: !!(data.ok ?? raw.ok),
        turnKey,
        disposition,
        inboxId,
      };
    },
    [],
  );

  return useMemo<ChatStreamHandle>(
    () => ({ start, attach, sendNoStream, abort }),
    [start, attach, sendNoStream, abort],
  );
}

/**
 * SseHttpError —— 带 HTTP 状态码的流错误。
 *
 * 为什么要单独一个类: 重连决策需要区分「请求本身不合法 (4xx, 重试没用)」
 * 与「连接断了 (可重试)」。`request()` 那套把状态码吞了, 这里自己带。
 *
 * ★ RC-12: 再带一个**机器可读码** (`code`) —— 「这一轮正在另一台设备上跑」
 *   (409 TURN_ALREADY_RUNNING) 只有码能认 (⛔ 不靠 message 文本匹配)。
 *   `decidedBy` 也带上来 ⇒ 审批 409 能被区分开 (断言 RC-W23)。
 */
export class SseHttpError extends Error {
  readonly status: number;
  /** 机器可读错误码 (如 `TURN_ALREADY_RUNNING`); 没有 ⇒ null。 */
  readonly code: string | null;
  /** 409 时: 谁先裁决了 (web | pc | android); 没有 ⇒ null。 */
  readonly decidedBy: string | null;
  /** 原始响应体 (诊断用); 没有 ⇒ null。 */
  readonly body: unknown;
  constructor(
    status: number,
    message: string,
    extra?: { code?: string | null; decidedBy?: string | null; body?: unknown },
  ) {
    super(message);
    this.name = "SseHttpError";
    this.status = status;
    this.code = extra?.code ?? null;
    this.decidedBy = extra?.decidedBy ?? null;
    this.body = extra?.body ?? null;
  }
}

/** 退避等待 (ms)。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// =========================================================================
// 备注 (不是 doc, 是 dev 备忘):
//
// **为什么 fetch + ReadableStream 而不是 EventSource**
//   EventSource 不支持 POST body, 也没法传 signal abort (后者 2025 年浏览器已支持,
//   但 1) Electron 默认 Chromium 版本可能落后, 2) POST 必须用 fetch).
//   read 是直接受信号控制, 失败模式更可控。
//   跟 web api.ts 一致走 fetch + ReadableStream, 跨端共用同一套契约。
//
// **为什么不引 react-query (useChatStream 不接 useMutation)**
//   流式不是 fire-and-forget:  累积 chunk 状态属于组件级 useState, 不入查询缓存。
//   把 start/abort 暴露在 hook 而不是 useMutation, 让组件在 streaming 中正常
//   维护自己的 ref/useState, 终止/重发入口更直观。
// =========================================================================
