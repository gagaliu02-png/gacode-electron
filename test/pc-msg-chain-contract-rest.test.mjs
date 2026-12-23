// [PC-20261207-17/18] 消息链路契约 v1 剩余项的回归钉。
//
// 契约：`docs/design/2026-12-07-客户端消息链路契约-v1.md`
//   · §3.3 终态只认 terminalReason（启动看门狗辅助，不是判据）
//   · §5.4 「先消失后回来」窗口（cutRows 清空时机）
//   · §5.5 「插入本轮」乐观气泡（对齐安卓 OptimisticUserBubble）
//   · 隐患 3：切段时「同轮合成」不许吞 A1
//   · 「先渲染框架、流到了再填」（安卓 sendInternal 立刻建空 assistant 行）
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  shouldJudgeStartTimeout,
  DEFAULT_START_TIMEOUT_MS,
} from "../src/lib/sse/start-timeout.ts";
import { shouldDropLateFrame, decideLateFrame } from "../src/lib/sse/late-frame.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const raw = (p) => readFileSync(join(HERE, "..", p), "utf8");
const code = (p) => stripComments(raw(p), p);

const DETAIL = "src/routes/ChatDetail.tsx";
const BUBBLE = "src/components/chat/MessageBubble.tsx";
const STREAM = "src/lib/chat-stream.ts";

// ══════════════════════════════════════════════════════════════
// S. 启动看门狗（纯函数）
// ══════════════════════════════════════════════════════════════

test("S1 阈值 30s（与静默看门狗的 120s 判死区分开）", () => {
  assert.equal(DEFAULT_START_TIMEOUT_MS, 30_000);
});

test("S2 建连后一个字节都没收到 + 超 30s ⇒ 判死", () => {
  assert.equal(
    shouldJudgeStartTimeout({
      attemptInFlight: true,
      attemptSeqIsCurrent: true,
      attemptStartMs: 1000,
      attemptActivityMs: 0,
      nowMs: 1000 + 30_000,
    }),
    true,
  );
});

test("S3 收到过数据 ⇒ 不判（交给静默看门狗）", () => {
  assert.equal(
    shouldJudgeStartTimeout({
      attemptInFlight: true,
      attemptSeqIsCurrent: true,
      attemptStartMs: 1000,
      attemptActivityMs: 2000, // > startMs ⇒ 收到过
      nowMs: 1000 + 60_000,
    }),
    false,
    "★ 收到过字节就不该判启动超时（那是静默看门狗的事）",
  );
});

test("S4 三道闸门任一不满足都不判", () => {
  const base = {
    attemptInFlight: true,
    attemptSeqIsCurrent: true,
    attemptStartMs: 1000,
    attemptActivityMs: 0,
    nowMs: 1000 + 60_000,
  };
  assert.equal(shouldJudgeStartTimeout({ ...base, attemptInFlight: false }), false, "没 attempt 在飞");
  assert.equal(shouldJudgeStartTimeout({ ...base, attemptSeqIsCurrent: false }), false, "旧 attempt 的定时器");
  assert.equal(
    shouldJudgeStartTimeout({ ...base, nowMs: 1000 + 1000 }),
    false,
    "未到阈值",
  );
});

test("S5 非法输入不炸", () => {
  assert.equal(
    shouldJudgeStartTimeout({
      attemptInFlight: true,
      attemptSeqIsCurrent: true,
      attemptStartMs: Number.NaN,
      attemptActivityMs: 0,
      nowMs: 99999,
    }),
    false,
  );
});

// ══════════════════════════════════════════════════════════════
// W. 接线形状
// ══════════════════════════════════════════════════════════════

test("W1 chat-stream 真的接了启动看门狗，且在 finally 里清掉", () => {
  const c = code(STREAM);
  assert.ok(c.includes("shouldJudgeStartTimeout"), "★ 必须用启动看门狗判据");
  assert.ok(c.includes("attemptStartMs"), "★ 必须有 per-attempt 启动时刻");
  assert.ok(c.includes("attemptActivityMs"), "★ 必须有 per-attempt 活动时刻");
  assert.ok(
    /clearInterval\(startTimer\)/.test(c),
    "★ finally 里必须 clearInterval —— 否则定时器泄漏到下一轮",
  );
});

test("W2 cutRows 不再无条件清空（改暂存，防「先消失后回来」）", () => {
  const c = code(DETAIL);
  assert.ok(c.includes("retiredCutRowsRef"), "★ 必须有暂存区");
  assert.ok(
    /retiredCutRowsRef\.current = \[\.\.\.retiredCutRowsRef\.current, \.\.\.cutRows\]/.test(c),
    "★ 新一轮开始时把上一轮 cutRows 挪进暂存区（不是直接丢）",
  );
  assert.ok(
    /const allCutRows = \[\.\.\.retiredCutRowsRef\.current, \.\.\.cutRows\]/.test(c),
    "★ 渲染时要把暂存区一起拼进来",
  );
  // 换会话时必须清（它们属于旧会话）
  assert.ok(
    /retiredCutRowsRef\.current = \[\]/.test(c),
    "★ 换会话必须清空暂存区",
  );
});

test("W3 「插入本轮」有乐观气泡（对齐安卓 OptimisticUserBubble）", () => {
  const c = code(DETAIL);
  const idx = c.indexOf("const foldQueueItem = useCallback(");
  assert.ok(idx > 0, "找不到 foldQueueItem");
  const body = c.slice(idx, idx + 4000);
  assert.ok(
    body.includes("supplementRowId(id)"),
    "★ 插入本轮后必须插一条 supplement:<inboxId> 的乐观气泡",
  );
  assert.ok(
    body.includes('kind: "supplement"') && body.includes('role: "user"'),
    "★ 乐观气泡必须是 user 角色的 supplement 行",
  );
  // 只在「真的并进本轮」时插
  assert.ok(
    /r\?\.folded === true && !r\?\.escalated/.test(body),
    "★ 只在 folded===true 且未升级时插（排队 / 降级走别的路径）",
  );
  assert.ok(
    body.includes("handledSupplementIdsRef.current.add(rowId)"),
    "★ 必须登记幂等 —— 否则服务端 SSE 推 supplementBoundary 时会再插一条",
  );
});

