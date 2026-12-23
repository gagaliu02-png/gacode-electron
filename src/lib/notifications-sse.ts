/**
 * lib/notifications-sse.ts — 阶段 4 通知 SSE 客户端 (fetch 版)
 *
 * 直接连 unified-api `GET /api/v1/notifications/stream` (事件源)。
 *
 * ---------------------------------------------------------------------------
 * 2026-10-26 (C 域收口批) 改动 —— 逐条对标 docs/align-c-profile-notify.md
 * ---------------------------------------------------------------------------
 *   - **C4-04 / C4-06**：`EventSource` → `fetch` + `Authorization: Bearer` 头 +
 *     手写 SSE 帧解析 + `Last-Event-ID` 续传。
 *     为什么：`EventSource` **不能带自定义请求头**，后端 `requireAuth` 只读
 *     `Authorization` 头 ⇒ PC 之前只能把 token 拼在 `?token=` query 上
 *     (会进 nginx access log)，而且**带不了 `Last-Event-ID`** ⇒ 断流期间
 *     漏掉的通知永远收不到。
 *     帧解析 / 重连策略**逐字抄** web
 *     `gacode-web/src/lib/notification-stream.ts`
 *     (SseFrameParser:59-85 / parseSseFrame:88-103 /
 *      parseNotificationEvent:117-135 / createNotificationStream:327-453)。
 *   - **C4-10**：body 为空时不再丢弃，走 `notificationSummary()` 的按 type
 *     兜底 (日程到点了 / 定时任务已产出结果 / 你有一条新通知)。
 *   - **C4-13**：弹 Windows Toast 前查 `loadNotificationPrefs()` ——
 *     「启用通知」+「桌面通知」两个开关是**硬前置条件**
 *     (跟 web `showSiteNotification` 的 `isEnabled()` 语义一致)。
 *   - **C4-09**：窗口在前台时**不弹**系统通知 (主进程 `isWindowFocused()` 桥)。
 *     ⚠️ 不用 renderer 的 `document.hidden` —— Electron 窗口最小化时
 *     `document.visibilityState` 仍可能是 `visible`。
 *     ⚠️ 现行代码里这个焦点判断只对 `notification` 帧（③）成立；`turn_started`
 *        帧（AppShell 里的 Toast）不看窗口焦点。以代码为准。
 *   - **C4-11**：通知带上点击落点 `target`；用户点了 Windows Toast →
 *     主进程恢复窗口 + 聚焦 + 推回 renderer → 这里跳 React Router 路由。
 *
 * ---------------------------------------------------------------------------
 * 行为
 * ---------------------------------------------------------------------------
 *   - 收到 `{type:"notification", notification:{...}}` 时:
 *     ① queryClient.invalidateQueries({queryKey:["notifications"]}) 全部刷新
 *       (unread badge / 列表页同步)
 *     ② [T-448] type='assistant_reply' ⇒ `dispatchSessionHint` 广播
 *       `{sessionId, notificationId}` ⇒ AppShell 点亮该会话的黄色未读点
 *       （⛔ 不弹 Toast、⛔ 不标已读、⛔ 不调接口）
 *     ③ 应用内 toast (受「启用通知」+「应用内提示」开关约束)
 *     ④ window.gacode?.notificationSSESend({title,body,target}) 推主进程弹
 *       Windows Toast (受「启用通知」+「桌面通知」开关 + 窗口焦点约束)
 *
 *   - 自动重连: exponential backoff (1s → 30s 上限) —— 跟 web 一致
 *   - 401: 先试 `tryRefreshAccessToken()` 主动换 token (PC 独有能力);
 *     换不到 → 等 15s 再连 (web 的保守策略 —— web 没有 refresh token 能力)
 *   - watchdog: 按字节计活跃度，分级阶梯 15s/30s/60s warn、**120s 才判死**
 *     （见 lib/sse-reconnect.ts 的 SSE_WATCHDOG_GRADES_MS），主动 abort + 重连
 *   - 关闭: unmount 清理, 避免 leak
 *
 * ---------------------------------------------------------------------------
 * 2026-11-15 (订正 30 · 观众侧) 改动 —— 新帧 `type: "turn_started"`
 * ---------------------------------------------------------------------------
 *   后台任务回报到达时**服务端自己起一轮** ⇒ 端侧**只当观众**（端侧不再起轮）。
 *   通知流里因此多一个新帧:
 *
 *     data: {"type":"turn_started","turnStarted":{
 *             "sessionId":"<会话id>", "inboxId":"<收件箱那封信的id>",
 *             "jobId":"<后台作业id，可为空字符串>", "reason":"work_unit_result"}}
 *
 *   · ⚠️ **信号帧不带 `id:` 行** ⇒ `if (frame.id) lastEventId = frame.id`
 *     自然**不推进游标** —— 这一行**不许改**（契约订正 30 §1.1 / §4）。
 *   · ⛔ **必须用新 type `turn_started`** —— **不得复用 `work_unit_result`**:
 *     旧端已经把它理解成「起轮指令」⇒ 复用 ⇒ **旧端会起轮 ⇒ 双份**。
 *     新 type 旧端不认 ⇒ 走 `unknown` 兜底 ⇒ **老端不崩、不双份**（§1.2 铁律 1）。
 *   · ⛔ **端侧不许起轮**（不许用 work_unit_ref 发起 chat/stream）⇒ 服务端起好了
 *     （§1.2 铁律 2）。
 *   · ⛔ **端侧不插本地气泡**（服务端已经写了 user 行 ⇒ 本地再插 ⇒ 刷新后重复）
 *     + **端侧不碰报告正文**（端侧只传 id）（§4）。
 *   ⇒ 端侧只做两件事: ① 提示/自动 attach ② 让用户看到。
 *     「按 sessionId 派给对应会话页」由上层回调 (`onTurnStarted`) 接 (§2.2)。
 *
 * 用法: AuthProvider 内部已经 registerSseAuthAccessor(), 在 App.tsx 挂这个
 * 组件即可, 仅在已登录时连。
 */

