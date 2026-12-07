// [PC-阶段4 · 2026-12-07] 乐观屏身份合并 —— **接线契约**回归（离线，只读源码）。
//
// 单测锁纯函数语义（pc-optimistic-merge.test.mjs），这里锁**接线**：
// 纯函数写得再对，没人调它 / 调了又退回内容猜测 ⇒ 双写照样发生。
//
//   W1 三条流路径都消费 `user_row_created`（发起流 / 接入流 / 常驻订阅）
//   W2 ChatDetail 的认亲判据走 mergeKeyOf，且**新数据不许**回退内容相等猜测
//   W3 终态不再无条件依赖「正文非空」撤冻结行（身份判据已接入）
//   W4 mergeKey 判据只有一处实现（不许在 ChatDetail 里内联第二份）
//
// 运行: node --test test/pc-optimistic-merge-wiring.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const src = (p) => readFileSync(join(HERE, "..", p), "utf8");

const chatDetail = src("src/routes/ChatDetail.tsx");
const chatStream = src("src/lib/chat-stream.ts");
const chatSubscribe = src("src/lib/chat-subscribe.ts");
const sessionEvents = src("src/lib/session-events.ts");

test("W0 session-events 提供 readUserRowCreated（reader 只有一份）", () => {
  assert.match(sessionEvents, /export function readUserRowCreated\(/);
  assert.match(sessionEvents, /export interface UserRowCreatedEvent/);
  // 必须读**顶层** events[]（认错地方就永远收不到）
  assert.ok(sessionEvents.includes('const events = (payload as { events?: unknown }).events;'));
});

test("W1 三条流路径都消费 user_row_created", () => {
  // chat-stream：发起流 + 接入流两个 onData
  assert.equal(
    (chatStream.match(/const created = readUserRowCreated\(payload\);/g) || []).length,
    2,
    "chat-stream 的发起流与接入流都应读 user_row_created",
  );
  // chat-subscribe：常驻订阅
  assert.equal(
    (chatSubscribe.match(/const created = readUserRowCreated\(payload\);/g) || []).length,
    1,
    "chat-subscribe 的常驻订阅应读 user_row_created",
  );
  // 三处都必须在 ack 之前消费（否则会被归一层丢掉）
  for (const [name, text] of [["chat-stream", chatStream], ["chat-subscribe", chatSubscribe]]) {
    const createdAt = text.indexOf("const created = readUserRowCreated(payload);");
    const ackAt = text.indexOf("const ack = readUserMessageProcessed(payload);");
    assert.ok(createdAt >= 0 && ackAt > createdAt, `${name}: user_row_created 应在 ack 之前读`);
    // 命中后必须 return（⛔ 不许继续喂给归一层 —— 它不是富事件，会被丢掉）
    const afterCreated = text.slice(createdAt, ackAt);
    assert.ok(afterCreated.includes("return;"), `${name}: 消费 user_row_created 后必须 return`);
  }
});

test("W1b ChatDetail 三个回调点都把 onUserRowCreated 接上", () => {
  const wired = (chatDetail.match(/onUserRowCreated: handleUserRowCreated,/g) || []).length;
  assert.equal(wired, 3, "发起流 / 接入流 / 常驻订阅 三处都要接");
  assert.match(chatDetail, /const handleUserRowCreated = useCallback\(/);
});

test("W2 认亲判据走 mergeKeyOf，且新数据不回退内容猜测", () => {
  assert.match(chatDetail, /mergeKeyOf\(/);
  // 老路径的兜底必须**只在没有身份时**才用内容判据
  assert.ok(
    /mergeKeyOf\(pendingUserMsg\) !== null[\s\S]{0,400}?m\.content === pendingUserMsg\.content/.test(chatDetail),
    "内容判据只能作为「无身份」时的兜底分支",
  );
  // ⛔ 不许出现独立的 historyHasSameUser 内容比对实现（判据必须来自 mergeKeyOf）
  assert.ok(
    !/const historyHasSameUser =[\s\S]{0,300}?if \(pendingUserMsg\.clientMsgId\) \{[\s\S]{0,200}?return !!m\.clientMsgId/.test(
      chatDetail,
    ),
    "旧的内联 clientMsgId 比对实现应已收进 mergeKeyOf",
  );
});

test("W3 冻结行撤除接入身份判据（不再只靠正文非空）", () => {
  assert.match(chatDetail, /historyHasSameAssistant/);
  assert.match(chatDetail, /mergeKeyOf\(cur\) === mergeKeyOf\(frozenAssistantRow\)/);
});

test("W4 判据只有一处：ChatDetail 不内联另一份身份拼装", () => {
  // 身份前缀只允许出现在 lib 里
  assert.ok(!chatDetail.includes('`cid:${'), "ChatDetail 不许自己拼 cid: 前缀");
  assert.ok(!chatDetail.includes('`tk:${'), "ChatDetail 不许自己拼 tk: 前缀");
  assert.ok(!chatDetail.includes('`supp:${'), "ChatDetail 不许自己拼 supp: 前缀");
});

test("W5 有按 clientMsgId 精准拉那一行的封装（后端端点已存在）", () => {
  const api = src("src/lib/api.ts");
  assert.match(api, /export async function getMessageByClientMsgId\(/);
  assert.ok(api.includes("client_msg_id"), "应带 client_msg_id query");
  assert.match(chatDetail, /getMessageByClientMsgId\(chatId, cid\)/);
});
