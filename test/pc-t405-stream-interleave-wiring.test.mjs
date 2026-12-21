// T-405-pc · 流式交错段的**接线**断言（源码扫描，仓库同款手法）
// ★ [T-423-pc · 2026-12-19] W3/W4/W5 已被契约 v1 明确推翻（§3.3 / §9）：
//   持久化段骨架后，历史行也走交错视图；段只作渲染层显示顺序，**不进 mergeKey**，
//   但 ChatMessageModel 可以带它（不是身份）。老断言按新契约改写，其余 W1/W2 不动。
//
// 判据（与纯函数单测 `pc-t405-stream-segments.test.mjs` 配套）：
//   W1  ChatDetail 在**正文 / 思考 / 工具**三处都把帧喂进交错段累积器
//   W2  段状态与流式累积**同生共死**（换会话 / 切气泡 / 新一轮 / 整份替换正文）
//   W3  段**不进 mergeKey / 不落库**：ChatMessageModel 只是渲染模型，可带段
//   W4  MessageList：流式行 + 历史行都要求「段正文 == 行正文」逐字一致才交错
//   W5  MessageBubble：有段（流式或历史）才启用交错视图，默认折叠另见 T-423 测试
//
// 运行: node --test test/pc-t405-stream-interleave-wiring.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const src = (p) => readFileSync(join(REPO, p), "utf8");

const DETAIL = src("src/routes/ChatDetail.tsx");
const LIST = src("src/components/chat/MessageList.tsx");
const BUBBLE = src("src/components/chat/MessageBubble.tsx");
const MODEL = src("src/components/chat/MessageList.tsx");
const MERGE = src("src/lib/optimistic-merge.ts");
const SEGMENTS = src("src/lib/stream-segments.ts");

// ---------------------------------------------------------------------------
// W1 三处喂帧
// ---------------------------------------------------------------------------
test("W1 ChatDetail 在正文 / 思考 / 工具三处都把帧喂进交错段", () => {
  assert.ok(
    /streamingSegmentsRef\.current = appendSegmentFrame\(\s*streamingSegmentsRef\.current,\s*\{\s*content: chunk\.content/.test(
      DETAIL,
    ),
    "★ 正文增量必须进交错段",
  );
  assert.ok(
    /reasoning: chunk\.reasoning,\s*thinkingCount: chunk\.thinkingCount/.test(DETAIL),
    "★ 思考 delta 必须进交错段（段号沿用服务端 thinkingCount）",
  );
  assert.ok(
    /appendSegmentFrame\(\s*streamingSegmentsRef\.current,\s*\{\s*event: ev/.test(DETAIL),
    "★ 工具事件必须进交错段",
  );
  // 段与 content / phases 走同一个提交闸门 ⇒ 同一帧一起上屏。
  assert.ok(
    /streamingSegmentsPending\.current\) \{\s*streamingSegmentsPending\.current = false;\s*setStreamingSegments\(/.test(
      DETAIL,
    ),
    "★ 交错段必须走 rAF 提交闸门（与 content / phases 同一帧上屏）",
  );
});

// ---------------------------------------------------------------------------
// W2 段状态与流式累积同生共死
// ---------------------------------------------------------------------------
test("W2 段状态与流式累积同生共死（换会话 / 切气泡 / 新一轮 / 整份替换正文）", () => {
  const resets = DETAIL.match(/streamingSegmentsRef\.current = EMPTY_SEGMENT_STATE;/g) ?? [];
  assert.ok(
    resets.length >= 5,
    `★ 段状态必须跟着流式累积一起归零（换会话 / clearLocalRow / resetStreamingAccumulation / 新一轮 / 快照替换）—— 现在只有 ${resets.length} 处`,
  );
  assert.ok(
    /setStreamingSegments\(null\)/.test(DETAIL),
    "★ 归零时要把 state 也置 null（没有可用的交错视图 ⇒ 回落折叠形态）",
  );
  // 整份替换正文的路径（attach 快照 / 续传失败快照 / 天眼撤正文）必须作废段。
  assert.ok(
    /OUTPUT_FILTER_HIT_CODE[\s\S]{0,600}streamingSegmentsRef\.current = EMPTY_SEGMENT_STATE/.test(
      DETAIL,
    ),
    "★ 天眼撤正文时必须作废交错段（⛔ 不许在段里留下违规正文）",
  );
});

// ---------------------------------------------------------------------------
// W3 段不进身份（★ 契约 v1 订正：渲染模型可带段，mergeKey 不许看段）
// ---------------------------------------------------------------------------
test("W3 段是渲染层概念：不进 mergeKey / 不落库", () => {
  assert.ok(
    !/segment/i.test(MERGE),
    "★ mergeKeyOf 不许看段（身份判据不许受渲染层影响）",
  );
  assert.ok(
    /segments\??:\s*StreamSegment/.test(MODEL),
    "★ [T-423-pc] ChatMessageModel 必须能带持久化段（历史回放走交错视图）",
  );
  assert.ok(
    !/localStorage|sessionStorage|indexedDB/i.test(SEGMENTS),
    "★ 段不许自己写存储",
  );
});

// ---------------------------------------------------------------------------
// W4 MessageList：流式行 + 历史行都过「段正文 == 行正文」一致性闸
// ---------------------------------------------------------------------------
test("W4 MessageList 流式/历史段都过逐字一致性闸（历史段来自 segments_json）", () => {
  assert.ok(
    /const candidateSegments = rowStreaming \? streamSegments : m\.segments;/.test(LIST),
    "★ 流式行取顶层段，历史行取模型里的持久化段",
  );
  assert.ok(
    /interleavedContentOf\(candidateSegments\) === m\.content/.test(LIST),
    "★ 段正文必须与该行正文逐字相等（否则回落折叠形态）",
  );
  assert.ok(
    /m\.content\.length > 0/.test(LIST),
    "★ 空正文行不算可交错（服务端先写空行时回落折叠形态）",
  );
  assert.ok(
    /streamSegments=\{rowSegments\}/.test(LIST),
    "★ 段只能经 rowSegments 传给气泡",
  );
});

// ---------------------------------------------------------------------------
// W5 MessageBubble：有段就启用交错视图（默认折叠另见 T-423 测试）
// ---------------------------------------------------------------------------
test("W5 MessageBubble 有段就启用交错视图（历史有段也可交错，老消息回落）", () => {
  assert.ok(
    /const showInterleaved = !!streamSegments && streamSegments\.length > 0;/.test(
      BUBBLE,
    ),
    "★ 有段且父层闸过就走交错视图（老消息无段 ⇒ 折叠形态不变）",
  );
  assert.ok(
    /<StreamSegmentsView/.test(BUBBLE),
    "★ 气泡必须有交错视图分支",
  );
  // 过程行仍在正文上方（结构不变）。
  const timelineIdx = BUBBLE.indexOf("<ExecutionTimeline");
  const segIdx = BUBBLE.indexOf("<StreamSegmentsView");
  assert.ok(timelineIdx > 0 && segIdx > timelineIdx, "★ 过程行（ExecutionTimeline）仍挂在正文上方");
});
