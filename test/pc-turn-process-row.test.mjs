// [PC-20261207-07] 「本轮执行过程」时间行 —— MiniMax Code 同款契约（离线：纯函数单测 + 源码断言）。
//
// ---------------------------------------------------------------------------
// 用户 2026-12-07 拍板（看着 MiniMax 截图「共执行 1 分 14 秒 ›」提的）：
//   ① 思考那一行**就是执行时间** ⇒ 执行时间要从气泡底部挪到思考上面；
//   ② 「就算没有思考，格式也是保持统一的」⇒ 没有思考 / 工具的回复也挂同一行。
//
// 本文件**取代** [PC-20261207-06] 的 `pc-thinking-line.test.mjs`：
//   那一版的标题是「已深度思考（N 次）· 调用了 M 个工具」，跟 MiniMax 不是一回事。
//
// MiniMax 源码依据（mcode 解包，`out/_next/static/chunks/app/(pages)/(mavis)/archon/page-*.js`
// 的 `mavis-turn-process-disclosure` 组件 + `message.item.turn_process.*` 词条）：
//   · 标题 = 时间（「共执行 {{duration}}」/「已执行 {{duration}}」/「执行中」/「已执行」）
//   · 时长 = 「N 秒」/「M 分 S 秒」/「H 小时 M 分 S 秒」
//   · 有可展开内容 ⇒ 按钮 + › 箭头（展开时箭头转 90°）；没有 ⇒ 同一行纯文字
//   · 标题行下一条 `mt-2 border-b-[0.5px]` 细横线，之后才是正文 / 展开区
//   · 不足 1 秒且没有可展开内容 ⇒ 整行不渲染
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  formatTurnDuration,
  turnProcessLabel,
  shouldHideTurnProcess,
} from "../src/lib/turn-duration.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const raw = (p) => readFileSync(join(HERE, "..", p), "utf8");
const code = (p) => stripComments(raw(p), p);

const TIMELINE = "src/components/chat/ExecutionTimeline.tsx";
const BUBBLE = "src/components/chat/MessageBubble.tsx";

// ── U：文案口径（纯函数）─────────────────────────────────────────
test("U1 时长格式：秒 / 分秒 / 小时分秒（MiniMax 同款）", () => {
  assert.equal(formatTurnDuration(0), "0 秒");
  assert.equal(formatTurnDuration(1), "1 秒");
  assert.equal(formatTurnDuration(59), "59 秒");
  assert.equal(formatTurnDuration(60), "1 分 0 秒");
  assert.equal(formatTurnDuration(74), "1 分 14 秒"); // 用户截图那一行
  assert.equal(formatTurnDuration(3599), "59 分 59 秒");
  assert.equal(formatTurnDuration(3600), "1 小时 0 分 0 秒");
  assert.equal(formatTurnDuration(3725), "1 小时 2 分 5 秒");
});

test("U1b 非法值不许漏到界面上（NaN / 负数 / 小数）", () => {
  assert.equal(formatTurnDuration(Number.NaN), "0 秒");
  assert.equal(formatTurnDuration(-5), "0 秒");
  assert.equal(formatTurnDuration(Number.POSITIVE_INFINITY), "0 秒");
  assert.equal(formatTurnDuration(74.9), "1 分 14 秒"); // 向下取整，不四舍五入
});

test("U2 时间行文案：共执行 / 已执行 / 执行中", () => {
  // 已结束 + 有耗时
  assert.equal(turnProcessLabel({ hasTiming: true, isRunning: false, elapsedSec: 74 }), "共执行 1 分 14 秒");
  // 进行中 + 有耗时
  assert.equal(turnProcessLabel({ hasTiming: true, isRunning: true, elapsedSec: 74 }), "已执行 1 分 14 秒");
  // 不足 1 秒 ⇒ 不给「共执行 0 秒」
  assert.equal(turnProcessLabel({ hasTiming: true, isRunning: false, elapsedSec: 0 }), "已执行");
  assert.equal(turnProcessLabel({ hasTiming: true, isRunning: true, elapsedSec: 0 }), "执行中");
  // 完全没有计时（老服务端 / 老历史行）
  assert.equal(turnProcessLabel({ hasTiming: false, isRunning: true, elapsedSec: 0 }), "执行中");
  assert.equal(turnProcessLabel({ hasTiming: false, isRunning: false, elapsedSec: 0 }), "已执行");
});

