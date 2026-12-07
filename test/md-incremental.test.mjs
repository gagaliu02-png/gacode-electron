// [PC-P0 · 2026-12-07] 阶段 3 Markdown 增量块复用 —— 等价性 / 引用复用 / 性能回归。
//
// 三条硬约束：
//   E1 等价性：任意流式增长序列，`parseMarkdownIncremental` 的结果与
//      `parseMarkdown(src)` **深相等**（缓存热 / 冷 / 中途重置 都要过）。
//   E2 引用复用：未变的块拿到**同一个对象引用**（渲染层 memo 的前提）。
//   E3 性能：20K 字符流式，增量每帧 p95 < 5ms，且明显快于全量。
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMarkdown,
  parseMarkdownIncremental,
  __resetMdMemoForTest,
} from "../src/lib/markdown/parser.ts";

const parse = (t) => parseMarkdown(t);
const incr = (t, prev) => parseMarkdownIncremental(t, {}, prev);

/** 逐段喂文本，返回每一帧的块（同时校验与全量等价）。 */
function feed(chunks, options = {}) {
  let text = "";
  let cache = null;
  const frames = [];
  for (const chunk of chunks) {
    text += chunk;
    const prevText = text;
    const r = parseMarkdownIncremental(text, options, cache);
    cache = r.cache;
    assert.deepEqual(
      r.blocks,
      parseMarkdown(text, options),
      `增量结果与全量不等价，文本=${JSON.stringify(prevText.slice(-80))}`,
    );
    frames.push({ text, blocks: r.blocks, reused: r.reused, incremental: r.incremental });
  }
  return frames;
}

/** 逐字符切分。 */
const byChar = (s) => Array.from(s);
/** 逐词（含分隔空格）切分。 */
const byWord = (s) => s.match(/\S+\s*/g) ?? [];
/** 逐行切分（保留换行）。 */
const byLine = (s) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

const CORPUS = [
  // 纯文本多段
  "第一段第一行\n第一段第二行\n\n第二段\n\n\n第三段最后",
  // 标题 / 列表 / 任务列表 / 引用
  "# 标题\n\n## 二级\n\n- 无序一\n- 无序二\n\n1. 有序一\n2. 有序二\n\n- [x] 完成\n- [ ] 未完成\n\n> 引用一层\n>> 引用两层",
  // 表格（含半截流式升级）
  "前言\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n表后正文",
  // 围栏代码（chat 形态：留在文本里，未闭合时内容丢弃）
  "说明\n\n```kotlin\nval x = 1\nval y = 2\n```\n\n收尾",
  // 图片 + HR
  "上\n\n![图](https://cdn.example.com/a.png)\n\n---\n\n下",
  // 行内语法
  "**粗** *斜* ~~删~~ `code` [链接](https://x.com) [#1] 裸 https://y.com/a 和 a.md",
  // 混合 + 缩进子项 / ::: 扩展
  ":::card\n- a\n  - sub\n:::\n\n| 单列 |\n| --- |\n| v |",
  // 空行变体
  "a\n\n\n\nb\n",
  // 大字长文（性能与复用都覆盖）
  Array.from({ length: 40 }, (_, i) => `## 段 ${i}\n正文 ${i} 内容 **加粗** 和 \`code${i}\`\n`).join("\n"),
];

test("E1 等价性：逐字符 / 逐词 / 逐行喂，增量结果恒等于全量", () => {
  __resetMdMemoForTest();
  for (const text of CORPUS) {
    feed(byChar(text));
    feed(byWord(text));
    feed(byLine(text));
  }
});

test("E1b 等价性：缓存冷/热交替（中途清缓存）不影响结果", () => {
  const text = CORPUS[2];
  let cache = null;
  let built = "";
  for (const ch of byChar(text)) {
    built += ch;
    const r = parseMarkdownIncremental(built, {}, cache);
    cache = r.cache;
    assert.deepEqual(r.blocks, parseMarkdown(built));
    if (Math.random() < 0.15) {
      __resetMdMemoForTest(); // 记忆化清空：只该变慢，不该变错
      assert.deepEqual(parseMarkdownIncremental(built, {}, cache).blocks, parseMarkdown(built));
    }
  }
});

test("E1c 等价性：文本被改写 / 缩短 / 换会话 ⇒ 回退全量且结果正确", () => {
  const cache = parseMarkdownIncremental(CORPUS[0], {}, null).cache;
  assert.ok(cache, "全量解析应产出缓存");
  // 改写（不是前缀追加）
  const rewritten = "完全不同的文本\n\n| a | b |\n|---|---|\n| 1 | 2 |";
  const r1 = incr(rewritten, cache);
  assert.equal(r1.incremental, false, "非前缀追加必须回退全量");
  assert.deepEqual(r1.blocks, parseMarkdown(rewritten));
  // 缩短
  const shorter = CORPUS[0].slice(0, Math.floor(CORPUS[0].length / 2));
  const r2 = incr(shorter, cache);
  assert.equal(r2.incremental, false, "文本缩短必须回退全量");
  assert.deepEqual(r2.blocks, parseMarkdown(shorter));
  // 缓存为 null
  assert.deepEqual(parseMarkdownIncremental(rewritten, {}, null).blocks, parseMarkdown(rewritten));
});

