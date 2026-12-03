/**
 * test/cody-detail.test.mjs — Cody 详情页**纯逻辑**断言
 *
 * ⚠️ 被测模块 `src/lib/cody-detail.ts` 是**零 import** 的纯逻辑文件
 *   （PC 仓的 `node --test` 不做模块解析补全 ⇒ 被测模块一旦 import 别的模块就报
 *   "Cannot find module" —— 见 `src/lib/rich-events.ts` 的文件头规矩）。
 *
 * 覆盖：睡眠阶段（JSON 字符串/数组两形）/ 睡眠趋势（同 provider + 同日去重 + 7 点上限）/
 *      配速 / 时长 / 距离 / provider 判定 / 运动类型标签 / 人话时间 /
 *      小睡判定 / 体脂指标清单 / 股票陈旧判据 / 股票行 / 详情 sourceKey 抽取。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  bodyMetricList,
  buildSleepTrend,
  formatCalories,
  formatDistance,
  formatDuration,
  formatHeartRate,
  formatPace,
  hasExactSourceKey,
  humanTime,
  isDaytimeNap,
  isStaleStock,
  parseStages,
  providerLabel,
  providerOf,
  sourceKeyOf,
  stockAsOfText,
  stockRows,
  stockSummaryText,
  typeLabel,
  TREND_MAX_POINTS,
} from "../src/lib/cody-detail.ts";

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-1 · 睡眠阶段：兼容数组 / JSON 字符串两种存法（安卓 DATA-1）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-1 · parseStages 兼容数组与 JSON 字符串", () => {
  const arr = [{ stage: "deep", minutes: 66 }, { stage: "light", minutes: 210 }];
  const fromArray = parseStages(arr);
  assert.equal(fromArray.length, 2);
  assert.equal(fromArray[0].label, "深睡");
  assert.equal(fromArray[0].minutes, 66);
  assert.equal(fromArray[1].label, "浅睡");

  // ★ 小米存的是 JSON **字符串** —— 整段文本
  const asText = JSON.stringify(arr);
  const fromText = parseStages(asText);
  assert.equal(fromText.length, 2);
  assert.equal(fromText[0].stage, "deep");

  // 非法输入 ⇒ 空列表，**不崩**
  assert.deepEqual(parseStages(null), []);
  assert.deepEqual(parseStages(undefined), []);
  assert.deepEqual(parseStages(""), []);
  assert.deepEqual(parseStages("not json"), []);
  assert.deepEqual(parseStages("[broken json"), []);
  assert.deepEqual(parseStages(42), []);
  assert.deepEqual(parseStages({}), []);
});

test("GC-CODED-2 · parseStages 过滤缺 minutes / 非正数的项", () => {
  const stages = parseStages([
    { stage: "deep", minutes: 66 },
    { stage: "light" },              // 缺 minutes ⇒ 丢
    { stage: "rem", minutes: 0 },    // 0 分钟 ⇒ 丢
    { stage: "awake", minutes: -3 }, // 负数 ⇒ 丢
    { minutes: 10 },                 // 缺 stage ⇒ 丢
  ]);
  assert.equal(stages.length, 1);
  assert.equal(stages[0].stage, "deep");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-3 · 睡眠趋势：同 provider + 同日去重 + 最多 7 点（安卓 DATA-1）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-3 · buildSleepTrend 只取同 provider", () => {
  const history = [
    { sourceKey: "coros:s:2026-11-20", day: "2026-11-20", data: { time_asleep_minutes: 400 } },
    { sourceKey: "xiaomi:s:2026-11-19", day: "2026-11-19", data: { time_asleep_minutes: 380 } },
  ];
  const trend = buildSleepTrend(history, "coros");
  assert.equal(trend.length, 1);
  assert.equal(trend[0].day, "2026-11-20");
});

test("GC-CODED-4 · buildSleepTrend 同日去重 + 日期倒序 + 上限 7", () => {
  const history = [];
  for (let i = 1; i <= 10; i++) {
    const day = `2026-11-${String(i).padStart(2, "0")}`;
    history.push({ sourceKey: `xiaomi:s:${day}`, day, data: { time_asleep_minutes: 400 + i } });
  }
  // 同一天两条（11-08 在 7 点窗口内）⇒ 只留**先遇到**的那条（400+8=408，不是 999）
  history.push({
    sourceKey: "xiaomi:s:2026-11-08",
    day: "2026-11-08",
    data: { time_asleep_minutes: 999 },
  });

  const trend = buildSleepTrend(history, "xiaomi");
  assert.equal(trend.length, TREND_MAX_POINTS);
  // 日期倒序（最新在前）
  assert.equal(trend[0].day, "2026-11-10");
  assert.equal(trend[trend.length - 1].day, "2026-11-04");
  // 同日去重：11-08 只出现一次，且保留先遇到的那条
  const day8 = trend.filter((p) => p.day === "2026-11-08");
  assert.equal(day8.length, 1);
  assert.equal(day8[0].durationText, formatDuration(408));
});

test("GC-CODED-5 · buildSleepTrend 排除当前这条 + 时长回落 duration_minutes", () => {
  const history = [
    {
      sourceKey: "xiaomi:s:2026-11-28",
      day: "2026-11-28",
      data: { duration_minutes: 300 },     // 没有 time_asleep_minutes ⇒ 回落
    },
    {
      sourceKey: "xiaomi:s:2026-11-27",
      day: "2026-11-27",
      data: { time_asleep_minutes: 400 },
    },
  ];
  const trend = buildSleepTrend(history, "xiaomi", "xiaomi:s:2026-11-28");
  assert.equal(trend.length, 1);
  assert.equal(trend[0].day, "2026-11-27");
  assert.equal(trend[0].score, 0); // 没评分 ⇒ 0（画时长，不画分数）
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-6 · 展示格式化
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-6 · formatDuration / formatDistance / formatCalories / formatHeartRate", () => {
  assert.equal(formatDuration(28.5), "28 分");
  assert.equal(formatDuration(72), "1 小时 12 分");
  assert.equal(formatDuration(60), "1 小时");
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(0), "—");

  assert.equal(formatDistance(5000), "5.00 公里");
  assert.equal(formatDistance(null), "—");

  assert.equal(formatCalories(420.4), "420 千卡");
  assert.equal(formatCalories(null), "—");

  assert.equal(formatHeartRate(161.7), "161 bpm");
  assert.equal(formatHeartRate(null), "—");
});

test("GC-CODED-7 · formatPace 优先服务端值，其次自算", () => {
  // 服务端给了 `5:42` ⇒ 直接用（转成 `5'42"`）
  assert.equal(formatPace(5000, 28.5, "5:42"), `5'42"`);
  // 服务端没给 ⇒ 按 距离/时长 自算
  // 5000m / 28.5min ⇒ 5.7 分/公里 ⇒ 5'42"
  assert.equal(formatPace(5000, 28.5, null), `5'42"`);
  // 自算时秒要补零
  assert.equal(formatPace(1000, 5, null), `5'00"`);
  // 输入无效 ⇒ —
  assert.equal(formatPace(null, null, null), "—");
  assert.equal(formatPace(0, 10, null), "—");
});

test("GC-CODED-8 · humanTime 去掉 T、只留 MM-DD HH:mm", () => {
  assert.equal(humanTime("2026-10-25 23:40"), "10-25 23:40");
  assert.equal(humanTime("2026-10-25T23:40:00"), "10-25 23:40");
  assert.equal(humanTime(null), "—");
  assert.equal(humanTime(""), "—");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-9 · provider 判定（★ 安卓 T-200：sourceKey 是冒号分隔）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-9 · providerOf 认冒号和横杠两种 COROS 前缀", () => {
  assert.equal(providerOf("coros:w:481299493329863256"), "coros");
  assert.equal(providerOf("coros-481299493329863256"), "coros");
  assert.equal(providerOf("xiaomi:12345"), "xiaomi");
  assert.equal(providerOf(null), "xiaomi");
  assert.equal(providerLabel("coros"), "高驰 COROS");
  assert.equal(providerLabel("xiaomi"), "小米手环");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-10 · 运动类型标签（服务端 activity_label 优先）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-10 · typeLabel 服务端标签优先于端侧映射表", () => {
  assert.equal(typeLabel("outdoor_run", "户外跑步"), "户外跑步");
  // 服务端把 COROS 英文原词翻成中文
  assert.equal(typeLabel("Strength", "力量训练"), "力量训练");
  // 服务端没给 ⇒ 端侧映射表兜底
  assert.equal(typeLabel("outdoor_run", null), "户外跑步");
  assert.equal(typeLabel("cycling", null), "骑行");
  assert.equal(typeLabel("unknown_type", null), "unknown_type");
  assert.equal(typeLabel(null, null), "运动");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-11 · 小睡判定（与服务端 isNapChunk 同口径）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-11 · isDaytimeNap 三条判据", () => {
  // 白天 14:00 睡 40 分钟 ⇒ 小睡
  assert.equal(
    isDaytimeNap({ start_at: "2026-11-28 14:00:00", time_asleep_minutes: 40 }),
    true,
  );
  // 夜里 ⇒ 不是小睡
  assert.equal(
    isDaytimeNap({ start_at: "2026-11-28 23:40:00", time_asleep_minutes: 400 }),
    false,
  );
  // 白天但睡太久 ⇒ 不是小睡
  assert.equal(
    isDaytimeNap({ start_at: "2026-11-28 14:00:00", time_asleep_minutes: 120 }),
    false,
  );
  // 多段合并 ⇒ 不是小睡
  assert.equal(
    isDaytimeNap({ start_at: "2026-11-28 14:00:00", time_asleep_minutes: 40 }, 2),
    false,
  );
  // 缺 start_at ⇒ 判不出 ⇒ 不是
  assert.equal(isDaytimeNap({ time_asleep_minutes: 40 }), false);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-12 · 体脂指标清单（★ metrics 是 camelCase）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-12 · bodyMetricList 读 camelCase 指标，缺值显示 —", () => {
  const rows = bodyMetricList({
    weightKg: 68.5,
    weightDeltaKg: -0.3,
    bodyFatPct: 21.4,
    bodyFatKg: 14.7,
    bodyFatLevel: "标准",
    musclePct: 38.2,
    muscleKg: 26.2,
    muscleLevel: "良好",
    skeletalMuscleKg: 24.1,
    waterPct: 52.3,
    waterKg: 35.8,
    proteinPct: 17.2,
    proteinKg: 11.8,
    boneMassKg: 3.4,
    bodyAge: 29,
    bmi: 22.5,
    visceralFatScore: 6,
    basalMetabolismKcal: 1480,
  });

  const byKey = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  assert.equal(byKey.weightKg, "68.5 kg");
  assert.equal(byKey.weightDeltaKg, "-0.3 kg");
  assert.equal(byKey.bodyFatPct, "21.4%");
  assert.equal(byKey.bmi, "22.5");
  assert.equal(byKey.visceralFatScore, "6");
  assert.equal(byKey.basalMetabolismKcal, "1480 千卡");
  assert.equal(byKey.bodyAge, "29 岁");

  // 缺值 ⇒ 「—」
  const sparse = bodyMetricList({ weightKg: 70 });
  const sparseByKey = Object.fromEntries(sparse.map((r) => [r.key, r.value]));
  assert.equal(sparseByKey.bodyFatPct, "—");
  assert.equal(sparseByKey.bmi, "—");
  assert.equal(sparseByKey.bodyFatLevel, "—");

  // 空输入 ⇒ 仍然是完整清单（全是 —），不是空数组
  assert.ok(bodyMetricList(null).length > 0);
  assert.equal(bodyMetricList(null)[0].value, "—");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-13 · 股票：陈旧判据 + 行 + 汇总（★ BUG-2 不画假数据）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-13 · isStaleStock：live=true 一定不陈旧", () => {
  assert.equal(isStaleStock({ live: true, stale: true }), false);
  assert.equal(isStaleStock({ live: false, stale: true }), true);
  assert.equal(isStaleStock({ live: false, stale: false }), false);
  assert.equal(isStaleStock(null), true);
});

test("GC-CODED-14 · stockRows 读 items 键（★ 服务端不是 holdings）", () => {
  const snap = {
    items: [
      {
        code: "600519",
        name: "贵州茅台",
        price: 1682.0,
        todayPercent: 1.25,
        profit: 1200,
      },
      {
        code: "000001",
        name: "平安银行",
        price: 11.35,
        todayPercent: -0.8,
        profit: -300,
      },
    ],
    asOf: "2026-10-22T02:00:00.000Z",
    stale: true,
    live: false,
  };
  const rows = stockRows(snap);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].code, "600519");
  assert.equal(rows[0].price, "1682.000");
  assert.equal(rows[0].changePercent, "+1.25%");
  assert.equal(rows[0].rising, true);
  assert.equal(rows[1].changePercent, "-0.80%");
  assert.equal(rows[1].rising, false);

  // 空快照 ⇒ 空行（端上据此显示空态，**不画 mock**）
  assert.deepEqual(stockRows({ items: [] }), []);
  assert.deepEqual(stockRows(null), []);
});

test("GC-CODED-15 · stockAsOfText / stockSummaryText 逐字对齐服务端卡片摘要", () => {
  // 时间行：asOf 原样透出（不自己格式化 ⇒ 与卡片外层逐字一致）
  assert.equal(
    stockAsOfText({ live: true, asOf: "2026-10-22 15:04" }),
    "行情 2026-10-22 15:04",
  );
  assert.equal(
    stockAsOfText({ live: false, asOf: "2026-10-22 15:04" }),
    "数据截至 2026-10-22 15:04",
  );
  assert.equal(stockAsOfText(null), "");

  // 汇总四段：总市值 / 盈亏（+百分比）/ 今日（仅 live）/ 持股 top3
  const snap = {
    items: [
      { code: "600519", name: "贵州茅台", marketValue: 100000, profit: 5000, todayPercent: 1.2 },
      { code: "000001", name: "平安银行", marketValue: 50000, profit: -2000, todayPercent: -0.8 },
      { code: "300750", name: "宁德时代", marketValue: 30000, profit: 1000, todayPercent: 0.5 },
      { code: "000858", name: "五粮液", marketValue: 20000, profit: 0, todayPercent: 0.1 },
    ],
    live: true,
  };
  const summary = stockSummaryText(snap);
  // 总市值 = 100000+50000+30000+20000 = 200000
  assert.match(summary, /总市值 200000/);
  // 盈亏 = 5000-2000+1000+0 = 4000；基数 = 200000-4000 = 196000 ⇒ +2.04%
  assert.match(summary, /盈亏 \+4000（\+2\.04%）/);
  // 今日 = 各只平均 = (1.2-0.8+0.5+0.1)/4 = 0.25 ⇒ +0.25%
  assert.match(summary, /今日 \+0\.25%/);
  // 持股 top3（按市值倒序）
  assert.match(summary, /持股 贵州茅台、平安银行、宁德时代/);
  // 分号隔开
  assert.ok(summary.includes("；"));

  // 非 live ⇒ **不加**「今日」段（旧快照的涨跌幅会误导）
  const staleSummary = stockSummaryText({ ...snap, live: false });
  assert.ok(!staleSummary.includes("今日"));
  // 空 ⇒ 空串（端上不画这行）
  assert.equal(stockSummaryText({ items: [] }), "");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-CODED-16 · 详情 sourceKey 抽取（★ BUG-1：精确查到就只用它）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CODED-16 · sourceKeyOf 按前缀剥掉", () => {
  assert.equal(sourceKeyOf("wk:coros:w:123", "workout"), "coros:w:123");
  assert.equal(sourceKeyOf("sl:coros:s:2026-11-28", "sleep"), "coros:s:2026-11-28");
  assert.equal(sourceKeyOf("bd:fitdays:abc", "body"), "fitdays:abc");
  // 前缀不匹配 ⇒ 原样返回（不猜）
  assert.equal(sourceKeyOf("n:9001", "workout"), "n:9001");
});

test("GC-CODED-17 · hasExactSourceKey 判据", () => {
  assert.equal(hasExactSourceKey("wk:abc", "workout"), true);
  assert.equal(hasExactSourceKey("sl:abc", "sleep"), true);
  assert.equal(hasExactSourceKey("bd:abc", "body"), true);
  // 前缀对但内容空 ⇒ 不能精确查（要回落列表）
  assert.equal(hasExactSourceKey("wk:", "workout"), false);
  assert.equal(hasExactSourceKey("wk:   ", "workout"), false);
  // 前缀不对 ⇒ 不能精确查
  assert.equal(hasExactSourceKey("n:9001", "workout"), false);
});
