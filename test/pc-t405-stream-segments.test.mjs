// T-405-pc · 流式期间「思考 / 正文 / 工具」交错段的确定性判据
//
// 被测对象是纯函数 src/lib/stream-segments.ts：
//   · 连续 thinking delta 合并（段号语义沿用服务端 thinkingCount / appendServerThinking）
//   · 正文增量只追尾当前正文段，不新开段
//   · tool 事件独立成段
//   · 只在阶段切换时新开段
//   · 段是渲染层概念：不产生身份字段、不写 DB、不影响历史回放

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const dir = makeTmpDir("verify-t405-stream-segments");

const seg = await import(
  writeModule(dir, "stream-segments", readFileSync(join(REPO, "src/lib/stream-segments.ts"), "utf8"))
);
const { appendSegmentFrame, buildInterleavedSegments, EMPTY_SEGMENT_STATE } = seg;

const kinds = (segs) => segs.map((s) => s.kind);
const texts = (segs) => segs.map((s) => s.text);

// ---------------------------------------------------------------------------
// T405-S1 连续 thinking delta 合并成一段（服务端段号不变）
// ---------------------------------------------------------------------------
test("T405-S1 连续 thinking delta 合并成一段（段号不变）", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "甲", thinkingCount: 1 },
    { reasoning: "乙", thinkingCount: 1 },
    { reasoning: "丙", thinkingCount: 1 },
  ]);
  assert.deepEqual(kinds(segs), ["thinking"]);
  assert.equal(segs[0].text, "甲乙丙", "thinking 文本按到达顺序拼接");
  assert.equal(segs[0].thinkingIndex, 1, "服务端段号语义：这是第 1 段思考");
});

// ---------------------------------------------------------------------------
// T405-S2 正文增量追加到当前正文段，不新开段
// ---------------------------------------------------------------------------
test("T405-S2 正文增量追加到当前正文段，不新开段", () => {
  const segs = buildInterleavedSegments([
    { content: "你" },
    { content: "好" },
    { content: "呀" },
  ]);
  assert.deepEqual(kinds(segs), ["content"]);
  assert.equal(segs[0].text, "你好呀");
});

// ---------------------------------------------------------------------------
// T405-S3 阶段切换按到达顺序开新段：思考 → 正文 → 思考 → 工具 → 正文
// ---------------------------------------------------------------------------
test("T405-S3 阶段切换按到达顺序开新段", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "先想一下", thinkingCount: 1 },
    { content: "我来帮你查一下" },
    { reasoning: "再想一下", thinkingCount: 2 },
    { event: { type: "tool_start", tool: "weather" } },
    { content: "成都今天天气晴朗" },
  ]);
  assert.deepEqual(kinds(segs), ["thinking", "content", "thinking", "tool", "content"]);
  assert.deepEqual(texts(segs), ["先想一下", "我来帮你查一下", "再想一下", "", "成都今天天气晴朗"]);
  assert.equal(segs[3].event.tool, "weather");
  assert.deepEqual(
    segs.filter((s) => s.kind === "thinking").map((s) => s.thinkingIndex),
    [1, 2],
  );
});

// ---------------------------------------------------------------------------
// T405-S4 tool → thinking → content 也按阶段切换
// ---------------------------------------------------------------------------
test("T405-S4 tool → thinking → content 也按阶段切换", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "tool_done", tool: "search" } },
    { reasoning: "再想", thinkingCount: 1 },
    { content: "答" },
  ]);
  assert.deepEqual(kinds(segs), ["tool", "thinking", "content"]);
  assert.equal(segs[1].thinkingIndex, 1);
});

// ---------------------------------------------------------------------------
// T405-S5 老服务端没给段号 ⇒ 相邻 thinking 并一段（兼容分支）
// ---------------------------------------------------------------------------
test("T405-S5 老服务端没给段号 ⇒ 相邻 thinking 并一段（兼容分支）", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "甲" },
    { reasoning: "乙" },
    { event: { type: "tool_done" } },
    { reasoning: "丙" },
  ]);
  assert.deepEqual(kinds(segs), ["thinking", "tool", "thinking"]);
  assert.deepEqual(texts(segs), ["甲乙", "", "丙"]);
});

// ---------------------------------------------------------------------------
// T405-S6 空输入 / 空 reasoning / 非法 tool 事件不产段
// ---------------------------------------------------------------------------
test("T405-S6 空输入 / 空 reasoning / 非法 tool 事件不产段（不出空气泡框）", () => {
  assert.deepEqual(buildInterleavedSegments([]), []);
  assert.deepEqual(buildInterleavedSegments(null), []);
  assert.deepEqual(buildInterleavedSegments([{ reasoning: "" }, { content: "" }]), []);
  assert.deepEqual(buildInterleavedSegments([{ event: null }, { events: [] }]), []);
});

