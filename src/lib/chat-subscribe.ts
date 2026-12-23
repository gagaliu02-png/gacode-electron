/**
 * lib/chat-subscribe.ts — 订正 32 · 会话级「一条流」常驻订阅
 *
 * 服务器 unified-api ≥ f420235 提供：
 *   `GET /yinian/sessions/:id/chat/subscribe` —— 常驻订阅流。
 *
 * ## 与 useChatStream（lib/chat-stream.ts）的本质差别
 *
 *   · useChatStream.start()   =「一轮一连接」—— 发消息建一条流，跑完（收到终态+ACK）就断；
 *                               下一条消息重新建一条。attach 同理（接一条在跑的轮就收回）。
 *   · **subscribe（本文件）** =「一条流常驻」—— 进会话页建一条，**跨轮存活**：
 *       - 用户自己发的轮（POST /chat/stream 带 `X-Stream-Mode: none`，帧从这条常驻流回来）；
 *       - 服务端起的后台回报轮（订正 30，帧也广播到这条常驻流）。
 *     轮次终态（done / cancelled）收到**不下线**，继续等下一轮。
 *
 * ## 游标（断线/离开再回来，内容一段不丢）
 *
 *   `Last-Event-ID: <seq>` —— seq 是 per-session 单调（服务端 seqAllocator + 帧日志双保险，
 *   进程重启仍连续）。重连时带回上次最后收到的 seq ⇒ 服务端从帧日志回放 `seq > 游标` 的缺口，
 *   再转 live。无游标/非法 ⇒ 只 live 不回放（历史由端侧 history 接口兜底）。
 *
 * ## 四个停止时刻（契约订正 32 §2.3）
 *
 *   ① 客户端离开会话/关页 → `abort()` → 关 socket；
 *   ② 断线但 socket 残留 → close 事件 + 服务端闲置 TTL（15min）双保险；
 *   ③ 闲置超时 → 服务端回收（端侧收到 EOF，下次进去重建即可）；
 *   ④ 服务器重启 → 全部断，端侧重连 + 游标补帧 + history 兜底。
 *
 * ## 降级
 *
 *   ⛔ 不删任何老逻辑。这里**只**新增一条常驻流；老发起流 / attach / turn_started 全部保留。
 *   调用方用 feature 开关决定走哪条（服务端回滚或 subscribe 404 时退回老路径）。
 *
 * ⛔ 只动本文件 + ChatDetail 少量接线；不碰 shared 零件（readChatSse / buildChatStreamHeaders
 *    / client-id / cancel 已就绪）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
// ★ [2026-11-18 · T-039] 401 续期统一走 `sse/auth-retry.ts`
import { fetchWithAuthRetry, AuthExpiredError } from "./auth-retry";
import {
  normalizeChatChunk,
  readChatSse,
  isValidEventCursor,
} from "./chat-sse";
import { buildChatStreamHeaders, CLIENT_ID_PC } from "./sse/client-id";
import { clientCapabilityHeader } from "./client-capabilities";
// ★ [P2-1/P2-2 · 2026-11-17] 服务端「消息去向」+「会话级 ack」的**唯一判据**。
import {
  readUserMessageProcessed,
  readUserRowCreated,
  type UserMessageProcessedEvent,
  type UserRowCreatedEvent,
} from "./session-events";
// ★ [P2-4′ · 2026-11-17] 看门狗的**分级 + 休眠抑制**（判据在 `lib/sse-reconnect.ts`）。
import { createSseWatchdog } from "./sse-reconnect";
import { readP2Flags } from "./p2-features";
import type { ChatChunk } from "./cancel";
import type { AttachControlFrame } from "./chat-sse";

const API_BASE = "https://www.gaga.sale/api/v1";
const SUBSCRIBE_PATH = (id: string) => `/yinian/sessions/${id}/chat/subscribe`;

/** 常驻订阅的参数。 */
export interface PersistentSubscribeOptions {
  sessionId: string;
  /**
   * 上次记下的游标（`Last-Event-ID`）。有 ⇒ 回放缺口；无/非法 ⇒ 只 live。
   * ⛔ 非法游标**绝不**发出去 —— `buildResumeHeaders` 内部已按「无游标」降级。
   */
  cursor?: string | null;
  /** 组件卸载 / 切会话 → abort。 */
  signal?: AbortSignal;
  /** 每帧（含控制帧）。`rowPrefix` 固定 "attach"（常驻观众，类似 attach 的渲染语义）。 */
  onChunk: (chunk: ChatChunk, cursor: string | null) => void;
  /** 控制帧（attach_ok / attach_failed —— 若有；subscribed 已由内部处理）。 */
  onControl?: (frame: AttachControlFrame | { type: "subscribed" }) => void;
  /** 游标推进（端侧把它落盘，下次重连带回）。 */
  onCursor?: (cursor: string) => void;
  /** 错误（非用户中止）。 */
  onError?: (err: Error) => void;
  /** 连接建立成功（首帧 subscribed 到达）。 */
  onOpen?: () => void;
  /**
   * ★ [P2-2 · 2026-11-17] **双发 ack 的第二次告知**（「那条排队消息已被处理」）。
   *
   *   ⚠️ 服务端把这一帧写给该 session 的**全部** socket（发起流 / 续传 / 只读接入 /
   *   **常驻订阅**）⇒ 常驻订阅这条路**必须**消费它（发起流那条在 `chat-stream.ts`）。
   *
   *   ⚠️ 这一帧会被 `normalizeChatChunk` 的「未知 type 跳过」规则**丢掉**
   *   ⇒ **必须在归一之前读**（见下面 `onData`）。
   */
  onUserMessageProcessed?: (ev: UserMessageProcessedEvent) => void;
  /**
   * ★ [PC-阶段4 · 2026-12-07] **新轮 user 行刚落库**（服务端 `user_row_created`）。
   *
   *   端侧按 `clientMsgId` 与乐观行做 upsert（原地顶替，不删不插）。
   *   ⚠️ 老服务端不发 ⇒ 回调不触发 ⇒ 走现有 history 认亲兜底，行为不变。
   *   ⚠️ 与 ack 一样**必须在归一之前读**（它不是富事件）。
   */
  onUserRowCreated?: (ev: UserRowCreatedEvent) => void;
}

