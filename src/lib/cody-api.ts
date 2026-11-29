/**
 * lib/cody-api.ts — Cody 聚合页数据访问层（唯一入口）
 *
 * ## 权威源
 *   契约：`<repo-root>/contracts/cody/events.schema.json`
 *   端点：`unified-api/src/modules/assistant/assistant.routes.js`（origin/master）
 *   本文件每个端点的**出参形状都是从那份源码逐段读出来的**，不是照 mock 抄的。
 *
 * ## 传输层
 *   复用 `./api` 的 `request<T>()` —— 它已处理 Bearer token / 401 单飞续期 /
 *   `X-Client-Id` / 端侧能力头 ⇒ **本文件不复制任何鉴权逻辑**。
 *   （与 `schedule-api.ts` 同一套做法。）
 *
 * ## 统一应答外壳
 *   所有端点都是 `{ ok: true, data: … }`（`replyOk()`），出错走 errorHandler 抛。
 *   ⇒ 本文件统一从 `.data` 取载荷。
 */

import { request } from "./api";
import {
  normalizeEventPage,
  type CodyEventPage,
  type CodyEventScope,
} from "./cody-events";

const BASE = "/assistant";

/** 每页条数（服务端默认 20 / 上限 50）。 */
export const CODY_PAGE_SIZE = 20;

/** 批量删除上限（服务端 `dismissed.MAX_BATCH = 100`）。 */
export const CODY_DISMISS_BATCH = 100;

/** 从统一外壳里取 data。 */
function pickData<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== "object") return null;
  const d = (raw as { data?: unknown }).data;
  return d === undefined || d === null ? null : (d as T);
}

export interface ListEventsParams {
  scope: CodyEventScope;
  cursor?: string | null;
  /** ISO8601；只取此刻之后的（切回前台增量刷新用）。 */
  since?: string | null;
  limit?: number;
}

/**
 * 拉一页事件。
 *
 * ⚠️ `scope=all` 才有 reply 事件与合成卡（健康/邮件/日报）；
 *    合成卡**只在第一页**（无 cursor）出现 —— 翻页时不会重复吐。
 */
export async function listEvents(params: ListEventsParams): Promise<CodyEventPage> {
  const qs = new URLSearchParams();
  qs.set("scope", params.scope);
  qs.set("limit", String(Math.min(Math.max(params.limit ?? CODY_PAGE_SIZE, 1), 50)));
  if (params.cursor) qs.set("cursor", params.cursor);
  if (params.since) qs.set("since", params.since);

  const raw = await request<unknown>(`${BASE}/events?${qs.toString()}`);
  const data = pickData<unknown>(raw) ?? raw;
  // 坏行由 normalizeEventPage 逐行丢弃，不让一行脏数据毁掉整页。
  return normalizeEventPage(data);
}

export interface HandoffResult {
  sessionId: string;
  state: string;
  handoffSessionId: string;
  queued: boolean;
}

/**
 * 把一张卡交给「我的 Cody」。
 *
 * ⚠️ `eventId` 必须是**完整** id（`n:9001` 带前缀）—— 服务端按前缀判类型，传纯数字会 404。
 * ⚠️ 附言 >200 字服务端 400（不静默截断）⇒ 端上先挡，省一次往返。
 * ⚠️ 幂等：重复点返回**同一个** sessionId，不起第二轮。
 */
export async function handoffEvent(eventId: string, note?: string): Promise<HandoffResult> {
  const trimmed = note?.trim();
  if (trimmed && trimmed.length > 200) {
    throw new Error("附言不能超过 200 字");
  }
  const raw = await request<unknown>(
    `${BASE}/events/${encodeURIComponent(eventId)}/handoff`,
    {
      method: "POST",
      body: JSON.stringify({ note: trimmed || undefined }),
    },
  );
  const data = pickData<HandoffResult>(raw);
  if (!data || !data.sessionId) throw new Error("转交失败");
  return data;
}

/**
 * 删除卡片（服务端持久化，刷新后不会再出现）。
 *
 * 单张走 `DELETE /events/:id`（origin 在 **query string** 里，不是 body）。
 */
export async function dismissEvent(eventId: string, origin = "pc-x"): Promise<boolean> {
  const qs = new URLSearchParams({ origin });
  await request<unknown>(
    `${BASE}/events/${encodeURIComponent(eventId)}?${qs.toString()}`,
    { method: "DELETE" },
  );
  return true;
}

/**
 * 批量删除（多选）。
 *
 * 服务端有真批量端点 `POST /events/dismiss`（一次事务，不是 N 次往返）⇒ 优先用它；
 * 超过 100 张时分批。返回**失败**的 id 列表（成功的不返回）。
 */
export async function dismissEvents(
  eventIds: readonly string[],
  origin = "pc-x",
): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < eventIds.length; i += CODY_DISMISS_BATCH) {
    const batch = eventIds.slice(i, i + CODY_DISMISS_BATCH);
    try {
      await request<unknown>(`${BASE}/events/dismiss`, {
        method: "POST",
        body: JSON.stringify({ eventIds: batch, origin }),
      });
    } catch {
      // 整批失败 ⇒ 逐个重试，把真正失败的那几张挑出来
      for (const id of batch) {
        try {
          await dismissEvent(id, origin);
        } catch {
          failed.push(id);
        }
      }
    }
  }
  return failed;
}

