// [PC-P0 · 2026-12-07] 阶段 2 渲染止损的**源码契约**回归（离线、只读源码）。
//
// 断言三件事，都是「回退即卡顿」的硬约束：
//   R1 流式 state 全部走 rAF 闸门 —— handleStreamChunk 里不许出现裸的
//      setStreamingPhases / setStreamingEvents / setStreamingTurnMeta / setWaitingFirstFrame(false)
//      （只有 flushStreaming 内部那几处才算合法提交点）。
//   R2 终态 / 取消 / 错误 / 补充边界 / 天眼 五个出口都必须在动作前同步 flush。
//   R3 MessageList 的 onAction 必须是**按 id 缓存的稳定引用**（否则 MessageBubble 的 memo 白加）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const src = (p) => readFileSync(join(HERE, "..", p), "utf8");
const chatDetail = src("src/routes/ChatDetail.tsx");
const messageList = src("src/components/chat/MessageList.tsx");
const messageBubble = src("src/components/chat/MessageBubble.tsx");

test("R1 handleStreamChunk 内没有裸的流式 setState（全部走 rAF 闸门）", () => {
  const start = chatDetail.indexOf("const handleStreamChunk = useCallback(");
  assert.ok(start > 0, "找不到 handleStreamChunk");
  const body = chatDetail.slice(start, chatDetail.indexOf("handleStreamChunkRef.current = handleStreamChunk"));
  for (const call of ["setStreamingPhases(", "setStreamingEvents(", "setStreamingTurnMeta(", "setWaitingFirstFrame(false)"]) {
    assert.ok(!body.includes(call), `handleStreamChunk 里出现了裸的 ${call}，应走 ref + scheduleStreamingFlush`);
  }
  assert.ok(body.includes("scheduleStreamingFlush()"), "handleStreamChunk 应使用 scheduleStreamingFlush");
});

test("R1b flushStreaming 是唯一提交点且清 pending 标记", () => {
  const start = chatDetail.indexOf("const flushStreaming = useCallback");
  assert.ok(start > 0, "找不到 flushStreaming");
  const body = chatDetail.slice(start, start + 1200);
  for (const call of ["setStreamingContent(", "setStreamingEvents(", "setStreamingPhases(", "setStreamingTurnMeta(", "setWaitingFirstFrame(false)"]) {
    assert.ok(body.includes(call), `flushStreaming 应提交 ${call}`);
  }
  assert.ok(body.includes("cancelAnimationFrame"), "flushStreaming 应先撤销待提交的 rAF");
});

test("R2 终态 / 取消 / 错误 / 补充边界 / 天眼 五个出口都同步 flush", () => {
  const cases = [
    ["补充边界", "applySupplementBoundary(supplement)"],
    ["终态", "const serverId = chunk.messageId!"],
    // ★ [PC-20261207-19] 锚点从 `isCancelFrame(chunk)` 改成带 `if (` 的形式 ——
    //   迟到帧判据里也调了 `isCancelFrame(chunk)`（在内容累积分支，位置更靠前），
    //   裸函数名会先命中最前面那次 ⇒ 窗口落错地方。这里要求是**分支开头**。
    ["取消", "if (isCancelFrame(chunk)) {"],
    ["错误", "if (chunk.error) {"],
    ["天眼", "if (chunk.code === OUTPUT_FILTER_HIT_CODE) {"],
  ];
  for (const [name, anchor] of cases) {
    const at = chatDetail.indexOf(anchor, chatDetail.indexOf("const handleStreamChunk = useCallback("));
    assert.ok(at > 0, `找不到 ${name} 分支锚点：${anchor}`);
    const window = chatDetail.slice(Math.max(0, at - 900), at + 900);
    assert.ok(window.includes("flushStreamingContent()"), `${name} 分支前必须同步 flushStreamingContent()`);
  }
});

test("R3 onAction 是按 id 缓存的稳定引用", () => {
  assert.ok(messageList.includes("actionHandlersRef"), "应有按 id 缓存的 actionHandlersRef");
  assert.ok(messageList.includes("onMessageActionRef"), "回调本体应走 ref 读最新值");
  assert.ok(
    !/if \(!fn \|\| onMessageAction\)/.test(messageList),
    "旧写法 `if (!fn || onMessageAction)` 会每次重建函数，memo 失效",
  );
  assert.ok(messageBubble.includes("export const MessageBubble = memo("), "MessageBubble 应是 React.memo");
});