export interface UsePersistentSubscribeResult {
  start: (opts: PersistentSubscribeOptions) => Promise<void>;
  abort: (reason?: "user" | "navigate") => void;
}

/**
 * ★ [T-447] 瞬断重连预算（**仅在「连续失败且从未连上」期间累计**）。
 *
 *   · 退避：1s → 2s → 4s → 8s → 16s → 30s（封顶）；
 *     每次失败累加，成功连上（收到 subscribed / 首次成功读流字节）后 **attempt 清零**
 *     ⇒ 「断一次网就永久判死」的病根去掉（旧口径：MAX_RECONNECT=3、≈14s、成功不清零）。
 *   · 确定性拒绝（HTTP 404/409 = 服务端不支持、401 续期失败）**不重试**，立刻 onError。
 *   · `ac.signal.aborted` 仍然直接 return 不重连。
 *
 *   ⚠️ 抽成纯函数（`nextSubscribeBackoffMs` / `shouldGiveUpReconnect`）⇒ node 测试可直接跑。
 */
export const SUBSCRIBE_BACKOFF_INITIAL_MS = 1000;
export const SUBSCRIBE_BACKOFF_MAX_MS = 30_000;
/**
 * 连续失败（从未连着）的重试预算：最多连续失败这么多次后放弃（onError）。
 * 退避序列 1,2,4,8,16,30,30,30,30 s ⇒ 总窗口 ≈ 151s（≈2.5 分钟）。
 */
export const SUBSCRIBE_MAX_FAILURES = 10;

