/**
 * lib/api.ts — 阶段 1 API 客户端
 *
 * 协议 (跟 gacode-web / yinian-android 对齐):
 *   - Base URL: https://www.gaga.sale/api/v1
 *   - access_token: 内存持有 (AuthContext.accessToken) — 不存 cookie/storage,
 *     防止 token 从 XSS 漏出. XSS 也能读 memory 但 Electron renderer 是
 *     nodeIntegration=false / contextIsolation=true (PR 1 已加固), 攻击面
 *     大幅缩小, 跟 gacode-web 决策一致.
 *   - refresh_token: server `unified-api/src/modules/auth/auth.service.js:107-122`
 *     是 48 字节随机 base64url, 登录响应 body 里**明文返**(不是 HttpOnly cookie).
 *     refresh 端点 (`auth.routes.js:29-35`) 要求 `body.refreshToken` (minLength 10),
 *     `auth.service.js:127` 首行 `if (!refreshToken) throw BAD_REQUEST 400`.
 *     也就是说 client 必须把 refreshToken 显式 POST 给 server, server 走
 *     rotation, 旧 refreshToken 立刻失效.
 *   - Electron 端 refreshToken 持久化策略: 存到 Electron userData 文件
 *     (path.join(app.getPath('userData'), 'refresh-token.json')), accessToken
 *     不持久化 — 关掉重启 accessToken 丢, 下次启动 hydrate 时通过持久化
 *     refreshToken 调 /auth/refresh 拿回新 accessToken + 新 refreshToken.
 *   - v2 协议 unwrap: { ok, data?, error? } → 成功返 data, 失败 throw Error
 *     带 error.message/error.code
 *   - 大整数 ID 走字符串, 不做 Number 转换
 *
 * 401 自动 refresh (对齐 gacode-web api.ts):
 *   - 全局 fetch 包装, 捕获 401 时调 POST /auth/refresh 带 body.refreshToken
 *   - refreshPromise 缓存: 多个 401 并发去重, 同一时间只触发一次 refresh
 *   - refresh 成功 → 用新 token 重发原请求
 *   - refresh 失败 → 调 useAuth.clear() 清状态 + 让 ProtectedRoute 把
 *     用户踢回 /login
 *
 * 阶段 1 范围:
 *   - 不接 SSE / 文件上传 / 其他业务 API
 *   - body 默认 JSON, 不处理 FormData (阶段 3 才需要)
 */

// A2-D4-02 · ExecutionPhase —— 思考 / 工具时间线的数据模型.
//   类型定义在 `components/chat/ExecutionTimeline.tsx` (组件已定稿, 不可改),
//   这里用 `import type` 引进来 —— 编译期擦除, 不会给 lib 引入运行时依赖.
import type { ExecutionPhase } from "../components/chat/ExecutionTimeline";
// 2026-10-28 · 任务书 04 P-4 —— 富事件判别联合 (契约 §2)。
//   ⛔ 编译期擦除 (`import type`) —— 不给本文件引运行时依赖, 也不会跟
//   `lib/rich-events.ts` 形成循环 import (那个文件零 import)。
import type { RichEventBase } from "./rich-events";
import { normalizeRichEvent } from "./rich-events";
// ★ [T-423-pc] 段骨架的端侧形状 —— 类型导入（编译期擦除，零运行时依赖）。
import type { StreamSegment } from "./stream-segments";
// ★ [2026-11-18 · T-039] 401 续期的**唯一单飞实现**（本文件与 SSE 路径共用一份）
//   ⚠️ `auth-refresh.ts` 不 import 本文件 ⇒ 无循环依赖。
import { tryRefreshAccessToken } from "./auth-refresh";

/**
 * 后端 API base —— 绝对地址。
 *
 * ⚠️ 2026-10-27 · 日程中心 B1 批: 加 `export` (只加关键字, **零行为变更**)。
 *    原因: 日程域有**独立**的传输层 `src/lib/schedule-http.ts` (见该文件头
 *    「为什么不复用 api.ts 的 request<T>()」三条理由) ⇒ 它需要同一个 base。
 *    加 export 之前只能**逐字复制常量值**过去 ⇒ 换后端地址时漏改一处 →
 *    日程域 404 而 chat / library / notifications 全部正常 (极难排查)。
 *    加 export 后两端同源, 这个风险归零。
 *
 *    注: 本行不在 :312-313「端点跟 web 同步」那段冻结注释的约束范围内 ——
 *    那段管的是**端点定义段**, 且 web 端的 API_BASE 本来就拆在
 *    `src/lib/api-base.ts` 而不在 api.ts 里 ⇒ 两端 api.ts 早已不是逐字相同。
 */
export const API_BASE = "https://www.gaga.sale/api/v1";

/**
 * ★ [T-342 登录保持 · 2026-12-08] 带 HTTP 状态码的错误对象。
 *
 * ## 为什么需要
 *
 * 原来统一 `throw new Error(msg)` ⇒ 调用方**拿不到状态码**，只能靠字符串匹配。
 * 这导致 `auth.tsx` 的 hydrate 无法区分两类失败：
 *
 *   · **401 / 403** —— 服务端明确说「这枚 refresh token 废了」⇒ 该清盘、让用户重登
 *   · **网络错误 / 超时 / 5xx** —— token 其实**完全有效**，只是这次没连上
 *
 * 混为一谈的后果是：任何一次网络抖动都会把有效 token 删掉 ⇒ 用户「每次启动都要重登」。
 *
 * ⇒ 现在错误带上 `status`，调用方按状态码决策，不再猜字符串。
 */
export interface HttpError extends Error {
  /** HTTP 状态码；非 HTTP 层错误（fetch 抛的网络错）时为 undefined。 */
  status?: number;
}

export function httpError(status: number, message: string): HttpError {
  const err = new Error(message) as HttpError;
  err.status = status;
  return err;
}

/**
 * 这个错误是不是「服务端明确拒绝了凭证」（而非网络抖动）。
 *
 * ⚠️ 只有 401 / 403 算。**5xx 不算** —— 那是服务端出问题，token 本身没问题，
 *    下次启动应该继续用同一个 token 重试。
 */
export function isAuthRejected(err: unknown): boolean {
  const s = (err as HttpError | undefined)?.status;
  return s === 401 || s === 403;
}

/**
 * Auth state accessor — 延迟解析, 让 lib/auth.tsx 注册 useAuth 后再被读.
 * 避免 lib/api.ts 直接 import lib/auth.tsx 造成循环依赖.
 *
 * api.ts 只读不写 token; token 的设置由 AuthProvider 在 login /
 * refresh 成功后显式调 setAccessToken / setRefreshToken. 这里只暴露"取 token"
 * + "清状态"两个动作给 request() 内部用.
 */
type AccessTokenGetter = () => string | null;
type RefreshTokenGetter = () => string | null;
/**
 * 清除登录态的回调。
 *
 * ★ [T-342 登录保持 · 2026-12-08] 增 `reason` 参数：
 *   - `'rejected'` = 服务端明确拒绝（401/403）⇒ 持久化 token 真废了，该清盘
 *   - `'unknown'`  = 分不清（连续 401 但拿不到明确原因 / 网络问题）⇒ **保留** token
 *
 *   旧实现是无参的，所有清除都删文件 ⇒ 一次网络抖动就永久登出
 *   （用户报「每次重启都要重登」的根因之一）。
 */
export type AuthClearReason = 'rejected' | 'unknown';
type AuthClearer = (reason?: AuthClearReason) => void;

export let getAccessToken: AccessTokenGetter = () => null;
let getRefreshToken: RefreshTokenGetter = () => null;
export let clearAuth: AuthClearer = () => {};

export function registerAuthAccessors(
  getter: AccessTokenGetter,
  clearer: AuthClearer,
): void {
  getAccessToken = getter;
  clearAuth = clearer;
}

/**
 * 注册 refresh token getter — lib/auth.tsx 把持久化的 refreshToken 装到
 * 内存后调这个. tryRefresh() 拿它拼 POST /auth/refresh body.
 */
export function registerRefreshTokenGetter(getter: RefreshTokenGetter): void {
  getRefreshToken = getter;
}

interface V2Response<T> {
  ok: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

/** 并发去重的 refresh promise (跟 gacode-web api.ts 一致) */
// ★ [2026-11-18 · T-039] **全仓只保留一份单飞** —— 原来 api.ts 与 auth-refresh.ts
//   各有一份 ⇒ 两条路同时 401 会各刷一次；而 server 端 refresh token 是 **rotation**
//   （旧的立刻作废）⇒ 后刷的那次拿到已作废的 token ⇒ 偶发真失败。
//   ⇒ 现在统一委托给 `auth-refresh.ts` 的单飞实现（它从磁盘读 refreshToken，
//      rotation 后永远是最新值）。
export async function tryRefresh(): Promise<boolean> {
  const fresh = await tryRefreshAccessToken();
  return !!fresh;
}

// ★ [P3 · 2026-11-12] 端侧能力声明（契约附录 订正 24 §3）。
import { clientCapabilityHeader } from "./client-capabilities";
// ★ [2026-11-16] **「这一行是不是系统注记」的判据** —— web 是原件端，PC 端逐字抄那一份。
//   ⛔ 本文件**不许**另写一份判据（两端漂了就对不上）。
import { isSystemNoticeMetadata } from "./sse/turn-identity";
// ★ [T-288 · 2026-12-01] **机器信来源分类的读法**（notice_kind / notice_label / card_ref）
//   —— 口径只有一处（契约 `docs/design/machine-notice-render-contract-2026-12-01.md` §4）。
import { readCardRef, readNoticeKind, readNoticeLabel } from "./machine-notice";

export async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);

  // 默认 Content-Type for JSON bodies (caller 走 .json() 时自己序列化)
  if (init.body && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const token = getAccessToken();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  // ★ [P3 · 2026-11-12] 端侧能力声明（契约附录 订正 24 §3）。
  //
  //   `X-Client-Capabilities` 决定服务端**要不要把 `pc_*` 工具下发给模型**：
  //     · 缺这个头 ⇒ 一个 `pc_*` 都不下发 ⇒ 模型看不见（老端行为逐字不变）
  //     · `client-tools` 是**总闸**；`pty` / `fs` / `screen` / `os` 是子能力
  //       ⇒ 服务端按子能力逐个裁，不会因为有总闸就把全部 `pc_*` 都塞给模型
  //   `X-Client-Id` 只是**展示用**（卡片上写「这是手机发来的」），⛔ 不做鉴权。
  //
  //   ⚠️ 值必须跟服务端那份**唯一真相源**一致：
  //      gaclaw/src/llm/client-tools.js 的 `PC_TOOL_SPECS` / `CAP_MASTER`。
  //   ⚠️ PC 端**只有真装了 node-pty** 才声明 `pty`（没装的话模型调 `pc_shell`
  //      会挂起等一个永远不回来的结果）⇒ 能力表是**按实际能力**报的。
  // ★ [2026-11-13] 端标识**恒带** —— 身份是身份，能力是能力，**两件事不许绑在一起**。
  //
  //   ⚠️ 之前它跟 `caps` 绑在一起（`if (caps) { …; headers.set("X-Client-Id","pc") }`），
  //      而 `caps` 来自**异步**的能力探测（`initClientCapabilities()` 走 IPC 问主进程
  //      node-pty 在不在）⇒ 探测没跑完的那些请求**根本不带这个头**。
  //      ⇒ 服务端 `readClientId` 回落 `'unknown'` ⇒ 在「端侧产物的可见性」那条新规则里
  //         （契约 订正 26：**只有 PC 自己看得见**端侧产物）被当成**别的端** ⇒
  //         历史回放里把端侧产物剥掉 ⇒ **PC 自己的交付气泡也没了**。
  //
  //   ⇒ 端标识无条件发；能力头才受探测结果影响。
  headers.set("X-Client-Id", "pc");
  const caps = clientCapabilityHeader();
  if (caps) {
    headers.set("X-Client-Capabilities", caps);
  }

  let res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: "include", // refresh cookie + 任何 server 都给的 HttpOnly cookie
  });

  // 401 → 自动 refresh + 重试 (单飞)
  if (res.status === 401 && !path.startsWith("/auth/")) {
    // E2E 模式 (CI 截图 / 本地走查用): 不要清 auth, 让 demo user 保留.
    // 真实用户流不受影响 (e2e_user 注入路径只在 CI / 走查时使用).
    if (typeof window !== "undefined" && (window as unknown as { __GACODE_E2E__?: boolean }).__GACODE_E2E__) {
      throw new Error("unauthorized (e2e bypass)");
    }
    // ★ [2026-11-18 · T-039] **直接用续期返回的新 token 重发** ——
    //   旧写法是 `await tryRefresh()` 之后 `getAccessToken()`：那是 **React state**，
    //   事件派发 ⇒ setState ⇒ 还没重新渲染 ⇒ 读到的**可能还是旧 token**
    //   ⇒ 重发又 401 ⇒ 直接把用户踢下线（`schedule-http.ts` 里早就记过这个坑）。
    const fresh = await tryRefreshAccessToken();
    if (!fresh) {
      // refresh 失败 → 清空 in-memory 状态 + 通知 UI 层 (App.tsx 的
      // AuthClearListener 会 toast + 跳 /login). Protected 路由也会
      // 在下次渲染时检测到 user=null 自动跳.
      // ★ [T-342] 这里**分不清**是真被拒还是网络问题 ⇒ 传 'unknown'，
      //   上层只清内存、保留持久化 token（下次启动还能自动登录回来）。
      clearAuth('unknown');
      window.dispatchEvent(new CustomEvent("gacode:auth-cleared"));
      throw httpError(401, "unauthorized");
    }
    // 用新 token 重发
    headers.set("Authorization", `Bearer ${fresh}`);
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers,
      credentials: "include",
    });
    // 二次 401 还是失败, 别再 refresh (避免死循环)
    if (res.status === 401) {
      // ★ [T-342] 刚换的新 token 又被 401 ⇒ 这次是**服务端明确拒绝**（rejected），
      //   refresh token 本身很可能已经作废 ⇒ 允许上层清盘。
      clearAuth('rejected');
      window.dispatchEvent(new CustomEvent("gacode:auth-cleared"));
      throw new Error("unauthorized");
    }
  }

  // 解析 v2 body
  let json: V2Response<T> | null = null;
  try {
    json = (await res.json()) as V2Response<T>;
  } catch {
    throw httpError(res.status, `HTTP ${res.status} ${res.statusText}`);
  }

  if (!json || !json.ok) {
    const msg =
      json?.error?.message ||
      json?.error?.code ||
      `HTTP ${res.status} ${res.statusText}`;
    throw httpError(res.status, msg);
  }

  return json.data as T;
}

// =========================================================================
// Auth API wrappers — 直接调 server 的 endpoint, 让 lib/auth.tsx 负责
// 把 accessToken 装到内存 + 把 user 装到 state.
// =========================================================================

export interface User {
  id: string;
  username: string;
  email?: string | null;
  displayName?: string;
  avatar?: string | null;
  createdAt?: string;
}

export interface LoginResponse {
  accessToken: string;
  /** server 在 body 里明文返 (unified-api auth.service.js:107-122), 客户端必须接收 + 持久化. */
  refreshToken: string;
  user: User;
}

export interface RefreshResponse {
  accessToken: string;
  /** server 走 rotation, 旧 refreshToken 立刻失效; 不返就保持原值. */
  refreshToken?: string;
}

export interface RegisterInput {
  username: string;
  password: string;
  email?: string;
  displayName?: string;
  /**
   * 密保问题 — server `auth.service.js:47-50` 按字符数卡 1-20 字.
   * registerSchema.required 之一 (2026-10-19 加), 漏传必 400 BAD_REQUEST.
   */
  securityQuestion: string;
  /** 密保答案 — server 卡 1-10 字 + 纯中文 `/^[\u4e00-\u9fff]+$/`. */
  securityAnswer: string;
}

