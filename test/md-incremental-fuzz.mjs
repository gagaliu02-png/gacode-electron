// [PC-P0 · 2026-12-07] 阶段 3 增量的**对抗性**等价性 fuzz（PM 验收补充）。
//
// 自带的 md-incremental.test.mjs 用固定语料；这里用随机拼接的畸形输入打边界：
// 围栏里含 `|` / `![`、HR 与表格紧邻图片、CRLF、末尾无换行、纯空白行等。
// 断言与固定语料相同：任意喂法下，增量结果必须与全量 `parseMarkdown` 逐字节等价。
import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown, parseMarkdownIncremental, __resetMdMemoForTest } from "../src/lib/markdown/parser.ts";

const ATOMS = [
  "", "", "", "\n", "\n\n",
  "普通一行", "**粗** *斜* `code`", "# 标题", "## 二级",
  "- item", "1. num", "  - sub", "- [x] done", "> quote", ">> q2",
  "| a | b |", "|---|---|", "| 1 | 2 |", "| 3 |",
  "---", "***",
  "![img](https://x.com/a.png)", "![alt](https://x.com/b.png)",
  "```kotlin", "```", "```js", "val a = 1", "let b = |2|", "x = ![notimg",
  ":::card", ":::", "a.md", "https://y.com/z", "[#12]",
  "\r\n", "tail-no-newline", "  ", "\t",
];

function randSeq(n) {
  let s = "";
  for (let i = 0; i < n; i++) {
    s += ATOMS[(Math.random() * ATOMS.length) | 0];
    if (Math.random() < 0.55) s += "\n";
  }
  return s;
}

test("F1 随机畸形输入：三种喂法下增量恒等于全量", () => {
  __resetMdMemoForTest();
  let frames = 0;
  let incrFrames = 0;
  for (let iter = 0; iter < 1200; iter++) {
    const full = randSeq(3 + ((Math.random() * 22) | 0));
    const mode = (Math.random() * 3) | 0;
    const parts = mode === 0 ? Array.from(full)
      : mode === 1 ? full.match(/[\s\S]{1,7}/g) ?? []
      : full.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let text = "";
    let cache = null;
    for (const p of parts) {
      text += p;
      const r = parseMarkdownIncremental(text, {}, cache);
      cache = r.cache;
      frames++;
      if (r.incremental) incrFrames++;
      assert.deepEqual(
        r.blocks,
        parseMarkdown(text, {}),
        `增量与全量不等价：mode=${mode} text=${JSON.stringify(text.slice(-200))}`,
      );
    }
  }
  // 必须真的走到增量路径，否则这条测试等于没测。
  assert.ok(incrFrames > frames * 0.1, `增量命中率过低：${incrFrames}/${frames}`);
});
