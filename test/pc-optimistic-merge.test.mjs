// [PC-阶段4 · 2026-12-07] 乐观屏身份合并（mergeKey upsert）回归。
//
// 覆盖「一条消息只有一个身份」的五类场景 + settling 状态机。
// 判据全部来自 src/lib/optimistic-merge.ts（零依赖纯函数，node --test 直接跑）。
//
// 跑法：node --test test/pc-optimistic-merge.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  mergeKeyOf,
  findServerRowByKey,
  shouldRetireLocalRow,
  mergeContentNoRegress,
  planSettle,
  SETTLE_TIMEOUT_MS,
} from "../src/lib/optimistic-merge.ts";

const userRow = (over = {}) => ({ id: "u1", role: "user", content: "hi", ...over });
const asstRow = (over = {}) => ({ id: "a1", role: "assistant", content: "yo", ...over });

// ─────────────────────────── mergeKeyOf ───────────────────────────

test("M1 user 行身份 = cid:<client_msg_id>", () => {
  assert.equal(mergeKeyOf(userRow({ clientMsgId: "01JABC" })), "cid:01JABC");
});

test("M2 assistant 行身份 = tk:<turnKey>（含段号 ⇒ 同轮不同段不互顶）", () => {
  assert.equal(mergeKeyOf(asstRow({ turnKey: "tk_1" })), "tk:tk_1");
  assert.notEqual(
    mergeKeyOf(asstRow({ turnKey: "tk_1#1" })),
    mergeKeyOf(asstRow({ turnKey: "tk_1#2" })),
  );
});

test("M3 补充行身份 = supp:<inbox_id>，历史行与端侧合成 id 同源", () => {
  // 历史行：带 metadata.inbox_id
  assert.equal(mergeKeyOf(userRow({ inboxId: "55" })), "supp:55");
  // 端侧插的那条：合成 id supplement:55
  assert.equal(mergeKeyOf({ id: "supplement:55", role: "user", content: "x" }), "supp:55");
});

test("M4 补充身份优先于 clientMsgId（同一行两个身份时选补充）", () => {
  assert.equal(
    mergeKeyOf(userRow({ inboxId: "55", clientMsgId: "01JABC" })),
    "supp:55",
  );
});

test("M5 没有身份 ⇒ null（⛔ 不许拿正文去猜）", () => {
  assert.equal(mergeKeyOf(userRow()), null);
  assert.equal(mergeKeyOf(asstRow()), null);
  assert.equal(mergeKeyOf(null), null);
  assert.equal(mergeKeyOf(undefined), null);
  // user 行只有 turnKey 不算身份（turnKey 是 assistant 行的轮次身份）
  assert.equal(mergeKeyOf(userRow({ turnKey: "tk_1" })), null);
  // 空白 / 非字符串 ⇒ 当没有
  assert.equal(mergeKeyOf(userRow({ clientMsgId: "   " })), null);
  assert.equal(mergeKeyOf(userRow({ clientMsgId: 123 })), null);
});

// ─────────── 场景 1：同句连发两次（老判据「同内容」会认错） ───────────

test("S1 同句连发两次 ⇒ 两条身份不同，不互相顶掉", () => {
  const first = userRow({ id: "pending-1", content: "在吗", clientMsgId: "01JAAA" });
  const second = userRow({ id: "pending-2", content: "在吗", clientMsgId: "01JBBB" });
  // 服务端回来的第一行
  const serverFirst = userRow({ id: "101", content: "在吗", clientMsgId: "01JAAA" });
  assert.equal(shouldRetireLocalRow([serverFirst], first), true);
  assert.equal(shouldRetireLocalRow([serverFirst], second), false);
  // 内容相同但身份不同 ⇒ 绝不能互认
  assert.notEqual(mergeKeyOf(first), mergeKeyOf(second));
});

// ─────────── 场景 2：mid-turn 补充 ───────────

