// T-430-pc · 「以正文为轮次」归组 —— 纯函数判据 + 组件接线断言
//
// 用户 2026-12-20 原话：
//   「现在是以思考为轮次的，而我们应该是以正文为轮次的，也就是说下面的排序应该是
//    （思考＋工具）—正文——（思考＋工具）正文，每一次的思考和工具都应该被折叠起来哈，
//    类似思考 X 次，工具调用 x 次，用户要看的时候才展开，不看的时候就是思考 X 次，
//    工具调用 X 次…共执行 x 秒那里的展开就不用了。我这个说的是 pc 侧哈」
//
// 被测对象 = 纯函数 src/lib/segment-groups.ts（零运行时 import）+ MessageBubble 接线：
//   G1  归组：相邻非 content 段（thinking/tool 任意混合）合并成一个过程组；content 是边界
//   G2  组的计数：thinking = 组内 thinking 段数；tool = 逻辑调用次数（tool_start/tool_done 不虚高）
//   G3  首尾是过程组 / content 之间多组 / 空组不存在
//   G4  历史骨架（phaseRef + phases）的组计数与渲染取事件同口径
//   G5  行文案：「思考 N 次 · 工具调用 M 次」（有哪个显示哪个）
//   G6  MessageBubble：按正文块渲染 + 折叠态不挂 DOM + 展开才拉明细
//   G7  MessageBubble + ExecutionTimeline：「共执行 X 秒」在交错视图下不再展开
//
// 运行: node --test test/pc-t430-segment-groups.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const src = (p) => readFileSync(join(REPO, p), "utf8");
const dir = makeTmpDir("verify-t430-segment-groups");

const segMod = await import(
  writeModule(dir, "stream-segments", src("src/lib/stream-segments.ts"))
);
const grpMod = await import(
  writeModule(dir, "segment-groups", src("src/lib/segment-groups.ts"))
);
const { buildInterleavedSegments } = segMod;
const { groupSegmentsByContent, formatProcessGroupLabel, countLogicalToolCalls } = grpMod;

const shapes = (blocks) =>
  blocks.map((b) =>
    b.kind === "content" ? `content:${b.seg.text}` : `process:${b.thinkingCount}/${b.toolCallCount}`,
  );
const kindsOf = (blocks) => blocks.map((b) => (b.kind === "content" ? "content" : "process"));

// ---------------------------------------------------------------------------
// G1 归组判据：content 是轮次边界；相邻非 content 合成一个过程组
// ---------------------------------------------------------------------------
test("G1 相邻非 content 段（thinking + tool 混合）合并成一个过程组，按（过程组）→正文→（过程组）→正文", () => {
  const segs = buildInterleavedSegments([
    { reasoning: "甲", thinkingCount: 1 },
    { event: { type: "tool_start", id: "t1", tool: "bash" } },
    { event: { type: "tool_done", id: "t1", tool: "bash" } },
    { reasoning: "乙", thinkingCount: 2 },
    { content: "第一段正文" },
    { reasoning: "丙", thinkingCount: 3 },
    { event: { type: "tool_start", id: "t2", tool: "read" } },
    { content: "第二段正文" },
  ]);
  const blocks = groupSegmentsByContent(segs);
  assert.deepEqual(kindsOf(blocks), ["process", "content", "process", "content"]);
  assert.deepEqual(shapes(blocks), [
    "process:2/1", // 甲 + 乙 两个 thinking 段；tool_start + tool_done 同 id ⇒ 1 次调用
    "content:第一段正文",
    "process:1/1", // 丙 + tool_start(id=t2) 未闭合 ⇒ 仍算 1 次
    "content:第二段正文",
  ]);
  // 组内下标保持原顺序（thinking/tool 混合也不重排）
  assert.deepEqual(blocks[0].indices, [0, 1, 2, 3]);
  assert.deepEqual(blocks[2].indices, [5, 6]);
});

