/**
 * lib/cody-http.ts — Cody 聚合页域的 HTTP 传输层（Cody 域唯一的 fetch 出口）
 *
 * ⚠️ 为什么不直接用 `src/lib/api.ts` 的 `request<T>()`:
 *   1. `request` 抛错时把后端错误信封压成一行字符串
 *      （api.ts:213-219 `throw new Error(msg)`）—— **`error.code` 被降级成 message、
 *      `error.details` 整个丢掉**（`V2Response.error` 类型里连 `details` 字段都没有）。
 *      而契约 `docs/design/machine-notice-render-contract-2026-12-01.md` §5.1 要求
 *      **审批失败必须能区分四类原因**（过期 / 不是你的 / 已不存在 / 上游故障），
 *      判据就是服务端放在 `error.details.reason` 里的值
 *      （服务端 `unified-api/src/modules/assistant/assistant.routes.js:406-418`）。
 *      走 `request` ⇒ 拿不到 reason ⇒ 四类失败一律糊成一句「操作失败」。
 *   2. `request` 把 HTTP 状态码也丢了 —— 而契约 §5.2 的**兜底口径**
 *      「老服务端没给 details ⇒ 按 HTTP 码兜底」需要它（404 / 401 / 5xx 三档）。
 *
 *   这跟日程域（`src/lib/schedule-http.ts`）、邮箱域（`src/lib/mail-http.ts`）
 *   是**同一个理由、同一套写法** —— 域内自带一层薄传输层，
 *   只把「错误码要保住」这一件事做对。
 *   ⛔ 不改 `api.ts` 的 `request<T>()` 行为（它是跨端冻结对齐文件，
 *      改它波及 chat / library / notifications 全域）。
 *
 * 跟 api.ts 对齐的部分：
 *   - JWT 从**内存**取（api.ts 的 `getAccessToken`，AuthProvider 注入），不落 storage
 *   - 401 → api.ts 的 `tryRefresh()` 续期 → 用新 token 重发原请求（单飞只有一份）
 *   - refresh 也失败 → api.ts 的 `clearAuth()` 清状态 + 派发 `gacode:auth-cleared`
 *   - 端标识头 `X-Client-Id: pc` **照常带**（契约 订正 26：只有 PC 自己看得见端侧产物）
 *   - 能力头 `X-Client-Capabilities` 照常按探测结果带
 *   - v2 信封 `{ok:true,data}` / `{ok:false,error}` 的 unwrap 口径
 *   唯一不对齐的地方：抛出的错误**保留 status / code / details**（`CodyApiError`）。
 *
 * 契约来源：`docs/design/machine-notice-render-contract-2026-12-01.md` §5
 *           `unified-api/src/modules/assistant/assistant.routes.js`
 *           `unified-api/src/modules/assistant/assistant.approvalcards.js`
 */

import {
  API_BASE,
  clearAuth,
  getAccessToken,
  tryRefresh,
} from "./api";
import { clientCapabilityHeader } from "./client-capabilities";

/** Cody 域 API base —— 直接 import api.ts 的真源，不逐字复制常量值。 */
export const CODY_API_BASE = API_BASE;

/** 后端错误信封里的 error 部分。 */
export interface CodyErrorBody {
  code?: string;
  message?: string;
  /** ★ 结构化明细（审批失败时含 `reason` / `waitTimeoutMs`）。 */
  details?: Record<string, unknown>;
}

/**
 * CodyApiError — 保留后端 status / code / details 的错误类型。
 *
 *   UI 必须用 `approvalErrorText()`（`lib/cody-ui.ts`）转文案，
 *   不要直接 `String(err.message)` —— 那会把四类审批失败糊成一句。
 */
export class CodyApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CodyApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 判断是不是本模块抛出的错误（跨 bundle / 跨 realm 时 `instanceof` 不可靠 ⇒ duck typing）。 */
export function isCodyApiError(err: unknown): err is CodyApiError {
  return (
    err instanceof CodyApiError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { name?: string }).name === "CodyApiError")
  );
}