export const authApi = {
  login: (username: string, password: string) =>
    request<LoginResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),

  register: (input: RegisterInput) =>
    request<{ user: User }>("/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  me: () => request<User>("/auth/me"),

  /**
   * refresh — POST /auth/refresh 带 body.refreshToken.
   * server `auth.service.js:127` 首行校验, 不带 body 一定 BAD_REQUEST 400.
   * 跟 tryRefresh() 的实现语义一致, 但这里是给 AuthProvider hydrate 主动调
   * (启动时拿持久化 refreshToken 换新 token + 拿 user), 而 tryRefresh() 是
   * 401 自动 refresh 路径.
   */
  refresh: (refreshToken: string) =>
    request<RefreshResponse>("/auth/refresh", {
      method: "POST",
      body: JSON.stringify({ refreshToken }),
    }),

  /**
   * logout — POST /auth/logout 带 body.refreshToken (可选).
   * server 端 `logoutSchema` 不 required, 但带上去可以让 server 立刻作废那
   * 个 refreshToken, 下次别人偷到旧 token 也无法再 refresh.
   */
  logout: (refreshToken?: string | null) =>
    request<{ ok: true }>("/auth/logout", {
      method: "POST",
      body: JSON.stringify({ refreshToken: refreshToken ?? undefined }),
    }),

  // ===== QR-code login (2026-10-17) — PC 端用 =====
  // issue / status 匿名; verify 在 App 端 (requireAuth) 走, 不归 PC 管.
  // PC 流程: issue 拿 token → 显示 QR → App 扫 → 轮询 status → 拿到凭证后调 setSession
  issueQrLogin: () =>
    request<{ token: string; qrUrl: string; expiresIn: number; pollIntervalMs: number }>(
      "/auth/qr-login-issue",
      { method: "POST" },  // POST 没 body, 别带 Content-Type
    ),

  pollQrLoginStatus: (token: string) =>
    request<
        | { status: "pending" }
        | {
            status: "authorized";
            accessToken: string;
            refreshToken: string;
            user: { id: string; displayName: string | null; avatarUrl: string | null };
          }
      >(`/auth/qr-login-status?token=${encodeURIComponent(token)}`),
};

// =========================================================================
// 阶段 2 — Chat / Sessions / Notifications / 通知
//
// 端点跟 unified-api 对齐 (用 gacode-web/src/lib/api.ts:454-1042 cross-check,
// 命名风格跟 web 同步, 改时两边一起改).
//
// 大整数 id 始终走字符串 (后端 JSON number 丢精度).
// =========================================================================

export interface ChatSession {
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: string;
  createdAt: string;
  hasNewMessage?: boolean;
  /**
   * ★ [B4 · PC 端补齐「我的 Cody」] 服务端 `sessionToApi()` 返回的会话类型。
   *
   *   · `'cody'`   = 「我的 Cody」固定会话（每用户恰好一条；不可删/不可取消置顶/不可改名）
   *   · `'normal'` = 普通会话
   *
   * ⚠️ **可选字段** ⇒ 老服务端没有这列时为 `undefined` ⇒ 行为与改动前**逐字一致**
   *    （`getChats` 侧兜底成 `'normal'`，见下）。
   * ⚠️ 服务端兜底见 `unified-api/src/modules/yinian/yinian.service.js:148`
   *    （`kind: s.kind ?? 'normal'`）—— 迁移前的老行在 DB 里已被 DEFAULT 填好。
   */
  kind?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  /** 服务端 metadata (image_urls / attached_file_ids / attached_files) — 自解析 */
  imageUrls?: string[];
  attachedFileIds?: string[];
  attachedFileNames?: Array<{ fileId: string; name: string }>;
  /**
   * 知识库引用 id 列表 (atom id, 字符串形式的 BigInt) — 来自服务端
   * `metadata.knowledge_refs`. server 落的是**实际生效**的 atom id
   * (与注入 AI 上下文同一份解析结果 ⇒ 端侧显示条数 = AI 真看到的条数).
   * 缺失 ⇒ undefined (不是空数组, 免得渲出空折叠条容器).
   */
  knowledgeRefs?: string[];
  /**
   * ★ v2 (契约订正 16): **轮次身份** (`tk_xxx`) —— 服务端把这一轮的标识写在
   *   assistant 行的 `metadata.turnKey` 里 (unified-api turn/snapshot.js)。
   *   有了它, 「本地流式行 ↔ 服务端那一行」可以**精确**判成同一轮,
   *   不用再靠「id 前缀 / 位置」去猜 (那是空气泡的根因)。
   *   老服务端 / 老数据没有 ⇒ undefined ⇒ 端侧回落老的启发式, 行为不变。
   */
  turnKey?: string | null;
  /**
   * ★ [T-040 · 2026-11-18] **客户端生成的消息身份**（ULID）—— 服务端把这一行落库时原样带回.
   *
   *  · 端侧发消息时生成的 ULID ⇒ 随请求发给服务端 ⇒ 服务端原样存进
   *    `yinian_chat_messages.client_msg_id` ⇒ 历史接口原样带回.
   *  · 端侧拿它跟本地乐观行的**同一个** id 对上 ⇒ **精确**认亲（不用再靠
   *    「正文相同 + 时间窗」猜）⇒ 就地更新 `server_id` ⇒ 屏幕上**一个气泡**.
   *  · 老服务端 / 老数据 ⇒ null ⇒ 端侧退回老启发式（行为逐字不变）.
   */
  clientMsgId?: string | null;
  /**
   * ★ [2026-11-16] **这一行是不是「服务端投递的系统注记」**（不是用户说的话）。
   *
   *   服务端起轮（订正 30）时落了一条 `role='user'` 的消息行 ⇒ 光看 role
   *   分不出来 ⇒ 端侧靠 `metadata.source` / `metadata.skip_transcript` 认它
   *   ⇒ 渲染成**系统注记**（不是用户气泡、也不给用户消息专属操作）。
   *
   *   ⚠️ **判据只有一处**：`src/lib/sse/turn-identity.ts` 的
   *     `isSystemNoticeMetadata()`（web 是原件端 · PC 端逐字抄那一份）。
   */
  isSystemNotice?: boolean;
  /**
   * ★ [T-288 · 2026-12-01] **机器信来源分类**（服务端 T-287 起写进 metadata）。
   *
   *   服务端把**所有** inbox 机器信都写成同一句说明 + 同一个 `metadata.source`
   *   ⇒ 端侧只看到一个值 ⇒ 只能全渲染成「Claude Code 的协作信息」。
   *   ⇒ 服务端起在 user 行 metadata 里写两个新键：
   *       · `notice_kind`  —— 机器可读的来源分类（七档枚举，含 T-300 的 `pc_question`）
   *       · `notice_label` —— 服务端写好的中文抬头
   *
   *   ⚠️ **null ≠ "machine_event"**：null = 老消息（服务端没写这个键）
   *      ⇒ 渲染走原有兜底，**逐字不变**（不突变）。
   *   ⚠️ 未知分类已被端侧降级成 `machine_event`（不猜）。
   *
   *   判据与渲染决策见 `src/lib/machine-notice.ts`（契约 §4）。
   */
  noticeKind?: string | null;
  /**
   * ★ [T-288 · 2026-12-01] **服务端写好的中文抬头**（端侧**原样显示**，不合成）。
   *
   *   ⚠️ null = 服务端没给 ⇒ 端侧退回**裸机器信封**判据
   *      （那是从机器信封解析出的类别标识，不是端侧编造的文案）。
   */
  noticeLabel?: string | null;
  /**
   * ★ [T-199 · 2026-11-28] **卡片引用 id** —— 这一行是「交给 Cody」转交的卡片。
   *
   *   服务端在 inbox 投递时把 `card_ref` 写进 user 行 metadata（如 `ml:<acc>:<uid>`）。
   *   ⇒ 端侧据此把这条消息渲染成 **Cody 卡片**，而不是一串文字。
   *
   *   ⚠️ **判据顺序**：`card_ref` **先于**系统注记（契约 §4.2）——
   *      卡片转交走 `agent_message` ⇒ 会被系统注记分支先拦掉（T-201 踩过）。
   */
  cardRef?: string | null;
  /**
   * ★ [订正 28 · L-28r] **收件箱行 id** —— 服务端在「补充」落库时写的
   *   `metadata.inbox_id`。
   *
   *   · 补充那条（用户补的那句话 / 后台任务回报）在服务端是**一条 user 行**；
   *   · 直播时端侧会**自己插**一条气泡（id = `supplement:<inbox_id>`）；
   *   · 刷新回来时这一行带 `metadata.inbox_id` ⇒ 端侧算**同一个** id
   *     ⇒ 同一条补充**只显示一遍**（不重复）。
   *
   *   非补充行 ⇒ undefined（不是 null —— 键不存在 ≡ null 的口径）。
   */
  inboxId?: string | null;
  /**
   * ★ [T-399] 服务端 `metadata.emptyReply` —— 这一轮正常跑完但模型零产出。
   *   服务端 `turn/snapshot.js` 每次快照都重算并写这个布尔键 ⇒ 历史行也能带。
   *   缺失 / 非布尔 ⇒ undefined ⇒ 不渲染提示（老数据行为不变）。
   */
  emptyReply?: boolean;
  /**
   * ★ [T-399] 服务端 `metadata.terminalReason`（completed/cancelled/failed/…）——
   *   `turn/snapshot.js` 只在终态写，历史行刷新后仍可渲染「已停止」等徽章。
   */
  terminalReason?: string | null;
  /**
   * ★ [T-400] 服务端 `metadata.stalled` —— 上游报过 `resume_failed`（这一轮只到中断前）。
   *   服务端 `turn/snapshot.js` 在 `snapshot.resumeFailed===true` 时落 `metadata.stalled=true`
   *   ⇒ 历史行刷新后仍能还原「未收到服务端回复，以上为中断前的内容」。
   *   缺失 / 非 true ⇒ undefined（老数据 / 正常轮次行为不变）。
   */
  stalled?: boolean;
  phasesJson?: string | null;
  /**
   * ★ [T-175] **思考段数 / 工具调用次数**（服务端从 `phases_json` 数好给的）。
   *
   *   ## 为什么单独给
   *
   *     PC 端「点开才拉明细」⇒ 首屏**不下载** `phases_json`（单条上限 64KB）
   *     ⇒ 但折叠态仍要显示「思考 N 次 · 工具 N 次」⇒ 计数由服务端直接给。
   *
   *   ⚠️ 老端（安卓 / web）拿的是完整明细 ⇒ 这俩字段为 null ⇒ 端侧自己数（老口径不变）。
   */
  thinkingCount?: number | null;
  toolCallCount?: number | null;
  /**
   * A2-D4-02 · 思考 / 工具时间线 —— server 落库的 `phases_json` 解析结果.
   *   解析逻辑见本文件私有 helper `parsePhasesJson`.
   *   缺失 / 脏数据 ⇒ undefined (不是空数组, 免得渲出空 timeline 容器).
   *
   * ★ [T-175] PC 端首屏**不填**（明细等点开时按需拉）⇒ 展开时用
   *   `fetchMessagePhases` 补（由 ChatDetail 的 `loadPhasesFor` 喂 phasesDetailCache）
   *   ⇒ 补齐后再渲染。
   */
  phases?: ExecutionPhase[];
  /**
   * ★ [T-423-pc] 服务端持久化的**交错段骨架**（`segments_json` 原样保留）。
   *   ⚠️ 只给「按需展开 thinking / tool」时查引用用；端侧不改、不落库。
   */
  segmentsJson?: string | null;
  /**
   * ★ [T-423-pc] `segmentsJson` 的**一次解析**结果（同 `parsePhasesOnce` 口径）。
   *   老消息 / 脏数据 ⇒ undefined ⇒ 气泡回落折叠形态。
   */
  segments?: StreamSegment[];
  /**
   * 2026-10-28 · 任务书 04 P-4 · **历史恢复要产出 richEvents**。
   *
   *   之前 PC 的历史路径只产出 `phases` (执行时间线), 富事件 (`file` / `image` /
   *   `tool_done` …) **从来没**回到消息气泡里 ⇒ 刷新页面后交付物卡片全没了。
   *   现在从同一份 `phases_json` 里再解析一份 `richEvents` 出来 (走契约的归一层,
   *   见 `parsePhasesRichEvents`)。
   *
   *   与 web 定稿版 (`gacode-web/src/lib/api.ts:529-584` 的 `parsePhasesJson`)
   *   同一口径: tool 事件过归一层 (L-8 键缺失≡null / L-9 单条坏不牵连全批 /
   *   L-11 未知 type 跳过该条 / L-12 丢弃 `category`)。
   */
  richEvents?: RichEventBase[];
  /** 阶段 8: 是否已撤回 (server 返 recalled=true 时不再走 modify, 但保留以渲占位) */
  recalled?: boolean;
  /** 阶段 8: 撤回时间, ISO; 当 recalled=true 时必返. UI 用它显示占位文案 */
  recalledAt?: string | null;
}

// =========================================================================
// 通知 DTO —— 归一 + 类型判定 + 跳转目标解析 全在 lib/notifications.ts
// (align-c-profile-notify.md C3-07 / E10)。
// ⚠️ 后端 Prisma 行的已读字段叫 **`isRead`** (不是 `read`) —— 旧 PC DTO 写的
//    `read?: boolean` → 运行时永远 undefined → **已读态从来没渲染出来过**。
//    类型在这里 re-export (保持老 import 路径不变)。
// ⚠️ 服务端 `GET /notifications` **只认 `?unread=true`** —— 没有 `?category=`
//    (Prisma 模型里压根没有 category 列), 也没有 `?cursor=` / `nextCursor`
//    (F-8) ⇒ PC 旧版的 5 个 category tab 与 cursor 分页都是空壳, 已随
//    C3-07 / C3-20 一起删掉。
// =========================================================================
import {
  normalizeNotificationList,
  type NotificationItem,
} from "./notifications";

export type { NotificationItem };

export interface NotificationsListResponse {
  notifications: NotificationItem[];
  unreadCount: number;
}

// ─────────── Sessions ───────────

export async function getChats(): Promise<{ chats: ChatSession[] }> {
  const r = await request<{
    items: Array<{
      id: string;
      title: string;
      pinned: boolean;
      updated_at: string;
      created_at: string;
      hasNewMessage?: boolean;
      /**
       * ★ [B4] 服务端 `sessionToApi()` 已返回 `kind`（'cody' | 'normal'）。
       *   ⚠️ 老服务端没这字段 ⇒ `undefined` ⇒ 兜底成 'normal'（行为不变）。
       */
      kind?: string;
    }>;
    next_cursor: string | null;
  }>("/yinian/sessions");
  return {
    chats: (r.items ?? []).map((s) => ({
      id: String(s.id),
      title: s.title,
      pinned: !!s.pinned,
      updatedAt: s.updated_at,
      createdAt: s.created_at,
      hasNewMessage: !!s.hasNewMessage,
      // ★ [B4] 「我的 Cody」固定会话的标记 —— 端侧据此把它从侧栏列表里排除
      //   （安卓 `DrawerSessionListViewModel.excludingCodyPinned()` 同款修法）。
      kind: s.kind ?? "normal",
    })),
  };
}

/**
 * 客户端 title 全文搜索 (chat-10 增量).
 *
 * server unified-api listSessionQuerySchema 目前只接受 limit / cursor, 没接
 * keyword. 这里 getChats 拉全量, 客户端本地 filter. server 端加 keyword 后,
 * 函数签名不变, 实现里加 query param 即可.
 *
 * 不动 getChats 签名 (保持向后兼容 AppShell / ChatDetail 等
 * 多处调用点 — 它们都不带 keyword 调用).
 */
