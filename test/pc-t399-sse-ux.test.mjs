// [T-399] PC 端 SSE 体验缺陷回归（离线静态断言）
//
// 覆盖：
//   T399-1 停止路径冻结正文 + terminalReason='cancelled'；api 历史映射解析 metadata.terminalReason
//   T399-2 pendingUserMsg 补 role:"user" ⇒ mergeKeyOf 走 cid: 精确认亲
//   T399-3 done.emptyReply 在消息行上显示「本轮没有内容」
//   T399-4 stalled 在冻结行上保留（服务端不提供历史字段，不伪造）
//   T399-6 终态/取消/停止都要先冻结再 clearLocalRow
//
// 运行: node --test test/pc-t399-sse-ux.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const src = (p) => readFileSync(join(REPO, p), "utf8");

const detail = src("src/routes/ChatDetail.tsx");
const api = src("src/lib/api.ts");
const bubble = src("src/components/chat/MessageBubble.tsx");
const list = src("src/components/chat/MessageList.tsx");
const mergeLib = src("src/lib/optimistic-merge.ts");

test("T399-1a mapHistoryRows 解析 metadata.terminalReason（刷新后仍显示已停止）", () => {
  assert.match(api, /let terminalReason: string \| null \| undefined/);
  assert.match(api, /typeof meta\?\.terminalReason === "string" && meta\.terminalReason/);
  assert.match(
    api,
    /terminalReason,\s*\n\s*\/\/ ★ \[T-040\] 客户端身份/,
    "mapping 的返回值必须把 terminalReason 透传给 ChatMessage",
  );
});

