// [T-170-cody · PC 端] Cody **API 包装层**断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-CODY-A1  端点路径正确（全部在 `/assistant` 前缀下）
//   GC-CODY-A2  ★ 卡片 id 的冒号必须 encode（`n:9001` → `n%3A9001`）
//   GC-CODY-A3  query 参数拼装（limit/cursor/scope/since/mail）
//   GC-CODY-A4  批量删 / 撤销删除 / handoff 的 body 形状
//   GC-CODY-A5  复用 api.ts 的 request()（不新造 HTTP 栈）—— 端标识头照常带上
//
// 运行: node --test test/cody-api.test.mjs  (完全离线, fetch 被桩掉)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const dir = makeTmpDir("verify-cody-api");

// ⚠️ `cody-api.ts` 的运行时依赖链：api.ts → notifications / rich-events /
//   client-capabilities / sse-turn-identity / auth-refresh / machine-notice；
//   另 cody-api.ts 自己还引 cody-http（审批端点走域内传输层）。
//   照 `scripts/lib/schedule-loader.mjs` 的 `loadScheduleModules` 那套写法铺开。
writeModule(dir, "notifications", repoSrc("src/lib/notifications.ts"));
writeModule(dir, "rich-events", repoSrc("src/lib/rich-events.ts"));
writeModule(dir, "client-capabilities", repoSrc("src/lib/client-capabilities.ts"));
writeModule(dir, "turn-identity", repoSrc("src/lib/sse/turn-identity.ts"));
writeModule(dir, "auth-refresh", repoSrc("src/lib/auth-refresh.ts"));
// T-288 (B1) 起 api.ts 会 import machine-notice（notice_kind / notice_label / card_ref 判据）。
writeModule(dir, "machine-notice", repoSrc("src/lib/machine-notice.ts"));

const apiUrl = writeModule(dir, "api", repoSrc("src/lib/api.ts"), {
  rewriteImports: [
    ["notifications", "./notifications.mjs"],
    ["rich-events", "./rich-events.mjs"],
    ["client-capabilities", "./client-capabilities.mjs"],
    ["sse/turn-identity", "./turn-identity.mjs"],
    ["auth-refresh", "./auth-refresh.mjs"],
    ["machine-notice", "./machine-notice.mjs"],
  ],
});
const { API_BASE } = await import(apiUrl);

// cody-http.ts（审批端点的域内传输层）—— 依赖 api.ts + client-capabilities。
const codyHttpUrl = writeModule(dir, "cody-http", repoSrc("src/lib/cody-http.ts"), {
  rewriteImports: [
    ["api", "./api.mjs"],
    ["client-capabilities", "./client-capabilities.mjs"],
  ],
});

const codyApi = await import(
  writeModule(dir, "cody-api", repoSrc("src/lib/cody-api.ts"), {
    rewriteImports: [
      ["api", "./api.mjs"],
      ["cody-http", "./cody-http.mjs"],
    ],
  })
);

// ───────────────────────────────────────────────────────────────────────────
// fetch 桩 —— 记录每次调用的 URL / method / body
// ───────────────────────────────────────────────────────────────────────────

const calls = [];
let nextData = { items: [], nextCursor: null };

globalThis.fetch = async (url, init) => {
  calls.push({
    url: String(url),
    method: (init && init.method) || "GET",
    body: init && init.body ? init.body : null,
    headers: init && init.headers ? init.headers : null,
  });
  return {
    status: 200,
    statusText: "OK",
    ok: true,
    json: async () => ({ ok: true, data: nextData }),
  };
};

function reset() {
  calls.length = 0;
  nextData = { items: [], nextCursor: null };
}

// ===========================================================================
// GC-CODY-A1 · 端点路径
// ===========================================================================

