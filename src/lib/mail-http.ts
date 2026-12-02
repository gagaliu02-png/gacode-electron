/**
 * lib/mail-http.ts — 邮箱信源域的 HTTP 传输层 (邮箱域唯一的 fetch 出口)
 *
 * ⚠️ 为什么不直接复用 src/lib/api.ts 的 `request<T>()`:
 *   api.ts 抛错时把后端错误信封压成一行字符串
 *   (api.ts:213-219 `throw new Error(msg)`) —— **`error.code` 被降级成 message**。
 *   而邮箱域**必须**按错误码分文案:
 *     - `MAIL_SMTP_SCOPE_UNSUPPORTED` ⇒ 「第一版只开放收信, 不会代你发信」
 *     - `MAIL_ACCOUNT_DUPLICATE`       ⇒ 「这个邮箱已经绑定过了」
 *     - `MAIL_ACCOUNT_LIMIT_REACHED`   ⇒ 「最多绑定 N 个邮箱」
 *     - `MAIL_SECRET_KEY_MISCONFIGURED`⇒ 「服务端还没配好, 稍后再试」(不是用户的问题)
 *   走 request 只能拿到 message, 拿不到 code ⇒ 只能把四种情况糊成一句「操作失败」。
 *
 *   这跟日程域 (src/lib/schedule-http.ts) 是**同一个理由、同一套写法** ——
 *   日程域的注释写得很清楚: api.ts 是跨端冻结对齐文件, 改它波及 chat / library /
 *   notifications 全域 ⇒ 域内自带一层薄传输层, 只把「错误码要保住」这一件事做对。
 *
 * 跟 api.ts 对齐的部分:
 *   - JWT 从**内存**取 (api.ts 的 getAccessToken, AuthProvider 注入), 不落 storage
 *   - 401 → api.ts 的 tryRefresh() 续期 → 用新 token 重发原请求
 *   - refresh 也失败 → api.ts 的 clearAuth() 清状态 + 派发 gacode:auth-cleared
 *   - v2 信封 `{ok:true,data}` / `{ok:false,error}` 的 unwrap 口径
 *   唯一不对齐的地方: 抛出的错误**保留 code** (MailApiError)。
 *
 * 契约来源: unified-api/src/modules/mail/mail.routes.js + mail.constants.js
 *           (文档: unified-api/docs/mail-source-contract.md)
 */

import { API_BASE, clearAuth, getAccessToken } from "./api";
// ★ [B6 修订 · 2026-12-02] 直接用 `tryRefreshAccessToken()`（返**新 token 字符串**），
//   **不要**用 `api.ts` 的 `tryRefresh()`（只返 boolean）。
//
//   原因（api.ts:178-185 记着同一个坑）：`tryRefresh()` 内部走
//   `tryRefreshAccessToken()` → 派发 `gacode:auth-refreshed` 事件 → AuthProvider
//   setState ⇒ **React state 还没重新渲染** ⇒ 此刻 `getAccessToken()` 读到的
//   **可能还是旧 token** ⇒ 重发原请求又 401 ⇒ 直接把用户踢下线。
//   ⇒ 必须用**续期返回的那个 token 字符串**重发（api.ts 现在就是这么做的）。
import { tryRefreshAccessToken } from "./auth-refresh";
import { MailApiError } from "./mail-error";

export { MailApiError, isMailApiError } from "./mail-error";

/** 邮箱域 API base —— 直接 import api.ts 的真源, 不逐字复制常量值。 */
export const MAIL_API_BASE = API_BASE;

/** 后端错误信封里的 error 部分 (mail.constants.js 的错误码表)。 */
export interface MailErrorBody {
  code?: string;
  message?: string;
}

interface MailRequestInit {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
}

/** refresh 失败 = 真登出: 清内存态 + 派发事件 (App.tsx 的 AuthClearListener 会 toast + 跳 /login)。 */
function forceLogout(): void {
  clearAuth();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("gacode:auth-cleared"));
  }
}

/**
 * mailFetch — 邮箱域的 fetch 出口。
 *
 * @param path    以 `/mail` 开头的端点路径 (base 由 MAIL_API_BASE 拼)
 * @param options method / body (body 会被 JSON.stringify; 不传 = 不带 body)
 * @returns       信封里的 `data`
 * @throws        MailApiError (带 status / code)
 */
export async function mailFetch<T>(
  path: string,
  options: MailRequestInit = {},
): Promise<T> {
  const { method = "GET", body } = options;

  const headers: Record<string, string> = {};
  // ⚠️ 只在真有 JSON body 时设 Content-Type —— Fastify 对空 body + application/json
  //    会报 CTP_EMPTY_JSON_BODY (DELETE 不带 body)。
  const hasJsonBody = body !== undefined;
  if (hasJsonBody) headers["Content-Type"] = "application/json";

  // 端标识 (跟 api.ts 同一套口径: 无条件带, 跟能力头解绑)。
  headers["X-Client-Id"] = "pc";

  const jwt = getAccessToken();
  if (jwt) headers["Authorization"] = `Bearer ${jwt}`;

  const doFetch = () =>
    fetch(`${MAIL_API_BASE}${path}`, {
      method,
      ...(hasJsonBody ? { body: JSON.stringify(body) } : {}),
      headers,
      credentials: "include",
    });

  let res = await doFetch();

  // 401 → 续期 + 重发原请求 (单飞复用 auth-refresh.ts 的模块级 promise)
  if (res.status === 401) {
    // ⚠️ 必须用**续期返回的新 token**重发, 不能 `getAccessToken()` 再读一遍
    //    (那是 React state, 事件派发后还没重新渲染 ⇒ 读到的可能是旧 token
    //     ⇒ 重发又 401 ⇒ 把用户踢下线)。详见文件头注释。
    const fresh = await tryRefreshAccessToken();
    if (!fresh) {
      forceLogout();
      throw new MailApiError(401, "UNAUTHORIZED", "登录已过期, 请重新登录");
    }
    headers["Authorization"] = `Bearer ${fresh}`;
    res = await doFetch();
    if (res.status === 401) {
      forceLogout();
      throw new MailApiError(401, "UNAUTHORIZED", "登录已过期, 请重新登录");
    }
  }

  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    throw new MailApiError(res.status, "HTTP_ERROR", `HTTP ${res.status} ${res.statusText}`);
  }

  const json = (parsed && typeof parsed === "object" ? parsed : {}) as {
    ok?: boolean;
    data?: T;
    error?: MailErrorBody;
  };

  if (json.ok !== true) {
    const err = json.error || {};
    throw new MailApiError(
      res.status,
      err.code || "HTTP_ERROR",
      err.message || `请求失败 (HTTP ${res.status})`,
    );
  }

  return json.data as T;
}
