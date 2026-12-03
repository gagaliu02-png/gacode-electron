/**
 * lib/mail-draft-ui.ts — 「让 Cody 帮我回」的**纯逻辑**（零 import）
 *
 * ## 为什么单开一个零依赖文件（本仓规矩）
 *   本仓的 `node --test` 跑 `.test.mjs`，Node 的类型剥离**不做模块解析补全**
 *   （源码里是 extensionless import，只有 bundler 能解析）⇒ 被测模块一旦
 *   import 别的模块，`node --test` 就报 "Cannot find module"。
 *   ⇒ 「要能单测的纯逻辑」一律放零依赖文件里
 *     （同 `src/lib/rich-events.ts` / `src/lib/mail-error.ts` 的文件头规矩）。
 *
 * ## 这里管什么
 *   只管「服务端 draft 响应 → 输入框里该显示什么」和「请求体怎么拼」这两件事，
 *   **不碰** React / fetch / 任何 UI 状态。
 *
 * ## 契约（服务端 `POST /api/v1/assistant/mail-draft`）
 *   入参二选一：`{ eventId }` 或 `{ accountId, uid }`，都可 + `intent`（≤200 字）。
 *   出参：`{ draft, model, fallback }` —— **永远有 draft**
 *   （LLM 不可用时服务端给模板兜底并置 `fallback=true`）。
 *   这一步**不发信**：发送永远是用户在端上点「发送」的显式动作。
 */

/** 服务端 draft 响应的结构子集（只要 UI 用得到的几项）。 */
export interface MailDraftResultLike {
  draft?: string | null;
  /** true = 这是模板兜底（要提示用户「这是模板，请自己改一下」）。 */
  fallback?: boolean | null;
  model?: string | null;
}

/** 拼请求体的入参。 */
export interface MailDraftInput {
  /** 详情页手里就是这个（`ml:<accountId>:<uid>`）。 */
  eventId?: string | null;
  accountId?: string | null;
  uid?: number | null;
  /** 用户意图（「婉拒」「约周三下午」），≤200 字。 */
  intent?: string | null;
}

/** 意图字数上限（与服务端 schema `maxLength: 200` 一致）。 */
export const MAIL_DRAFT_INTENT_MAX = 200;

/**
 * 从服务端响应里取要填进输入框的草稿文本。
 *
 * 服务端保证「永远有 draft」，但端侧**仍然兜底**：
 *   - 响应为空 / draft 缺失 / 只有空白 ⇒ 返回 `""`
 *     （UI 据此知道「没拿到东西」，可以给占位提示而不是把输入框清成空白后毫无反馈）。
 *   - 不 trim 掉用户可读的正文，只把「纯空白」归一成空串。
 *
 * @returns 要填进回复框的文本；拿不到 ⇒ `""`
 */
export function draftToText(result: MailDraftResultLike | null | undefined): string {
  const raw = result && typeof result.draft === "string" ? result.draft : "";
  return raw.trim() === "" ? "" : raw;
}

/**
 * 是不是「模板兜底」草稿。
 *
 * 服务端 LLM 不可用时会返回模板并置 `fallback=true` ⇒ 端上要提示
 * 「AI 暂时不可用，下面是模板草稿，请按实际情况改一下再发」
 * （安卓 `CodyDetailPages.kt:346-352` 同款文案）。
 */
export function isFallbackDraft(result: MailDraftResultLike | null | undefined): boolean {
  return !!(result && result.fallback === true);
}

/**
 * 意图输入做**长度收敛**（服务端 `maxLength: 200`，超了直接 400）。
 *
 * 端侧先截断 ⇒ 用户不会因为多打几个字就拿到一个 400。
 * ⚠️ 按**码点**截断（`Array.from`）而不是 UTF-16 码元 —— 否则会遇到
 *    emoji / 生僻字被劈成半个代理对的情况。
 */
export function clampIntent(intent: string | null | undefined): string {
  const s = typeof intent === "string" ? intent.trim() : "";
  if (s === "") return "";
  const points = Array.from(s);
  if (points.length <= MAIL_DRAFT_INTENT_MAX) return s;
  return points.slice(0, MAIL_DRAFT_INTENT_MAX).join("");
}

/**
 * 拼 `POST /assistant/mail-draft` 的请求体。
 *
 * 规则（对齐服务端 schema `additionalProperties: false`）：
 *   - **只放有值的键** —— 服务端 schema 会拒未知键，但空值键也应当省掉
 *     （语义上「没传」和「传了空串」不是一回事）。
 *   - `intent` 先 `clampIntent`（超长会让服务端 400）。
 *   - `eventId` 非空时**优先用它**（服务端也优先 eventId）；
 *     但 accountId+uid 仍然照传（服务端会忽略，端侧不做二选一的判断）。
 *   - `uid` 必须是正整数才放（服务端 schema `minimum: 1`）。
 *
 * @returns 可直接 `JSON.stringify` 的对象；一个键都没有时返回 `{}`
 *   （调用方应在此之前拦住 —— 见 `hasDraftTarget`）。
 */
export function buildMailDraftBody(input: MailDraftInput): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
  if (eventId !== "") body.eventId = eventId;
  const accountId = typeof input.accountId === "string" ? input.accountId.trim() : "";
  if (accountId !== "") body.accountId = accountId;
  if (typeof input.uid === "number" && Number.isFinite(input.uid) && input.uid >= 1) {
    body.uid = Math.floor(input.uid);
  }
  const intent = clampIntent(input.intent);
  if (intent !== "") body.intent = intent;
  return body;
}

/**
 * 有没有「够起草」的目标。
 *
 * 服务端要求 `eventId` **或** `accountId + uid` —— 两样都没有会 400。
 * ⇒ 端侧据此**禁用按钮**，而不是发一个注定失败的请求。
 */
export function hasDraftTarget(input: MailDraftInput): boolean {
  const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
  if (eventId !== "") return true;
  const accountId = typeof input.accountId === "string" ? input.accountId.trim() : "";
  const uidOk = typeof input.uid === "number" && Number.isFinite(input.uid) && input.uid >= 1;
  return accountId !== "" && uidOk;
}