test("GC-CODY-A1 · 端点路径正确（全部在 /assistant 前缀下）", async () => {
  reset();
  await codyApi.listCodyEvents();
  assert.equal(
    calls[0].url,
    `${API_BASE}/assistant/events`,
    "事件列表路径",
  );

  reset();
  await codyApi.getCodySession();
  assert.equal(calls[0].url, `${API_BASE}/assistant/cody/session`);

  reset();
  await codyApi.getCodyDailyBrief();
  assert.equal(calls[0].url, `${API_BASE}/assistant/daily-brief`);

  reset();
  await codyApi.getCodyStockHoldings();
  assert.equal(calls[0].url, `${API_BASE}/assistant/stock/holdings`);

  reset();
  await codyApi.listCodyHealth("workout");
  assert.equal(calls[0].url, `${API_BASE}/assistant/health/workout`);

  reset();
  await codyApi.listCodyHealth("sleep");
  assert.equal(calls[0].url, `${API_BASE}/assistant/health/sleep`);

  reset();
  await codyApi.getCodyBodyDetail("fitdays:abc");
  assert.equal(
    calls[0].url,
    `${API_BASE}/assistant/body/fitdays%3Aabc`,
    "体脂 sourceKey 的冒号也要 encode",
  );
});

// ===========================================================================
// GC-CODY-A2 · 冒号必须 encode（★ 关键正确性）
// ===========================================================================

test("GC-CODY-A2 · 卡片 id 的冒号必须 encode", async () => {
  // ① DELETE 一张卡
  reset();
  await codyApi.dismissCodyEvent("n:9001");
  assert.equal(calls[0].method, "DELETE");
  assert.equal(
    calls[0].url,
    `${API_BASE}/assistant/events/n%3A9001`,
    "id 的冒号必须 encode 成 %3A（服务端 Fastify/find-my-way 能解回 ':'）",
  );
  assert.ok(
    !calls[0].url.includes("/events/n:9001"),
    "未编码的冒号会让某些中间层把 id 截断",
  );

  // ② 含多个冒号的邮件 id
  reset();
  await codyApi.dismissCodyEvent("ml:acct-1:9931");
  assert.equal(
    calls[0].url,
    `${API_BASE}/assistant/events/ml%3Aacct-1%3A9931`,
    "多个冒号全部要 encode",
  );

  // ③ handoff
  reset();
  await codyApi.handoffCodyEvent("n:9001");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${API_BASE}/assistant/events/n%3A9001/handoff`);

  // ④ 其它前缀（服务端 ALLOWED_PREFIXES 白名单）
  for (const id of ["m:1", "wk:x", "sl:y", "st:z", "db:w"]) {
    reset();
    await codyApi.dismissCodyEvent(id);
    assert.equal(
      calls[0].url,
      `${API_BASE}/assistant/events/${encodeURIComponent(id)}`,
      `id「${id}」要正确 encode`,
    );
  }

  // ⑤ 审批的 pendingId（没有冒号，但保险起见也 encode）
  reset();
  await codyApi.approveCodyApproval("pend-1");
  assert.equal(calls[0].url, `${API_BASE}/assistant/approvals/pend-1/approve`);

  reset();
  await codyApi.rejectCodyApproval("pend-1");
  assert.equal(calls[0].url, `${API_BASE}/assistant/approvals/pend-1/reject`);
});

// ===========================================================================
// GC-CODY-A3 · query 参数拼装
// ===========================================================================

test("GC-CODY-A3 · query 参数拼装", async () => {
  reset();
  await codyApi.listCodyEvents({
    limit: 30,
    cursor: "abc123",
    scope: "all",
    since: "2026-11-29T00:00:00.000Z",
    mail: 1,
  });
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, "/api/v1/assistant/events");
  assert.equal(u.searchParams.get("limit"), "30");
  assert.equal(u.searchParams.get("cursor"), "abc123");
  assert.equal(u.searchParams.get("scope"), "all");
  assert.equal(u.searchParams.get("since"), "2026-11-29T00:00:00.000Z");
  assert.equal(u.searchParams.get("mail"), "1");

  // ⚠️ cursor 是不透明串 —— 原样回传，不许端上编造
  reset();
  await codyApi.listCodyEvents({ cursor: "eyJjcmVhdGVkQXQiOiIyMDI2LTAxLTAxIn0=" });
  assert.equal(
    new URL(calls[0].url).searchParams.get("cursor"),
    "eyJjcmVhdGVkQXQiOiIyMDI2LTAxLTAxIn0=",
    "cursor 必须原样回传",
  );

  // 不传可选参数 ⇒ 不出现在 query 里
  reset();
  await codyApi.listCodyEvents();
  assert.equal(new URL(calls[0].url).search, "", "无参时 query 必须为空");

  // daily-brief 的 force
  reset();
  await codyApi.getCodyDailyBrief(true);
  assert.equal(new URL(calls[0].url).searchParams.get("force"), "1");

  // health 的 limit / sourceKey
  reset();
  await codyApi.listCodyHealth("workout", { limit: 50, sourceKey: "wk:1" });
  const hu = new URL(calls[0].url);
  assert.equal(hu.searchParams.get("limit"), "50");
  assert.equal(hu.searchParams.get("sourceKey"), "wk:1");

  // dismiss 的 origin
  reset();
  await codyApi.dismissCodyEvent("n:1", "pc");
  assert.equal(new URL(calls[0].url).searchParams.get("origin"), "pc");
});

// ===========================================================================
// GC-CODY-A4 · body 形状
// ===========================================================================

test("GC-CODY-A4 · 批量删 / 撤销 / handoff / 起草 的 body 形状", async () => {
  // 批量删
  reset();
  await codyApi.dismissCodyEvents(["n:1", "n:2"]);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${API_BASE}/assistant/events/dismiss`);
  assert.deepEqual(JSON.parse(calls[0].body), { eventIds: ["n:1", "n:2"] });

  // 批量删带 origin
  reset();
  await codyApi.dismissCodyEvents(["n:1"], "pc");
  assert.deepEqual(JSON.parse(calls[0].body), { eventIds: ["n:1"], origin: "pc" });

  // 撤销删除
  reset();
  await codyApi.restoreCodyEvents(["n:1"]);
  assert.equal(calls[0].url, `${API_BASE}/assistant/events/restore`);
  assert.deepEqual(JSON.parse(calls[0].body), { eventIds: ["n:1"] });

  // handoff 无 note ⇒ 空 body（不是 {"note": undefined}）
  reset();
  await codyApi.handoffCodyEvent("n:1");
  assert.deepEqual(JSON.parse(calls[0].body), {});

  // handoff 带 note
  reset();
  await codyApi.handoffCodyEvent("n:1", "帮我处理");
  assert.deepEqual(JSON.parse(calls[0].body), { note: "帮我处理" });

  // 起草邮件回复 —— eventId 形态
  reset();
  await codyApi.draftCodyMailReply({ eventId: "ml:acct:1" });
  assert.equal(calls[0].url, `${API_BASE}/assistant/mail-draft`);
  assert.deepEqual(JSON.parse(calls[0].body), { eventId: "ml:acct:1" });

  // 起草邮件回复 —— accountId + uid 形态
  reset();
  await codyApi.draftCodyMailReply({ accountId: "acct", uid: 12, intent: "婉拒" });
  assert.deepEqual(JSON.parse(calls[0].body), {
    accountId: "acct",
    uid: 12,
    intent: "婉拒",
  });

  // 审批 —— 默认不传 scope（服务端默认 session = 最小授权）
  reset();
  await codyApi.approveCodyApproval("p1");
  assert.deepEqual(JSON.parse(calls[0].body), {});

  reset();
  await codyApi.approveCodyApproval("p1", "once");
  assert.deepEqual(JSON.parse(calls[0].body), { scope: "once" });
});