test("E1d 等价性：cutCodeBlocks=true 时不做增量，但仍须等价", () => {
  let cache = null;
  let built = "";
  for (const w of byWord(CORPUS[3])) {
    built += w;
    const r = parseMarkdownIncremental(built, { cutCodeBlocks: true }, cache);
    cache = r.cache;
    assert.equal(r.cache, null, "cutCodeBlocks=true 不产缓存");
    assert.equal(r.incremental, false);
    assert.deepEqual(r.blocks, parseMarkdown(built, { cutCodeBlocks: true }));
  }
});

test("E1e 等价性：表格半截 → 分隔行到齐的升级帧", () => {
  const frames = feed(byLine("| a | b |\n|---|---|\n| 1 | 2 |\n"));
  const types = frames.map((f) => f.blocks[0]?.type);
  assert.ok(types.includes("text"), "分隔行未到时应先渲染成文本块");
  assert.equal(types[types.length - 1], "table", "分隔行到齐后应升级为表格块");
});

test("E2 引用复用：没变的块拿到同一个对象引用", () => {
  const multi = [
    "第一段",
    "",
    "![图](https://cdn.example.com/a.png)",
    "",
    "---",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "最后一段",
  ].join("\n");
  const frames = feed(byLine(multi));
  // 找到第一帧真正走增量路径的位置，后续帧必须一路复用它之前的前缀块。
  const start = frames.findIndex((f) => f.incremental && f.reused > 0);
  assert.ok(start > 0, "语料应出现走增量路径的帧");
  const base = frames[start];
  const last = frames[frames.length - 1];
  assert.ok(last.reused >= base.reused, "复用块数不应倒退");
  for (let i = 0; i < base.reused; i++) {
    assert.equal(last.blocks[i], base.blocks[i], `第 ${i} 块（已闭合）必须按引用复用`);
  }
});

test("E2b 行级记忆化：同一行在不同文本里拿到同一个行对象", () => {
  __resetMdMemoForTest();
  const a = parseMarkdown("- 同一行");
  const b = parseMarkdown("前言\n\n- 同一行");
  const lineA = a[0].paragraphs[0].lines[0];
  const lineB = b[0].paragraphs[1].lines[0];
  assert.equal(lineA, lineB, "相同行文本应复用同一个行对象（纯函数记忆化）");
});

test("E3 性能：20K 字流式，增量每帧 p95 < 5ms 且快于全量", () => {
  // 语料必须是「多块」的（表格 / HR 制造块边界）—— 整篇一个文本块的语料没有块边界，
  // 增量与全量都是逐行扫一遍，比不出差距（真实聊天里表格/代码块/分隔线很常见）。
  const section = [
    "## 小节",
    "正文 **加粗** 和 `code` 与 https://example.com/x",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "---",
    "",
    "",
  ].join("\n");
  const big = section.repeat(Math.ceil(20000 / section.length)).slice(0, 20000);
  const chunks = byLine(big);

  const p95 = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
  };

  // ① 增量路径（组件里的实际用法）
  let text = "";
  let cache = null;
  const incrTimes = [];
  for (const chunk of chunks) {
    text += chunk;
    const t0 = performance.now();
    const r = parseMarkdownIncremental(text, {}, cache);
    incrTimes.push(performance.now() - t0);
    cache = r.cache;
  }

  // ② 对照：改动前的行为 —— 每帧对累积文本全量解析
  let built = "";
  const fullTimes = [];
  for (const chunk of chunks) {
    built += chunk;
    const t0 = performance.now();
    parseMarkdown(built);
    fullTimes.push(performance.now() - t0);
  }

  const incrP95 = p95(incrTimes);
  const fullP95 = p95(fullTimes);
  const incrMedian = [...incrTimes].sort((a, b) => a - b)[Math.floor(incrTimes.length / 2)];
  console.log(
    `  [perf] 帧数=${chunks.length} 文本=${text.length}字 | 增量 p95=${incrP95.toFixed(2)}ms 中位=${incrMedian.toFixed(2)}ms | 全量 p95=${fullP95.toFixed(2)}ms`,
  );

  assert.ok(text.length >= 20000, "语料应达到 20K 字符");
  assert.ok(incrP95 < 5, `增量 p95 应 < 5ms，实际 ${incrP95.toFixed(2)}ms`);
  assert.ok(
    incrP95 < fullP95,
    `增量 p95 (${incrP95.toFixed(2)}ms) 应快于全量 p95 (${fullP95.toFixed(2)}ms)`,
  );
});
