// [PC-20261207-05 · 阶段 5] 结构收敛的源码契约回归（离线、只读源码 + 纯逻辑单测）。
//
// 断言：
//   S1 秒表不再每个气泡自建 setInterval —— MessageBubble 走 `useChatNow()`；
//   S2 MessageList 全页面只有**一个** `ChatClockProvider`，且按流式状态决定是否 tick；
//   S3 ExecutionTimeline 展开区限高 208 + 溢出滚动（对齐 MiniMax）；
//   S4 代码块卡片有 content-visibility 懒渲染（纯 CSS）；
//   S5 long-frame 观测器按阈值/采样率正确统计（注入假 rAF，不依赖浏览器）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  createLongFrameObserver,
  getLongFrameStats,
  DEFAULT_BUCKET,
} from "../src/lib/perf/long-frame.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const src = (p) => readFileSync(join(HERE, "..", p), "utf8");

// ── S1 / S2：单定时器 ───────────────────────────────────────────
test("S1 MessageBubble 不再持有自己的 setInterval（改消费父层心跳）", () => {
  const bubble = src("src/components/chat/MessageBubble.tsx");
  // 只看**代码行**，跳过注释 —— 注释里会提到这个病根，不该让文档触发断言。
  const codeLines = bubble
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    });
  const offenders = codeLines.filter((l) => /setInterval\s*\(/.test(l));
  assert.equal(
    offenders.length,
    0,
    `MessageBubble 仍有 setInterval —— 每个气泡一个定时器的病根又回来了：${offenders[0] ?? ""}`,
  );
  assert.ok(bubble.includes("useChatNow"), "MessageBubble 应通过 useChatNow() 消费统一心跳");
});

test("S2 MessageList 挂唯一 ChatClockProvider，且 running 跟随流式状态", () => {
  const list = src("src/components/chat/MessageList.tsx");
  const providers = list.match(/<ChatClockProvider/g) ?? [];
  assert.equal(providers.length, 1, `ChatClockProvider 应恰好 1 个，实际 ${providers.length}`);
  assert.ok(
    /<ChatClockProvider\s+running=\{!!streamingAssistantId\}/.test(list),
    "Provider 的 running 应绑定流式状态（空闲会话不空转定时器）",
  );
});

test("S2b ChatClockProvider 只有 running 时才建定时器，并在卸载时清理", () => {
  const clock = src("src/components/chat/ChatClock.tsx");
  assert.ok(/if \(!running\) return;/.test(clock), "running=false 时应提前返回，不建定时器");
  assert.ok(/clearInterval\(id\)/.test(clock), "卸载时必须 clearInterval");
  assert.ok(/value=\{running \? nowMs : null\}/.test(clock), "未运行时上下文值应为 null");
});

// ── S3：过程行限高 ─────────────────────────────────────────────
test("S3 ExecutionTimeline 展开区限高 208px 且溢出滚动", () => {
  const timeline = src("src/components/chat/ExecutionTimeline.tsx");
  assert.ok(/maxHeight:\s*208/.test(timeline), "展开区应设 maxHeight: 208（对齐 MiniMax detailMaxHeight）");
  // 限高必须配 overflow-y-auto，否则内容会被裁掉而不是可滚动。
  const idx = timeline.indexOf("maxHeight: 208");
  const around = timeline.slice(Math.max(0, idx - 400), idx + 200);
  assert.ok(around.includes("overflow-y-auto"), "限高容器必须可滚动（overflow-y-auto）");
});

// ── S4：代码块懒渲染 ───────────────────────────────────────────
test("S4 代码块卡片有 content-visibility 懒渲染 + 占位尺寸", () => {
  const css = src("src/styles/globals.css");
  const at = css.indexOf(".md-code-card {");
  assert.ok(at > 0, "找不到 .md-code-card 规则");
  const block = css.slice(at, css.indexOf("}", at));
  assert.ok(block.includes("content-visibility: auto"), "代码块应启用 content-visibility: auto");
  assert.ok(block.includes("contain-intrinsic-size"), "必须给 contain-intrinsic-size，否则滚动条会跳");
});

// ── S5：long-frame 观测器 ──────────────────────────────────────
test("S5 长帧按阈值记账，采样率生效，桶按会话隔离", () => {
  const obs = createLongFrameObserver({ thresholdMs: 50, sampleRate: 1, now: () => 1000 });
  // 帧间隔：16, 16, 100(长), 16
  obs.record(0, "s1");
  obs.record(16, "s1");
  obs.record(32, "s1");
  obs.record(132, "s1");
  obs.record(148, "s1");
  const stats = obs.getStats();
  const b = stats.buckets.s1;
  assert.ok(b, "应存在会话 s1 的桶");
  assert.equal(b.frames, 5);
  // 首帧只建立基准 ⇒ 4 个间隔，其中 1 个 100ms 超阈值。
  assert.equal(b.sampled, 4);
  assert.equal(b.longFrames, 1);
  assert.equal(b.maxMs, 100);
  assert.ok(b.longFrameRate > 0.24 && b.longFrameRate < 0.26, `longFrameRate=${b.longFrameRate}`);
  assert.equal(b.samples.length, 1);
  assert.equal(b.samples[0].durationMs, 100);

  // 另一个会话独立记账，互不污染。
  //   ⚠️ s2 的第一帧只建立自己的基准 ⇒ 3 帧只会产生 **2** 个间隔。
  obs.record(148, "s2");
  obs.record(148, "s2");
  obs.record(168, "s2");
  const s2 = obs.getStats().buckets.s2;
  assert.equal(s2.frames, 3);
  assert.equal(s2.sampled, 2, "首帧只建基准，所以只有 2 个间隔被记账");
  assert.equal(s2.longFrames, 0, "0ms / 20ms 都不算长帧");
  assert.equal(s2.maxMs, 20, "跨会话不能把 s1 的 100ms 算进 s2");

  // total 是两桶之和。
  assert.equal(stats.total.frames + 3, obs.getStats().total.frames);
});