import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "./auth";
import {
  getAccessTokenForSse,
  getNotificationStreamUrl,
  loadNotificationPrefs,
} from "./api";
import {
  normalizeNotification,
  notificationPresentation,
  notificationSummary,
  notificationTarget,
  type NotificationItem,
} from "./notifications";
import { tryRefreshAccessToken } from "./auth-refresh";
import { useToast } from "../components/ui/Toast";
// ★ [T-448] 普通回复通知（type='assistant_reply'）⇒ 侧栏会话黄色未读点。
//   ⚠️ 只允许 import **零依赖**模块（本文件被既有断言按固定依赖链加载）:
//     · notification-hints.ts 零运行时 import;
//     · turn-started.ts 只有 type import（编译后无运行时依赖）。
import { hintSessionIdFromNotification } from "./notification-hints";
import { dispatchSessionHint } from "./turn-started";
// ⚠️ 2026-10-28 · 契约 §14.5 P2 —— 退避 / watchdog 的「同一实现」在
//   `lib/sse-reconnect.ts` (会话流 `lib/sse.ts` 也从那儿取) ⇒ 本文件不再
//   自己写一遍 `Math.min(backoff * 2, ...)` / `Date.now() - lastEventAt`。
import {
  createSseBackoff,
  createSseWatchdog,
} from "./sse-reconnect";
// ★ [P2-4′ · 2026-11-17] 看门狗的**分级 + 休眠抑制**开关（PM 拍板：新路就是默认路）。
import { readP2Flags } from "./p2-features";

/** 401 且换不到新 token → 等多久再连 (web notification-stream.ts:394)。 */
const UNAUTHORIZED_RETRY_MS = 15_000;
/** 拿不到 token → 等多久再看 (web notification-stream.ts:372)。 */
const NO_TOKEN_RETRY_MS = 5_000;
/** 系统通知正文截断长度 (web webNotifications.ts:196)。 */
const NOTIFICATION_BODY_MAX_LEN = 100;

// =========================================================================
// SSE 帧解析 (纯函数 —— 跟 web notification-stream.ts:45-135 同款)
// =========================================================================

/** 一个 SSE 帧解析后的结果。 */
export interface SseFrame {
  /** `id:` 行 —— 续传用 (Last-Event-ID)。 */
  id: string | null;
  /** `data:` 行拼起来的内容 (多行 data 用 \n 连)。 */
  data: string;
}