// ---------------------------------------------------------------------------
// T405-S7 段是渲染层概念：不含身份字段、不进 mergeKey
// ---------------------------------------------------------------------------
test("T405-S7 段是渲染层概念：不含身份字段、不进 mergeKey", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "想", thinkingCount: 1 },
    { event: { type: "tool_done" } },
    { content: "答" },
  ]);
  const allowed = new Set(["kind", "text", "event", "thinkingIndex", "ts"]);
  for (const s of segs) {
    for (const key of Object.keys(s)) {
      assert.ok(allowed.has(key), `段上出现了意外的身份/持久化字段: ${key}`);
    }
  }
});

// ---------------------------------------------------------------------------
// T405-S8 增量 reducer 与 appendServerThinking 的段数一致
// ---------------------------------------------------------------------------
test("T405-S8 增量 reducer 的思考段数与 appendServerThinking 一致", async () => {
  const turnRecord = await import(
    writeModule(
      dir,
      "turn-record",
      readFileSync(join(REPO, "src/lib/sse/turn-record.ts"), "utf8"),
    )
  );
  const frames = [
    { reasoning: "甲", thinkingCount: 1 },
    { reasoning: "乙", thinkingCount: 1 },
    { reasoning: "丙", thinkingCount: 1 },
    { event: { type: "tool_start" } },
    { reasoning: "丁", thinkingCount: 2 },
  ];
  // 参照系：服务端段号语义下 appendServerThinking 合并出几条 thinking phase。
  let phases = [];
  for (const f of frames) {
    if (f.reasoning) phases = turnRecord.appendServerThinking(phases, f.reasoning, 1, f.thinkingCount);
  }
  const expectedThinking = phases.filter((p) => p.type === "thinking").map((p) => p.text);

  let state = EMPTY_SEGMENT_STATE;
  for (const f of frames) state = appendSegmentFrame(state, f);
  const gotThinking = state.segments.filter((s) => s.kind === "thinking").map((s) => s.text);
  assert.deepEqual(gotThinking, expectedThinking, "思考段必须与 appendServerThinking 逐段一致");
  assert.equal(state.thinkingRendered, expectedThinking.length);
});

// ---------------------------------------------------------------------------
// T405-S9 纯函数：不改入参
// ---------------------------------------------------------------------------
test("T405-S9 纯函数：不改入参 state", () => {
  const s0 = appendSegmentFrame(EMPTY_SEGMENT_STATE, { content: "甲" });
  const snapshot = JSON.stringify(s0);
  appendSegmentFrame(s0, { content: "乙" });
  assert.equal(JSON.stringify(s0), snapshot, "appendSegmentFrame 不许改入参");
});

// ---------------------------------------------------------------------------
// T405-S10 与 appendServerThinking 的「并进哪一个段」逐字一致
//   （含「工具之后又来同段号思考」这种边角：服务端并进**最后一个 thinking 段**）
// ---------------------------------------------------------------------------
test("T405-S10 思考段的合并落位与 appendServerThinking 逐字一致", async () => {
  const turnRecord = await import(
    writeModule(
      dir,
      "turn-record",
      readFileSync(join(REPO, "src/lib/sse/turn-record.ts"), "utf8"),
    )
  );
  const frames = [
    { reasoning: "甲", thinkingCount: 1 },
    { event: { type: "tool_start" } },
    // ⚠️ 服务端仍说「第 1 段」⇒ appendServerThinking 会把它并进**第一个** thinking phase
    { reasoning: "乙", thinkingCount: 1 },
    { reasoning: "丙", thinkingCount: 2 },
  ];
  let phases = [];
  for (const f of frames) {
    if (f.reasoning) {
      phases = turnRecord.appendServerThinking(phases, f.reasoning, 1, f.thinkingCount);
    }
  }
  const expected = phases.filter((p) => p.type === "thinking").map((p) => p.text);

  const segs = buildInterleavedSegments(frames);
  const got = segs.filter((s) => s.kind === "thinking").map((s) => s.text);
  assert.deepEqual(got, expected, "★ 思考段的合并落位必须与 appendServerThinking 一致");
  assert.deepEqual(kinds(segs), ["thinking", "tool", "thinking"], "段序 = 帧到达顺序");
});

// ---------------------------------------------------------------------------
// T405-S11 思考次数标签用服务端段号（与折叠区的 thinkingCount 同值）
// ---------------------------------------------------------------------------
test("T405-S11 思考次数标签用服务端段号（端侧不另算）", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "甲", thinkingCount: 1 },
    { event: { type: "tool_done" } },
    { reasoning: "乙", thinkingCount: 2 },
  ]);
  assert.deepEqual(
    segs.filter((s) => s.kind === "thinking").map((s) => s.thinkingIndex),
    [1, 2],
  );
});