export async function searchChatsByTitle(
  keyword: string,
): Promise<{ chats: ChatSession[] }> {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return getChats();
  const { chats } = await getChats();
  return {
    chats: chats.filter((c) => (c.title || "").toLowerCase().includes(kw)),
  };
}

export interface CreateChatInput {
  /** 可选: 客户端想塞的标题 (server 默认"新对话") */
  title?: string;
}

export function createChat(input: CreateChatInput = {}): Promise<ChatSession> {
  return request<ChatSession>("/yinian/sessions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function renameChat(id: string, title: string): Promise<ChatSession> {
  return request<ChatSession>(`/yinian/sessions/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });
}

/**
 * autoTitleChat — 调 gawen/MiniMax 自动按对话内容总结一个 5-12 字标题.
 *
 * server 端 unified-api yinian.routes.js:464 POST /yinian/sessions/:id/auto-title
 *   - requireAuth
 *   - 无 body, 内部拿 sessionId → 调 gawen LLM 总结
 *   - service 层 autoTitleChatSession 自愈: 已有人工标题 / 已被旧实现污染
 *     (isTruncationArtifact) 时也会重写
 *   - 失败 / LLM 不可用时兜底成截断标题, 仍返 ChatSession
 *   - 鉴权失败 (401) → 走 api.ts 401 自动 refresh + 重试
 *
 * 用法 (chat-14 增量): ChatList 的 createMutation.onSuccess 调这个延迟 800ms
 * 触发, 让 server 异步给 chat 起标题, 然后 queryClient.invalidateQueries 把
 * "新对话" 替换成 LLM 标题. 防抖: 同一 chat 在 5s 内多次触发会被 server 端
 * skip (autoTitleChatSession 看 existing.title 已非默认就不再生).
 */
export function autoTitleChat(id: string): Promise<ChatSession> {
  return request<ChatSession>(`/yinian/sessions/${id}/auto-title`, {
    method: "POST",
  });
}
// ChatDetail worker 的 autoTitleSession 同款端点, 别名兼容.
// 注意: 这里不重复 export — 上面已经有 autoTitleChat, ChatDetail 那边用
// autoTitleSession 直接拿这俩的 alias 也行. 但当前 ChatDetail worker 还没把
// AutoTitleResult / autoTitleSession 接进 store, 后续等他落地再统一.

export function setSessionPin(id: string, pinned: boolean): Promise<ChatSession> {
  return request<ChatSession>(`/yinian/sessions/${id}/pin`, {
    method: "PATCH",
    body: JSON.stringify({ pinned }),
  });
}

export function deleteSession(id: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/yinian/sessions/${id}`, { method: "DELETE" });
}

/** 批量删除 — server 端 sessions-batch.routes.js (max 50) */
export function deleteSessions(ids: string[]): Promise<{ ok: true; deletedCount: number }> {
  return request<{ ok: true; deletedCount: number }>(
    "/yinian/sessions/batch-delete",
    { method: "POST", body: JSON.stringify({ ids }) },
  );
}

// ─────────── History (messages) ───────────

/**
 * ★ [T-156 · 2026-11-26] `phases_json` 的**一次性解析** —— 一条消息只 `JSON.parse` 一次。
 *
 * ## 病根（长会话卡顿的成因之一）
 *
 *   以前 `getHistory` 对**同一条**消息的 `phases_json` **解析两遍**：
 *   一遍喂 `parsePhasesJson`（执行时间线），一遍喂 `parsePhasesRichEvents`（富事件）。
 *   ⇒ 一条消息 **2 次** `JSON.parse`；而 `phases_json` 单条上限 **64KB**
 *     （服务端 `UNIFIED_API_PHASES_MAX_BYTES`）⇒ 一条长会话（几千条消息）
 *     就是**几万次**大字符串解析 —— 开个会话要等好几秒。
 *
 * ## 口径（**一处**）
 *
 *   `parsePhasesOnce` 是**唯一**的解析入口：**一次** `JSON.parse` ⇒ 同时派生两份结果：
 *   · `phases`     —— 执行时间线（`ExecutionTimeline` 的数据契约）
 *   · `richEvents` —— 富事件（交付物卡片 / 工具卡片）
 *
 *   两个公开函数 `parsePhasesJson` / `parsePhasesRichEvents` **保留**（别处可能 import）
 *   ⇒ 但它们现在只是这**一次解析**的两个视图 ⇒ **对外行为逐字不变**。
 *
 * ## 健壮性（跟老口径逐字一致 · server 数据不可信）
 *
 *   · 字段缺失 / null / 空串 → 两份都是 undefined（不给空数组，免得渲出空容器）
 *   · 非法 JSON → undefined（静默降级，不抛异常）
 *   · 解析结果非数组 → undefined
 *   · 条目字段缺失 / 类型不对 → **逐条丢弃**，其余合法项保留（⛔ 不整份丢）
 */
export interface ParsedPhases {
  phases: ExecutionPhase[] | undefined;
  richEvents: RichEventBase[] | undefined;
}

/**
 * ★ [T-156] 单行小缓存 —— `getHistory` 里 `parsePhasesJson` / `parsePhasesRichEvents`
 *   对**同一条**消息的 `phases_json` 连着调两次 ⇒ 这里只让第一次真的 `JSON.parse`。
 *   ⚠️ 只缓存**最后一次**输入（两条消息之间不复用）—— 长会话不会缓存几千份 64KB 字符串。
 *   ⚠️ 公开函数行为不变（始终是「按当前字符串算出的那份结果」）。
 */
let lastPhasesInput: string | null | undefined;
let lastPhasesParsed: ParsedPhases | null = null;

export function parsePhasesOnce(
  phasesJson: string | null | undefined,
): ParsedPhases {
  if (lastPhasesParsed && phasesJson === lastPhasesInput) return lastPhasesParsed;
  lastPhasesInput = phasesJson;
  lastPhasesParsed = null;
  const empty: ParsedPhases = { phases: undefined, richEvents: undefined };
  if (!phasesJson) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(phasesJson);
  } catch {
    lastPhasesParsed = empty;
    return empty;
  }
  if (!Array.isArray(parsed)) {
    lastPhasesParsed = empty;
    return empty;
  }
  const phases: ExecutionPhase[] = [];
  const events: RichEventBase[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const p = item as {
      type?: unknown;
      text?: unknown;
      event?: unknown;
      ts?: unknown;
    };
    const ts = typeof p.ts === "number" && Number.isFinite(p.ts) ? p.ts : undefined;
    if (p.type === "thinking") {
      // ★ 原样收下 —— **不合并** (T-16)；字段类型不对就丢这一条。
      if (typeof p.text === "string") phases.push({ type: "thinking", text: p.text, ts });
      continue;
    }
    if (p.type !== "tool") continue;
    if (!p.event || typeof p.event !== "object") continue;
    // 相位数组收**原始** event（`ExecutionTimeline` 的数据契约）。
    phases.push({ type: "tool", event: p.event as Record<string, unknown>, ts });
    // 富事件过归一层（L-8 / L-9 / L-11 / L-12）—— 跟老口径逐字一致。
    const norm = normalizeRichEvent(p.event);
    if (norm.event) events.push(norm.event);
  }
  lastPhasesInput = phasesJson;
  lastPhasesParsed = {
    phases: phases.length > 0 ? phases : undefined,
    richEvents: events.length > 0 ? events : undefined,
  };
  return lastPhasesParsed;
}

/**
 * ★ [T-423-pc] `segments_json` 的**一次解析**（同 `parsePhasesOnce` 单行缓存口径）。
 *
 *   · 服务端 T-418 存的是骨架：thinking/tool 只有 `phaseRef`（指向**收到的那份**
 *     phases_json 的下标，已按出参重映射），content 自带切片 text；
 *   · 逐条按 kind 校验：只认 `thinking` / `tool` / `content`，坏条目**只丢那一条**；
 *   · 字段缺失 / null / 空串 / 非法 JSON / 非数组 ⇒ undefined（不抛、不渲空容器）；
 *   · 不做任何正文换算 —— `thinking.text` 保持空串，展开时从 phases 懒加载。
 *
 *   ⚠️ 只缓存最后一次输入（两条消息之间不复用）—— 与 `parsePhasesOnce` 一致。
 */
let lastSegmentsInput: string | null | undefined;
let lastSegmentsParsed: StreamSegment[] | undefined;

