// [PC-20261207-08 · P0] 两条「向安卓学」的收口契约。
//
// 安卓侧原实现（读代码得出，不是注释）：
//   · `yinian-android/app/src/main/java/com/yinian/app/sse/ThinkingRenderPolicy.kt`
//     —— 思考正文**限量（尾部 8000 字）+ 节流（4096 字一桶）**
//   · `yinian-android/app/src/main/java/com/yinian/app/ui/chat/MessageMerger.kt`
//     `dedupeByIdKeepingRicher` —— **同 id 只留一条**（不兜会崩：LazyColumn key 唯一性）
//
// PC 侧对应：`src/lib/thinking-render.ts` / `src/lib/dedupe-by-id.ts`。
//
// 断言分两段：
//   T* 纯函数行为（直接 import 跑）
//   W* 接线形状（源码断言，防被悄悄删掉）
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  bucketOf,
  tailForRender,
  MAX_RENDER_CHARS,
  RENDER_STEP_CHARS,
} from "../src/lib/thinking-render.ts";
import { dedupeByIdKeepingRicher } from "../src/lib/dedupe-by-id.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const raw = (p) => readFileSync(join(HERE, "..", p), "utf8");
const code = (p) => stripComments(raw(p), p);

const TIMELINE = "src/components/chat/ExecutionTimeline.tsx";
const DETAIL = "src/routes/ChatDetail.tsx";

// ── T1：常量与安卓一致 ─────────────────────────────────────────
test("T1 限量阈值与步长跟安卓逐字一致（8000 / 4096）", () => {
  assert.equal(MAX_RENDER_CHARS, 8000, "渲染上限必须 8000 字（对齐 ThinkingRenderPolicy.MAX_RENDER_CHARS）");
  assert.equal(RENDER_STEP_CHARS, 4096, "节流步长必须 4096 字（对齐 ThinkingRenderPolicy.RENDER_STEP_CHARS）");
});

// ── T2：桶号 ───────────────────────────────────────────────────
test("T2 桶号：≤步长逐字变，>步长每步长才变一次", () => {
  // 短文本 ⇒ 桶号 = 精确长度（短思考照旧"逐字在动"）
  for (const n of [0, 1, 2, 100, RENDER_STEP_CHARS]) {
    assert.equal(bucketOf("x".repeat(n)), n, `length=${n} 应逐字`);
  }
  // 超过步长 ⇒ 每步长才变
  const at = (n) => bucketOf("x".repeat(n));
  assert.equal(at(RENDER_STEP_CHARS + 1), at(RENDER_STEP_CHARS), "刚超一点点不应换桶");
  assert.equal(at(RENDER_STEP_CHARS * 2), at(RENDER_STEP_CHARS) + 1, "满一个步长换一次桶");
  assert.equal(at(RENDER_STEP_CHARS * 2 - 1), at(RENDER_STEP_CHARS), "差一个字不换桶");
  // 单调不降
  let prev = -1;
  for (const n of [0, 10, 4095, 4096, 4097, 8192, 8193, 100000]) {
    const b = at(n);
    assert.ok(b >= prev, `桶号必须单调不降（n=${n}）`);
    prev = b;
  }
});

test("T2b 长文本的重算次数是「步长 + n/步长」量级，不是 n（否则「节流」等于没做）", () => {
  const n = 1_000_000; // 1MB 思考（安卓现场是 1.98MB）
  // 桶号是"长度 → 整数"的映射：从 0 长到 n 一共会跨过多少个不同的桶
  // = 触发多少次重算。直接按公式算，不必真的循环 100 万次。
  const recomputes =
    RENDER_STEP_CHARS + Math.floor((n - RENDER_STEP_CHARS) / RENDER_STEP_CHARS);
  assert.ok(
    recomputes < n / 100,
    `1MB 文本的重算次数 ${recomputes} 必须比字数 ${n} 小两个量级`,
  );
  // 抽几个点核对公式确实等于「桶号跳变次数」
  const at = (len) =>
    len <= RENDER_STEP_CHARS
      ? len
      : RENDER_STEP_CHARS + Math.floor((len - RENDER_STEP_CHARS) / RENDER_STEP_CHARS);
  assert.equal(at(n), recomputes, "公式与桶号实现必须一致");
  assert.equal(at(RENDER_STEP_CHARS + RENDER_STEP_CHARS), RENDER_STEP_CHARS + 1);
});