/**
 * SseFrameParser —— 增量 SSE 帧解析器。
 *
 * SSE 帧以**空行**分隔; `:` 开头是注释 (心跳), 忽略。
 * 数据可能被网络切成任意片段 → 所以是增量喂 + 状态机, 不是一次性 split。
 */
export class SseFrameParser {
  private buffer = "";

  /** 喂一段新到的文本, 返回本次**完整**的帧。 */
  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    // 帧分隔符: \n\n (也兼容 \r\n\r\n)
    let sep = this.buffer.indexOf("\n\n");
    while (sep !== -1) {
      const raw = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      const frame = parseSseFrame(raw);
      if (frame) frames.push(frame);
      sep = this.buffer.indexOf("\n\n");
    }
    return frames;
  }

  /** 冲刷残余 (连接断开时调用) —— 返回最后一段不完整的帧 (没有就 null)。 */
  flush(): SseFrame | null {
    const raw = this.buffer.trim();
    this.buffer = "";
    if (!raw) return null;
    return parseSseFrame(raw);
  }
}

/** 解析单个 SSE 帧的文本。 */
export function parseSseFrame(raw: string): SseFrame | null {
  let id: string | null = null;
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) continue;
    if (trimmed.startsWith(":")) continue; // 注释 / 心跳
    const colon = trimmed.indexOf(":");
    const field = colon === -1 ? trimmed : trimmed.slice(0, colon);
    const value = colon === -1 ? "" : trimmed.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }
  if (id === null && dataLines.length === 0) return null;
  return { id, data: dataLines.join("\n") };
}

/**
 * turn_started 帧的载荷 (契约订正 30 §1.1)。
 *
 * ⚠️ **必须用新 type `turn_started`** —— ⛔ **不得复用 `work_unit_result`**
 *   (旧端已经把它理解成「起轮指令」⇒ 复用 ⇒ **旧端会起轮 ⇒ 双份**)。
 */
export interface TurnStartedInfo {
  /** 这一轮在哪个会话里 —— **必填**（没有它就没法路由 ⇒ 帧作废）。 */
  sessionId: string;
  /** 后台任务回报那封信的 id (收件箱行 id)。 */
  inboxId: string;
  /** 后台作业 id —— 未知时是**空字符串**（不是 null/undefined）。 */
  jobId: string;
  /**
   * 起轮原因 —— 服务端下发实际 kind：
   *   `work_unit_result` / `agent_message` / `cron` / 未知(兼容保留)。
   *
   * ⛔ `agent_message` 是普通 agent 协作/失败提示，**不触发**后台任务横幅。
   */
  reason: string;
}

/** SSE data 帧的载荷。 */
export interface NotificationStreamEvent {
  type: "connected" | "notification" | "turn_started" | "unknown";
  notification?: NotificationItem;
  /** ★ [订正 30] 新帧「服务端起轮了」的载荷 (只有 `type === "turn_started"` 才有)。 */
  turnStarted?: TurnStartedInfo;
}

/**
 * normalizeTurnStarted — 把帧里的 `turnStarted` 归一成 `TurnStartedInfo`。
 *
 * ⛔ **形状不对 ⇒ null**（**不抛异常**）—— 端侧拿到一个看不懂的帧就跳过，
 *   绝不能因为一个坏帧把整条通知流搞崩（契约 §4.5「不要让未知 type 崩掉」）。
 *
 * ⚠️ 字段一律**补成字符串**（`jobId` 未知时是**空字符串** —— 契约 §1.1 表格）;
 *   `sessionId` 是**必填** —— 没有它没法路由 ⇒ 当这个帧不存在。
 */
export function normalizeTurnStarted(raw: unknown): TurnStartedInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const sessionId = typeof o.sessionId === "string" ? o.sessionId : "";
  if (!sessionId) return null;
  return {
    sessionId,
    inboxId: typeof o.inboxId === "string" ? o.inboxId : "",
    jobId: typeof o.jobId === "string" ? o.jobId : "",
    reason: typeof o.reason === "string" ? o.reason : "",
  };
}