// ---------------------------------------------------------------------------
// G2 计数口径：thinking = 段数；tool = 逻辑调用次数（不虚高）
// ---------------------------------------------------------------------------
test("G2 tool_start + tool_done + file 同 id ⇒ 逻辑调用 1 次（不数成 3）", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "tool_start", id: "u1", tool: "file_write" } },
    { event: { type: "tool_done", id: "u1", tool: "file_write" } },
    { event: { type: "file", id: "u1", name: "a.pdf" } },
    { content: "好了" },
  ]);
  const blocks = groupSegmentsByContent(segs);
  assert.equal(blocks[0].kind, "process");
  assert.equal(blocks[0].toolCallCount, 1, "同一次调用只会算 1 次");
  assert.equal(blocks[0].thinkingCount, 0);
  assert.deepEqual(shapes(blocks), ["process:0/1", "content:好了"]);

  // 无 id 的兜底：tool_start 开一次，tool_done 闭合它（不另加）
  const noId = buildInterleavedSegments([
    { event: { type: "tool_start", tool: "weather" } },
    { event: { type: "tool_done", tool: "weather" } },
  ]);
  assert.equal(groupSegmentsByContent(noId)[0].toolCallCount, 1, "无 id 按名配对，仍算 1 次");
});

test("G2b web_preview 的 `_web` 后缀 id 与同一次调用的 id 归一（不算 2 次）", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "tool_start", id: "x9", tool: "file_write" } },
    { event: { type: "tool_done", id: "x9", tool: "file_write" } },
    { event: { type: "file", id: "x9", name: "p.html" } },
    { event: { type: "web_preview", id: "x9_web", url: "https://e/x" } },
  ]);
  assert.equal(groupSegmentsByContent(segs)[0].toolCallCount, 1);
});

test("G2c 不计入工具调用的事件（approval / result / compaction / todo_updated）不涨数也不成组头计数", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "approval_request", id: "t1", pending_id: "p1", tool: "bash" } },
    { event: { type: "approval_granted", id: "t1", pending_id: "p1" } },
    { event: { type: "result", id: "r1" } },
    { event: { type: "compaction" } },
  ]);
  const blocks = groupSegmentsByContent(segs);
  assert.deepEqual(shapes(blocks), ["process:0/0"]);
  assert.equal(formatProcessGroupLabel(blocks[0]), "过程", "两个计数都为 0 ⇒ 退回「过程」不留空文案");
  assert.equal(countLogicalToolCalls([{ type: "todo_updated", todos: [] }]), 0);
});

// ---------------------------------------------------------------------------
// G3 首尾是过程组 / content 之间多组 / 不产空组
// ---------------------------------------------------------------------------
test("G3 首尾为过程组、content 之间多组都照常成块；没有空组", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "tool_start", id: "a", tool: "x" } },
    { content: "正文一" },
    { reasoning: "想一", thinkingCount: 1 },
    { event: { type: "tool_start", id: "b", tool: "y" } },
    { reasoning: "想二", thinkingCount: 2 },
    { content: "正文二" },
    { event: { type: "tool_done", id: "c", tool: "y" } },
  ]);
  const blocks = groupSegmentsByContent(segs);
  assert.deepEqual(kindsOf(blocks), ["process", "content", "process", "content", "process"]);
  assert.deepEqual(shapes(blocks), [
    "process:0/1",
    "content:正文一",
    "process:2/1",
    "content:正文二",
    "process:0/1",
  ]);
  // 任何组都不为空（空组不存在 —— 组只在遇到非 content 段时才开）
  for (const b of blocks) {
    if (b.kind === "process") assert.ok(b.indices.length > 0, "不许出现空组");
  }
});

test("G3b 纯正文（无过程段）⇒ 只剩 content 块；空输入 / null ⇒ 空数组", () => {
  const onlyContent = buildInterleavedSegments([{ content: "甲乙" }, { content: "丙" }]);
  assert.deepEqual(shapes(groupSegmentsByContent(onlyContent)), ["content:甲乙丙"], "相邻正文并成一段（段判据）");
  assert.deepEqual(groupSegmentsByContent([]), []);
  assert.deepEqual(groupSegmentsByContent(null), []);
});

test("G3c 同一逻辑调用跨正文被切开（start 在前组、done 在后组）⇒ 只在前组计 1 次", () => {
  const segs = buildInterleavedSegments([
    { event: { type: "tool_start", id: "z1", tool: "bash" } },
    { content: "中间说一句" },
    { event: { type: "tool_done", id: "z1", tool: "bash" } },
    { content: "说完" },
  ]);
  const blocks = groupSegmentsByContent(segs);
  assert.deepEqual(shapes(blocks), [
    "process:0/1",
    "content:中间说一句",
    "process:0/0", // tool_done 同 id ⇒ 不是新调用（跨组延续去重状态）
    "content:说完",
  ]);
});