// ===========================================================================
// GC-CODY-A5 · 复用 api.ts 的 request()（端标识头照常带上）
// ===========================================================================

test("GC-CODY-A5 · 复用 api.ts 的 request() —— 端标识头照常带上", async () => {
  reset();
  await codyApi.listCodyEvents();

  const headers = calls[0].headers;
  assert.ok(headers, "必须走 api.ts 的 request()（它会注入头）");
  assert.equal(
    headers.get("X-Client-Id"),
    "pc",
    "端标识头必须是 pc（契约 订正 26：只有 PC 自己看得见端侧产物）",
  );
  // ⚠️ 无 token 时 **不带** Authorization 头（api.ts 是 `if (token)` 才设）
  //   ⇒ 这里断言「没带」而不是「Bearer null」。
  assert.equal(
    headers.get("Authorization"),
    null,
    "没登录时不带 Authorization 头（api.ts 的 `if (token)` 口径）",
  );

  // 登录态 ⇒ 带 Bearer token（证明走的是 api.ts 的 request()，不是自己写的 fetch）
  const apiMod = await import(apiUrl);
  apiMod.registerAuthAccessors(() => "token-abc", () => {});
  reset();
  await codyApi.listCodyEvents();
  assert.equal(
    calls[0].headers.get("Authorization"),
    "Bearer token-abc",
    "登录态必须带 Bearer token",
  );
});