export function parseSegmentsOnce(
  segmentsJson: string | null | undefined,
): StreamSegment[] | undefined {
  if (lastSegmentsParsed !== undefined && segmentsJson === lastSegmentsInput) {
    return lastSegmentsParsed;
  }
  lastSegmentsInput = segmentsJson;
  lastSegmentsParsed = undefined;
  if (!segmentsJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(segmentsJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const out: StreamSegment[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Record<string, unknown>;
    const ts = typeof s.ts === "number" && Number.isFinite(s.ts) ? s.ts : undefined;
    // ⚠️ phaseRef 必须按**收到的那份 phases_json 下标**查（服务端已重映射；非法就当没引用）。
    const phaseRef =
      typeof s.phaseRef === "number" && Number.isInteger(s.phaseRef) && s.phaseRef >= 0
        ? s.phaseRef
        : undefined;
    if (s.kind === "thinking") {
      // thinkingIndex 服务端已给；没有就用「本段是第几条 thinking」兜底（与流式同口径）。
      const thinkingIndex =
        typeof s.thinkingIndex === "number" && Number.isFinite(s.thinkingIndex)
          ? Math.floor(s.thinkingIndex)
          : out.filter((x) => x.kind === "thinking").length + 1;
      out.push({ kind: "thinking", text: "", thinkingIndex, ...(phaseRef !== undefined ? { phaseRef } : {}), ...(ts !== undefined ? { ts } : {}) });
    } else if (s.kind === "tool") {
      // event 字段是历史脏数据形态；正常骨架只有 phaseRef ⇒ 展开时从 phases[phaseRef] 取。
      const event =
        s.event && typeof s.event === "object"
          ? (s.event as Record<string, unknown>)
          : undefined;
      out.push({ kind: "tool", text: "", ...(event ? { event } : {}), ...(phaseRef !== undefined ? { phaseRef } : {}), ...(ts !== undefined ? { ts } : {}) });
    } else if (s.kind === "content" && typeof s.text === "string") {
      out.push({ kind: "content", text: s.text, ...(ts !== undefined ? { ts } : {}) });
    }
  }
  lastSegmentsParsed = out.length > 0 ? out : undefined;
  return lastSegmentsParsed;
}

/**
 * A2-D4-02 · 解析 server 落库的 `phases_json` → `ExecutionPhase[]`.
 *
 * 数据源 (跟 web 同端点同字段): `GET /yinian/sessions/:id/messages` 返回体里
 *   每条 message 带 `phases_json` (JSON **字符串**, 不是已解析的数组):
 *     [{ type: 'thinking', text?: string, ts?: number },
 *      { type: 'tool', event: {…}, ts?: number }, ...]
 *   对照 web `gacode-web/src/lib/api.ts:445-495` (parsePhasesJson).
 *
 * ★ 重构轮 R2-web (T-16 / 架构 §2.5.3): thinking 的合并**单点化到服务端**。
 *   v2 服务端落库的 `phases_json` **就是已合并形态** ⇒ 端侧**原样解析, 一次都不合并**。
 *   端侧再合并一次 = 把服务端刻意分开的思考段又粘回去 ⇒ 「思考 N 次」次数漂移。
 *
 * ⚠️ **老服务端 (v1 契约) 的 phases_json 是 raw 流式累积结果** ——
 *   那份数据由**渲染层**的兼容分支兜 (`src/lib/sse/turn-record.ts` 的 renderPhases,
 *   `authoritative: false` 时才走合并; ⚠️ 兼容分支待下线 R5)。
 *   ⇒ 「合并逻辑」全仓**只剩那一处**, 解析层不再有第二份。
 *
 * ★ [T-156] 本函数现在**只是** `parsePhasesOnce` 的一个视图（**一次** JSON.parse）。
 *   （老口径：每条消息解析两遍 ⇒ 长会话几万次大字符串解析 ⇒ 打开会话要等好几秒。）
 */
export function parsePhasesJson(
  phasesJson: string | null | undefined,
): ExecutionPhase[] | undefined {
  return parsePhasesOnce(phasesJson).phases;
}

/**
 * 2026-10-28 · 任务书 04 P-4 · 从 `phases_json` 里解析出**富事件**。
 *
 * 与 web 定稿版 `gacode-web/src/lib/api.ts:529-584` 的 `parsePhasesJson` 里
 * 那段「tool 事件过归一层」的逻辑**同一口径**:
 *
 *   · 只认 `phases[].type === "tool"` 的条目 (server 落的就是这个形状);
 *   · 每条 tool 事件过归一层 (`normalizeRichEvent`):
 *       - L-8 键不存在 ⇒ 该字段为 null;
 *       - L-9 单条坏 ⇒ **只跳那一条**, 其余照常 (⛔ 不整批丢);
 *       - L-11 未知 / 死类型 ⇒ 跳过该条 (⛔ 不整批丢);
 *       - L-12 `category` 丢弃;
 *   · 非法 JSON / 非数组 ⇒ undefined (静默降级)。
 *
 * ⚠️ **不**改 `parsePhasesJson` 的既有返回 (`ExecutionPhase[]` 是
 *   `ExecutionTimeline` 组件的数据契约, 组件已定稿不可改) ⇒ 这里另起一个
 *   纯函数, 两份结果共用同一份 `phases_json` 源。
 *
 * ★ [T-156] 生产路径（`mapHistoryRows`）先调 `parsePhasesOnce` 把结果缓存下来，
 *   本函数开头命中缓存就**直接返回**，不会再 `JSON.parse` ⇒ 一条消息只解析一次。
 *   单参数公开签名逐字不变；AST 抠取式验证脚本单独抠本函数跑时没有缓存（外部变量
 *   不存在）⇒ 走原来的内联解析分支 ⇒ 行为仍逐字不变。
 */
export function parsePhasesRichEvents(
  phasesJson: string | null | undefined,
): RichEventBase[] | undefined {
  // ★ [T-156] 命中 parsePhasesOnce 刚解析过的同一字符串 ⇒ 零成本返回。
  //   ⚠️ `typeof` 守卫：AST 抠本函数到独立模块时这些全局变量不存在 ⇒ 不能 ReferenceError。
  if (typeof lastPhasesParsed !== "undefined" && lastPhasesParsed && phasesJson === lastPhasesInput) {
    return lastPhasesParsed.richEvents;
  }
  if (!phasesJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(phasesJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const events: RichEventBase[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const p = item as { type?: unknown; event?: unknown };
    if (p.type !== "tool") continue;
    if (!p.event || typeof p.event !== "object") continue;
    const norm = normalizeRichEvent(p.event);
    if (!norm.event) continue;
    events.push(norm.event);
  }
  return events.length > 0 ? events : undefined;
}

export type HistoryPage<T> = {
  items: T[];
  next_cursor: string | null;
};

/**
 * collectHistoryPages —— 分页拉全历史。
 *
 * ## 病根（生产实证 · session 1134）
 *
 *   PC 原来只请求一次 `/messages`（无 limit/cursor）⇒ 服务端默认返回第一页 100 条。
 *   1134 共 300+ 条，用户看到的“PM 回执回来了…”正好是第 100 条 ⇒ 从这里之后整段消失；
 *   新消息靠乐观/流式短暂出现，history refetch 又只拿第一页 ⇒ 闪一下就没了。
 *
 * ## 契约
 *
 *   · 每页带 `limit=200`（服务端 schema 上限）；
 *   · `next_cursor` 非空 ⇒ 继续带 `cursor` 拉下一页；
 *   · 顺序 = 服务端返回顺序（createdAt asc），逐页 append；
 *   · 页数上限（默认 100 = 20000 条，防脏 cursor 死循环）—— **保留**给「一次性全量」
 *     的调用方（测试 / 诊断脚本）；T-156 起 `getHistory` 开会话**不再走它**，
 *     改走 `fetchHistoryAroundEnd` 只把最近 N 条送进渲染。
 *     ⇒ session 1134「只拉第一页 ⇒ 第 100 条以后消失」**不会复发**：
 *       老消息通过 `loadOlderMessages` 按同一套 cursor 逐页取回。
 */
export async function collectHistoryPages<T>(
  fetchPage: (cursor: string | null) => Promise<HistoryPage<T>>,
  maxPages: number = 100,
): Promise<T[]> {
  const all: T[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await fetchPage(cursor);
    all.push(...(page.items ?? []));
    const next = page.next_cursor;
    if (!next || typeof next !== "string") return all;
    // 防御：服务端误回同一个 cursor ⇒ 不许死循环。
    if (seenCursors.has(next)) return all;
    seenCursors.add(next);
    cursor = next;
  }
  return all;
}


// ═══════════════════════════════════════════════════════════════════════════
// ★ [T-156] 增量历史加载 —— 首屏只渲染最近 N 条，更早的滚到顶再取。
// ═══════════════════════════════════════════════════════════════════════════
// ⚠️ 服务端 `GET /yinian/sessions/:id/messages` 只有**从旧到新**的 cursor
//    （`listChatMessages` 的 `next_cursor` = 本页最后一条的 id，下页从它之后开始），
//    **没有** `before` / 倒序参数 ⇒ 想找「最后 N 条」只能按 cursor 走到尾。
//    ⇒ 这里的省法不是「少发请求」，而是「**少解析、少渲染**」：
//      过路的早期页原样丢弃（`rows.slice(-N)`），只把最近 N 行 map 成 ChatMessage
//      （每行一次 JSON.parse，先前是两次）。长会话从 20000 条降到 100 条。
//
// ## 老消息怎么够得着（session 1134 的修复不能退化）
//
//   首屏返回 `nextCursor` = **首屏最老那一条的 id**。端侧滚到顶拿它当 cursor
//   再请求 ⇒ 服务端从那条**之后**往后给 ⇒ 其中比锚点新的行已在内存里 ⇒ 滤掉
//   ⇒ 只把更早的行 prepend。逐页重复直到 `nextCursor=null`（服务端亲口说到底）。
//   ⇒ 第 100 条之后的消息**一条都不会丢**，只是不一次性全塞进 DOM。

/** 服务端单页硬上限（schema maximum 200）。 */
export const HISTORY_PAGE_LIMIT = 200;
/**
 * 首屏条数 —— ★ [T-183] 100 → 30。
 *
 * 生产实测（2026-11-27，本机无代理）：PC 端拉 T148 cody 的最近 100 条历史，
 * 服务端本机只用 50ms，但公网传输要 25~53 秒 ⇒ 进会话就卡在「等历史」。
 * 30 条 = ~110KB（原 100 条 = 396KB），实测链路耗时降到 3~7s；
 * 更早的消息保留「往上滚 → loadOlderMessages」的分页路径，不丢内容。
 */
export const HISTORY_INITIAL_LIMIT = 30;

/** 历史行 —— 首屏映射与增量加载共用同一输入类型。 */
type HistoryRow = {
  id: string;
  role: string;
  content: string;
  created_at: string;
  /** A2-D4-02 · 思考 / 工具时间线原始数据 (JSON 字符串, 解析见 parsePhasesJson) */
  phases_json?: string | null;
  /**
   * ★ [T-423-pc / T-418-api] 段骨架原始 JSON 字符串（老消息 null / 缺失）。
   *   解析在 `mapHistoryRows` 里**每行一次**，与 `phases_json` 同款静默降级。
   */
  segments_json?: string | null;
  metadata?: string | Record<string, unknown> | null;
  recalled?: boolean;
  recalled_at?: string | null;
  /** ★ [T-040] 客户端身份（ULID）—— 认亲必须逐字相等，不猜内容。 */
  client_msg_id?: string | null;
  // ★ [T-175] **计数**（服务端从 phases_json 数好给的）—— 折叠态显示「思考 N 次 · 工具 N 次」用。
  //   ⚠️ 服务端只在 `include_phases=0`（PC）时给；老端拿完整明细 ⇒ 这俩字段为 null ⇒ 端侧自己数。
  thinking_count?: number | null;
  tool_call_count?: number | null;
  // ★ [T-181] 服务端 `countPhases()` 实际吐的是 **camelCase**（thinkingCount /
  //   toolCallCount），跟它自己的注释（thinking_count）不一致 ⇒ 两个都认，
  //   否则折叠区拿不到计数 ⇒ 「思考 N 次」不显示 ⇒ 用户根本没入口点开。
  thinkingCount?: number | null;
  toolCallCount?: number | null;
};

/** ★ [T-175] 「点开才拉明细」的开关（PC 独有）。
 *
 *   · `true`  ⇒ 拉历史时带 `include_phases=0` ⇒ 服务端**不返回** `phases_json`（只给计数）
 *     ⇒ 首屏不下载几十 KB/条的 thinking + 端侧**不做** JSON.parse
 *     ⇒ 用户点开折叠区时再调 `GET /yinian/messages/:id/phases` 取明细。
 *   · `false` ⇒ 老行为（拉完整 phases_json）—— 保留给「明细必须在首屏就有」的场景。
 *
 * ⚠️ **服务端默认仍返回完整 phases_json** ⇒ 安卓 / web 行为逐字不变（它们不传这个参数）。
 */
const HISTORY_INCLUDE_PHASES = false;

function fetchHistoryPage(
  chatId: string,
): (cursor: string | null, order?: "asc" | "desc") => Promise<HistoryPage<HistoryRow>> {
  return async (cursor, order) => {
    const qs = new URLSearchParams({ limit: String(HISTORY_PAGE_LIMIT) });
    if (cursor) qs.set("cursor", cursor);
    // ★ [T-175] 不要明细 ⇒ 服务端只给计数（thinking_count / tool_call_count）。
    if (!HISTORY_INCLUDE_PHASES) qs.set("include_phases", "0");
    // ★ [T-175] 倒序取「最近 N 条」（一次请求，不用从最老的一页翻到尾）。
    if (order === "desc") qs.set("order", "desc");
    return request<HistoryPage<HistoryRow>>(
      `/yinian/sessions/${chatId}/messages?${qs.toString()}`,
    );
  };
}

/**
 * ★ [T-175] **按消息 id 取思考/工具明细**（点开折叠区时调）。
 *
 *   ⚠️ 服务端端点：`GET /yinian/messages/:id/phases`
 *   ⚠️ 归属校验在服务端（不是自己的消息 ⇒ 404）。
 */
export async function fetchMessagePhases(
  messageId: string,
): Promise<{
  phases_json: string | null;
  thinking_count?: number | null;
  tool_call_count?: number | null;
  thinkingCount?: number | null;
  toolCallCount?: number | null;
  /**
   * ★ [T-423-pc] T-418 服务端 `/phases` 端点当前**不返回**这个字段 ⇒ 端侧
   *   用首屏段的 thinkingIndex 作为稳定 key，从这次拉到的完整 phases 取全文。
   */
  segments_json?: string | null;
}> {
  return request<{
    phases_json: string | null;
    thinking_count?: number | null;
    tool_call_count?: number | null;
    thinkingCount?: number | null;
    toolCallCount?: number | null;
    segments_json?: string | null;
  }>(`/yinian/messages/${encodeURIComponent(messageId)}/phases`);
}

/** ★ 首屏：拿到最近 limit 行 + 往前翻的 cursor（旧→新顺序）。 */
export async function fetchHistoryAroundEnd(
  chatId: string,
  limit: number = HISTORY_INITIAL_LIMIT,
): Promise<{ rows: HistoryRow[]; oldestCursor: string | null }> {
  // ★ [T-175] **一次请求**拿最近 N 条（`order=desc`）。
  //
  //   ## 为什么改（原来太夸张）
  //
  //     服务端原来只有**正序** cursor 分页（`orderBy: {createdAt:'asc'}`）
  //     ⇒ 端侧要「最近 100 条」只能**从最老的一页一路翻到最尾**
  //     ⇒ 1000 条会话 = 5 个请求，10000 条 = 50 个
  //     ⇒ 而**终态后 history 要刷 4 次**（等服务端落库）
  //     ⇒ 1000 条会话 = **20 个请求**，全只为拿最后 100 条 ⇒ 长会话卡顿主因之一。
  //
  //   ## 现在
  //
  //     服务端支持 `order=desc` ⇒ **一次请求**拿最近 100 条（最新在前）
  //     ⇒ 再倒过来成「旧→新」（渲染层要升序）。
  //     ⇒ `oldestCursor` = 这批里**最老**那条的 id ⇒ 端侧滚到顶时用它继续往前翻。
  //
  //   ⚠️ **老服务端不支持 `order`** ⇒ 它会忽略这个参数、仍按正序返回
  //      ⇒ 那就变成「拿到最老的一页」⇒ 首屏会是老消息。
  //      ⇒ **必须能识别** ⇒ 见下面的「倒序探测」。
  const page = await fetchHistoryPage(chatId)(null, "desc");
  const items = page.items ?? [];
  // 倒序探测：服务端若**忽略**了 order ⇒ 返回的是**最老**的一页（升序）。
  //   判据用 **id 数值**（服务端 id 是自增主键 ⇒ desc 时首行 id > 末行 id）
  //   ⇒ 比 created_at 可靠（同一批消息的时间戳可能完全相同）。
  const firstId = items.length ? toBigIntSafe(items[0].id) : null;
  const lastId = items.length ? toBigIntSafe(items[items.length - 1].id) : null;
  const looksAscending = firstId != null && lastId != null && firstId <= lastId;
  if (looksAscending) {
    // ⚠️ **老服务端**（不支持 order）⇒ 接着**这一页**继续翻到尾（不要从头再来
    //   —— 那会多发一次请求，而且 mock/分页游标会错位）。
    return fetchHistoryAroundEndByWalking(chatId, limit, page);
  }
  const rows = items.slice(0, limit).reverse();
  const oldest = rows.length ? rows[0] : null;
  return {
    rows,
    // ★ 往前翻的 cursor = 这批里**最老**那条的 id（服务端 desc 时 next_cursor 指向更早）。
    oldestCursor: oldest ? String(oldest.id) : null,
  };
}

/** 把 id 字符串安全地转成可比较的数值（id 是自增主键 ⇒ 数值大小 = 时间先后）。 */
function toBigIntSafe(id: unknown): number | null {
  if (id == null) return null;
  try {
    const n = BigInt(String(id));
    // 只在能安全放进 Number 时用数值比较，否则用字符串长度+字典序兜底。
    if (n <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(n);
    return null;
  } catch (_) {
    return null;
  }
}

/** ★ [T-175] 老服务端（不支持 `order=desc`）的兜底：从最老的一页一路翻到最尾。 */
async function fetchHistoryAroundEndByWalking(
  chatId: string,
  limit: number,
  firstPage?: HistoryPage<HistoryRow>,
): Promise<{ rows: HistoryRow[]; oldestCursor: string | null }> {
  const fetchPage = fetchHistoryPage(chatId);
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  // 上一页的 cursor = 要回到「first Page 之后」的位置（就是首屏最老那条的前一条）。
  let previousCursor: string | null = null;
  let kept: HistoryRow[] = [];
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    // ★ [T-175] 第一页用**已经拿到的那页**（老服务端探测那次）⇒ 不重复请求。
    const page: HistoryPage<HistoryRow> =
      pageIndex === 0 && firstPage ? firstPage : await fetchPage(cursor);
    const items = page.items ?? [];
    kept = [...kept, ...items].slice(-limit);
    const next = page.next_cursor;
    if (!next || typeof next !== "string" || seenCursors.has(next)) {
      return { rows: kept, oldestCursor: kept.length > 0 ? previousCursor : null };
    }
    seenCursors.add(next);
    previousCursor = cursor;
    cursor = next;
  }
  return { rows: kept, oldestCursor: kept.length > 0 ? previousCursor : null };
}

/** ★ 按需往前翻一页：滤掉比 anchorId 新的行（它们已经在内存里）。 */
export async function loadOlderHistoryPage(
  chatId: string,
  cursor: string | null,
  anchorId: string,
  limit: number = HISTORY_INITIAL_LIMIT,
): Promise<{ rows: HistoryRow[]; nextCursor: string | null }> {
  if (!cursor) return { rows: [], nextCursor: null };
  const page = await fetchHistoryPage(chatId)(cursor);
  const items = (page.items ?? []).filter((r) => String(r.id) !== anchorId);
  return { rows: items.slice(-limit), nextCursor: page.next_cursor ?? null };
}

/** server 行 → 端侧模型 —— getHistory / loadOlderMessages 共用一份映射口径。 */
/**
 * ★ [PC-阶段4 · 2026-12-07] **按 client_msg_id 精准取那一行**（乐观屏 upsert 用）。
 *
 *   服务端端点（已上线）：`GET /yinian/sessions/:id/messages?client_msg_id=…`
 *   （`yinian.routes.js` 的 `listMessagesQuerySchema` + `yinian.service.js::listChatMessages`）。
 *
 *   ## 为什么需要它
 *
 *     收到 `user_row_created` 后，端侧知道「服务端已经有了这一行、它的 id 是 X」，
 *     但**手上没有那一行的完整数据**（正文/附件/metadata 都在服务端）。
 *     老办法是「整表重拉 history 等服务端落库」⇒ 那就是双写窗口的来源。
 *     ⇒ 按身份**只拉这一行**，直接并进缓存，乐观行立刻退休。
 *
 *   ⚠️ **老服务端不认这个 query** ⇒ 会当没传 ⇒ 返回普通一页 ⇒ 这里只挑
 *     身份逐字相等的那一条；挑不到 ⇒ 返回 null ⇒ 调用方静默回落（行为不变）。
 *   ⚠️ 归属校验在服务端（不是自己的会话 ⇒ 404）⇒ 这里包一层 try，失败即 null。
 */
export async function getMessageByClientMsgId(
  chatId: string,
  clientMsgId: string,
): Promise<ChatMessage | null> {
  const cid = (clientMsgId ?? "").trim();
  if (!chatId || !cid) return null;
  const qs = new URLSearchParams({ client_msg_id: cid, limit: "50" });
  if (!HISTORY_INCLUDE_PHASES) qs.set("include_phases", "0");
  let page: HistoryPage<HistoryRow>;
  try {
    page = await request<HistoryPage<HistoryRow>>(
      `/yinian/sessions/${chatId}/messages?${qs.toString()}`,
    );
  } catch {
    return null;
  }
  const rows = page.items ?? [];
  // 服务端认这个 query ⇒ 只会返回那一条；老服务端会返回一页 ⇒ 这里按身份挑。
  const hit = rows.find(
    (r) => typeof r.client_msg_id === "string" && r.client_msg_id === cid,
  );
  if (!hit) return null;
  return mapHistoryRows([hit])[0] ?? null;
}

function mapHistoryRows(rawRows: HistoryRow[]): ChatMessage[] {
  return rawRows.map((m) => {
    // ★ [T-175] **thinking 正文服务端已经剥掉了**（`include_phases=0`）⇒
    //   这里 parse 到的数组**只含 tool 段** ⇒ 体积小 ⇒ 解析便宜。
    //   ⇒ 仍然解析（为了派生 `richEvents` = 交付物卡片 —— 剥 thinking 不影响它）。
    //   ⚠️ 思考**明细**（正文）等用户点开折叠区时另拉（`fetchMessagePhases`）。
    const parsedPhases = parsePhasesOnce(m.phases_json);
    // ★ [T-423-pc] 段骨架一行只解析一次（同 parsePhasesOnce 口径）；老消息 null ⇒ undefined。
    const segments = parseSegmentsOnce(m.segments_json);
    // ★ [T-175] 折叠态要显示的计数（服务端从 phases_json 数好给的）。
    //   ★ [T-181] 服务端实际吐 camelCase（thinkingCount / toolCallCount），
    //     注释/契约却写 snake_case ⇒ 两个都读，谁有值用谁；否则折叠区计数恒 0
    //     ⇒ 「思考 N 次」不显示 ⇒ 用户连点开的入口都没有。
    const thinkingCount =
      typeof m.thinking_count === "number"
        ? m.thinking_count
        : typeof m.thinkingCount === "number"
          ? m.thinkingCount
          : null;
    const toolCallCount =
      typeof m.tool_call_count === "number"
        ? m.tool_call_count
        : typeof m.toolCallCount === "number"
          ? m.toolCallCount
          : null;
    let imageUrls: string[] | undefined;
    let attachedFileIds: string[] | undefined;
    let attachedFileNames: Array<{ fileId: string; name: string }> | undefined;
    let knowledgeRefs: string[] | undefined;
    // ★ v2 (契约订正 16) 轮次身份 —— 与流式帧顶层 turnKey 同值，精确认亲。
    let turnKey: string | null | undefined;
    // ★ [2026-11-16] 系统注记判据只有一份：lib/sse/turn-identity.ts。
    let isSystemNotice = false;
    // ★ [T-288 · 2026-12-01] **机器信来源分类** + **服务端写好的抬头** + **卡片引用**。
    //   三个键都由服务端写进 user 行 metadata ⇒ 端侧只读。
    //   ⚠️ 判据/降级规则全在 `lib/machine-notice.ts`（口径只有一处）。
    let noticeKind: string | null | undefined;
    let noticeLabel: string | null | undefined;
    let cardRef: string | null | undefined;
    // ★ [订正 28 · L-28r] **收件箱行 id** (`metadata.inbox_id`) ——
    //   「补充」那条 (服务端 flush 时写的 user 行) ⇒ 端侧算合成 id
    //   `supplement:<inbox_id>` ⇒ 跟直播时插的那条**是同一条** (不重复显示)。
    let inboxId: string | null | undefined;
    // ★ [T-399] 终态标记 —— 服务端 metadata 里有就带，缺失当没有。
    let emptyReply: boolean | undefined;
    let terminalReason: string | null | undefined;
    // ★ [T-400] 「这一轮没接回来」标记（服务端写 metadata.stalled）—— 只认严格 true。
    let stalled: boolean | undefined;
    // ★ [T-040] 客户端身份（顶层 + metadata 两处都取）。
    let clientMsgId: string | null | undefined;
    if (m.metadata) {
      try {
        const meta = typeof m.metadata === "string" ? JSON.parse(m.metadata) : m.metadata;
        if (Array.isArray(meta?.image_urls)) imageUrls = meta.image_urls as string[];
        if (Array.isArray(meta?.attached_file_ids))
          attachedFileIds = meta.attached_file_ids as string[];
        // chat-id-9: 知识库引用 id — server 落进 user message 的 metadata.knowledge_refs。
        if (Array.isArray(meta?.knowledge_refs)) knowledgeRefs = meta.knowledge_refs as string[];
        // ★ [T-144] user 行**不取** metadata.turnKey（那是 assistant 行的轮次身份专用键）：
        //   注入的 user 行若也用它 ⇒ 与同一轮 assistant 行逐字相同 ⇒ 被当成同一轮的两份副本
        //   ⇒ **assistant 正文被合并进 user 行** ⇒ LLM 正文渲染成橙色 user 气泡
        //   （真机 session 1186 · 安卓端实测）。排序锚点另起 segmentAnchor。
        if (m.role === "user") {
          const anchor = meta?.segmentAnchor as
            | { turnKey?: unknown; index?: unknown }
            | undefined;
          const at = typeof anchor?.turnKey === "string" ? anchor.turnKey : "";
          const ai = typeof anchor?.index === "number" ? anchor.index : 0;
          if (at && ai >= 1) turnKey = `${at}#${ai}`;
        } else if (typeof meta?.turnKey === "string" && meta.turnKey) {
          turnKey = meta.turnKey;
        }
        isSystemNotice = isSystemNoticeMetadata(meta);
        // ★ [T-288 · 2026-12-01] 机器信来源分类 / 抬头 / 卡片引用（口径在 lib/machine-notice.ts）。
        noticeKind = readNoticeKind(meta);
        noticeLabel = readNoticeLabel(meta);
        cardRef = readCardRef(meta);
        if (meta?.inbox_id != null && meta.inbox_id !== "") {
          inboxId = String(meta.inbox_id);
        }
        // ★ [T-399] 终态标记：`emptyReply` 只认布尔 true（服务端每次重算写入），
        //   `terminalReason` 只认非空字符串（轮次进行中服务端不写这个键）。
        if (typeof meta?.emptyReply === "boolean") emptyReply = meta.emptyReply;
        if (typeof meta?.terminalReason === "string" && meta.terminalReason) {
          terminalReason = meta.terminalReason;
        }
        // ★ [T-400] 服务端 `metadata.stalled`（只认严格 true）⇒ 历史行还原「未收到服务端回复」。
        if (meta?.stalled === true) stalled = true;
        if (typeof meta?.client_msg_id === "string" && meta.client_msg_id) {
          clientMsgId = meta.client_msg_id;
        }
        if (Array.isArray(meta?.attached_files)) {
          attachedFileNames = (
            meta.attached_files as Array<{ file_id?: unknown; filename?: unknown }>
          )
            .filter((f) => f && (f as { file_id: unknown }).file_id)
            .map((f) => ({
              fileId: String((f as { file_id: unknown }).file_id),
              name: String((f as { filename?: unknown }).filename || "附件"),
            }));
        }
      } catch {
        /* ignore malformed metadata */
      }
    }
    return {
      id: String(m.id),
      role: m.role === "user" ? "user" : "assistant",
      content: m.content,
      createdAt: m.created_at,
      imageUrls,
      attachedFileIds,
      attachedFileNames,
      // chat-id-9: 知识库引用 id — server metadata.knowledge_refs。
      knowledgeRefs,
      // ★ v2 轮次身份 —— 与流式帧顶层 turnKey 同值。
      turnKey,
      // ★ [2026-11-16] 系统注记判据（lib/sse/turn-identity.ts）。
      isSystemNotice,
      // ★ [T-288 · 2026-12-01]: 机器信来源分类 / 服务端抬头 / 卡片引用。
      noticeKind: noticeKind ?? null,
      noticeLabel: noticeLabel ?? null,
      cardRef: cardRef ?? null,
      // ★ [订正 28 · L-28r] 这一行是「补充」(会话收件箱) ⇒ 端侧按它算合成 id。
      inboxId,
      // ★ [T-399] 服务端终态标记 —— 刷新后仍可渲染「已停止」/「本轮没有内容」。
      emptyReply,
      terminalReason,
      // ★ [T-040] 客户端身份（顶层优先，metadata 兜底）。
      clientMsgId: clientMsgId ?? (typeof m.client_msg_id === "string" ? m.client_msg_id : null),
      // ★ [T-400] 服务端「这一轮没接回来」标记 —— 刷新后仍显示「未收到服务端回复」。
      stalled,
      // 阶段 8: 撤回态透传（MessageBubble 占位 + 关菜单）。
      recalled: m.recalled ?? false,
      recalledAt: m.recalled_at ?? null,
      // A2-D4-02 · 时间线 —— 缺失 / null / 脏数据 ⇒ undefined（不渲空容器）。
      //   ★ [T-175] PC 首屏拿到的 phases_json **已剥掉 thinking 段**（服务端剥的）
      //   ⇒ 这里解析出来的只有 tool 段 ⇒ 思考明细等点开时另拉（fetchMessagePhases）。
      phases: parsedPhases.phases,
      // ★ [T-423-pc] 段骨架（一次解析）—— 老消息 / 脏数据 undefined ⇒ 折叠形态不变。
      segmentsJson: m.segments_json ?? null,
      // ⚠️ 首屏 `include_phases=0` 时服务端**剥掉 thinking 段**；thinking 全文要等
      //    `loadPhasesFor` 拉完整 phases 时按 thinkingIndex/phaseRef 从那里补。
      segments,
      // 任务书 04 P-4 · 富事件 —— 没有它，刷新后交付物卡片全丢。
      //   ★ [T-156] 由 `parsePhasesOnce` 同一次解析派生（不二次 JSON.parse）。
      //   ★ [T-175] 富事件来自 **tool 段** ⇒ 剥 thinking 不影响它 ⇒ 交付物卡片照常显示。
      richEvents: parsedPhases.richEvents,
      // ★ [T-175] 计数（折叠态显示用）—— 服务端从**完整** phases_json 数好给的。
      thinkingCount,
      toolCallCount,
    };
  });
}

export async function getHistory(chatId: string): Promise<{
  /** ★ [T-156] 首屏只有最近 HISTORY_INITIAL_LIMIT 条，更早的按需加载。 */
  messages: ChatMessage[];
  /** ★ [T-156] 继续往前翻的 cursor（null = 没有更早的了）。 */
  nextCursor: string | null;
  /** ★ [T-156] 首屏最老那条的 server id —— 增量加载去重锚点。 */
  oldestMessageId: string | null;
}> {
  const { rows, oldestCursor } = await fetchHistoryAroundEnd(chatId);
  return {
    messages: mapHistoryRows(rows),
    nextCursor: oldestCursor,
    oldestMessageId: rows.length > 0 ? String(rows[0].id) : null,
  };
}

/** ★ [T-156] ChatDetail 的「加载更早」入口 —— 行已映射成端侧 ChatMessage。 */
export async function loadOlderMessages(
  chatId: string,
  cursor: string | null,
  anchorId: string,
): Promise<{ messages: ChatMessage[]; nextCursor: string | null }> {
  const { rows, nextCursor } = await loadOlderHistoryPage(chatId, cursor, anchorId);
  return { messages: mapHistoryRows(rows), nextCursor };
}

// ─────────── ChatDetail P0 (阶段 8) — 单条消息 / approval 接口 ───────────
// 对齐 gacode-web `src/lib/api.ts:988-1055` 同款, server 端
//   PATCH  /api/v1/yinian/messages/:id/recall
//   DELETE /api/v1/yinian/messages/:id
//   POST   /api/v1/yinian/sessions/:id/approvals/:pendingId/decision
// 鉴权走普通 Bearer (跟 fetch 拦截器一致), 客户端再调 invalidateQueries
// 兜底刷新 [history, chatId] 让服务端回流.

// ===== 撤回 (recall) =====
// server 端 unified-api/src/modules/yinian/yinian.service.js:840
//   RECALL_WINDOW_SEC = 120  (2 分钟, 客户端 UI 也卡这窗口, 超时按钮灰)
//   yinian.routes.js:508  PATCH /messages/:id/recall
//   重复调 = 幂等返当前状态. 失败 → Error 抛到 mutation onError.
export interface RecallMessageResult {
  id: string;
  recalled: boolean;
  recalled_at?: string | null;
}

export function recallMessage(id: string): Promise<RecallMessageResult> {
  return request<RecallMessageResult>(`/yinian/messages/${id}/recall`, {
    method: "PATCH",
  });
}

// ===== 删除 (soft delete) =====
// server 端 yinian.service.js:870 + yinian.routes.js:516
//   无窗口, deleted_at = now. 客户端 store 立即移除, invalidate 兜底.
export function deleteMessage(
  id: string,
): Promise<{ success: true; id: string }> {
  return request<{ success: true; id: string }>(`/yinian/messages/${id}`, {
    method: "DELETE",
  });
}

// ===== Tool approval 决策 =====
// server 端 yinian.chat.routes.js:662 POST /sessions/:id/approvals/:pendingId/decision
//   body.action ∈ 'deny' | 'once' | 'session' | 'always'
//   透传到 gaclaw /admin/approve-pending/:pendingId (alignment with Android
//   ApprovalBanner.kt). client 这里只是包装, 业务路由在 server.
export type ApprovalAction = "deny" | "once" | "session" | "always";

export interface ApprovalDecisionResult {
  ok: boolean;
  action: ApprovalAction;
  pendingId: string;
  ttlSec?: number;
  data?: unknown;
}

export function submitApprovalDecision(
  sessionId: string,
  pendingId: string,
  action: ApprovalAction,
): Promise<ApprovalDecisionResult> {
  return request<ApprovalDecisionResult>(
    `/yinian/sessions/${sessionId}/approvals/${pendingId}/decision`,
    {
      method: "POST",
      body: JSON.stringify({ action }),
    },
  );
}

// ===== Tool approval 旧路径 (兼容 Android 旧 client) =====
// yinian.chat.routes.js:556  POST /approvals  (body 带 sessionId/toolId/pendingId)
// 保留作为兼容入口: 新 banner 走 decision 路径, 旧 store 仍可能 hit 这条.
export function submitApprovalDecisionLegacy(input: {
  sessionId: string;
  toolId: string;
  pendingId?: string;
  tool?: string;
  action: ApprovalAction;
  ttlSec?: number;
}): Promise<{ ok: boolean; action: ApprovalAction; ttlSec?: number; pendingId?: string; data?: unknown }> {
  return request<{ ok: boolean; action: ApprovalAction; ttlSec?: number; pendingId?: string; data?: unknown }>(
    `/yinian/approvals`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

// =========================================================================
// 任务书 04 · 契约 §9 (L-41 / L-42) + 契约 §7 (L-26 ~ L-30) 的两个**新**出口
//
// ⛔ 这两个函数**不动** `request<T>()` —— 那个函数把 HTTP 状态码和 body 吞了
//   (失败只 throw 一个普通 Error), 而下面两个场景**必须**拿到它们:
//     · `stream-state` 的成功响应**不是** v2 `{ok,data}` 形状 (server 直接返
//       八个键的裸对象) ⇒ 走 `request()` 会被当成失败;
//     · 审批 409 的 `decidedBy` / `decidedAt` **只在 body 里** (契约 L-29)
//       ⇒ 走 `request()` 就丢了 (契约 L-26 ~ L-30 的「后到者不报错」判据)。
// =========================================================================

/** 服务端侧待审批条目 (契约 L-43) —— `pending_id` 是**唯一**能用来裁决的标识。 */
export interface StreamStatePendingApproval {
  /** ★ 审批身份 (契约 L-21) —— 只有它能用来提交裁决。 */
  pending_id: string;
  tool?: string | null;
  title?: string | null;
  risk_level?: string | null;
}

/** `GET /yinian/sessions/:id/stream-state` 的响应体 (契约 L-42 的八个键)。 */
export interface StreamState {
  /** 该会话当前有无在跑的轮次。 */
  running: boolean;
  /** 本轮标识 (跨请求稳定, 与游标同生命周期) —— 契约 D4。 */
  turnKey: string | null;
  /** 当前可接的起点游标 (纯十进制数字串)。 */
  lastEventId: string | null;
  /** 现在能不能 attach。 */
  canAttach: boolean;
  /** `canAttach === false` 时的机器可读原因码。 */
  reason: string | null;
  /** 本轮阶段。 */
  phase: string | null;
  /** 本轮已产出帧数。 */
  frameCount: number | null;
  /** ★ 服务端侧待审批列表 (契约 L-43)。 */
  pendingApprovals: StreamStatePendingApproval[];
}

/**
 * emptyStreamState —— 「可达但没有在跑的轮次」的归一形态。
 *
 * ⚠️ 与 `null` 的区别是**本轮重构 (R2-web) 的关键**:
 *   · `null` ⇒ **问不到** (网络失败 / 5xx / 鉴权) ⇒ 回落历史, **不抹游标** (缺陷 A-3 / 断言 B6)
 *   · 本对象 ⇒ **问到了, 但没在跑** ⇒ 回落历史, 游标作废 (这一轮结束了)
 */
function emptyStreamState(): StreamState {
  return {
    running: false,
    turnKey: null,
    lastEventId: null,
    canAttach: false,
    reason: null,
    phase: null,
    frameCount: null,
    pendingApprovals: [],
  };
}

/**
 * getStreamState —— 进场第一问 (契约 L-41 / L-57)。
 *
 * 失败**不抛给用户**: 端侧拿不到就静默走历史补拉 (与 web 定稿版同款降级思路)。
 *
 * ★ 重构轮 R2-web: **「问不到」与「没在跑」必须分开** (缺陷 A-3 / 断言 B6)。
 *   · 返回 `null`      ⇒ **问不到** (网络失败 / 5xx / 鉴权) ⇒ 回落历史, **不抹游标**
 *   · 返回 `StreamState` ⇒ **问到了** ⇒ 看 `running` / `canAttach` 决定接不接
 *   ⚠️ 老服务端 (还没上这个端点) ⇒ 404 ⇒ 归一成「没在跑」(`emptyStreamState`),
 *     **不是**「问不到」—— 否则端侧会把游标一直留着 (那是个永远用不上的游标)。
 *
 * ⚠️ 走裸 fetch 而不是 `request<T>()` —— server 的成功响应**不是** v2
 *   `{ok, data}` 形状 (是八个键的裸对象) ⇒ `request()` 会把它当失败抛掉。
 */
export async function getStreamState(
  sessionId: string,
): Promise<StreamState | null> {
  let res: Response;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    res = await fetch(`${API_BASE}/yinian/sessions/${sessionId}/stream-state`, {
      method: "GET",
      headers,
      credentials: "include",
      cache: "no-store",
    });
  } catch (err) {
    // 网络失败 ⇒ **问不到** ⇒ 回落历史, **不抹游标** (缺陷 A-3 / 断言 B6)。
    console.warn("[stream-state] 查询失败, 降级为历史补拉 (游标保留):", err);
    return null;
  }
  if (!res.ok) {
    // ★ 端点不存在 (服务端还没上这批) / session 不存在 ⇒ 服务端**答了** (404 也是答复)
    //   ⇒ 按「没在跑」处理 (游标作废 —— 下一轮会重发)。
    if (res.status === 404 || res.status === 501) {
      console.warn(
        `[stream-state] HTTP ${res.status} — 端点不存在, 按「没在跑」处理`,
      );
      return emptyStreamState();
    }
    // 5xx / 401 ⇒ **问不到** ⇒ 回落历史, **不抹游标**。
    console.warn(`[stream-state] HTTP ${res.status} — 降级为历史补拉 (游标保留)`);
    return null;
  }
  let raw: Partial<StreamState> | null = null;
  try {
    raw = (await res.json()) as Partial<StreamState>;
  } catch {
    // 响应体读不出来 ⇒ 算「问不到」。
    console.warn("[stream-state] 响应体读不出来, 降级为历史补拉 (游标保留)");
    return null;
  }
  // ⚠️ 载荷为空 ⇒ 服务端**答了** (只是没内容) ⇒ 「没在跑」, 不是「问不到」。
  if (!raw || typeof raw !== "object") return emptyStreamState();
  return {
    running: raw.running === true,
    turnKey: typeof raw.turnKey === "string" ? raw.turnKey : null,
    lastEventId: typeof raw.lastEventId === "string" ? raw.lastEventId : null,
    canAttach: raw.canAttach === true,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    phase: typeof raw.phase === "string" ? raw.phase : null,
    frameCount: typeof raw.frameCount === "number" ? raw.frameCount : null,
    pendingApprovals: Array.isArray(raw.pendingApprovals)
      ? raw.pendingApprovals.filter(
          (p): p is StreamStatePendingApproval =>
            !!p &&
            typeof p.pending_id === "string" &&
            p.pending_id !== "",
        )
      : [],
  };
}

/** 审批裁决的结果 (契约 L-26 ~ L-30)。 */
export interface ApprovalDecisionOutcome {
  /** 服务端是否受理 (HTTP 2xx ⇒ true)。 */
  ok: boolean;
  /** HTTP 状态码 (409 = 已被别的端裁决过)。 */
  status: number;
  /** 机器可读错误码 (409 ⇒ `APPROVAL_ALREADY_DECIDED`)。 */
  code: string | null;
  /** 先到者的端标识 (`web` / `pc` / `android`) —— 契约 L-29。 */
  decidedBy: string | null;
  /** 先到者的裁决时刻。 */
  decidedAt: string | null;
}

/**
 * submitApprovalDecisionOutcome —— 提交裁决并**拿回** HTTP 状态码与 body。
 *
 * 为什么不用 `submitApprovalDecision()`: 那个函数走 `request<T>()`, 失败时
 * throw 一个普通 Error —— **状态码与 body 全丢** ⇒ 契约 L-26 ~ L-30 的
 * 「先到先得, 后到者拿到 409 + `decidedBy`」这条根本没法实现 (任务书 P-14)。
 *
 * ⚠️ 提交体只有 `{action}` (契约 L-22): ⛔ **两个端点都不收** snake 的
 *   `pending_id` (它在 URL 路径上), 旧端点 `/yinian/approvals` 额外要求
 *   `toolId` 必填 ⇒ 新端点是唯一正确出口。
 */
export async function submitApprovalDecisionOutcome(
  sessionId: string,
  pendingId: string,
  action: ApprovalAction,
): Promise<ApprovalDecisionOutcome> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const token = getAccessToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(
      `${API_BASE}/yinian/sessions/${sessionId}/approvals/${pendingId}/decision`,
      {
        method: "POST",
        headers,
        credentials: "include",
        cache: "no-store",
        // ★ 提交体只有 `{action}` (契约 L-22 / 任务书 P-10)
        body: JSON.stringify({ action }),
      },
    );
  } catch (err) {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      decidedBy: null,
      decidedAt: null,
    };
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object") {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = null;
  }
  const rawError = body ? body.error : null;
  const code =
    typeof rawError === "string"
      ? rawError
      : rawError &&
          typeof rawError === "object" &&
          typeof (rawError as { code?: unknown }).code === "string"
        ? (rawError as { code: string }).code
        : null;
  return {
    ok: res.ok,
    status: res.status,
    code,
    decidedBy:
      body && typeof body.decidedBy === "string" ? body.decidedBy : null,
    decidedAt:
      body && typeof body.decidedAt === "string" ? body.decidedAt : null,
  };
}

// ─────────── Notifications (top-level, 非 /yinian/*) ───────────

export async function listNotifications(
  unread: boolean,
): Promise<NotificationsListResponse> {
  const q = unread ? "?unread=true" : "";
  const raw = await request<{
    notifications: unknown[];
    unreadCount: number;
  }>(`/notifications${q}`);
  return normalizeNotificationList(raw);
}

// ─────────── Notifications: mark read ───────────
// 端点 /notifications/:id/read (PATCH) + /notifications/read-all (PATCH) —
// server 端走 notifications/notification.routes.js:140-176, 单条 + 批量都返 { ok: true }.
// 客户端在 onSuccess 调 queryClient.invalidateQueries 把 unread 计数 / 列表刷新.

export function markNotificationRead(id: string): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/notifications/${id}/read`, { method: "PATCH" });
}

export function markAllNotificationsRead(): Promise<{ ok: true }> {
  return request<{ ok: true }>("/notifications/read-all", { method: "PATCH" });
}

/**
 * 通知偏好 — 客户端 localStorage 持久化 (gacode-electron 0.7.5).
 *
 * 设计依据: server 端 agent_push_preferences 表在 unified-api / Android 上是
 * 接入的, 但 electron renderer 阶段没有 `/agent-push-preferences` 端点;
 * 不引入 send-blocker (要 PM 拍板走哪个 server 入口). 客户端先落 localStorage
 * 让"通知设置入口"有地方存用户偏好, 后续 server endpoint 接通再切回.
 *
 * 字段:
 *   enabled:        boolean — 总开关, 关掉后 SSE bridge 收到也只走 in-app toast,
 *                              不弹系统通知 + 不发 SSE → 子系统入 IPC.
 *   desktopEnabled: boolean — 系统通知栏 (Electron main `new Notification()`)
 *   inAppEnabled:   boolean — 应用内 toast
 *   categories:     { [category]: boolean } — 按类目屏蔽 (system / chat /
 *                                               library / delivery). false 时该
 *                                               类不弹任何通知
 *
 * localStorage key: "gacode.notification-prefs.v1"
 */
export interface NotificationPrefs {
  enabled: boolean;
  desktopEnabled: boolean;
  inAppEnabled: boolean;
  categories: {
    system: boolean;
    chat: boolean;
    library: boolean;
    delivery: boolean;
  };
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  enabled: true,
  desktopEnabled: true,
  // ★ [2026-12-07 用户拍板] 应用内居中 toast 默认**关**。
  //   它是屏幕正中的大卡片，用户正在操作时打扰很重；系统通知（Windows 原生
  //   横幅，桌面右下角）**保留**，提醒能力不丢。
  //   ⚠️ 用户仍可在 设置 → 通知偏好 里手动打开（能力保留，只改默认值）。
  inAppEnabled: false,
  categories: {
    system: true,
    chat: true,
    library: true,
    delivery: true,
  },
};

const NOTIFICATION_PREFS_KEY = "gacode.notification-prefs.v1";

/**
 * 「应用内 toast 默认关」这次变更的**一次性迁移标记**。
 *
 * 为什么需要：`inAppEnabled` 的默认值从 true 改成 false 只影响**新用户**；
 * 老用户 localStorage 里已经存了 `inAppEnabled: true` ⇒ 展开时被 `...parsed`
 * 覆盖回 true ⇒ 改动对现网无效（本次就是为了让现网用户不再被居中卡片打扰）。
 *
 * 迁移策略（只跑一次）：
 *   · 没有这个标记（= 升级上来的老用户）⇒ 把 `inAppEnabled` 强制置 false，写标记；
 *   · 之后用户在设置里手动打开 ⇒ 标记已存在 ⇒ **不再覆盖**，尊重用户选择。
 *   ⛔ 不要用「每次 load 都强制 false」——那会让设置开关失效。
 */
const IN_APP_TOAST_OFF_MIGRATED_KEY = "gacode.inapp-toast-off-migrated.v1";

export function loadNotificationPrefs(): NotificationPrefs {
  if (typeof localStorage === "undefined") return DEFAULT_NOTIFICATION_PREFS;
  try {
    const raw = localStorage.getItem(NOTIFICATION_PREFS_KEY);
    if (!raw) return DEFAULT_NOTIFICATION_PREFS;
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
    const merged: NotificationPrefs = {
      ...DEFAULT_NOTIFICATION_PREFS,
      ...parsed,
      categories: {
        ...DEFAULT_NOTIFICATION_PREFS.categories,
        ...(parsed.categories ?? {}),
      },
    };
    // ★ [2026-12-07] 一次性迁移：老存档的 inAppEnabled=true 覆盖掉新默认值。
    if (localStorage.getItem(IN_APP_TOAST_OFF_MIGRATED_KEY) !== "1") {
      merged.inAppEnabled = false;
      try {
        localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(merged));
        localStorage.setItem(IN_APP_TOAST_OFF_MIGRATED_KEY, "1");
      } catch {
        /* 写不进去也不影响本次返回值 */
      }
    }
    return merged;
  } catch {
    return DEFAULT_NOTIFICATION_PREFS;
  }
}

export function saveNotificationPrefs(prefs: NotificationPrefs): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(prefs));
    // 通知 SSE bridge 重读偏好 — 走 window event 让其他组件 (sse bridge)
    // 立即看到变化, 不需要 query refetch.
    window.dispatchEvent(
      new CustomEvent("gacode:notification-prefs-changed", { detail: prefs }),
    );
  } catch (err) {
    console.warn(
      "[gacode-notification-prefs] localStorage write failed",
      err,
    );
  }
}

// =========================================================================
// 阶段 4 — Notifications SSE
//
// 端点: GET /notifications/stream — unified-api notifications/notification.routes.js:46-83
// 鉴权: 同其它端点 — Bearer accessToken (内存) + refresh cookie (credentials: include)
// 载荷: text/event-stream, data: 行 JSON
//   - `{ type: "connected" }` 握手
//   - `{ type: "notification", notification: {id, title, body, ...} }` 新通知推送
//   - `: heartbeat\n\n` 心跳 (comments, EventSource 会忽略)
//
// 为什么不放主进程: 主进程 + renderer 都要带 in-memory token, 主进程没有
// (token 只在 AuthProvider 里), 让渲染层 EventSource 连更直接, query/cookie
// 跟 fetch 同一个会话共享; 拿到通知后通过 IPC 把 {title, body} 推主进程弹
// Windows Toast (系统通知栏)。
// =========================================================================
export const NOTIFICATION_STREAM_PATH = "/notifications/stream";

export function getNotificationStreamUrl(): string {
  return `${API_BASE}${NOTIFICATION_STREAM_PATH}`;
}

// =========================================================================
// SSE 鉴权 accessor — EventSource 不能自定义 header (浏览器限制),
// 必须把 token 拼到 ?token= query 上。这条 getter 由 AuthProvider mount 时
// 注册 (跟 cancel / upload 同一套用法), SSE 客户端读它拼 URL。
// =========================================================================
type AuthTokenGetter = () => string | null;
let sseTokenGetter: AuthTokenGetter = () => null;
export function registerSseAuthAccessor(getter: AuthTokenGetter): void {
  sseTokenGetter = getter;
}

export function getAccessTokenForSse(): string | null {
  return sseTokenGetter();
}

/**
 * 构造 EventSource URL: 携带 access token 到 ?token= query.
 *
 * 必须配合 server 端允许 (unified-api auth 插件读 query token, 跟 bearer
 * header 等价). 这样 web 跟 electron 共用同一套 SSE 流.
 *
 * 注: 真实用户流拿 cookie (refresh 路径会自动轮换); demo E2E 模式不连 SSE.
 */
export function buildNotificationStreamUrl(): string {
  const base = getNotificationStreamUrl();
  const tok = sseTokenGetter();
  if (!tok) return base;
  return `${base}?token=${encodeURIComponent(tok)}`;
}

// =========================================================================
// 阶段 3 — Library / Deliveries / Profile
//
// 端点跟 unified-api yinian.routes.js + library.routes.js + profile.routes.js
// 对齐, 命名风格跟 web 同步, 改时两边一起改.
// =========================================================================

// ─────────── Library ───────────
// yinian_library_item shape (server 端): web LibraryItem = { id, type, title,
// url?, tags?, createdAt }. type ∈ 'image' | 'doc' | 'link' (DB modality 映射).
export interface LibraryItem {
  id: string;
  type: "image" | "doc" | "link" | "text";
  /**
   * 原始模态 — server **真实出参** (unified-api/src/modules/yinian/library.routes.js:131
   *   `modality: atom.modality`; 详情端点 /yinian/memories/:id 也带, yinian.service.js:63).
   *
   * ⚠️ 为什么需要它: `type` 是被压扁过一档的值 (MODALITY_TO_WEB_TYPE,
   *    library.routes.js:82-88: text→link / file→doc / audio|video→doc),
   *    所以 `type === "link"` 分不清「纯文本正文」和「真链接」,
   *    `type === "doc"` 分不清「文档」和「音频/视频」—— 原始模态只有 modality 保留。
   *
   * 2026-10-26: 补上本字段 (只加类型声明, 不改任何运行时逻辑)。
   *    ⚠️ web 侧 `gacode-web/src/lib/api.ts:1089-1099` 的 LibraryItem **没有**声明
   *       modality ⇒ 这是「服务端真实出参, 但两端类型都没写」, 本批只补 PC 一侧。
   */
  modality?: "text" | "image" | "file" | "audio" | "video";
  title: string;
  url?: string;
  tags?: string[];
  createdAt: string;
}

export async function listLibrary(params: {
  type?: string;
  tag?: string;
  keyword?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<{
  items: LibraryItem[];
  total?: number | null;
  hasMore: boolean;
  page?: number;
  pageSize?: number;
}> {
  const qs = new URLSearchParams(
    Object.entries(params).filter(
      ([, v]) => v !== undefined && v !== "",
    ) as [string, string][],
  ).toString();
  return request<{
    items: LibraryItem[];
    total?: number | null;
    hasMore: boolean;
    page?: number;
    pageSize?: number;
  }>(`/yinian/library${qs ? `?${qs}` : ""}`);
}

// ─────────── Library 详情 (GET /yinian/memories/:id) ───────────
//
// B-21 (2026-10-26): 知识库详情数据源改成**与 web 同端点**。
//
//   web 运行时实际调的 URL (事实源):
//     gacode-web/src/app/(main)/library/[id]/page.tsx:118   getMemoryAtomMapped(id)
//       → gacode-web/src/lib/library-api.ts:211-213         rawGetMemoryAtom(id).then(mapAtomToDto)
//       → gacode-web/src/lib/api.ts:1223-1225               request(`/yinian/memories/${id}`)
//   ⚠️ web 的 `gacode-web/src/lib/api.ts:1184-1195` **也**叫 getLibraryItem, 但它是
//      「list + id 过滤」的兜底 (它自己的注释 :1181-1183 明说「后端 unified-api 暂无
//      GET /library/:id, 临时走 list」), 详情页**没有**用它 ⇒ 它不是详情数据源。
//
//   server 注册行 (安全核查证据 —— 这个端点确实存在, 不是坏的领先实现):
//     unified-api/src/modules/yinian/yinian.routes.js:385
//       fastify.get('/memories/:id', { preHandler: fastify.requireAuth }, async (req) => {
//         const data = await yinianService.getMemoryAtom(userId, req.params.id);
//     (归属校验在 service 里: yinian.service.js:209-215, 非本人 → 404)
//   ⇒ 端点在 ⇒ 按 B-21 把 PC 改成同 URL。
//   (另一个端点 GET /yinian/library/:id 也存在 ——
//    unified-api/src/modules/yinian/library.routes.js:479 —— 但 web 详情页不用它。)
//
//   ⚠️ 该端点出参是 **snake_case** (server atomToApi, yinian.service.js:46-71):
//      { id, user_id, content, metadata, tags, modality, raw_ref, status,
//        error_msg, created_at, updated_at }
//      ⇒ 必须做 snake→camel 运行时映射, 否则 content / url / createdAt 全是
//        undefined (web 踩过这个坑, 见 gacode-web/src/lib/api.ts:1197-1205)。
//

/** GET /yinian/memories/:id 的 wire 形状 (server atomToApi 出参) */
interface MemoryAtomWire {
  id: string;
  content?: string;
  metadata?: { title?: string; tags?: string[] } | null;
  tags?: string[];
  modality?: string;
  raw_ref?: string | null;
  created_at?: string;
}

/**
 * DB modality → web type — 与 server 端 MODALITY_TO_WEB_TYPE 同款
 * (unified-api/src/modules/yinian/library.routes.js:82-88)
 */
const MODALITY_TO_WEB_TYPE: Record<string, LibraryItem["type"]> = {
  image: "image",
  file: "doc",
  text: "link",
  audio: "doc",
  video: "doc",
};

/** 详情条目 — LibraryItem + 正文 (list DTO 不带 content) */
export type LibraryItemDetail = LibraryItem & { content?: string };

/**
 * wire (snake_case) → LibraryItemDetail (camelCase).
 *
 * 对齐 web 的 mapAtomToDto (gacode-web/src/lib/library-api.ts:111-130), 但**没有照抄
 * web 的一个已知漏洞**: web 的 mapAtomToDto 读 `raw.title` —— wire 上根本没有 title
 * 字段 (标题在 metadata.title 里, server 的 libraryItemToDto 也是读 meta.title,
 * library.routes.js:132) ⇒ web 详情页标题恒为「未命名」(web 自己的注释
 * gacode-web/src/lib/library-api.ts:117 明说这是「已知 UX 漏洞」)。
 * PC 这里读 metadata.title, 保住 PC 现有的标题显示 (不引入回归)。
 */
function mapMemoryAtomToLibraryItem(raw: MemoryAtomWire): LibraryItemDetail {
  const meta = raw.metadata ?? {};
  return {
    id: raw.id,
    type: MODALITY_TO_WEB_TYPE[raw.modality ?? ""] ?? "link",
    modality: raw.modality as LibraryItem["modality"],
    title: typeof meta.title === "string" ? meta.title : "",
    url: raw.raw_ref ?? undefined,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    createdAt: raw.created_at ?? "",
    content: raw.content,
  };
}

export async function getLibraryItem(
  id: string,
  withContent = false,
): Promise<LibraryItemDetail> {
  const raw = await request<MemoryAtomWire>(`/yinian/memories/${id}`);
  const item = mapMemoryAtomToLibraryItem(raw);
  // withContent=false 时不带正文 (list DTO 语义: 正文按需开启)
  if (!withContent) delete item.content;
  return item;
}

export function deleteLibraryItem(id: string): Promise<{ success: true }> {
  return request<{ success: true }>(`/yinian/library/${id}`, {
    method: "DELETE",
  });
}

export interface CreateLibraryItemInput {
  type: "image" | "doc" | "link" | "text";
  title: string;
  url?: string;
  tags?: string[];
}

export function createLibraryItem(
  input: CreateLibraryItemInput,
): Promise<LibraryItem> {
  return request<LibraryItem>("/yinian/library", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// =========================================================================
// Library 编辑 + Tag 列表 + 批量删除 (P0/P1, gacode-electron 0.7.2)
//
//   - PATCH /yinian/library/:id      server 已接 (部分更新 title/tags/content/url)
//   - GET   /yinian/library/tags     server 已接 (group by 聚合当前用户所有 memory tag)
//   - DELETE /yinian/library/:id    server 已接, 批量 = 客户端 fan-out (无新 endpoint),
//                                    跟 gacode-web `batchDeleteLibraryItems` 同一策略
// =========================================================================
export interface UpdateLibraryItemInput {
  title?: string;
  tags?: string[];
  url?: string;
  content?: string;
}

export function updateLibraryItem(
  id: string,
  patch: UpdateLibraryItemInput,
): Promise<LibraryItem> {
  return request<LibraryItem>(`/yinian/library/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export interface LibraryTag {
  name: string;
  count: number;
}

export async function listLibraryTags(): Promise<{ tags: LibraryTag[] }> {
  return request<{ tags: LibraryTag[] }>("/yinian/library/tags");
}

/**
 * 批量删除 — 客户端 fan-out (无新 endpoint).
 * 跟 gacode-web `api.ts:batchDeleteLibraryItems` 同款, 失败部分用 thrown Error
 * 聚合给 toast. 返回 { succeeded, failed }, 单一使用方用它来局部重试 or 提示.
 */
export async function batchDeleteLibraryItems(
  ids: string[],
): Promise<{ succeeded: string[]; failed: { id: string; error: string }[] }> {
  const results = await Promise.allSettled(
    ids.map((id) => deleteLibraryItem(id).then(() => id)),
  );
  const succeeded: string[] = [];
  const failed: { id: string; error: string }[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      succeeded.push(r.value);
    } else {
      const reason = r.reason;
      const error =
        reason instanceof Error ? reason.message : String(reason ?? "未知错误");
      failed.push({ id: ids[i], error });
    }
  });
  return { succeeded, failed };
}