// ---------------------------------------------------------------------------
// G4 历史骨架（phaseRef + phases）
// ---------------------------------------------------------------------------
test("G4 历史骨架只有 phaseRef：经 eventOf 从 phases 取事件 ⇒ 组计数与流式同口径", () => {
  // 服务端 T-418 的骨架：thinking 只留 phaseRef、tool 只留 phaseRef；首屏 phases 已排除
  // thinking ⇒ 这里给「点开补拉后」的完整 phases（index 对齐服务的 phaseRef）。
  const phases = [
    { type: "thinking", text: "历史思考一" },
    { type: "tool", event: { type: "tool_start", id: "h1", tool: "bash" } },
    { type: "tool", event: { type: "tool_done", id: "h1", tool: "bash" } },
    { type: "thinking", text: "历史思考二" },
  ];
  const skeleton = [
    { kind: "thinking", text: "", thinkingIndex: 1, phaseRef: 0 },
    { kind: "tool", text: "", phaseRef: 1 },
    { kind: "tool", text: "", phaseRef: 2 },
    { kind: "thinking", text: "", thinkingIndex: 2, phaseRef: 3 },
    { kind: "content", text: "历史正文" },
  ];
  const blocks = groupSegmentsByContent(skeleton, {
    eventOf: (seg) =>
      seg.event ?? (typeof seg.phaseRef === "number" ? phases[seg.phaseRef]?.event : undefined),
  });
  assert.deepEqual(shapes(blocks), ["process:2/1", "content:历史正文"]);
  assert.deepEqual(blocks[0].indices, [0, 1, 2, 3], "组内保持骨架顺序");

  // 首屏 phases 被剥了 thinking（只有 tool 段）⇒ 计数不受影响（thinking 用段数，不查 phases）
  const stripped = phases.filter((p) => p.type === "tool");
  assert.equal(groupSegmentsByContent(skeleton.slice(0, 4))[0].thinkingCount, 2);
  assert.doesNotThrow(() => groupSegmentsByContent(stripped.map(() => ({ kind: "tool", text: "" }))));
});

// ---------------------------------------------------------------------------
// G5 文案
// ---------------------------------------------------------------------------
test("G5 行文案：思考 N 次 · 工具调用 M 次（有哪个显示哪个；都为 0 ⇒ 过程）", () => {
  assert.equal(formatProcessGroupLabel({ thinkingCount: 2, toolCallCount: 3 }), "思考 2 次 · 工具调用 3 次");
  assert.equal(formatProcessGroupLabel({ thinkingCount: 1, toolCallCount: 0 }), "思考 1 次");
  assert.equal(formatProcessGroupLabel({ thinkingCount: 0, toolCallCount: 4 }), "工具调用 4 次");
  assert.equal(formatProcessGroupLabel({ thinkingCount: 0, toolCallCount: 0 }), "过程");
  assert.equal(formatProcessGroupLabel(null), "过程");
});