test("W4 同轮合成只认「同段」（切段时不许吞 A1）", () => {
  const c = code(DETAIL);
  assert.ok(c.includes("parseTurnSegment"), "★ 必须按段号判同轮");
  const idx = c.indexOf("if (streamingTurnKey) {");
  assert.ok(idx > 0, "找不到同轮合成分支");
  const body = c.slice(idx, idx + 1200);
  assert.ok(
    /streamSeg\.index === rowSeg\.index/.test(body),
    "★ 合成前提必须是「同基键 + 同段号」—— 只比 turnKey 全等会把 A1 吞掉",
  );
  // 老服务端快路径仍在（字符串全等直接 true）
  assert.ok(
    /m\.turnKey === streamingTurnKey/.test(body),
    "★ 字符串全等的快路径要保留（老服务端没有后缀，行为逐字不变）",
  );
});

test("W5 流式态先渲染空框架（对齐安卓「先出框架再填」）", () => {
  const c = code(BUBBLE);
  // 不许再「全空就 return null」—— 那会把流式刚开始的气泡整个吞掉
  assert.ok(
    !/if \(!hasContent && !hasRichEvents && !hasCallTree && !hasPhases && !hasPhaseCounts\) return null;/.test(c),
    "★ 旧的「全空即 return null」必须改掉 —— 它让 AI 那边在首帧前一片空白",
  );
  assert.ok(
    /if \(!hasAnyRenderable && !isStreaming\) return null;/.test(c),
    "★ 新判据：只有「非流式且全空」才不渲染",
  );
  assert.ok(
    /hasAnyRenderable \|\| isStreaming \? \(/.test(c),
    "★ 气泡容器的门控也要放开给流式态",
  );
  assert.ok(
    /!hasAnyRenderable && isStreaming \? <TypingDots \/>/.test(c),
    "★ 空框架里要给 TypingDots 占位",
  );
});

// ══════════════════════════════════════════════════════════════
// L. 迟到帧闸（对齐安卓 decideLateFrame / T-036）
// ══════════════════════════════════════════════════════════════

test("L1 已收尾的行 ⇒ 迟到帧不写正文", () => {
  const closed = { streaming: false, finishedAt: 1000 };
  assert.equal(shouldDropLateFrame(closed), true);
  const d = decideLateFrame(closed, false);
  assert.equal(d.writeContent, false, "★ 停止之后不许再往气泡里冒字");
});

test("L2 但终态帧的收尾必须照常执行（否则僵尸流）", () => {
  const closed = { streaming: false, finishedAt: null };
  const d = decideLateFrame(closed, true);
  assert.equal(d.finalize, true, "★ 终态帧一律收尾 —— 挡掉会留下永久 streaming 的空气泡");
});

test("L3 还在流的行 ⇒ 内容照写", () => {
  const live = { streaming: true, finishedAt: null };
  const d = decideLateFrame(live, false);
  assert.equal(d.writeContent, true);
  assert.equal(d.finalize, true, "未收尾的行，普通帧也要放行（不是终态但也不该挡）");
});

test("L4 非终态帧不许触发收尾（防止提前收掉在跑的轮次）", () => {
  const closed = { streaming: false, finishedAt: 1000 };
  const d = decideLateFrame(closed, false);
  assert.equal(d.finalize, false, "★ 非终态帧不该收尾 —— 那会把在跑的轮次提前收掉");
});

test("L5 判据是「两个条件同时成立」", () => {
  // 只看 finishedAt ⇒ 误挡；只看 !streaming ⇒ 放行不该放的
  assert.equal(shouldDropLateFrame({ streaming: true, finishedAt: 1000 }), false, "还在流就别挡");
  assert.equal(shouldDropLateFrame({ streaming: false, finishedAt: null }), false, "没收尾就别挡");
  assert.equal(shouldDropLateFrame(null), false);
});

test("L6 chat-stream / ChatDetail 真的接了这道闸", () => {
  const c = code(DETAIL);
  // ★ [T-451-pc] 判据仍在共享层 `lib/sse/late-frame.ts`；PC 端多包了一层
  //   `lib/foreign-turn.ts` 的 `decideSubscribedFrameWrite`（新轮首帧不算迟到帧）。
  //   ⇒ ChatDetail 走的是那层包装，包装内部**必须**仍然调共享层的 `decideLateFrame`。
  const wrapper = code("src/lib/foreign-turn.ts");
  assert.ok(
    wrapper.includes("decideLateFrame("),
    "★ 包装层内部必须调共享层的迟到帧判据（判据只有一份）",
  );
  assert.ok(
    c.includes("decideSubscribedFrameWrite(") || c.includes("decideLateFrame("),
    "★ ChatDetail 必须用迟到帧判据",
  );
  // 内容写之前必须过闸
  const idx = c.indexOf("if (chunk.content) {");
  assert.ok(idx > 0, "找不到内容累积分支");
  const body = c.slice(idx, idx + 1200);
  assert.ok(
    body.includes("decideSubscribedFrameWrite(") || body.includes("decideLateFrame("),
    "★ 内容累积前必须过迟到帧闸",
  );
  assert.ok(body.includes("if (!late.writeContent) return;"), "★ 不写正文时直接 return");
});