test("S5b sampleRate=10 时只有约 1/10 的帧参与记账", () => {
  const obs = createLongFrameObserver({ thresholdMs: 50, sampleRate: 10, now: () => 0 });
  // 100 帧，每帧间隔 100ms（全部超阈值）⇒ 只有 1/10 被记账。
  for (let i = 0; i < 101; i++) obs.record(i * 100);
  const b = obs.getStats().buckets[DEFAULT_BUCKET];
  assert.equal(b.frames, 101, "帧数应统计全部帧");
  assert.ok(b.sampled >= 9 && b.sampled <= 11, `sampled=${b.sampled}，应约为 10`);
  assert.equal(b.longFrames, b.sampled, "每个被采样的帧都超阈值 ⇒ 长帧数 = 采样数");
});

test("S5c 阈值边界：等于阈值不算长帧，超过才算", () => {
  const obs = createLongFrameObserver({ thresholdMs: 50, sampleRate: 1, now: () => 0 });
  obs.record(0);
  obs.record(50); // 恰好等于阈值 ⇒ 不算
  assert.equal(obs.getStats().total.longFrames, 0);
  obs.record(101); // 51ms ⇒ 算
  assert.equal(obs.getStats().total.longFrames, 1);
});

test("S5d 时钟回拨 / 非法时间戳不会污染统计", () => {
  const obs = createLongFrameObserver({ thresholdMs: 50, sampleRate: 1, now: () => 0 });
  obs.record(100);
  obs.record(50); // 回拨 ⇒ 丢弃该间隔
  obs.record(Number.NaN); // 非法 ⇒ 丢弃
  obs.record(66); // 相对 100 已更新了基准吗？NaN 会覆盖基准，这里只断言不抛错与无长帧
  const b = obs.getStats().total;
  assert.ok(b.frames >= 3);
  assert.equal(b.longFrames, 0, "异常时间戳不应产生长帧记录");
});

test("S5e 未初始化时 getLongFrameStats 返回空壳且不启动采样", () => {
  const stats = getLongFrameStats();
  assert.equal(stats.total.frames, 0);
  assert.deepEqual(stats.buckets, {});
});

test("S5f stop() 后不再记账", () => {
  const obs = createLongFrameObserver({ thresholdMs: 50, sampleRate: 1, now: () => 0 });
  obs.record(0);
  obs.record(100);
  const before = obs.getStats().total.frames;
  obs.stop();
  obs.record(200);
  obs.record(300);
  assert.equal(obs.getStats().total.frames, before, "stop 后不应再记录帧");
});

// ────────────────────────────────────────────────────────────
// S6 [PM 验收补充 · 2026-12-07] 时钟订阅的**范围**契约
//
// 反例（子 agent 第一版就是这么写的，已修）：在 AssistantBubble 本体里调
// `useChatNow()` ⇒ context 每秒变化 ⇒ 长会话 N 个气泡每秒全部重渲染，
// 比「每气泡一个 setInterval」更糟（定时器少了，重渲染反而从 1 条变成 N 条）。
// ⇒ 断言：只有 `ExecutionTimerLive`（仅正在跑时挂载）可以订阅时钟。
// ────────────────────────────────────────────────────────────
test("S6 只有 ExecutionTimerLive 订阅时钟，气泡本体不订阅", () => {
  // 去注释后再断言：注释里为了解释病根会提到 `useChatNow()` 字样。
  const src = stripComments(readFileSync(join(HERE, "..", "src/components/chat/MessageBubble.tsx"), "utf8"));
  const calls = [...src.matchAll(/useChatNow\s*\(\s*\)/g)];
  assert.equal(calls.length, 1, `useChatNow() 应只出现 1 次，实际 ${calls.length} 次`);

  // 必须在 ExecutionTimerLive 内部
  const liveStart = src.indexOf("function ExecutionTimerLive");
  assert.ok(liveStart > 0, "找不到 ExecutionTimerLive");
  const liveEnd = src.indexOf("function ExecutionTimer(", liveStart);
  const at = src.indexOf("useChatNow()");
  assert.ok(at > liveStart && at < liveEnd, "useChatNow() 必须只在 ExecutionTimerLive 内");

  // AssistantBubble 体内不许订阅
  const bubbleStart = src.indexOf("function AssistantBubble(");
  const bubbleEnd = src.indexOf("export const MessageBubble");
  const body = src.slice(bubbleStart, bubbleEnd);
  assert.ok(!body.includes("useChatNow()"), "AssistantBubble 本体不许订阅时钟");

  // 已结束的气泡必须走不订阅的静态分支
  assert.ok(
    src.includes("ExecutionTimerStatic") && src.includes("isRunning ? ("),
    "非运行态必须渲染不订阅时钟的静态秒表",
  );
});