// ─────────── Link summarize (阶段 7 — Browser AI 总结) ───────────
// 端点: POST /api/v1/yinian/links/summarize — unified-api
//       `src/modules/yinian/yinian.links.routes.js:154`. schema:
//   body: { url: string (required, max 2048), title?: string }
//   resp: { ok, data: { summary, url, title } }
// 跟 Android 端 `BrowserViewModel.summarizeLink()` 行为对齐.
export interface LinkSummaryResponse {
  summary: string;
  url: string;
  title: string;
}

export function summarizeLink(
  url: string,
  title?: string,
): Promise<LinkSummaryResponse> {
  return request<LinkSummaryResponse>("/yinian/links/summarize", {
    method: "POST",
    body: JSON.stringify({ url, title: title ?? "" }),
  });
}

// ─────────── Deliveries ───────────
// 端点跟 unified-api deliverables.routes.js 对齐. server 端 list DTO
// 字段: id, sessionId, messageId, deliverableType, title, url, thumbnailUrl,
// mimeType, sizeBytes, prompt, origin, createdAt.
//
// 阶段 7 (0.7.5) 增量: listDeliverables 新增 origin 参数 (deliveries-10),
// type 也可用 sessionId 反查 (deliveries-id-7 用于关联 chat session 跳回).
export interface Deliverable {
  id: string;
  sessionId: string;
  messageId: string;
  deliverableType: "image" | "web" | "document";
  title?: string;
  url?: string;
  thumbnailUrl?: string;
  mimeType?: string;
  sizeBytes?: number | string;
  prompt?: string;
  /**
   * [2026-10-22 两条下载路径对齐] 下载展示名 — 服务端单点算好 (= 直连 URL 的
   * Content-Disposition 里那一个), 形如 `17926600121500-销售报表.xlsx`.
   * **可选**: 外链交付物 / 老数据 / 历史交付物 上可能没有 → 前端必须退回 `title`,
   * 不能因为缺这个字段就让下载拿不到文件名。见 pickDeliverableDownloadName.
   */
  displayName?: string | null;
  /** "ai_generated" | "user_uploaded" | null (legacy) — server 已硬过滤掉 user_uploaded */
  origin?: string | null;
  createdAt: string;
  // 仅 detail 端点
  description?: string;
  userId?: string;
  toolName?: string;
  metadata?: unknown;
  updatedAt?: string;
}