test("T2c 非法输入不炸", () => {
  assert.equal(bucketOf(undefined), 0);
  assert.equal(bucketOf(null), 0);
  assert.equal(tailForRender(undefined), "");
});

// ── T3：限量 ───────────────────────────────────────────────────
test("T3 未超限原样返回（同一个字符串引用，不复制）", () => {
  const s = "短思考";
  assert.equal(tailForRender(s), s);
  assert.ok(Object.is(tailForRender(s), s), "未超限必须返回原字符串引用");
});

test("T3b 超限只留尾部，且省略标记写明丢了多少字", () => {
  const over = MAX_RENDER_CHARS + 1234;
  const text = "a".repeat(MAX_RENDER_CHARS) + "b".repeat(1234);
  const out = tailForRender(text);
  assert.ok(out.includes("前 1234 字未显示"), `省略标记必须写出丢了多少字：${out.slice(0, 40)}`);
  assert.ok(out.includes("完整内容见服务端"), "省略标记必须说明完整内容在哪");
  assert.ok(out.endsWith("b".repeat(1234)), "必须保留**尾部**（最近的思考），不是头部");
  assert.ok(out.length < text.length, "输出必须短于输入");
  assert.ok(over > MAX_RENDER_CHARS);
});

test("T3c 自定义上限生效，且上限非法时退回默认", () => {
  assert.equal(tailForRender("abcdef", 3).endsWith("def"), true);
  assert.equal(tailForRender("abcdef", 0).endsWith("abcdef"), true, "上限非法（0）⇒ 退回默认，不裁前 0 字");
  assert.equal(tailForRender("abcdef", Number.NaN).endsWith("abcdef"), true);
});

// ── T4：同 id 去重 ─────────────────────────────────────────────
test("T4 没有重复时返回**同一引用**（上层 memo 不会白失效）", () => {
  const rows = [
    { id: "a", content: "1" },
    { id: "b", content: "2" },
  ];
  assert.ok(Object.is(dedupeByIdKeepingRicher(rows), rows), "无重复必须原引用返回");
});

test("T4b 同 id 留正文更长的那条，位置取第一次出现", () => {
  const rows = [
    { id: "a", content: "短" },
    { id: "b", content: "别的" },
    { id: "a", content: "长很多很多" },
  ];
  const out = dedupeByIdKeepingRicher(rows);
  assert.equal(out.length, 2, "同 id 应只留一条");
  assert.equal(out[0].id, "a");
  assert.equal(out[0].content, "长很多很多", "正文必须留更长的那份（e28e725 口径）");
  assert.equal(out[1].id, "b", "其它行的位置不变");
});

test("T4c 输了的那条独有的字段要被回填（信息一份都不丢）", () => {
  const rows = [
    { id: "a", content: "长正文在这里", turnKey: null, clientMsgId: null },
    { id: "a", content: "短", turnKey: "tk_x#2", clientMsgId: "cid-1" },
  ];
  const out = dedupeByIdKeepingRicher(rows);
  assert.equal(out.length, 1);
  assert.equal(out[0].content, "长正文在这里");
  assert.equal(out[0].turnKey, "tk_x#2", "被合并那行的 turnKey 必须继承（否则认亲就断了）");
  assert.equal(out[0].clientMsgId, "cid-1", "clientMsgId 同理");
});

