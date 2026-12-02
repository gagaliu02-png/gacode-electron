/**
 * test/cody-detail-guard.test.mjs — Cody 详情页的**源码扫描护栏**
 *
 * ## 为什么要有这个
 *   安卓 BUG-2 的病根：详情页无条件 fallback 到固定假数据
 *   （`?: CodyDetailMockData.stock(eventId)` ⇒ 第一帧必然渲染
 *   「贵州茅台 1682.00 / 宁德时代 241.60」），用户报「点进去先是 mock 数据，
 *   然后才是真实的数据」。
 *
 *   ⇒ 护栏把「**详情页不许出现 mock 持仓/假数据**」钉死：
 *   将来谁再引入 mock（或抄安卓那套），这个测试立刻红。
 *
 * ## 同时守住的另外两条
 *   ② **不许把 `brand`（品牌橙）当成功色** —— 本项目 primary 深浅两套都是品牌橙。
 *      股票涨跌按 **A 股惯例：涨=红、跌=绿**。
 *   ③ **三态齐全** —— 详情页必须同时有 Loading（骨架）/ Error（重试）/ 空态，
 *      不许白屏（PM 硬要求）。
 *
 * ## 扫描范围
 *   `src/routes/CodyDetail.tsx` + `src/components/cody/**` + `src/lib/cody-detail.ts`
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

/** 读一个源文件（相对仓库根）。 */
function read(rel) {
  return readFileSync(join(ROOT, rel), "utf8");
}

/**
 * 剥掉注释 —— 护栏只扫**代码**，不看注释。
 *
 * ⚠️ 为什么必须剥：本文件（以及详情页文件头）会**解释**「为什么不用安卓那套 mock」，
 *   注释里自然会出现「贵州茅台 / MockData」这些词 ⇒ 不剥的话护栏会对着
 *   自己的说明文字报错（假红）。
 *
 *   剥法：先删块注释 `/* … *\/`，再删行注释 `// …`。
 *   ⚠️ 粗剥（不处理字符串里的 `//`）对护栏够用 —— 误伤只会让扫描更严，不会漏。
 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** 扫 `src/components/cody/` 下所有文件。 */
function readCodyComponents() {
  const dir = join(ROOT, "src/components/cody");
  const out = [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    if (!statSync(full).isFile()) continue;
    out.push({ name: `src/components/cody/${name}`, text: readFileSync(full, "utf8") });
  }
  return out;
}

const DETAIL_ROUTE = "src/routes/CodyDetail.tsx";
const DETAIL_LIB = "src/lib/cody-detail.ts";
const SOURCES = [
  { name: DETAIL_ROUTE, text: stripComments(read(DETAIL_ROUTE)) },
  { name: DETAIL_LIB, text: stripComments(read(DETAIL_LIB)) },
  ...readCodyComponents().map((c) => ({
    name: c.name,
    text: stripComments(c.text),
  })),
];

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-G1 · 不许有 mock 持仓 / 假数据
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-G1 · 详情页源码里没有 mock 持仓数据", () => {
  // 安卓 mock 里那几只票 + 那个价格
  const forbidden = ["贵州茅台", "宁德时代", "1682", "241.6", "五粮液", "中国平安"];
  for (const src of SOURCES) {
    for (const word of forbidden) {
      assert.ok(
        !src.text.includes(word),
        `${src.name} 里出现了 mock 数据「${word}」—— 安卓 BUG-2 同款（点进去先闪 mock 数据）`,
      );
    }
  }
});

test("GC-CODED-G2 · 详情页不许 import 安卓的 mock 数据模块", () => {
  for (const src of SOURCES) {
    assert.ok(
      !/CodyDetailMockData|MockData/.test(src.text),
      `${src.name} 里 import 了 mock 数据模块`,
    );
  }
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-G3 · 品牌橙不能当成功色 / 涨跌色
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-G3 · 股票涨跌用红/绿，不用品牌橙", () => {
  const route = read(DETAIL_ROUTE);
  // 涨 ⇒ danger（红）；跌 ⇒ success（绿）
  assert.match(
    route,
    /r\.rising \? "text-danger" : "text-success"/,
    "股票涨跌配色必须是 涨=红(text-danger) / 跌=绿(text-success)",
  );

  // ⛔ 不能用 brand 当涨跌色。
  //
  // ⚠️ 断言**只扫股票那一段**（`StockDetail` 组件体内），不是全文件 ——
  //    全文件扫会把「去邮箱配置」这类**链接强调色**也误判成涨跌色
  //    （B11 加的发信失败引导链接就是 `text-brand`，它跟涨跌毫无关系）。
  //    护栏要守的是「涨跌语义不许用品牌橙」，不是「整个文件不许出现 text-brand」。
  const stockStart = route.indexOf("function StockDetail");
  assert.ok(stockStart >= 0, "找不到 StockDetail 组件（护栏失效，请更新本断言）");
  const stockEnd = route.indexOf("function ", stockStart + 10);
  const stockBody = route.slice(stockStart, stockEnd > 0 ? stockEnd : undefined);
  assert.ok(
    !/text-brand/.test(stockBody),
    "股票详情里不许用 text-brand 当涨跌/成功色（品牌橙 ≠ 涨跌色）",
  );
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-G4 · 三态齐全（不许白屏）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-G4 · 详情页三态齐全：骨架 / 错误重试 / 空态", () => {
  const route = read(DETAIL_ROUTE);
  // 骨架
  assert.match(route, /CodyDetailSkeleton/, "详情页必须有 Loading 骨架");
  // 错误 + 重试
  assert.match(route, /isError/, "详情页必须有 Error 分支");
  assert.match(route, /重试/, "详情页必须有重试按钮");
  // 空态
  assert.match(route, /CodyEmpty/, "详情页必须有空态");
  // 每个详情类型都要有这三态 ⇒ 六个类型各至少出现一次三件套
  const skeletonCount = (route.match(/CodyDetailSkeleton/g) || []).length;
  const emptyCount = (route.match(/<CodyEmpty/g) || []).length;
  assert.ok(skeletonCount >= 6, `骨架分支至少 6 个（六个详情类型），实际 ${skeletonCount}`);
  assert.ok(emptyCount >= 6, `空态分支至少 6 个（六个详情类型），实际 ${emptyCount}`);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-G5 · 精确优先（★ 安卓 BUG-1 的修法不能被改回去）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-G5 · 精确查到就只用它（BUG-1 修法在位）", () => {
  const route = read(DETAIL_ROUTE);
  // 精确结果优先于列表第一条
  assert.match(
    route,
    /exactHit \?\? \(items\.length > 0 \? items\[0\] : null\)/,
    "当前记录必须是「精确查到的优先，查不到才回落列表第一条」",
  );
  // 精确查询要按 sourceKey 查
  assert.match(route, /listCodyHealth\(kind, \{ sourceKey \}\)/, "必须按 sourceKey 精确查");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-G6 · 邮件 / 晨报不许造 mock（服务端当前不产这两类卡）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-G6 · 邮件/晨报页显示空态说明，不造假数据", () => {
  const route = read(DETAIL_ROUTE);
  assert.match(route, /还没有接上/, "邮件/晨报页要有「还没接上」的说明");
});