/**
 * parseNotificationEvent — 把 SSE `data:` 的 JSON 解成事件。
 *
 * 后端帧: `{"type":"notification","notification":{...Prisma 行...}}`
 * 建连帧: `{"type":"connected"}`
 * 起轮帧: `{"type":"turn_started","turnStarted":{...}}` (契约订正 30 §1.1)
 */
export function parseNotificationEvent(data: string): NotificationStreamEvent {
  if (!data) return { type: "unknown" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return { type: "unknown" };
  }
  if (!parsed || typeof parsed !== "object") return { type: "unknown" };
  const obj = parsed as Record<string, unknown>;
  if (obj.type === "connected") return { type: "connected" };
  if (obj.type === "notification") {
    return {
      type: "notification",
      notification: normalizeNotification(obj.notification),
    };
  }
  // ★ [订正 30 · 2026-11-15] 新帧「服务端起轮了」——
  //   ⛔ 必须是**新** type（旧端不认 ⇒ 走 unknown 兜底 ⇒ 老端不崩、不双份）。
  if (obj.type === "turn_started") {
    const turnStarted = normalizeTurnStarted(obj.turnStarted);
    // ⛔ 形状不对 ⇒ 回落 unknown 兜底（宁可跳过，也不许崩）。
    if (!turnStarted) return { type: "unknown" };
    return { type: "turn_started", turnStarted };
  }
  return { type: "unknown" };
}

// =========================================================================
// helpers
// =========================================================================

/**
 * isWindowFocused —— 问主进程「窗口现在是不是在前台」。
 *
 * 主进程 `gacode:is-focused` → `!mainWindow.isMinimized() && mainWindow.isFocused()`。
 * 桥不存在 (纯 web 调试 / 老 preload) → 当作**不在前台** → 照旧弹通知。
 */
async function isWindowFocused(): Promise<boolean> {
  try {
    if (!window.gacode?.isWindowFocused) return false;
    return await window.gacode.isWindowFocused();
  } catch {
    return false;
  }
}

/**
 * notificationClickTarget —— 算这条通知点了之后该去哪 (C4-11)。
 *
 * 跟 web `WebNotificationWatcher.tsx:121-130` 同口径:
 *   - 会话 / 日程 → 站内路由 path (B6 起日程也有落点了)
 *   - 外链 → http(s) URL (主进程用 shell.openExternal 打开)
 *   - 其余 → null (点了只恢复窗口, 不跳路由)
 */
function notificationClickTarget(n: NotificationItem): string | null {
  const target = notificationTarget(n);
  if (target.kind === "chat") return target.href;
  // ⚠️ B6: 日程通知的落点是**站内路由** (`/schedule/schedule/{id}`) ——
  //    不加这一行的话桌面通知点日程会拿到 null ⇒ 点不动 (B6 前日程本来就没落点)。
  if (target.kind === "schedule") return target.href;
  if (target.kind === "url") return target.url;
  return null;
}

// =========================================================================
// NotificationSSEBridge
// =========================================================================

/** NotificationSSEBridge 的入参。 */
export interface NotificationSSEBridgeProps {
  /**
   * ★ [订正 30 · 2026-11-15] 「服务端起轮了」（新帧 `type: "turn_started"`）的回调。
   *
   *   ⛔ **端侧只当观众**（契约 §1.2 铁律 2 / §4）—— 这个回调里**不许**:
   *     · 用 `work_unit_ref` 发起 chat/stream（端侧**不再起轮** ⇒ 否则双份）;
   *     · 本地插一条「（后台任务XXX已完成）」气泡（服务端已经写了 user 行
   *       ⇒ 本地再插 ⇒ 刷新后重复）;
   *     · 碰报告正文（端侧只传 id）。
   *
   *   ⇒ 上层只做两件事: ① 按 `sessionId` 派给对应会话页 ② 让用户看到。
   */
  onTurnStarted?: (info: TurnStartedInfo) => void;
}