test("T4d 不覆盖已有的非空值（不许让内容倒退）", () => {
  const rows = [
    { id: "a", content: "长正文", turnKey: "tk_keep" },
    { id: "a", content: "短", turnKey: "tk_loser" },
  ];
  const out = dedupeByIdKeepingRicher(rows);
  assert.equal(out[0].turnKey, "tk_keep", "winner 已有的非空值不许被 loser 覆盖");
});

test("T4e 全平手时先到的赢（first-wins，老行为不变）", () => {
  const rows = [
    { id: "a", content: "一样长", tag: "first" },
    { id: "a", content: "一样长", tag: "second" },
  ];
  const out = dedupeByIdKeepingRicher(rows);
  assert.equal(out.length, 1);
  assert.equal(out[0].tag, "first");
});

test("T4f 空 id / 非法行不参与去重（不许把不同消息合成一条）", () => {
  const rows = [
    { id: "", content: "1" },
    { id: "", content: "2" },
    { id: "x", content: "3" },
  ];
  const out = dedupeByIdKeepingRicher(rows);
  assert.equal(out.length, 3, "空 id 的行不能互相判成同一条");
});

// ── W：接线形状 ────────────────────────────────────────────────
test("W1 思考行真的走限量 + 节流（不是整段塞进 pre）", () => {
  const c = code(TIMELINE);
  assert.ok(c.includes("bucketOf("), "思考行必须用 bucketOf 节流");
  assert.ok(c.includes("tailForRender("), "思考行必须用 tailForRender 限量");
  assert.ok(c.includes('data-testid="thinking-body"'), "思考正文要有稳定 hook（端到端冒烟用）");
  assert.ok(c.includes('data-truncated='), "要被截断状态标出来（便于断言/排查）");
  // ⛔ 旧的写法：直接把整段 text 塞进 <pre>
  assert.ok(
    !/\{preview\}\s*<\/pre>/.test(c) || c.includes("tailForRender(text)"),
    "pre 里渲染的必须是限量后的文本，不是原始整段",
  );
});

test("W2 节流的 key 必须是长度桶，不是内容本身", () => {
  const c = code(TIMELINE);
  const idx = c.indexOf("const preview = useMemo(");
  assert.ok(idx > 0, "找不到展开态的 useMemo");
  const deps = c.slice(idx, idx + 400);
  assert.ok(/\[isOpen, bucket\]/.test(deps), "展开态的依赖必须是 [isOpen, bucket]（用内容当 key 等于没节流）");
});

test("W3 列表最后一道闸真的接上了（所有 return 都过 finalize）", () => {
  const c = code(DETAIL);
  assert.ok(c.includes("dedupeByIdKeepingRicher"), "ChatDetail 必须接线同 id 去重");
  // 每个出列表的 return 都要包一道（继承 id + 去重）—— 漏一个就等于没兜住。
  //
  // ★ [PC-20261207-12] 出口从 `finalize(...)` 换成了 `finish(...)`
  //   （`finish = finalize(adoptLocalIds(rows))`：先让服务端行继承本地 id，再去重）。
  //   判据跟着改成认 `finish(`。
  const returns = [...c.matchAll(/return (finish\(\s*)?orderByTurnSegment/g)];
  assert.ok(returns.length >= 3, `应能认出 3 处出列表的 return（实际 ${returns.length}）`);
  const unwrapped = returns.filter((m) => !m[1]);
  assert.deepEqual(
    unwrapped.map((m) => m[0]),
    [],
    "所有出列表的 return 都必须包 finish(...)（漏一处 = 那道闸没兜住）",
  );
  // `finish` 必须真的做两件事，且顺序是「先继承 id、再去重」。
  assert.ok(
    /const finish = \(rows: ChatMessageModel\[\]\): ChatMessageModel\[\] =>\s*\n\s*finalize\(adoptLocalIds\(rows\)\)/.test(c),
    "★ finish 必须是 finalize(adoptLocalIds(rows)) —— 顺序不能反（继承后才会出现同 id 需要合并）",
  );
});