// ---------------------------------------------------------------------------
// G6 组件接线（源码断言）
// ---------------------------------------------------------------------------
function fnBody(file, fnName) {
  const source = src(file);
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.ES2022, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let found = null;
  const visit = (n) => {
    if (found) return;
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) &&
        n.name && n.name.text === fnName && n.body) {
      found = source.slice(n.body.getStart(sf), n.body.end);
      return;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

const BUBBLE = "src/components/chat/MessageBubble.tsx";
const TIMELINE = "src/components/chat/ExecutionTimeline.tsx";

test("G6 StreamSegmentsView 按正文块渲染：groupSegmentsByContent + 组折叠 + 折叠态不挂明细 DOM", () => {
  const body = fnBody(BUBBLE, "StreamSegmentsView");
  assert.ok(body, "找不到 StreamSegmentsView");
  assert.match(body, /groupSegmentsByContent\(segments/, "★ 归组判据必须走纯函数（组件里不另写判据）");
  assert.match(body, /data-testid="stream-process-group"/, "过程组要有稳定 hook");
  assert.match(body, /formatProcessGroupLabel\(block\)/, "★ 组头文案只有一处口径");
  assert.match(body, /\{expanded \? \(/, "组内明细只在展开时挂载");
  assert.ok(/\{expanded \? \([\s\S]{0,1500}data-testid="stream-process-group-body"/.test(body),
    "★ 折叠态不创建组内 DOM（明细容器挂在 expanded 分支里）");
  assert.ok(/\{rowOpen \? \([\s\S]{0,300}<RichEventBubble/.test(body),
    "★ RichEventBubble 仍挂在行展开分支里（折叠不创建 DOM）");
  assert.ok(!/<RichEventBubble/.test(body.split("data-testid=\"stream-process-group-body\"")[0] ?? ""),
    "★ 组折叠态不许出现 RichEventBubble");
  // 组内 thinking 行仍复用 SegmentThinkingRow（预览 / 节流 / 按需补拉都保留）
  assert.match(body, /<SegmentThinkingRow/);
  assert.match(body, /onExpandPhases=\{onExpandPhases \?\? null\}/, "★ 展开过程组 / 行时按需补拉链路保留");
  // pulse 光标只在最后一个段下标上（沿用旧判据）
  assert.match(body, /showCursor && block\.index === lastIdx/);
});

test("G6b 组头用纯文字摘要 + 箭头，展开时给 loading 提示（复用 turn-process 同款样式）", () => {
  const body = fnBody(BUBBLE, "StreamSegmentsView");
  assert.match(body, /<ChevronRightIcon/, "组头要有 › 箭头（与共执行那一行同款）");
  assert.match(body, /expanded \? "rotate-90" : ""/, "展开时箭头转 90°");
  assert.match(body, /expanded && phasesLoading/, "展开 + 明细在拉 ⇒ loading 提示");
});

test("G7 交错视图下「共执行 X 秒」不再展开：MessageBubble 传 summaryOnly，Timeline 只出纯文字行", () => {
  const bubble = src(BUBBLE);
  assert.match(bubble, /summaryOnly=\{showInterleaved\}/,
    "★ 交错视图生效时传 summaryOnly（非交错视图 / 老消息逐字不变）");
  // 顺序不变：过程行仍在 <StreamSegmentsView 之前（正文**上方**）
  const timelineIdx = bubble.indexOf("<ExecutionTimeline");
  const segIdx = bubble.indexOf("<StreamSegmentsView");
  assert.ok(timelineIdx > 0 && segIdx > timelineIdx);

  const tl = src(TIMELINE);
  assert.match(tl, /summaryOnly\?: boolean;/, "ExecutionTimeline 要有 summaryOnly prop");
  assert.match(tl, /const hasProcesses = hasPhases \|\| hasCounts;/,
    "★ 过程内容判据收成 hasProcesses");
  assert.match(tl, /const hasExpandable = !summaryOnly && hasProcesses;/,
    "★ summaryOnly ⇒ 一律按「不可展开」处理（没按钮 / 没箭头）");
  // ★ [T-430-pc · 订正 2026-12-21] summaryOnly 且有过程内容 ⇒ 即使没有本地 timing
  //   （历史行 / 重开 app）也渲染「共执行/已执行 N 秒」文字 + 横杠，不许整行 return null。
  assert.match(tl, /const showSummaryOnlyRow = summaryOnly && hasProcesses;/,
    "summaryOnly 行判据必须存在（时间文字 + 横杠在无本地计时时也要显示）");
  assert.match(
    tl,
    /if \(!hasExpandable && !showSummaryOnlyRow && \(!showWhenEmpty \|\| hideSummary\)\) return null;/,
    "summaryOnly 行不因缺 timing 被 hideSummary/showWhenEmpty 吞掉",
  );
  assert.match(tl, /data-testid="turn-process-summary-only"/, "纯文字那一支给稳定 hook");
  // 明细区仍只在 expanded 时挂载；summaryOnly 下 expanded 恒 false（没人能点开）
  assert.match(tl, /\{expanded && loading \?/);
  assert.match(tl, /const \[expanded, setExpanded\] = useState\(defaultExpanded\);/,
    "hook 顺序与默认值不变（T-299）");
});

test("G7b summaryOnly 下不会触发 onExpand（展开入口没了 ⇒ 也不会去拉明细）", () => {
  const tl = src(TIMELINE);
  const toggleIdx = tl.indexOf("const toggle = () => {");
  assert.ok(toggleIdx > 0, "找不到 toggle");
  const tlReturn = tl.indexOf("return (", toggleIdx);
  assert.ok(tlReturn > toggleIdx);
  // onExpand 只在 toggle 里被调；summaryOnly 时 hasExpandable === false ⇒ 按钮不渲染 ⇒ 没人调 toggle。
  assert.match(tl, /if \(next && onExpand\) onExpand\(\);/);
  assert.match(tl, /\{hasExpandable \? \(\s*<button\s+type="button"\s+onClick=\{toggle\}/,
    "只有 hasExpandable 那一支才有 onClick={toggle}");
});