export function NotificationSSEBridge({
  onTurnStarted,
}: NotificationSSEBridgeProps = {}) {
  const { user, accessToken } = useAuth() as ReturnType<typeof useAuth> & {
    accessToken?: string | null;
  };
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const navigate = useNavigate();
  // 跟踪 "上次事件时间" —— 分级看门狗 120s 没事件才判死（见 lib/sse-reconnect.ts）
  const lastEventAtRef = useRef<number>(Date.now());
  // ★ [订正 30] 回调的 ref 镜像 —— 上层每次渲染传新函数也不该**重连 SSE**
  //   (回调身份进了 useEffect 依赖 ⇒ 一变就断流重连 ⇒ 白白丢帧)。
  const onTurnStartedRef = useRef(onTurnStarted);
  useEffect(() => {
    onTurnStartedRef.current = onTurnStarted;
  }, [onTurnStarted]);

  // -------------------------------------------------------------------------
  // C4-11 — 用户点了 Windows Toast → 主进程推回 target → 跳站内路由
  //
  // 外链 (http/https) 由**主进程**直接 shell.openExternal 打开, 不会走到这里;
  // 这里只处理站内 path。
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!window.gacode?.onNotificationClick) return;
    const unsubscribe = window.gacode.onNotificationClick((target) => {
      if (!target || typeof target !== "string") return;
      if (target.startsWith("/")) {
        navigate(target);
        console.log(`[gacode-sse] notification click -> navigate ${target}`);
        return;
      }
      console.warn(`[gacode-sse] notification click -> unknown target "${target}"`);
    });
    return unsubscribe;
  }, [navigate]);

  useEffect(() => {
    // 未登录或 demo E2E 模式不连 (server requireAuth 会拒绝)
    if (!user) return;
    if ((window as unknown as { __GACODE_E2E__?: boolean }).__GACODE_E2E__) return;
    // access token 还没注入到 accessor 时也先等等 (AuthProvider mount 后会有)
    if (!accessToken) return;

    let cancelled = false;
    let controller: AbortController | null = null;
    let connected = false;
    let retryTimer: number | null = null;
    const backoff = createSseBackoff();
    /** C4-06 — 最近一次事件的 id, 重连时带 `Last-Event-ID` 让服务端补发。 */
    let lastEventId: string | null = null;

    // ⚠️ P2 — watchdog 的判据与算术在 `lib/sse-reconnect.ts` (会话流共用同一份)。
    // ★ [P2-4′ · 2026-11-17] 分级阶梯（15s / 30s / 60s 各 warn ⇒ 120s 才判死）
    //   + 休眠抑制（挂起/事件循环被堵 ⇒ 不判死，重新武装）。
    const p2 = readP2Flags();
    const watchdog = createSseWatchdog({
      lastEventAt: () => lastEventAtRef.current,
      isActive: () => !cancelled && connected,
      graded: p2.watchdogGraded,
      sleepSuppression: p2.watchdogSleepSuppression,
      judgeDead: p2.watchdogJudgeDead,
      onWarn: (info) => {
        // ⚠️ warn **不算错** ⇒ 只是可观测。
        if (info.reason === "suspended") {
          console.warn(
            `[gacode-sse] 通知流疑似休眠/挂起 (档位 ${info.grade}) ⇒ 重新武装, 不判死`,
          );
          return;
        }
        console.warn(
          `[gacode-sse] 通知流静默 ${Math.round(info.idleMs / 1000)}s (档位 ${info.grade}) ⇒ 继续等`,
        );
      },
      onTimeout: (idle) => {
        console.warn(
          `[gacode-sse] No event in ${Math.round(idle / 1000)}s, reconnecting`,
        );
        // abort 当前 fetch → catch 分支走退避重连
        try {
          controller?.abort();
        } catch {
          /* ignore */
        }
        controller = null;
        connected = false;
      },
    });

    const clearRetry = () => {
      if (retryTimer) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const abortCurrent = () => {
      clearRetry();
      connected = false;
      try {
        controller?.abort();
      } catch {
        /* ignore */
      }
      controller = null;
    };

    const scheduleRetry = (delay: number) => {
      if (cancelled) return;
      clearRetry();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
    };

    /**
     * ★ [订正 30 · 2026-11-15] 「服务端起轮了」这一帧的处理。
     *
     * ⛔ **端侧只当观众**（契约 §1.2 铁律 2 / §4）—— 这里**只**把载荷交上去:
     *   · **不起轮**（不许用 work_unit_ref 发起 chat/stream ⇒ 双份）;
     *   · **不插本地气泡**（服务端已经写了 user 行 ⇒ 本地再插 ⇒ 刷新后重复）;
     *   · **不碰报告正文**（端侧只传 id）。
     * ⇒ 真正干活的是上层: 按 sessionId 路由 + 自动 attach（§2.2）。
     */
    const handleTurnStarted = (info: TurnStartedInfo) => {
      // 这一帧**也是**一个事件 ⇒ 看门狗的「多久没事件」要重置。
      lastEventAtRef.current = Date.now();
      try {
        onTurnStartedRef.current?.(info);
      } catch (err) {
        // ⛔ 上层回调抛异常**不许**把整条通知流带崩（老端不崩是硬要求）。
        console.warn("[gacode-sse] onTurnStarted 回调抛异常 (忽略)", err);
      }
      console.log(
        `[gacode-sse] turn_started: session=${info.sessionId} reason=${info.reason}`,
      );
    };

    const handleIncoming = (n: NotificationItem) => {
      lastEventAtRef.current = Date.now();

      // ① 刷新所有 notifications 相关 query
      queryClient.invalidateQueries({ queryKey: ["notifications"] });

      // ★ [T-448] 普通回复通知（type='assistant_reply'）⇒ 广播「这个会话有新回复」
      //   ⇒ AppShell 点亮该会话的黄色未读点（当前正看着的会话由 AppShell 判掉）。
      //   ⛔ 这里只广播；Toast 仍由下方 ②/③ 负责（AppShell 不会为它再弹一次）。
      //   ⛔ 不动通知中心已读语义（不标已读、不调任何接口）。
      const hintedSessionId = hintSessionIdFromNotification(n);
      if (hintedSessionId) {
        dispatchSessionHint({ sessionId: hintedSessionId, notificationId: n.id });
      }

      const prefs = loadNotificationPrefs();
      const pres = notificationPresentation(n);
      // C4-10 — body 为空时用按 type 的占位文案 (notificationSummary 永不返空串)
      const body = (n.body || "").slice(0, NOTIFICATION_BODY_MAX_LEN) || notificationSummary(n);

      // ② 应用内 toast —— 立刻可见, 不依赖 Windows 通知栏
      //    受「启用通知」+「应用内提示」两个开关约束
      //
      // ★ [2026-12-07 用户拍板 A] 默认**不再**弹居中 toast：
      //   用户在电脑前看着界面时，屏幕正中弹一张卡片是打扰；真有需要提醒的消息
      //   由 ③ 的 Windows 原生横幅兜底（那条**保留**，用户明确要求保留）。
      //   ⇒ `DEFAULT_NOTIFICATION_PREFS.inAppEnabled` 已改为 false。
      //   ⚠️ 这里仍保留开关判断（不是删代码）：用户在设置里手动打开「应用内提示」
      //     仍应生效；关的是**默认值**，不是能力本身。
      if (prefs.enabled && prefs.inAppEnabled) {
        toast({
          message: `${n.title || pres.label}${body ? ` — ${body}` : ""}`,
          variant: "default",
        });
      }

      // ③ 推主进程弹 Windows Toast
      //    C4-13 —「启用通知」+「桌面通知」是硬前置条件
      //    C4-09 — 窗口在前台时不弹 (用户正看着屏幕)
      if (!prefs.enabled || !prefs.desktopEnabled) return;
      void isWindowFocused().then((focused) => {
        if (cancelled) return;
        if (focused) return;
        try {
          window.gacode?.notificationSSESend?.({
            title: n.title || pres.label,
            body,
            // C4-11 — 点击落点 (站内 path / 外链 URL / null)
            target: notificationClickTarget(n),
          });
        } catch (err) {
          console.warn(
            "[gacode-sse] window.gacode.notificationSSESend failed",
            err,
          );
        }
      });

      console.log(`[gacode-sse] notification received: "${n.title}"`);
    };

    /**
     * connect —— 建一条 SSE 连接 (fetch + ReadableStream)。
     *
     * 逐字对照 web `gacode-web/src/lib/notification-stream.ts:365-432`:
     *   - headers: Authorization: Bearer / Accept: text/event-stream /
     *     Cache-Control: no-cache (+ Last-Event-ID 续传头)
     *   - 401 → 不猛重连 (web 等 15s)
     *   - !ok / !body → 退避重连 (1s → 2s → 4s … 上限 30s)
     *   - 正常读完 (服务端断了) → 退避重连
     */
    async function connect(): Promise<void> {
      if (cancelled) return;
      const tok = getAccessTokenForSse();
      if (!tok) {
        // 未登录 —— 等一会儿再看 (AuthProvider 注入 token 后自动重连)
        scheduleRetry(NO_TOKEN_RETRY_MS);
        return;
      }

      controller = new AbortController();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${tok}`,
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      };
      // C4-06 — 续传: 带上次的事件 id, 服务端把 buffer 里没收到的那几条补发
      if (lastEventId) headers["Last-Event-ID"] = lastEventId;

      try {
        const res = await fetch(getNotificationStreamUrl(), {
          method: "GET",
          headers,
          credentials: "include",
          cache: "no-store",
          signal: controller.signal,
        });

        if (res.status === 401) {
          // token 过期 —— PC 能主动 refresh (web 没有这个能力, 只能干等 15s)
          const newToken = await tryRefreshAccessToken();
          if (cancelled) return;
          if (newToken) {
            console.warn(
              "[gacode-sse] SSE got 401, refreshed token, reconnecting",
            );
            void connect();
            return;
          }
          console.warn(
            "[gacode-sse] SSE got 401, token refresh failed, retry in 15s",
          );
          scheduleRetry(UNAUTHORIZED_RETRY_MS);
          return;
        }
        if (!res.ok || !res.body) {
          console.warn(`[gacode-sse] SSE HTTP ${res.status}`);
          scheduleRetry(backoff.current);
          backoff.next();
          return;
        }

        backoff.reset();
        connected = true;
        lastEventAtRef.current = Date.now();
        console.log("[gacode-sse] SSE stream opened");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser();

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (cancelled) return;
          // ★ [P2-4′] **字节**口径的活跃度 ⇒ 看门狗重新计时。
          //   ⚠️ 服务端每 25s 一条 `: heartbeat` **注释帧** ⇒ 解析器跳过它
          //   ⇒ 只看「帧」会把「一直有流量」误判成停滞 ⇒ 60s 就重连一次（老行为）。
          if (value && value.byteLength > 0) watchdog.notifyBytes();
          const text = decoder.decode(value, { stream: true });
          for (const frame of parser.push(text)) {
            // ⚠️ 信号帧（turn_started）**不带** `id:` 行 ⇒ 这里自然**不推进游标**
            //   —— 这一行**不许改**（契约订正 30 §1.1 / §4）。
            if (frame.id) lastEventId = frame.id;
            const ev = parseNotificationEvent(frame.data);
            if (ev.type === "notification" && ev.notification) {
              handleIncoming(ev.notification);
            } else if (ev.type === "turn_started" && ev.turnStarted) {
              handleTurnStarted(ev.turnStarted);
            }
            // ⛔ 未知 type ⇒ `parseNotificationEvent` 兜底成 "unknown"
            //   ⇒ 这里**什么都不做**（老端不崩、不双份 —— 契约 §1.2 铁律 1）。
          }
        }

        // 正常读完 (服务端断了) → 重连 (web :425 —— 这里**不**翻倍退避)
        if (!cancelled) {
          connected = false;
          scheduleRetry(backoff.current);
        }
      } catch (err) {
        if (cancelled) return;
        connected = false;
        console.warn("[gacode-sse] SSE error:", err);
        scheduleRetry(backoff.current);
        backoff.next();
      }
    }

    watchdog.arm();
    void connect();

    return () => {
      cancelled = true;
      connected = false;
      watchdog.disarm();
      // clearRetry + abort 当前 fetch + 置空 controller
      abortCurrent();
    };
    // user / accessToken 变化时自动重连 (登入登出会切)
  }, [user, accessToken, queryClient, toast]);

  return null;
}