export interface DeliverableListResponse {
  items: Deliverable[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
  /**
   * ★ a4 契约 v1 · 拉模式兜底 —— 「已经被服务端删掉的交付物主键」。
   *
   *   服务端在列表响应里带这个字段 (unified-api deliverables.routes.js:369
   *   聚合三个软删来源, :379 放进响应体) ⇒ 端侧据此把「已删除」集合补齐
   *   (a4 帧推是 best-effort, 没开聊天页就收不到 ⇒ 正确性靠这条路)。
   *
   *   ⚠️ **可选字段**: 老服务端没有它 ⇒ `undefined` ⇒ 端侧当「没这回事」,
   *   ⛔ 不得当成错误、不得因此崩、不得当成空数组以外的异常态。
   */
  removedIds?: string[];
}

export async function listDeliverables(params: {
  type?: string;
  page?: number;
  pageSize?: number;
  sessionId?: string;
  keyword?: string;
  /**
   * 按 origin 过滤（"ai_generated" | "user_uploaded"）.
   * [2026-10-15 web 端交付中心需求] 服务端目前还没接受 `?origin=` query
   *   (unified-api deliverables.routes.js:139 schema 仅有 type/sessionId/keyword/page/pageSize,
   *    origin 过滤是写死的 ORIGIN_NOT_USER_UPLOADED, 不接受参数).
   *   前端先把参数透传, 后端补 schema 后即生效; 不传 = 老行为不变.
   */
  origin?: string;
} = {}): Promise<DeliverableListResponse> {
  const qs = new URLSearchParams(
    Object.entries(params).filter(
      ([, v]) => v !== undefined && v !== "",
    ) as [string, string][],
  ).toString();
  return request<DeliverableListResponse>(
    `/yinian/deliverables${qs ? `?${qs}` : ""}`,
  );
}

export function getDeliverable(id: string): Promise<Deliverable> {
  return request<Deliverable>(`/yinian/deliverables/${id}`);
}

export function deleteDeliverable(
  id: string,
): Promise<{ id: string; deletedAt: string }> {
  return request<{ id: string; deletedAt: string }>(
    `/yinian/deliverables/${id}`,
    { method: "DELETE" },
  );
}

/**
 * 0.7.5 deliveries-16 — retry 失败交付.
 *
 * ⚠️ 1:1 对齐 web (2026-10-26): web 端 **没有** 这个入口 —— 交付列表的 ⋮ 菜单
 *    只留「删除」(web `src/app/(main)/deliveries/page.tsx:680-683` 注释:
 *    「Android DeliveriesViewModel 不调 HTTP retry endpoint… web 没有这种后台
 *    下下载, retry 实际能力 = 用户点开详情页自己开 url」)。
 *    PC 列表页的「重新下载」按钮已按 1:1 删除; 这里只保留 api 包装, 与
 *    web `src/lib/api.ts:1353-1356` 的同名占位保持一致 (web 端同样没有 UI 调它)。
 *
 * server unified-api 当前没有 `/yinian/deliverables/:id/retry` 端点 (send-blocker);
 * 调用会 404 抛错.
 *
 * 预期 server contract (gagaOS 拍板时确认):
 *   POST /api/v1/yinian/deliverables/:id/retry
 *   resp: { ok, data: { id, status: 'pending'|'processing'|'ready'|'failed' } }
 */
export interface RetryDownloadResult {
  id: string;
  status?: string;
  retryAt?: string;
}

export function retryDownloadDeliverable(
  id: string,
): Promise<RetryDownloadResult> {
  return request<RetryDownloadResult>(
    `/yinian/deliverables/${id}/retry`,
    { method: "POST" },
  );
}

// =========================================================================
// DocumentPreview — 跟 Android DocumentViewerActivity v1.2.61 对齐
//   Android DocumentViewerActivity 用 fileId 形态分流:
//     · fileId 以 http/https 开头 (交付中心直链, gaclaw 落盘 llm/uploads)
//       → 直接 GET URL, 客户端解析 (DOCX/XLSX/PPTX/TXT)
//     · fileId 是 unified-api 的短 id (老 chat 附件 / DocumentsScreen)
//       → 走 /yinian/documents/{id}/raw 与 /text 端点
//   web 端 Deliverable 沿用同一套 (item.url 直接当 fileId 透传):
//     · 直链 URL: PDF 走 Google Docs Viewer iframe; TXT 客户端 UTF-8 解码;
//                 DOCX/XLSX/PPTX 当前不做 client-side 解析 (mammoth.js/xlsx 依赖会破
//                 AGENTS.md "绝不清单 - 不动 package.json"), 显式降级提示
//     · 短 id (理论分支, 当前 web 端没生成路径): 调 /yinian/documents/{id}/text
//   这一接口同时提供给 DocumentPreview 的"短 id"分支保留, server 端点在
//   unified-api/src/modules/yinian/yinian.routes.js:441-445, auth-gated.
// =========================================================================
export interface DocumentTextResponse {
  /** server 提取的纯文本 (DOCX 走 mammoth / XLSX 走 SheetJS / PPTX 走自实现 PptxParser / TXT 直读) */
  plainText: string;
  /** 可选 — server 端可能在 metadata 标注来源格式 ("docx" | "xlsx" | "pptx" | "pdf" | "txt") */
  format?: string;
  /** 可选 — 是否被截断 (大文件 server 端只取前 N KB) */
  truncated?: boolean;
}

export function getDocumentText(
  fileId: string,
): Promise<DocumentTextResponse> {
  return request<DocumentTextResponse>(`/yinian/documents/${fileId}/text`);
}

/**
 * 挑一个 blob 下载用的文件名 — 跟 web `src/lib/deliverable-download-name.ts:30-41`
 * 逐字同款 (web 那边是独立文件, PC 仓只能改 api.ts, 故放这里)。
 *
 * 优先级: 服务端 displayName → item.title → 调用方给的 fallback。
 * 注意这里只做「二选一」, 不做任何拼接 —— 拼接是服务端 release-display-name.js 的单点职责。
 */
export function pickDeliverableDownloadName(
  item: { displayName?: string | null; title?: string | null } | null | undefined,
  fallback: string,
): string {
  const displayName =
    typeof item?.displayName === "string" ? item.displayName.trim() : "";
  if (displayName) return displayName;

  const title = typeof item?.title === "string" ? item.title.trim() : "";
  if (title) return title;

  return fallback;
}

// ─────────── Profile ───────────
// server 端 profile.routes.js: PUT /profile body { displayName?, gender?, bio? }
// 至少传一个字段. 返回 profile row (id, username, displayName, gender, bio,
// avatar, email, createdAt).
export type Gender = "male" | "female" | "other" | "unspecified";

export interface ProfileData {
  id: string;
  username: string;
  displayName?: string;
  gender?: Gender;
  bio?: string;
  avatar?: string;
  email?: string;
  createdAt?: string;
}

export function getProfile(): Promise<ProfileData> {
  return request<ProfileData>("/gacode/profile");
}

// =========================================================================
// 「我的电脑」设备状态（GET /devices/me）
//
// ⛔ **这个端点返回裸对象**（不是本仓统一的 `{ok, data}` 信封）——
//   服务端 `unified-api/src/modules/yinian/device.routes.js:1194` 直接
//   `reply.code(200).send({ deviceId, deviceName, online, ... })`，
//   跟 `getStreamState` 同款 ⇒ **走 `request<T>()` 会被当成失败**
//   （`request` 判 `json.ok`，裸对象没有 `ok` 字段 ⇒ 直接 throw）。
//   ⇒ 这里自带一次裸 fetch（同 `getStreamState` 的做法与理由）。
//
// ⛔ **没绑电脑时 `deviceId` / `deviceName` 是 `null`**（不是 404）
//   ⇒ 端侧照常显示「还没绑定」，不要当错误。
// ⛔ **「在线」只有一个真源** = 服务端判的「设备通道当前是否已建立」（L-25t）
//   ⇒ 端侧**不得**拿 `lastSeenAt` 跟现在比差多少秒来自己判在线。
// =========================================================================

/** `GET /devices/me` 的响应体（裸对象，字段与服务端逐字对应）。 */
export interface MyDeviceInfo {
  deviceId: string | null;
  deviceName: string | null;
  online: boolean;
  lastSeenAt: string | null;
  replaced: boolean;
  boundAt: string | null;
}

/**
 * 查「这个账号绑了哪台电脑 / 在不在线」。
 *
 * @returns 设备信息；**问不到时返回 `null`**（网络失败 / 端点不存在 / 响应体读不出来）
 *   ⇒ 调用方要能降级显示，**不许**把 `null` 当成「离线」。
 */
export async function getMyDevice(): Promise<MyDeviceInfo | null> {
  let res: Response;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    const token = getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    res = await fetch(`${API_BASE}/devices/me`, {
      method: "GET",
      headers,
      credentials: "include",
      cache: "no-store",
    });
  } catch (err) {
    // 网络失败 ⇒ 问不到 ⇒ 返回 null（调用方降级显示，别显示成「离线」）。
    console.warn("[devices/me] 查询失败:", err);
    return null;
  }
  if (!res.ok) {
    // 404 / 501 ⇒ 端点不存在（老服务端）⇒ 同样按「问不到」处理。
    console.warn(`[devices/me] HTTP ${res.status} — 问不到设备状态`);
    return null;
  }
  let raw: Partial<MyDeviceInfo> | null = null;
  try {
    raw = (await res.json()) as Partial<MyDeviceInfo>;
  } catch {
    console.warn("[devices/me] 响应体读不出来");
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  return {
    deviceId: typeof raw.deviceId === "string" ? raw.deviceId : null,
    deviceName: typeof raw.deviceName === "string" ? raw.deviceName : null,
    online: raw.online === true,
    lastSeenAt: typeof raw.lastSeenAt === "string" ? raw.lastSeenAt : null,
    replaced: raw.replaced === true,
    boundAt: typeof raw.boundAt === "string" ? raw.boundAt : null,
  };
}

export interface UpdateProfileInput {
  /**
   * 空值语义 = **undefined** (不更新), 不是 null (清空) ——
   * 对齐 web (align-c-profile-notify.md C2-32): undefined 会被 JSON.stringify
   * 直接丢掉该 key ⇒ 服务端 `if (displayName !== undefined)` 不赋值 ⇒ 原值保留。
   */
  displayName?: string;
  gender?: Gender;
  bio?: string;
}

export function updateProfile(input: UpdateProfileInput): Promise<ProfileData> {
  return request<ProfileData>("/gacode/profile", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

// 头像上传 — 走 multipart (跟 web uploadAvatar 同形). server 端
// profile.routes.js: POST /profile/avatar, 字段名 'avatar' 或 'file'. 返
// { ok, data: { avatarUrl, size } }. 这里兼容 web 习惯: 返 { url } 给上层.
export async function uploadAvatar(
  file: File,
): Promise<{ url: string } | { avatar: string }> {
  const fd = new FormData();
  fd.append("avatar", file);
  const r = await request<{ avatarUrl?: string; avatar?: string; url?: string }>(
    "/gacode/profile/avatar",
    { method: "POST", body: fd },
  );
  // server 返 { avatarUrl }, web 端期望 { url }. 兼容两种命名.
  const url = r.avatarUrl || r.avatar || r.url;
  if (!url) throw new Error("头像上传响应缺少 url 字段");
  return { url };
}

// ─────────── IM 配对码 (批 G12 · 2026-11-04) ───────────
// 对齐 web `gacode-web/src/lib/api.ts:2032` 的 issueImBindingCode +
//      安卓 IMBindingScreen (ui/imbindings/IMBindingScreen.kt)。
//
// server contract (unified-api/src/modules/im-bindings/im-bindings.routes.js:66-91):
//   POST /api/v1/im-bindings/issue   (requireAuth)
//   body { label? }        — label maxLength 64
//   resp { ok, data: { code, expiresIn, label } }
//     · code      = 6 位数字 (纯数字, 无分隔)
//     · expiresIn = **秒** (CODE_TTL_MS = 5*60*1000 ⇒ 300) —— 不是毫秒!
//     · label     = 服务端回显 (可能为 null)
//
// ⚠️ 本页**不做**「已绑定列表 / 解绑」—— 那两个端点要 gaclaw internal token
//    (不是用户 auth), 安卓 PM 拍板的口径就是「只发码」。
export interface ImBindingCode {
  /** 6 位数字配对码 */
  code: string;
  /** 剩余有效秒数 (后端 TTL 300s) —— ⚠️ 单位是秒, 别当毫秒用 */
  expiresIn: number;
  /** 服务端回显的备注 (通常是用户名) */
  label: string | null;
}

export function issueImBindingCode(label?: string): Promise<ImBindingCode> {
  return request<ImBindingCode>("/im-bindings/issue", {
    method: "POST",
    body: JSON.stringify({ label }),
  });
}

// =========================================================================
// 2026-10-19 v0.7.2 — Profile / Auth 扩展 (审计 §3.9 / §3.11 补齐)
//
// 注销账户: DELETE /auth/account (unified-api auth.routes.js:124-133 + auth.service.js:393)
//   - JWT 鉴权, userId 只从 req.user.sub 取 (路由层强制, body 不读 userId, 防越权)
//   - 物理删 user + 全部关联数据 (16 张表) + 抹磁盘残留 (uploads / sandbox / avatars)
//   - 幂等: 已删账户再调仍返 200, 不冒 404
//
// 改密: POST /auth/change-password (unified-api auth.routes.js:140-147 + auth.service.js:214-233)
//   - JWT 鉴权
//   - body: { newPasswordHash } — argon2id 编码格式 ($argon2id$v=19$...$...), minLength 32, maxLength 512
//   - service 层 defense-in-depth 校验 startsWith('$argon2id$')
//   - 服务端不做二次 hash, 端侧必须用 argon2 算好再发
//
// 登出全部: POST /auth/logout-all (unified-api auth.routes.js:117-122)
//   - JWT 鉴权, 撤销该用户的所有 refreshToken (不删 user, 后续可重新登录)
//   - 改密后调这个, 其他人持有的旧 refreshToken 立刻失效
//
// 端侧 argon2 选型:
//   - 选 hash-wasm (轻量 WASM, ~30KB minified 用于 argon2 本身)
//   - 不依赖 Node native module (Electron renderer 走 chromium, 不能 require('argon2'))
//   - 不动 electron/preload.ts (不让 IPC 多一跳)
// =========================================================================

/**
 * 端侧 argon2id 哈希 — 跟 unified-api auth.service.js:155 (forgot-password-tools.js)
 * 用的参数对齐: timeCost=3 / memoryCost=65536 / parallelism=1 / saltLength=16 /
 * hashLength=32. server 不卡这些参数 (只看 startsWith('$argon2id$') + 长度),
 * 所以参数只要合法即可, 但保持一致有助于后续若 server 加 verify-side 参数
 * 校验时不踩坑.
 *
 * 输出是 PHC-encoded 完整字符串 (`$argon2id$v=19$m=...,t=...,p=1$<salt-b64>$<hash-b64>`),
 * server 直接当 password_hash 写库. 用户下次登录时 `argon2.verify` 会从 hash
 * 字符串里抽参数 + salt, 不需要 server 知道端侧的具体 cost.
 */
export async function hashPasswordArgon2id(password: string): Promise<string> {
  if (!password || password.length < 1) {
    throw new Error("password must be non-empty");
  }
  // 动态 import — vite/esbuild 自动把 hash-wasm 切到 wasm chunk
  const { argon2id } = await import("hash-wasm");
  // 16 bytes random salt — 跟 server-side argon2 默认 saltLength 一致
  const saltBytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(saltBytes);
  } else {
    // fallback (SSR / 测试环境通常走不到这里, renderer 一定有 crypto)
    for (let i = 0; i < saltBytes.length; i++) {
      saltBytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hash = await argon2id({
    password,
    salt: saltBytes,
    iterations: 3,
    parallelism: 1,
    memorySize: 65536, // KB — 跟 server `argon2.hash(password, {type: argon2.argon2id})` 默认 memoryCost=2^16
    hashLength: 32,
    outputType: "encoded", // 直接要 PHC-encoded 字符串
  });
  return hash;
}

/**
 * changePassword — 已登录用户改密.
 *
 * server contract (unified-api/src/modules/auth/auth.routes.js:195-214):
 *   POST /api/v1/auth/change-password
 *   body { oldPassword, newPassword } — **明文**
 *   requires JWT (Authorization: Bearer <accessToken>)
 *
 * ★ [批 G12 · 2026-11-04] 口径改成跟 web / 安卓**完全一致** (原来 PC 自己算
 *   argon2id 只发 `{ newPasswordHash }`):
 *   - 服务端 schema 现在**同时接受** newPasswordHash (旧) 和 newPassword (明文),
 *     但 oldPassword 只在**明文**这一条路上会被真正校验
 *     (auth.routes.js:73-85 + auth.service.js 的 verify 分支)。
 *   - PC 原来发 hash ⇒ server 收不到 oldPassword ⇒ 「旧密码」输入框只是
 *     摆设, 拿着别人 token 就能改密 ⇒ 比 web / 安卓**弱一档**。
 *   - 改成发明文后: server 校验当前密码 ⇒ 三端同款 (明文口径是官方设计,
 *     端侧没集成 argon2-jvm 只能发明文; PC 虽有 hash-wasm 但 server 那边
 *     verify 分支只认明文)。
 *
 * ⚠️ 保留 hashPasswordArgon2id (导出) — forgot-password 那条链路还在用同款参数,
 *    且未来若 server 收紧回 hash 口径, 端侧不用重新接。
 */
export async function changePassword(
  oldPassword: string,
  newPassword: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>("/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ oldPassword, newPassword }),
  });
}

/**
 * logoutAll — 撤销当前用户所有 refreshToken (登出全部设备).
 *
 * server contract (unified-api/auth.routes.js:117-122):
 *   POST /api/v1/auth/logout-all
 *   requires JWT
 *   body: 不需要 (server 用 req.user.sub 拿 userId)
 *   resp: { ok: true, data: { message: 'all sessions revoked' } }
 *
 * 调用场景: 改密成功后, 让所有其他设备持有的 refreshToken 立刻失效,
 * 防止别人偷到旧密码后长期登着.
 */
export function logoutAll(): Promise<{ ok: true; message: string }> {
  return request<{ ok: true; message: string }>("/auth/logout-all", {
    method: "POST",
  });
}

/**
 * deleteAccount — 真注销 (GDPR 性质, 物理删除).
 *
 * server contract (unified-api/auth.routes.js:124-133):
 *   DELETE /api/v1/auth/account
 *   requires JWT
 *   body: 不需要 (userId 只从 req.user.sub 取, 防越权删号)
 *   幂等: 已删账户再调返 200 (不冒 404)
 *   resp: { ok: true, data: { ok, already_deleted, deleted, files } }
 *
 * 调用方负责 (Profile.tsx 的 DeleteAccountRow 接管):
 *   - 成功后清前端 queryClient + 调 auth.logout() 清内存 token + user
 *   - authStorage.clear() (走 IPC, 删 %APPDATA%/Gacode/refresh-token.json)
 *   - navigate('/login') 把用户踢回登录页
 */
export function deleteAccount(): Promise<{
  ok: boolean;
  already_deleted: boolean;
  deleted: Record<string, number>;
  files: { removed: number; failed: number; skipped: number };
}> {
  return request<{
    ok: boolean;
    already_deleted: boolean;
    deleted: Record<string, number>;
    files: { removed: number; failed: number; skipped: number };
  }>("/auth/account", { method: "DELETE" });
}

// =========================================================================
// ChatDetail P1 (v0.7.5) — autoTitleSession + models
//
// autoTitleSession:
//   server 端 POST /yinian/sessions/:id/auto-title (unified-api yinian.routes.js:464-470)
//   调 LLM 把当前 session 头几条消息摘要成 30 字以内的标题, 已自定义过标题不覆盖.
//   客户端策略: history load 完 + 800ms delay + 仅当标题还是默认 '新对话' 才发.
//   返回 { id, title }.
export interface AutoTitleResult {
  id: string;
  title: string;
}

export function autoTitleSession(id: string): Promise<AutoTitleResult> {
  return request<AutoTitleResult>(`/yinian/sessions/${id}/auto-title`, {
    method: "POST",
  });
}

// ★ [2026-11-12 · gaga 拍板] 原 `listAvailableModels` / `AvailableModel` **已删** ——
//   PC 端只有 gawen 一种模型, 后端的模型切换**不需要**暴露到前端
//   (原 chat-id-31 的 ModelChips 顶部切换条一并删掉)。
//   ⇒ 后端真要接 /yinian/models 时, 按需再加回来 (接口签名不变)。