test("U3 隐藏判据：不足 1 秒且没有可展开内容 ⇒ 整行不渲染", () => {
  // 已结束、不足 1 秒、没内容 ⇒ 隐藏
  assert.equal(
    shouldHideTurnProcess({ hasTiming: true, isRunning: false, elapsedSec: 0, expandable: false }),
    true,
  );
  // 有可展开内容 ⇒ 不隐藏（哪怕 0 秒）
  assert.equal(
    shouldHideTurnProcess({ hasTiming: true, isRunning: false, elapsedSec: 0, expandable: true }),
    false,
  );
  // 满 1 秒 ⇒ 不隐藏
  assert.equal(
    shouldHideTurnProcess({ hasTiming: true, isRunning: false, elapsedSec: 1, expandable: false }),
    false,
  );
  // 没有计时 ⇒ 不隐藏（这一行退回「已执行」/「执行中」，由 showWhenEmpty 决定挂不挂）
  assert.equal(
    shouldHideTurnProcess({ hasTiming: false, isRunning: false, elapsedSec: 0, expandable: false }),
    false,
  );
  // 进行中 ⇒ 不隐藏（秒表订阅在子组件里，父层等不到「跳到 1 秒」那一刻）
  assert.equal(
    shouldHideTurnProcess({ hasTiming: true, isRunning: true, elapsedSec: 0, expandable: false }),
    false,
  );
});

// ── R：排版契约（源码形状）───────────────────────────────────────
test("R1 时间行不是卡片（无浅底 / 边框 / 圆角）", () => {
  const src = raw(TIMELINE);
  const idx = src.indexOf('data-testid="execution-timeline"');
  assert.ok(idx > 0, "找不到 data-testid=execution-timeline");
  const around = src.slice(Math.max(0, idx - 400), idx + 200);
  for (const bad of ["rounded-md", "bg-bg-sunken", "border border-border", "overflow-hidden"]) {
    assert.ok(!around.includes(bad), `外层又出现了卡片样式：${bad}`);
  }
  assert.ok(around.includes("text-xs text-fg-muted"), "外层应是无背景细线行容器");
});

test("R2 时间行下面有一条 0.5px 细横线，且在正文 / 展开区之前", () => {
  const c = code(TIMELINE);
  const sepIdx = c.indexOf('data-testid="turn-process-separator"');
  assert.ok(sepIdx > 0, "必须有细横线（turn-process-separator）");
  const sepLine = c.slice(Math.max(0, sepIdx - 200), sepIdx + 200);
  assert.ok(/border-b-\[0\.5px\]/.test(sepLine), "细横线必须是 0.5px（MiniMax 同款）");
  assert.ok(/mt-2/.test(sepLine), "细横线与时间行之间留 mt-2");
  // 顺序：时间行（summary）→ 细横线 → 展开区
  const summaryIdx = c.indexOf("{hasExpandable ? (");
  const detailIdx = c.indexOf("{expanded && loading ?");
  assert.ok(summaryIdx > 0 && detailIdx > 0, "抠不到时间行 / 展开区");
  assert.ok(summaryIdx < sepIdx && sepIdx < detailIdx, "顺序必须是 时间行 → 细横线 → 展开区");
});

test("R3 有可展开内容才可点：按钮 + › 箭头；没有内容 ⇒ 同一行纯文字", () => {
  const c = code(TIMELINE);
  assert.ok(c.includes("{hasExpandable ? ("), "必须按「有没有可展开内容」分两支");
  assert.ok(c.includes('data-testid="turn-process-chevron"'), "箭头要留稳定 hook");
  assert.ok(/expanded \? "rotate-90" : ""/.test(c), "箭头展开时转 90°（MiniMax 同款，不换 ↓ 图标）");
  // 两支都渲染同一个 summaryLabel ⇒ 格式统一
  const uses = c.match(/summaryLabel \?\? "已执行"/g) ?? [];
  assert.equal(uses.length, 2, "按钮支与纯文字支必须渲染同一个时间标签");
  // 不许再有大脑图标当行首（MiniMax 那一行只有字 + 箭头）
  const rowIdx = c.indexOf("{hasExpandable ? (");
  const row = c.slice(rowIdx, c.indexOf('data-testid="turn-process-separator"'));
  assert.ok(!row.includes("<BrainIcon"), "时间行不该再有大脑图标（MiniMax 那一行只有文字 + 箭头）");
});