/** 撤销删除（后悔药）。 */
export async function restoreEvents(eventIds: readonly string[]): Promise<boolean> {
  if (eventIds.length === 0) return true;
  await request<unknown>(`${BASE}/events/restore`, {
    method: "POST",
    body: JSON.stringify({ eventIds: [...eventIds].slice(0, CODY_DISMISS_BATCH) }),
  });
  return true;
}

/**
 * 「我的 Cody」固定 session。
 *
 * ⚠️ 出参字段是 **`id`**（不是 sessionId）—— 见 `assistant.routes.js` 的
 *    `replyOk({ id, title, pinned, kind:'cody' })`。
 */
export async function fetchCodySession(): Promise<{ sessionId: string; title?: string } | null> {
  try {
    const raw = await request<unknown>(`${BASE}/cody/session`);
    const data = pickData<{ id?: string; title?: string }>(raw);
    if (!data?.id) return null;
    return { sessionId: data.id, title: data.title };
  } catch {
    return null;
  }
}

/** 健康记录列表（详情页当次 + 本周/本月汇总都用它）。 */
export async function fetchHealthList(
  kind: "workout" | "sleep",
  opts: { limit?: number; sourceKey?: string } = {},
): Promise<Record<string, unknown>[]> {
  try {
    const qs = new URLSearchParams();
    if (opts.sourceKey) qs.set("sourceKey", opts.sourceKey);
    else qs.set("limit", String(Math.min(Math.max(opts.limit ?? 200, 1), 200)));
    const raw = await request<unknown>(`${BASE}/health/${kind}?${qs.toString()}`);
    const data = pickData<{ items?: unknown[] }>(raw);
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  } catch {
    return [];
  }
}

/** 单次健康记录（详情页「只显示当次」）；取不到返回 null（空态不崩）。 */
export async function fetchHealthRecord(
  kind: "workout" | "sleep",
  sourceKey: string,
): Promise<Record<string, unknown> | null> {
  const list = await fetchHealthList(kind, { sourceKey });
  return list[0] ?? null;
}

/** 股票持仓快照。 */
export async function fetchStockHoldings(): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request<unknown>(`${BASE}/stock/holdings`);
    return pickData<Record<string, unknown>>(raw);
  } catch {
    return null;
  }
}

/**
 * AI 起草邮件回复（详情页「让 Cody 帮我回」）。
 *
 * ⚠️ 入参是 `{ eventId: "ml:<accountId>:<uid>" }`（详情页手里就是这个 id），
 *    不是裸 emailId。出参**永远有 draft**（LLM 不可用时给模板兜底，
 *    `fallback:true` 表示"这是模板，请自己改一下"）。
 * ⚠️ 这一步**不发信** —— 发送永远是用户显式点「发送」。
 */
export async function draftMailReply(
  eventId: string,
  intent?: string,
): Promise<{ draft: string; fallback: boolean } | null> {
  try {
    const raw = await request<unknown>(`${BASE}/mail-draft`, {
      method: "POST",
      body: JSON.stringify({
        eventId,
        intent: intent?.trim() ? intent.trim().slice(0, 200) : undefined,
      }),
    });
    const data = pickData<{ draft?: string; fallback?: boolean }>(raw);
    if (!data?.draft) return null;
    return { draft: data.draft, fallback: data.fallback === true };
  } catch {
    return null;
  }
}

/** 日报卡（未读邮件 / 今日待办 / 天气）。 */
export async function fetchDailyBrief(): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request<unknown>(`${BASE}/daily-brief`);
    return pickData<Record<string, unknown>>(raw);
  } catch {
    return null;
  }
}

/**
 * 邮件详情正文。
 *
 * ⚠️ 这个端点**不在 assistant 前缀下** —— 它属邮件域
 *    （`unified-api/src/modules/mail/mail.routes.js`，`GET /accounts/:id/mails/:uid`）。
 *    出参是 `{ ok, data: { mail: { uid, subject, from, date, preview, bodyText,
 *    accountId, account, accountLabel } } }` —— 注意多一层 `mail`。
 */
export async function fetchMailDetail(
  accountId: string,
  uid: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request<unknown>(
      `/mail/accounts/${encodeURIComponent(accountId)}/mails/${encodeURIComponent(uid)}`,
    );
    const data = pickData<{ mail?: Record<string, unknown> }>(raw);
    return data?.mail ?? null;
  } catch {
    return null;
  }
}

/**
 * 用已绑定账号发一封信。
 *
 * ⚠️ 业务失败也是 **HTTP 200 + `success:false`**（授权码错/收件人不存在/限流
 *    都是"请求写对了、服务器这么答的"）⇒ 调用方必须看 `success` 而不是只看有没有抛。
 */
export async function sendMailReply(
  accountId: string,
  to: string,
  text: string,
  opts: { subject?: string; inReplyTo?: string } = {},
): Promise<{ success: boolean; message?: string }> {
  const raw = await request<unknown>(
    `/mail/accounts/${encodeURIComponent(accountId)}/send`,
    {
      method: "POST",
      body: JSON.stringify({
        to,
        text,
        subject: opts.subject,
        inReplyTo: opts.inReplyTo,
      }),
    },
  );
  const data = pickData<{ success?: boolean; message?: string }>(raw);
  return { success: data?.success === true, message: data?.message };
}