interface CodyRequestInit {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  /**
   * 请求体。
   *
   * ⚠️ **字符串 = 已经序列化好的 JSON**（直接透传，不再 stringify 一次）。
   *   对象/数组 = 本层负责 `JSON.stringify`。
   *
   *   为什么两种都支持：`cody-api.ts` 的调用点按 `api.ts` 的 `request<T>()` 惯例
   *   传的是**已序列化**的串（`request` 期望 `init.body` 已是串）⇒ 传对象会被
   *   `fetch` 变成 `"[object Object]"`。但域内其它调用点（像日程域）习惯传对象。
   *   ⇒ 这里两种都收，避免出现「序列化两次」的坑（`'"{}"'` 而非 `'{}'`）。
   */
  body?: unknown;
}

/** refresh 失败 = 真登出：清内存态 + 派发事件（App.tsx 的 AuthClearListener 会 toast + 跳 /login）。 */
function forceLogout(): void {
  clearAuth();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("gacode:auth-cleared"));
  }
}

async function readEnvelope(res: Response): Promise<Record<string, unknown>> {
  try {
    const j = (await res.clone().json()) as unknown;
    return j && typeof j === "object" ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * codyFetch — Cody 域唯一的 fetch 出口。
 *
 * @param path    以 `/assistant` 开头的端点路径（base 由 `CODY_API_BASE` 拼）
 * @param options method / body（body 会被 JSON.stringify；不传 = 不带 body）
 * @throws        CodyApiError（带 status / code / details）
 */
export async function codyFetch<T>(
  path: string,
  options: CodyRequestInit = {},
): Promise<T> {
  const { method = "GET", body } = options;

  const headers: Record<string, string> = {};
  // ⚠️ 只在真有 body 时设 Content-Type —— Fastify 对空 body + application/json
  //   会报 CTP_EMPTY_JSON_BODY（DELETE / events/:id 不带 body）。
  const hasJsonBody = body !== undefined;
  if (hasJsonBody) headers["Content-Type"] = "application/json";

  // ⚠️ 字符串 = 已序列化好的 JSON ⇒ 直接透传（**不能**再 stringify 一次）。
  const serializedBody = hasJsonBody
    ? typeof body === "string"
      ? body
      : JSON.stringify(body)
    : undefined;

  // JWT 从**内存**取（PC 不落 cookie / localStorage —— api.ts 的安全决策）。
  const jwt = getAccessToken();
  if (jwt) headers["Authorization"] = `Bearer ${jwt}`;

  // ★ 端标识头**无条件带**（契约 订正 26：端侧产物只有 PC 自己看得见）。
  //   能力头才受探测结果影响（探测没回来就不带 ⇒ 服务端不下发 pc_* ⇒ 安全降级）。
  headers["X-Client-Id"] = "pc";
  const caps = clientCapabilityHeader();
  if (caps) headers["X-Client-Capabilities"] = caps;

  const doFetch = () =>
    fetch(`${CODY_API_BASE}${path}`, {
      method,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      headers,
      credentials: "include",
    });

  let res = await doFetch();

  // 401 → 续期 + 重发原请求（单飞复用 api.ts 的 tryRefresh）
  if (res.status === 401) {
    const refreshed = await tryRefresh();
    if (!refreshed) {
      forceLogout();
      throw new CodyApiError(401, "UNAUTHORIZED", "登录已过期，请重新登录");
    }
    const fresh = getAccessToken();
    if (fresh) headers["Authorization"] = `Bearer ${fresh}`;
    res = await doFetch();
    // 二次 401 还是失败，别再 refresh（避免死循环）
    if (res.status === 401) {
      forceLogout();
      throw new CodyApiError(401, "UNAUTHORIZED", "登录已过期，请重新登录");
    }
  }

  const envelope = await readEnvelope(res);

  if (!res.ok) {
    const err = (envelope.error ?? {}) as CodyErrorBody;
    throw new CodyApiError(
      res.status,
      err.code || "HTTP_ERROR",
      err.message || `请求失败 (HTTP ${res.status})`,
      err.details,
    );
  }

  // v2 信封：{ ok:true, data }；ok:false 走 HTTP 200 的也要拦下来
  if (envelope.ok === false) {
    const err = (envelope.error ?? {}) as CodyErrorBody;
    throw new CodyApiError(
      200,
      err.code || "API_ERROR",
      err.message || "请求失败",
      err.details,
    );
  }

  return (("data" in envelope ? envelope.data : envelope) as T) ?? (null as T);
}
