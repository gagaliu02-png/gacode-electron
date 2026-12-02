/**
 * test/mail-draft-wiring.test.mjs — 「让 Cody 帮我回」的纯逻辑断言
 *
 * ⚠️ 被测模块 `src/lib/mail-draft-ui.ts` 是**零 import** 的纯逻辑文件
 *   （PC 仓的 `node --test` 不做模块解析补全 ⇒ 被测模块一旦 import 别的模块就报
 *   "Cannot find module" —— 见 `src/lib/rich-events.ts` 的文件头规矩）。
 *
 * 覆盖：草稿取值（含空/缺失兜底）/ 模板兜底判据 / 意图长度收敛（按码点）/
 *      请求体拼装（只放有值键、uid 正整数、eventId 优先）/ 可起草目标判据。
 *
 * 契约来源：服务端 `POST /api/v1/assistant/mail-draft`
 *   - 入参 `{ eventId? }` 或 `{ accountId?, uid? }`，均可 + `intent`（maxLength 200）
 *   - 出参 `{ draft, model, fallback }` —— **永远有 draft**（LLM 不可用时模板兜底）
 *   - ⚠️ 这一步**不发信**：发送是用户显式动作
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  MAIL_DRAFT_INTENT_MAX,
  buildMailDraftBody,
  clampIntent,
  draftToText,
  hasDraftTarget,
  isFallbackDraft,
} from "../src/lib/mail-draft-ui.ts";

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILDR-1 · 草稿取值：拿到就给原文，拿不到给空串（UI 据此给占位）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILDR-1 · draftToText 正常取值", () => {
  assert.equal(draftToText({ draft: "您好，收到。" }), "您好，收到。");
});

test("GC-MAILDR-1 · draftToText 保留草稿里的首尾空格（只把纯空白归一成空串）", () => {
  assert.equal(draftToText({ draft: "  正文  " }), "  正文  ");
  assert.equal(draftToText({ draft: "   " }), "");
});

test("GC-MAILDR-1 · draftToText 兜底：null / undefined / 无 draft / 非字符串", () => {
  assert.equal(draftToText(null), "");
  assert.equal(draftToText(undefined), "");
  assert.equal(draftToText({}), "");
  assert.equal(draftToText({ draft: null }), "");
  // @ts-expect-error 故意传错类型，验证端侧对脏响应不炸
  assert.equal(draftToText({ draft: 123 }), "");
});

test("GC-MAILDR-1 · draftToText 不清洗正文（emoji / 换行原样保留）", () => {
  const text = "第一行\n第二行 👍";
  assert.equal(draftToText({ draft: text }), text);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILDR-2 · 模板兜底判据（服务端 LLM 不可用时置 fallback=true）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILDR-2 · isFallbackDraft 只认 === true", () => {
  assert.equal(isFallbackDraft({ draft: "x", fallback: true }), true);
  assert.equal(isFallbackDraft({ draft: "x", fallback: false }), false);
  assert.equal(isFallbackDraft({ draft: "x" }), false);
  assert.equal(isFallbackDraft(null), false);
  assert.equal(isFallbackDraft(undefined), false);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILDR-3 · 意图长度收敛（服务端 maxLength: 200，超了直接 400）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILDR-3 · clampIntent 正常值原样（含首尾 trim）", () => {
  assert.equal(clampIntent("婉拒"), "婉拒");
  assert.equal(clampIntent("  约周三下午  "), "约周三下午");
  assert.equal(clampIntent(""), "");
  assert.equal(clampIntent(null), "");
  assert.equal(clampIntent(undefined), "");
});

test("GC-MAILDR-3 · clampIntent 超长按码点截断到上限", () => {
  const long = "啊".repeat(MAIL_DRAFT_INTENT_MAX + 50);
  const out = clampIntent(long);
  assert.equal(Array.from(out).length, MAIL_DRAFT_INTENT_MAX);
});

test("GC-MAILDR-3 · clampIntent 按**码点**截断，不劈开 emoji 代理对", () => {
  // 每个 emoji 是 2 个 UTF-16 码元 ⇒ 按码元截会把最后一个劈成半个
  const long = "👍".repeat(MAIL_DRAFT_INTENT_MAX + 10);
  const out = clampIntent(long);
  assert.equal(Array.from(out).length, MAIL_DRAFT_INTENT_MAX);
  // 截断后不能出现孤立代理项
  assert.equal(out.length, MAIL_DRAFT_INTENT_MAX * 2);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), "不应出现孤立高代理项");
});

test("GC-MAILDR-3 · clampIntent 恰好等于上限时不动", () => {
  const exact = "a".repeat(MAIL_DRAFT_INTENT_MAX);
  assert.equal(clampIntent(exact), exact);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILDR-4 · 请求体拼装（服务端 schema additionalProperties:false）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILDR-4 · 只传 eventId ⇒ 只有 eventId 一个键", () => {
  const body = buildMailDraftBody({ eventId: "ml:acct:3119" });
  assert.deepEqual(body, { eventId: "ml:acct:3119" });
});

test("GC-MAILDR-4 · eventId + intent ⇒ 两个键都在", () => {
  const body = buildMailDraftBody({ eventId: "ml:acct:3119", intent: "婉拒" });
  assert.deepEqual(body, { eventId: "ml:acct:3119", intent: "婉拒" });
});

test("GC-MAILDR-4 · 空值键一律不放（不传 ≠ 传空串）", () => {
  const body = buildMailDraftBody({
    eventId: "   ",
    accountId: "",
    uid: null,
    intent: "   ",
  });
  assert.deepEqual(body, {});
});

test("GC-MAILDR-4 · uid 必须正整数才放；非整数向下取整", () => {
  assert.deepEqual(buildMailDraftBody({ accountId: "a", uid: 3119 }), {
    accountId: "a",
    uid: 3119,
  });
  assert.deepEqual(buildMailDraftBody({ accountId: "a", uid: 0 }), { accountId: "a" });
  assert.deepEqual(buildMailDraftBody({ accountId: "a", uid: -5 }), { accountId: "a" });
  assert.deepEqual(buildMailDraftBody({ accountId: "a", uid: 3.9 }), {
    accountId: "a",
    uid: 3,
  });
});

test("GC-MAILDR-4 · intent 超长在拼体时被收敛（不会让服务端 400）", () => {
  const body = buildMailDraftBody({
    eventId: "ml:a:1",
    intent: "啊".repeat(MAIL_DRAFT_INTENT_MAX + 100),
  });
  assert.equal(Array.from(String(body.intent)).length, MAIL_DRAFT_INTENT_MAX);
});

test("GC-MAILDR-4 · eventId 非空时优先带上（服务端也优先 eventId）", () => {
  const body = buildMailDraftBody({
    eventId: "ml:acct:3119",
    accountId: "acct",
    uid: 3119,
  });
  assert.equal(body.eventId, "ml:acct:3119");
  // accountId/uid 照传（服务端会忽略；端侧不做二选一判断）
  assert.equal(body.accountId, "acct");
  assert.equal(body.uid, 3119);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILDR-5 · 可起草目标判据（没有目标 ⇒ 按钮禁用，不发注定 400 的请求）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILDR-5 · 有 eventId ⇒ 可以起草", () => {
  assert.equal(hasDraftTarget({ eventId: "ml:a:1" }), true);
});

test("GC-MAILDR-5 · 没有 eventId 但有 accountId+uid ⇒ 可以起草", () => {
  assert.equal(hasDraftTarget({ accountId: "acct", uid: 1 }), true);
});

test("GC-MAILDR-5 · 什么都没有 ⇒ 不能起草", () => {
  assert.equal(hasDraftTarget({}), false);
  assert.equal(hasDraftTarget({ eventId: "   " }), false);
  assert.equal(hasDraftTarget({ accountId: "acct" }), false); // 缺 uid
  assert.equal(hasDraftTarget({ uid: 1 }), false); // 缺 accountId
  assert.equal(hasDraftTarget({ accountId: "acct", uid: 0 }), false); // uid 非正
});