test("T399-1b 停止路径落 cancelled 终态：取消帧 + 用户按停止都冻结", () => {
  // 取消帧分支：readTerminalReason(chunk) 会把 done+cancelled 推成 cancelled
  assert.match(
    detail,
    /if \(isCancelFrame\(chunk\)\) \{[\s\S]{0,700}?freezeLocalRow\(cancelReason/,
    "取消帧必须先冻结再清行",
  );
  // handleStop 常驻分支：乐观收行时也冻结
  assert.match(
    detail,
    /if \(persistentOn\) \{[\s\S]{0,1400}?freezeLocalRow\("cancelled"\)[\s\S]{0,120}?clearLocalRow\(\)/,
    "用户按停止（常驻模式）必须先冻结 cancelled 行再清行",
  );
  // 冻结 helper 必须写 terminalReason
  assert.match(
    detail,
    /terminalReason: reason \?\? streamingTurnMetaRef\.current\.terminalReason/,
    "冻结行要带 terminalReason，否则 MessageBubble 的「已停止」徽章不可达",
  );
  // 渲染层徽章对历史行/冻结行同一套（MessageBubble 已有，这里只确认接线没断）
  assert.match(bubble, /data-testid="terminal-badge"/);
  assert.match(list, /terminalReason=\{m\.terminalReason\}/);
});

test("T399-1c 服务端把被停止那一轮的正文清空后，冻结行不能被「同身份」撤掉", () => {
  assert.match(
    detail,
    /const frozenLen = frozenAssistantRow\?\.content\.trim\(\)\.length \?\? 0;/,
  );
  assert.match(
    detail,
    /if \(frozenKey && matched && frozenLen > serverLen\) return;/,
    "服务端正文比冻结行短（被取消清空/半截落库）⇒ 保留冻结行，不倒退",
  );
});

test("T399-2 乐观 user 行带 role ⇒ mergeKeyOf 走 cid: 精确认亲", () => {
  // 类型 + 两处 setPendingUserMsg 都要带 role
  assert.match(
    detail,
    /const \[pendingUserMsg, setPendingUserMsg\] = useState<\{[\s\S]{0,300}?role: "user";/,
  );
  assert.equal(
    (detail.match(/setPendingUserMsg\(\{/g) || []).length,
    2,
    "当前应有两处写入乐观行",
  );
  assert.equal(
    (detail.match(/role: "user" as const, \/\/ ★ \[T-399\]/g) || []).length,
    2,
    "两处写入都要带 role:'user'",
  );
  // lib 的 mergeKeyOf 本就支持 role，保持不动
  assert.match(mergeLib, /if \(row\.role === "user" && cid\) return `cid:\$\{cid\}`/);
  // withPendingUser 拼装时的 role 保留，不冲突
  assert.match(detail, /id: pendingUserMsg!\.id,[\s\S]{0,80}?role: "user",/);
});

test("T399-3 emptyReply：done 帧消费 + 映射 + 渲染「本轮没有内容」", () => {
  assert.match(detail, /freezeLocalRow\(frozenReason, \{[\s\S]{0,100}?emptyReply: chunk\.emptyReply === true/);
  assert.match(detail, /freezeLocalRow\(cancelReason, \{ emptyReply: chunk\.emptyReply === true \}\)/);
  // 冻结行类型与 helper 都要带 emptyReply
  assert.match(detail, /emptyReply\?: boolean;/);
  assert.match(detail, /emptyReply: opts\?\.emptyReply,/);
  assert.match(api, /emptyReply\?: boolean;/);
  assert.match(api, /if \(typeof meta\?\.emptyReply === "boolean"\) emptyReply = meta\.emptyReply/);
  assert.match(bubble, /data-testid="empty-reply-marker"[\s\S]{0,200}?本轮没有内容/);
  assert.match(bubble, /\|\| emptyReply === true/);
  assert.match(bubble, /\|\| showTerminalBadge;/, "空正文但带终态徽章的行也要渲染（服务端清空后）");
  assert.match(list, /emptyReply=\{m\.emptyReply\}/);
});

test("T399-4 stalled 本次运行内一致：冻结行保留标记；历史侧按服务端 metadata.stalled（T-400）还原", () => {
  assert.match(
    detail,
    /stalled: !streamingAssistantId\s*\n\s*\? \(liveRow as \{ stalled\?: boolean \}\)\.stalled \|\| undefined/,
    "冻结行撤掉流式行后 stalled 标记不能消失",
  );
  // ★ [T-400] 服务端已落 `metadata.stalled`（snapshot.js: resumeFailed===true 时写）
  //   ⇒ 历史侧要解析它（只认严格 true），刷新后仍显示「未收到服务端回复」。
  assert.match(
    api,
    /meta\?\.stalled === true/,
    "历史行必须解析服务端 metadata.stalled（只认严格 true）",
  );
  assert.match(detail, /stalled: m\.stalled,/, "history → ChatMessageModel 要透传 stalled");
  assert.match(bubble, /data-testid="stalled-marker"/);
});

test("T399-5 fold 乐观补充行落 localStorage 草稿并 hydrate 回 cutRows", () => {
  const lib = src("src/lib/chat-supplement-drafts.ts");
  assert.match(lib, /const STORAGE_KEY = "gacode\.chat\.supplement-drafts\.v1"/);
  assert.match(lib, /export function loadSupplementDrafts\(/);
  assert.match(lib, /export function saveSupplementDrafts\(/);
  // fold 成功路径写草稿
  assert.match(
    detail,
    /if \(r\?\.folded === true && !r\?\.escalated\) \{[\s\S]{0,1400}?saveSupplementDrafts\(chatId, supplementDraftsRef\.current\)/,
  );
  // 切会话 hydrate 回 cutRows（同一份草稿来源）
  assert.match(
    detail,
    /supplementDraftsRef\.current = \(chatId \? loadSupplementDrafts\(chatId\) : \[\]\)/,
    "切会话要按 chatId hydrate 草稿",
  );
  assert.match(
    detail,
    /setCutRows\(\[\]\);[\s\S]{0,300}?setCutRows\(\(prev\) => \[\.\.\.prev, \.\.\.supplementDraftsRef\.current\]\)/,
    "清表后装回草稿（顺序不能反）",
  );
  // 服务端行到位后撤草稿（按合成 id 认亲，不靠正文）
  assert.match(detail, /const serverRowIds = new Set\(baseWithoutSplitTurn\.map\(\(m\) => m\.id\)\)/);
  assert.match(detail, /setCutRows\(\(prev\) => prev\.filter\(\(r\) => r\.kind !== "supplement" \|\| remainingIds\.has\(r\.id\)\)\)/);
});

test("T399-5b 草稿 lib 纯函数行为（去重 / 移除 / 损坏 JSON 容错）", async () => {
  const { makeTmpDir, writeModule } = await import("../scripts/lib/schedule-loader.mjs");
  const dir = makeTmpDir("verify-t399-drafts");
  const mod = await import(
    writeModule(dir, "supplement-drafts", src("src/lib/chat-supplement-drafts.ts"))
  );
  const a = { kind: "supplement", id: "supplement:1", role: "user", content: "x", createdAt: "t" };
  assert.deepEqual(mod.addSupplementDraft([], a), [a]);
  assert.equal(mod.addSupplementDraft([a], a).length, 1, "同 id 去重");
  assert.deepEqual(mod.removeSupplementDraft([a], "supplement:1"), []);
  const same = [a];
  assert.equal(mod.removeSupplementDraft(same, "supplement:999"), same, "没命中返回同一引用");
  // 没有 localStorage（node 环境）⇒ 读空、写不抛
  assert.deepEqual(mod.loadSupplementDrafts("s1"), []);
  mod.saveSupplementDrafts("s1", [a]);
});

test("T399-6 冻结 helper 在 clearLocalRow 之前调用（终态 + 取消 + 用户停止）", () => {
  const terminalAt = detail.indexOf("if (isTerminalDone(chunk)) {");
  const terminalFreeze = detail.indexOf("freezeLocalRow(frozenReason", terminalAt);
  const terminalClear = detail.indexOf("clearLocalRow();", terminalAt);
  assert.ok(terminalFreeze > 0 && terminalClear > terminalFreeze, "终态：先冻结再清行");

  const cancelAt = detail.indexOf("if (isCancelFrame(chunk)) {");
  const cancelFreeze = detail.indexOf("freezeLocalRow(cancelReason", cancelAt);
  const cancelClear = detail.indexOf("clearLocalRow();", cancelAt);
  assert.ok(cancelFreeze > 0 && cancelClear > cancelFreeze, "取消帧：先冻结再清行");

  // 冻结 helper 有「无正文无标记不冻空气泡」的闸
  assert.match(detail, /if \(!content && !hasMarkers\) return;/);
});