test("S2 mid-turn 补充行 ⇒ 端侧合成 id 与服务端 inbox_id 合并成一条", () => {
  const localSupplement = { id: "supplement:77", role: "user", content: "补充一句" };
  const serverSupplement = userRow({ id: "202", content: "补充一句", inboxId: "77" });
  assert.equal(shouldRetireLocalRow([serverSupplement], localSupplement), true);
  assert.equal(findServerRowByKey([serverSupplement], localSupplement)?.id, "202");
});

// ─────────── 场景 3：断线续传（服务端行先到，本地行后到） ───────────

test("S3 服务端行先到也不冲突：身份一致即合并", () => {
  const server = userRow({ id: "303", clientMsgId: "01JCCC" });
  const local = userRow({ id: "pending-3", clientMsgId: "01JCCC" });
  // 顺序无所谓 —— 判据是身份，不是到达顺序
  assert.equal(shouldRetireLocalRow([server], local), true);
  assert.equal(findServerRowByKey([server], local)?.content, server.content);
});

// ─────────── 场景 4：webhook 落库延迟 0.2 / 1 / 3 秒 ───────────

test("S4 settling 状态机：未超时等待、超时强制撤、到点退休", () => {
  // 0.2s / 1s：服务端行还没到 ⇒ 继续等（⛔ 不许提前撤，撤了就是气泡消失）
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 200, timeoutMs: SETTLE_TIMEOUT_MS }), "wait");
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 1000, timeoutMs: SETTLE_TIMEOUT_MS }), "wait");
  // 3s：超过 2s 兜底 ⇒ 强制撤（history 已是权威）
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 3000, timeoutMs: SETTLE_TIMEOUT_MS }), "force-retire");
  // 任何时候服务端行到了 ⇒ 立刻退休
  assert.equal(planSettle({ serverRowFound: true, elapsedMs: 10, timeoutMs: SETTLE_TIMEOUT_MS }), "retire");
  assert.equal(planSettle({ serverRowFound: true, elapsedMs: 99999, timeoutMs: SETTLE_TIMEOUT_MS }), "retire");
});

test("S4b 超时兜底边界：恰好到点算超时，缺省/脏数据不炸", () => {
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 2000, timeoutMs: 2000 }), "force-retire");
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 1999, timeoutMs: 2000 }), "wait");
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: NaN, timeoutMs: 2000 }), "wait");
  assert.equal(planSettle({ serverRowFound: false, elapsedMs: 1, timeoutMs: NaN }), "force-retire");
});

// ─────────── 场景 5：停止 / 失败（本地行没有服务端身份） ───────────

test("S5 停止/失败时服务端没有对应行 ⇒ 不退休（本地内容不能凭空消失）", () => {
  const local = userRow({ id: "pending-5", clientMsgId: "01JDDD" });
  assert.equal(shouldRetireLocalRow([], local), false);
  // 只有**别的**消息 ⇒ 也不退休
  assert.equal(shouldRetireLocalRow([userRow({ id: "9", clientMsgId: "01JXXX" })], local), false);
});

// ─────────── 正文不倒退（增量落库只落半截） ───────────

test("C1 正文取较长的那一份，服务端半截不把已显示的字缩回去", () => {
  assert.equal(mergeContentNoRegress("前半", "前半截已经显示完整了"), "前半截已经显示完整了");
  assert.equal(mergeContentNoRegress("服务端已经更长了", "短"), "服务端已经更长了");
  assert.equal(mergeContentNoRegress("", ""), "");
  assert.equal(mergeContentNoRegress(null, "本地"), "本地");
});

// ─────────── 无身份时必须走老路径（老服务端兼容） ───────────

test("L1 老服务端 / 老数据（无身份）⇒ findServerRowByKey 返回 null，调用方回落老认亲", () => {
  const legacyLocal = userRow({ id: "pending-6" });
  const legacyServer = userRow({ id: "606", content: "hi" });
  assert.equal(findServerRowByKey([legacyServer], legacyLocal), null);
  assert.equal(shouldRetireLocalRow([legacyServer], legacyLocal), false);
});