test("R4 与正文 / 展开区之间有空隙", () => {
  const c = code(TIMELINE);
  // 外层给底部间距（正文自己不带上边距）—— 细横线不能贴着正文第一行。
  const idx = c.indexOf('data-testid="execution-timeline"');
  const around = c.slice(Math.max(0, idx - 200), idx + 200);
  assert.ok(/\bmb-\d/.test(around), "时间行外层必须带底部间距（mb-*），否则细横线会贴住正文");
  // 展开区与细横线之间 mt-3
  const detailIdx = c.indexOf("maxHeight: 208");
  const detail = c.slice(Math.max(0, detailIdx - 300), detailIdx + 50);
  assert.ok(/mt-3/.test(detail), "展开区与细横线之间必须留 mt-3");
});

test("R5 明细仍然懒挂载 + 208px 限高可滚动", () => {
  const c = code(TIMELINE);
  assert.ok(c.includes("{expanded && loading ?"), "loading 占位仍应只在 expanded 时挂载");
  assert.ok(c.includes(") : expanded ? ("), "明细仍应只在 expanded 时挂载");
  assert.ok(/maxHeight:\s*208/.test(c), "208px 限高丢失");
  assert.ok(c.includes("overflow-y-auto"), "限高容器必须可滚动");
  assert.ok(c.includes("border-l border-border/40"), "展开区应有左侧细竖线体现层级");
});

test("R6 没有可展开内容、也没有计时 ⇒ 整行不渲染（summaryOnly 行除外）", () => {
  const c = code(TIMELINE);
  assert.ok(
    /if \(!hasExpandable && !showSummaryOnlyRow && \(!showWhenEmpty \|\| hideSummary\)\) return null;/.test(c),
    "判据必须是「有可展开内容 或 showWhenEmpty」且没被 hideSummary 判掉（summaryOnly 行除外）",
  );
  assert.ok(
    /const showSummaryOnlyRow = summaryOnly && hasProcesses;/.test(c),
    "★ [T-430 订正] summaryOnly 且有过程内容 ⇒ 没有本地 timing 也保留「共执行/已执行 N 秒」+ 横杠",
  );
});

test("R7 旧的「已深度思考」计数标题不许回潮", () => {
  for (const f of [TIMELINE, BUBBLE]) {
    assert.ok(!code(f).includes("已深度思考"), `${f} 里又出现了旧的计数标题`);
  }
});

// ── M：MessageBubble 的接线 ─────────────────────────────────────
test("M1 秒表上移：作为 summaryLabel 交给时间线，底部不再渲染", () => {
  const c = code(BUBBLE);
  assert.ok(c.includes("summaryLabel={turnRow}"), "秒表必须作为时间行的内容传给 ExecutionTimeline");
  assert.ok(c.includes("showWhenEmpty={showTurnRow}"), "没有思考时也要挂这一行（格式统一）");
  assert.ok(c.includes("hideSummary={hideTurnRow}"), "不足 1 秒且没内容时整行不渲染");
  assert.ok(!c.includes("showTimer"), "底部的 showTimer 判据应已删除");
  // 底部只剩「多久之前」
  assert.ok(/\{timeAgo \? \(/.test(c), "底部应只留 timeAgo");
  // 旧的裸秒数文案不许回来
  assert.ok(!/\{isRunning \? "已执行" : "共执行"\} \{elapsedSec\}s/.test(c), "旧的 `共执行 Ns` 文案又回来了");
});

test("M2 时间行必须渲染在正文**上方**", () => {
  const c = code(BUBBLE);
  const timelineIdx = c.indexOf("<ExecutionTimeline");
  const markdownIdx = c.indexOf("<Markdown streaming={showCursor}>{markdownContent}</Markdown>");
  assert.ok(timelineIdx > 0 && markdownIdx > 0, "抠不到时间线 / 正文");
  assert.ok(timelineIdx < markdownIdx, "时间行必须在正文上方");
});