/**
 * 第 `attempt` 次失败（0 起）后的退避时长（ms）。
 * `attempt=0 ⇒ 1s, 1 ⇒ 2s, 2 ⇒ 4s, 3 ⇒ 8s, 4 ⇒ 16s, 5+ ⇒ 30s`（封顶）。
 */
export function nextSubscribeBackoffMs(attempt: number): number {
  return Math.min(SUBSCRIBE_BACKOFF_MAX_MS, 1000 * 2 ** attempt);
}

/** 连续失败 `attempt` 次（0 起）后是否放弃重连。 */
export function shouldGiveUpReconnect(attempt: number): boolean {
  return attempt >= SUBSCRIBE_MAX_FAILURES - 1;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 会话级常驻订阅流。
 *
 * 用法（在会话页的 effect 里）：
 * ```
 * const sub = usePersistentSubscribe();
 * useEffect(() => {
 *   sub.start({ sessionId: chatId, cursor, onChunk, onCursor });
 *   return () => sub.abort("navigate");
 * }, [chatId]);
 * ```
 */
export function usePersistentSubscribe(): UsePersistentSubscribeResult {
  const acRef = useRef<AbortController | null>(null);
  const [connected, setConnected] = useState(false);

  const abort = useCallback((_reason: "user" | "navigate" = "navigate") => {
    acRef.current?.abort();
    acRef.current = null;
    setConnected(false);
  }, []);

  const start = useCallback(
    async (opts: PersistentSubscribeOptions): Promise<void> => {
      // 已有常驻流 ⇒ 先收回（切会话时旧流不能挂着）。
      acRef.current?.abort();

      const ac = new AbortController();
      acRef.current = ac;
      if (opts.signal) {
        if (opts.signal.aborted) ac.abort();
        else opts.signal.addEventListener("abort", () => ac.abort(), { once: true });
      }

      // ⛔ 游标作为**循环变量**，重连时用最新值（闭包捕获的 opts 不会更新）。
      let cursor: string | null = isValidEventCursor(opts.cursor)
        ? opts.cursor
        : null;

      const fetchSubscribe = async (
        token: string | null,
        resumeCursor: string | null,
      ): Promise<Response> => {
        const base = buildChatStreamHeaders({
          path: "attach",
          clientId: CLIENT_ID_PC,
          authorization: token,
          accept: "text/event-stream",
          clientCapabilities: clientCapabilityHeader(),
        });
        delete base["Content-Type"];
        // ⛔ 订阅的回放头是 `Last-Event-ID`（有合法游标才带）。无游标 ⇒ **一个都不带**：
        //   订阅无游标 = 只 live（不进老服务端的「X-Resume-Turn 接回在跑轮次」分支）。
        if (resumeCursor) base["Last-Event-ID"] = resumeCursor;
        return fetch(`${API_BASE}${SUBSCRIBE_PATH(opts.sessionId)}`, {
          method: "GET",
          headers: base,
          credentials: "include",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: ac.signal,
        });
      };

      let attempt = 0;
      // 见过 subscribed 首帧吗 —— 用它触发 onOpen（连接真的建立、开始收帧了）。
      let opened = false;

      // ★ [P2-4′ · 2026-11-17] **分级 + 休眠抑制**看门狗（PM 拍板：新路就是默认路）。
      //
      //   ## 为什么这条流也要看门狗
      //
      //     常驻订阅是 PC 的**默认**通路（订正 32）⇒ 它要是静默死掉，界面就再也不更新
      //     （而 socket 不一定给 EOF —— 半开连接会让页面「看着正常、其实收不到帧」）。
      //
      //   ## 为什么不会误杀
      //
      //     服务端每 ≤5s 发一条 `: keepalive` ⇒ **字节**口径 ⇒ 健康的流永远有动静。
      //     ⚠️ 只看「帧」就完了 —— keepalive 是**注释帧** ⇒ 解析器直接跳过 ⇒
      //     「一直有流量」会被误判成「停滞」⇒ 误报「网络失败」。
      //
      //   ## 判死之后
      //
      //     掐掉当前连接 ⇒ 读流抛错 ⇒ 走下面的退避重连（**带游标** ⇒ 补帧不丢）。
      const p2 = readP2Flags();
      let currentBody: ReadableStream<Uint8Array> | null = null;
      const watchdog = createSseWatchdog({
        graded: p2.watchdogGraded,
        sleepSuppression: p2.watchdogSleepSuppression,
        judgeDead: p2.watchdogJudgeDead,
        isActive: () => !ac.signal.aborted,
        onWarn: (info) => {
          if (info.reason === "suspended") {
            console.warn(
              `[订正32] 常驻订阅疑似休眠/挂起 (档位 ${info.grade}, 阈值 ${Math.round(info.thresholdMs / 1000)}s) ⇒ 重新武装, 不判死`,
            );
            return;
          }
          console.warn(
            `[订正32] 常驻订阅静默 ${Math.round(info.idleMs / 1000)}s (档位 ${info.grade}) ⇒ 继续等`,
          );
        },
        onTimeout: (idle) => {
          console.warn(
            `[订正32] 常驻订阅 ${Math.round(idle / 1000)}s 无字节 ⇒ 掐流重连`,
          );
          try {
            currentBody?.cancel();
          } catch {
            /* ignore */
          }
        },
      });
      watchdog.arm();

      try {
        for (;;) {
          if (ac.signal.aborted) return;

          let res: Response;
          try {
            // ★ [2026-11-18 · T-039] 第一次就带当前 token + 401 自动续期重试
            //   （旧写法 `fetchSubscribe(null)` 起手 ⇒ 不带 Authorization ⇒ 靠 cookie
            //    ⇒ 闲置后第一条订阅必然 401）。
            res = await fetchWithAuthRetry((t) => fetchSubscribe(t, cursor), {
              label: "chat subscribe",
              // ⚠️ 常驻订阅续期失败 ⇒ **停掉重连**（别把「登录过期」当成网络抖动无限重试）
              clearOnExpired: false,
            });
          } catch (err) {
            if (ac.signal.aborted) return;
            if (err instanceof AuthExpiredError) {
              // ⛔ 401 续期失败 = 确定性拒绝 ⇒ 立刻 onError，不重试。
              opts.onError?.(err);
              return;
            }
            if (shouldGiveUpReconnect(attempt)) {
              opts.onError?.(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            await delay(nextSubscribeBackoffMs(attempt));
            attempt += 1;
            continue;
          }

          // ⛔ 服务端老版本（无 subscribe 端点 / v2 未开）⇒ 端侧降级：
          //   关掉常驻 flow，靠 onError 让调用方回落老路径（attach / turn_started）。不重连。
          if (res.status === 404 || res.status === 409) {
            opts.onError?.(
              new Error(
                `subscribe 不可用 (HTTP ${res.status}) —— 回落老路径 (attach/turn_started)`,
              ),
            );
            return;
          }
          if (!res.ok || !res.body) {
            if (shouldGiveUpReconnect(attempt)) {
              opts.onError?.(new Error(`subscribe HTTP ${res.status}`));
              return;
            }
            await delay(nextSubscribeBackoffMs(attempt));
            attempt += 1;
            continue;
          }

          // 读流：常驻收帧；EOF（断线 / 闲置回收 / 主动 close）→ 记游标，退避重连。
          //
          // ⚠️ 读流**可能抛**（网络断 / 看门狗掐流）⇒ 这里必须**接住**
          //   （以前没接 ⇒ 抛出去就是 unhandled rejection ⇒ 整条常驻流静默死掉）。
          let readResult: { cursor: string | null } = { cursor: null };
          // ★ [P2-4′] 看门狗判死时要掐的就是这条 body ⇒ 记着它。
          currentBody = res.body;
          try {
            readResult = await readChatSse(res.body, {
              onData: (payload, cur) => {
                if (!payload || typeof payload !== "object") return;
                // ★ [T-447] 收到了帧 ⇒ 这条连接**真的通了** ⇒ 连续失败计数清零
                //   （断一次网 14 秒就永久判死的老口径病根）。subscribed 控制帧也从这里进来。
                attempt = 0;
                if (cur) cursor = cur;
                // ★ [P2-2] **双发 ack 必须在归一之前读** ——
                //   `user_message_processed` 不是富事件 ⇒ 归一层的「未知 type 跳过」
                //   会把它**丢掉** ⇒ 读晚了就永远收不到。
                //   这一帧**只有** ack（没有 content / done）⇒ 消费掉，不喂渲染层。
                // ★ [PC-阶段4 · 2026-12-07] user 行落库 —— 同样**必须在归一之前读**。
                const created = readUserRowCreated(payload);
                if (created) {
                  try {
                    opts.onUserRowCreated?.(created);
                  } catch (err) {
                    console.warn("[订正32] onUserRowCreated 抛异常 (忽略)", err);
                  }
                  return;
                }
                const ack = readUserMessageProcessed(payload);
                if (ack) {
                  try {
                    opts.onUserMessageProcessed?.(ack);
                  } catch (err) {
                    console.warn("[订正32] onUserMessageProcessed 抛异常 (忽略)", err);
                  }
                  return;
                }
                // ★ `subscribed` 是**控制帧**（服务端 writeControl 发的），但 PC 的
                //   `parseAttachControl` 只认 attach_ok/attach_failed ⇒ 它从 onData 进来。
                //   认出它 = 连接真正建立（回放已发完 / 开始 live）⇒ 触发 onOpen。
                const isSubscribed =
                  (payload as Record<string, unknown>).type === "subscribed";
                if (isSubscribed) {
                  if (!opened) {
                    opened = true;
                    setConnected(true);
                    opts.onOpen?.();
                  }
                  return; // ⛔ 控制帧不喂给渲染层（没有内容）
                }
                // ⛔ 常驻观众**不拥有**任何一轮 ⇒ onChunk 走 attach 的渲染语义（rowPrefix "attach"）。
                opts.onChunk(normalizeChatChunk(payload as ChatChunk), cur ?? null);
              },
              onControl: (frame) => opts.onControl?.(frame),
              onCursor: (c) => {
                if (!c) return;
                cursor = c; // 本文件本地游标，重连带回
                opts.onCursor?.(c);
              },
              // ★ [P2-4′] **字节**口径的活跃度 ⇒ 看门狗重新计时。
              //   ⚠️ 服务端每 ≤5s 一条 `: keepalive` **注释帧** ⇒ 解析器跳过它
              //   ⇒ 只看「帧」会把「一直有流量」误判成停滞 ⇒ 必须按字节计时。
              onBytes: () => watchdog.notifyBytes(),
            });
          } catch (err) {
            if (ac.signal.aborted) return;
            console.warn("[订正32] 常驻订阅读流出错 ⇒ 退避重连:", err);
            if (shouldGiveUpReconnect(attempt)) {
              opts.onError?.(
                err instanceof Error ? err : new Error(String(err)),
              );
              return;
            }
            await delay(nextSubscribeBackoffMs(attempt));
            attempt += 1;
            continue;
          }
          if (readResult.cursor) cursor = readResult.cursor;
          currentBody = null;

          // 用户退出 / 组件卸载 ⇒ 不重连。
          if (ac.signal.aborted) return;
          if (shouldGiveUpReconnect(attempt)) {
            opts.onError?.(new Error("subscribe 连接多次中断，已停止重连"));
            return;
          }
          await delay(nextSubscribeBackoffMs(attempt));
          attempt += 1;
        }
      } finally {
        watchdog.disarm();
      }
    },
    [],
  );

  return { start, abort };
}
