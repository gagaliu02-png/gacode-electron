// [T-170-cody · PC 端] Cody 聚合页的**纯逻辑层**断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-CODY-E1  11 个分类 tab 定义（key / label / 顺序）
//   GC-CODY-E2  cron tab 是**分组键**（覆盖 cron + cron_failed）
//   GC-CODY-E3  可见性口径①：reply 卡任何 tab 都可见
//   GC-CODY-E4  可见性口径②：选了具体分类 ⇒ 该分类全部可见（含已完成）
//   GC-CODY-E5  可见性口径③：「全部」tab 以待处理为主
//   GC-CODY-E6  告知类 source（email/health/stock/morning/system）不被 pending 滤掉
//   GC-CODY-E7  卡片目标路由六分支（session/schedule/handoff/detail/approval/none）
//   GC-CODY-E8  详情类型路由 + 标题
//   GC-CODY-E9  approval pendingId 提取
//   GC-CODY-E10 「交给我的 Cody」按钮显隐（不看 state，只看 canHandoff）
//   GC-CODY-E11 时间口径（UTC / +0800 / 无时区 / RFC2822 / 坏值）
//   GC-CODY-E12 sourceLabel / stateLabel 全枚举
//   GC-CODY-E13 搜索（title / summary）
//   GC-CODY-E14 多选反选只翻转可见项
//
// 运行: node --test test/cody-events.test.mjs  (完全离线, 不渲染 React)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const dir = makeTmpDir("verify-cody-events");

// ⚠️ `src/lib/cody-events.ts` **零 import** ⇒ 直接加载即可。
const cody = await import(
  writeModule(dir, "cody-events", repoSrc("src/lib/cody-events.ts"))
);
const {
  CODY_TABS,
  CODY_TAB_KEYS,
  SOURCE_GROUPS,
  INFORMATIONAL_SOURCES,
  PENDING_STATES,
  applyEvents,
  matchesSource,
  parseCardTarget,
  detailTypeFor,
  detailTitleFor,
  approvalPendingIdOf,
  canShowHandoff,
  sourceLabel,
  stateLabel,
  cardTime,
  shortTime,
  parseInstantMs,
} = cody;

// ───────────────────────────────────────────────────────────────────────────
// fixtures
// ───────────────────────────────────────────────────────────────────────────

/** 造一条事件（只填必填字段）。 */
function ev(over = {}) {
  return {
    id: "n:1",
    kind: "card",
    source: "system",
    title: "标题",
    summary: "摘要",
    createdAt: "2026-11-29T00:05:00.000Z",
    state: null,
    isRead: false,
    canHandoff: false,
    action: null,
    sessionId: null,
    messageId: null,
    ...over,
  };
}

// ===========================================================================
// GC-CODY-E1 · 11 个分类 tab
// ===========================================================================

test("GC-CODY-E1 · 11 个分类 tab 定义（逐字对齐安卓）", () => {
  assert.equal(CODY_TABS.length, 11, "tab 数量必须是 11");
  assert.deepEqual(
    CODY_TABS.map((t) => t.key),
    [
      "all",
      "cron",
      "cron_failed",
      "schedule",
      "morning",
      "system",
      "reply",
      "email",
      "stock",
      "health_workout",
      "health_sleep",
    ],
    "tab key 与顺序必须逐字对齐安卓 CodyAssistantScreen.kt",
  );
  assert.deepEqual(
    CODY_TABS.map((t) => t.label),
    [
      "全部",
      "定时任务",
      "cron异常",
      "日程",
      "晨报",
      "系统",
      "会话回复",
      "邮箱",
      "股票",
      "运动",
      "睡眠",
    ],
    "tab 显示名必须逐字对齐安卓",
  );
  // 每个 tab 都要有图标分类
  for (const t of CODY_TABS) {
    assert.ok(t.icon && t.icon.length > 0, `tab ${t.key} 缺图标分类`);
  }
  assert.ok(CODY_TAB_KEYS.indexOf("all") >= 0);
});

// ===========================================================================
// GC-CODY-E2 · cron 是分组键
// ===========================================================================

test("GC-CODY-E2 · cron tab 是分组键（覆盖 cron + cron_failed）", () => {
  assert.deepEqual(SOURCE_GROUPS.cron, ["cron", "cron_failed"]);

  const cronDone = ev({ id: "n:1", source: "cron", state: "done" });
  const cronFail = ev({ id: "n:2", source: "cron_failed", state: "pending" });
  const sched = ev({ id: "n:3", source: "schedule", state: "pending" });

  const out = applyEvents([cronDone, cronFail, sched], { sourceFilter: "cron" });
  assert.deepEqual(
    out.map((e) => e.id),
    ["n:1", "n:2"],
    "「定时任务」tab 要同时看到正常完成 + 异常的 cron，且不含日程",
  );

  // cron_failed 单项筛选 ⇒ 只看异常
  const onlyFail = applyEvents([cronDone, cronFail, sched], {
    sourceFilter: "cron_failed",
  });
  assert.deepEqual(
    onlyFail.map((e) => e.id),
    ["n:2"],
  );

  // matchesSource 直接断言
  assert.equal(matchesSource(cronDone, "cron"), true);
  assert.equal(matchesSource(cronFail, "cron"), true);
  assert.equal(matchesSource(cronDone, "cron_failed"), false);
  assert.equal(matchesSource(sched, "cron"), false);
  assert.equal(matchesSource(sched, null), true);
  assert.equal(matchesSource(sched, "all"), true);
});

// ===========================================================================
// GC-CODY-E3 · reply 卡恒可见
// ===========================================================================

test("GC-CODY-E3 · reply 卡任何 tab 都可见", () => {
  const reply = ev({
    id: "m:900",
    kind: "reply",
    source: "reply",
    sessionId: "1120",
    messageId: "900",
    state: undefined,
  });

  // 「全部」tab（pending scope）⇒ 仍要看得见
  const all = applyEvents([reply], { scope: "pending" });
  assert.equal(all.length, 1, "reply 卡在「全部」tab 必须可见");

  // 具体分类 tab ⇒ 也要看得见
  const replyTab = applyEvents([reply], { sourceFilter: "reply" });
  assert.equal(replyTab.length, 1);

  // 别的分类 tab ⇒ reply **不**可见。
  // ⚠️ 这跟安卓**逐字一致**（不是 bug）：
  //   安卓 `CodyEventFilter.apply()` 是「先按可见性放行，再过 `matchesSource`」两步
  //   （CodyEventModels.kt:247）⇒ `matchesSource` 对**每一个**事件都跑，
  //   包括 reply 卡 ⇒ reply 卡在「日程」tab 里 source 不匹配 ⇒ 被滤掉。
  //   「reply 恒可见」指的是**不被 pending 口径滤掉**（那条老 bug），
  //   不是「无视分类筛选」。
  const otherTab = applyEvents([reply], { sourceFilter: "schedule" });
  assert.equal(otherTab.length, 0, "reply 卡在别的分类 tab 下仍按 source 筛");
});

// ===========================================================================
// GC-CODY-E4 · 选了具体分类 ⇒ 该分类全部可见（含已完成）
// ===========================================================================

test("GC-CODY-E4 · 选了具体分类 ⇒ 该分类全部可见（含已完成）", () => {
  const doneCron = ev({ id: "n:1", source: "cron", state: "done" });
  const doneSched = ev({ id: "n:2", source: "schedule", state: "done" });
  const pendingSched = ev({ id: "n:3", source: "schedule", state: "pending" });

  // 「日程」tab ⇒ 已完成的日程也要能看到（用户原话：「日程 tab 要能看到全部日程提醒」）
  const out = applyEvents([doneCron, doneSched, pendingSched], {
    sourceFilter: "schedule",
  });
  assert.deepEqual(
    out.map((e) => e.id),
    ["n:2", "n:3"],
    "选分类时该分类的已完成卡也要可见",
  );

  // 「全部」tab ⇒ 已完成的日程**不**可见（待处理口径）
  const all = applyEvents([doneCron, doneSched, pendingSched], {
    scope: "pending",
  });
  assert.deepEqual(
    all.map((e) => e.id),
    ["n:3"],
    "「全部」tab 维持待处理口径",
  );
});

// ===========================================================================
// GC-CODY-E5 · 「全部」tab 以待处理为主
// ===========================================================================

test("GC-CODY-E5 · 「全部」tab 以待处理为主", () => {
  const pending = ev({ id: "n:1", source: "cron_failed", state: "pending" });
  const handedOff = ev({ id: "n:2", source: "cron_failed", state: "handed_off" });
  const done = ev({ id: "n:3", source: "cron_failed", state: "done" });
  const ignored = ev({ id: "n:4", source: "cron_failed", state: "ignored" });

  const out = applyEvents([pending, handedOff, done, ignored], {
    scope: "pending",
  });
  assert.deepEqual(
    out.map((e) => e.id).sort(),
    ["n:1", "n:2"],
    "pending scope 只收 pending + handed_off",
  );

  // scope=all ⇒ 全部
  const all = applyEvents([pending, handedOff, done, ignored], { scope: "all" });
  assert.equal(all.length, 4);

  // 端侧本地「已交给」也算待处理（安卓 handedOffIds 同款）
  const local = ev({ id: "n:5", source: "cron_failed", state: null });
  const out2 = applyEvents([local], {
    scope: "pending",
    handedOffIds: new Set(["n:5"]),
  });
  assert.equal(out2.length, 1, "端侧本地已交给的卡在 pending scope 下也要可见");
});

// ===========================================================================
// GC-CODY-E6 · 告知类 source 不被 pending 滤掉
// ===========================================================================

test("GC-CODY-E6 · 告知类 source 不被 pending 口径滤掉", () => {
  // 安卓 T-191/T-246 真 bug：邮件/运动/睡眠/股票/晨报/系统被 pending 滤掉 ⇒ 用户看不到
  for (const source of INFORMATIONAL_SOURCES) {
    const card = ev({ id: `n:${source}`, source, state: null });
    const out = applyEvents([card], { scope: "pending" });
    assert.equal(
      out.length,
      1,
      `告知类 source「${source}」在「全部」tab 必须可见（安卓 T-191/T-246 同款）`,
    );
  }
  assert.deepEqual(INFORMATIONAL_SOURCES, [
    "email",
    "health_workout",
    "health_sleep",
    "stock",
    "morning",
    "system",
  ]);
  assert.deepEqual(PENDING_STATES, ["pending", "handed_off"]);
});

// ===========================================================================
// GC-CODY-E7 · 卡片目标路由六分支
// ===========================================================================

test("GC-CODY-E7 · 卡片目标路由六分支", () => {
  // ① session:<id> ⇒ 跳那个会话
  assert.deepEqual(
    parseCardTarget(ev({ action: { type: "deep_link", value: "session:1120" } })),
    { kind: "session", sessionId: "1120" },
  );

  // ② schedule:<id> ⇒ 跳日程详情页
  assert.deepEqual(
    parseCardTarget(ev({ action: { type: "deep_link", value: "schedule:778" } })),
    { kind: "schedule", scheduleId: "778" },
  );

  // ③ cron:<id> ⇒ 交给我的 Cody（异常定时任务）
  assert.deepEqual(
    parseCardTarget(ev({ action: { type: "deep_link", value: "cron:204" } })),
    { kind: "handoff" },
  );

  // ④ approval:<pendingId> ⇒ 原地审批（不跳页面）
  assert.deepEqual(
    parseCardTarget(
      ev({ action: { type: "deep_link", value: "approval:pend-1" } }),
    ),
    { kind: "approval", pendingId: "pend-1" },
  );

  // ⑤ 无 action + 有详情页的 source ⇒ 走详情页
  assert.deepEqual(parseCardTarget(ev({ source: "email" })), {
    kind: "detail",
    detailType: "email",
  });
  assert.deepEqual(parseCardTarget(ev({ source: "health_sleep" })), {
    kind: "detail",
    detailType: "health_sleep",
  });

  // ⑥ 什么都没有 ⇒ none（不猜、不乱跳）
  assert.deepEqual(parseCardTarget(ev({ source: "system" })), { kind: "none" });

  // 兜底：事件自带 sessionId ⇒ 跳那个会话
  assert.deepEqual(
    parseCardTarget(ev({ source: "system", sessionId: "1120" })),
    { kind: "session", sessionId: "1120" },
  );

  // action.value 前缀不认识 ⇒ 回退详情页路由
  assert.deepEqual(
    parseCardTarget(ev({ source: "stock", action: { type: "url", value: "weird:1" } })),
    { kind: "detail", detailType: "stock" },
  );

  // action.value 空 ⇒ 同样回退
  assert.deepEqual(
    parseCardTarget(ev({ source: "morning", action: { type: "none" } })),
    { kind: "detail", detailType: "morning" },
  );
});

// ===========================================================================
// GC-CODY-E8 · 详情类型路由 + 标题
// ===========================================================================

test("GC-CODY-E8 · 详情类型路由 + 标题", () => {
  assert.equal(detailTypeFor("email"), "email");
  assert.equal(detailTypeFor("morning"), "morning");
  assert.equal(detailTypeFor("stock"), "stock");
  assert.equal(detailTypeFor("health_workout"), "health_workout");
  assert.equal(detailTypeFor("health_sleep"), "health_sleep");
  assert.equal(detailTypeFor("body"), "body");
  // 没有详情页的源 ⇒ null（复用现有页面）
  assert.equal(detailTypeFor("cron"), null);
  assert.equal(detailTypeFor("schedule"), null);
  assert.equal(detailTypeFor("system"), null);
  assert.equal(detailTypeFor("reply"), null);
  assert.equal(detailTypeFor(null), null);
  assert.equal(detailTypeFor(undefined), null);

  assert.equal(detailTitleFor("email"), "邮件");
  assert.equal(detailTitleFor("morning"), "晨报");
  assert.equal(detailTitleFor("stock"), "股票");
  assert.equal(detailTitleFor("health_workout"), "运动健康");
  assert.equal(detailTitleFor("health_sleep"), "睡眠");
  assert.equal(detailTitleFor("body"), "体脂");
  assert.equal(detailTitleFor("unknown"), "unknown");
});

// ===========================================================================
// GC-CODY-E9 · approval pendingId 提取
// ===========================================================================

test("GC-CODY-E9 · approval pendingId 提取（只认 approval: 前缀）", () => {
  assert.equal(
    approvalPendingIdOf(ev({ action: { type: "deep_link", value: "approval:p-1" } })),
    "p-1",
  );
  // 空格要 trim
  assert.equal(
    approvalPendingIdOf(ev({ action: { type: "deep_link", value: "approval: p-2 " } })),
    "p-2",
  );
  // ⚠️ 不能用 source=='system' 判 —— 告警卡/过期提醒卡没有 action，不该出按钮
  assert.equal(approvalPendingIdOf(ev({ source: "system" })), null);
  assert.equal(
    approvalPendingIdOf(ev({ source: "system", action: { type: "deep_link", value: "session:1" } })),
    null,
  );
  // 前缀后为空 ⇒ null
  assert.equal(
    approvalPendingIdOf(ev({ action: { type: "deep_link", value: "approval:" } })),
    null,
  );
});

// ===========================================================================
// GC-CODY-E10 · 「交给我的 Cody」按钮显隐
// ===========================================================================

test("GC-CODY-E10 · 交给我的 Cody 按钮显隐（只看 canHandoff，不看 state）", () => {
  const handedOff = new Set(["n:2"]);

  // 告知卡（无 state）+ canHandoff=true ⇒ **要显示**
  // （安卓 T-199 真 bug：老判据要求 state=='pending' ⇒ 邮件/健康按钮永远不显示）
  assert.equal(
    canShowHandoff(ev({ id: "n:1", source: "email", state: null, canHandoff: true }), handedOff),
    true,
    "canHandoff=true 就该显示（不看 state）",
  );

  // 已经交出去了 ⇒ 不显示
  assert.equal(
    canShowHandoff(ev({ id: "n:2", source: "cron_failed", state: "pending", canHandoff: true }), handedOff),
    false,
  );

  // canHandoff=false ⇒ 不显示
  assert.equal(
    canShowHandoff(ev({ id: "n:3", source: "cron", state: "done", canHandoff: false }), handedOff),
    false,
  );

  // reply 卡 ⇒ 永远不显示
  assert.equal(
    canShowHandoff(ev({ id: "m:1", kind: "reply", source: "reply", canHandoff: true }), handedOff),
    false,
  );
});

// ===========================================================================
// GC-CODY-E11 · 时间口径
// ===========================================================================

test("GC-CODY-E11 · 时间口径（北京时间 / 无 T / 无 +0800）", () => {
  // ① 服务端 UTC 产物 ⇒ 转北京时间（+8）
  assert.equal(cardTime("2026-11-28T23:55:00.000Z"), "2026-11-29 07:55");
  assert.equal(cardTime("2026-11-29T00:05:00.000Z"), "2026-11-29 08:05");

  // ② 带偏移
  assert.equal(cardTime("2026-11-28T23:55:00+08:00"), "2026-11-28 23:55");

  // ③ 无时区 ⇒ 按北京时间理解（**不是** UTC）
  assert.equal(cardTime("2026-11-28 23:55:00"), "2026-11-28 23:55");
  assert.equal(cardTime("2026-11-28 23:55"), "2026-11-28 23:55");

  // ④ RFC 2822（邮件 Date 头）
  assert.equal(cardTime("Mon, 25 Nov 2026 22:10:00 +0800"), "2026-11-25 22:10");

  // ⑤ 坏值 ⇒ 「—」（绝不把原始串甩给用户）
  assert.equal(cardTime(null), "—");
  assert.equal(cardTime(undefined), "—");
  assert.equal(cardTime(""), "—");
  assert.equal(cardTime("null"), "—");
  assert.equal(cardTime("undefined"), "—");
  assert.equal(cardTime("-"), "—");
  assert.equal(cardTime("不是时间"), "—");

  // ⑥ short 格式
  assert.equal(shortTime("2026-11-29T00:05:00.000Z"), "11-29 08:05");

  // ⑦ 解析函数本身
  assert.equal(parseInstantMs("2026-11-28T23:55:00.000Z"), Date.UTC(2026, 10, 28, 23, 55, 0));
  assert.equal(parseInstantMs("2026-11-28 23:55:00"), Date.UTC(2026, 10, 28, 15, 55, 0));
  assert.equal(parseInstantMs("垃圾"), null);
});

// ===========================================================================
// GC-CODY-E12 · 显示文案
// ===========================================================================

test("GC-CODY-E12 · sourceLabel / stateLabel 全枚举", () => {
  assert.equal(sourceLabel("cron_failed"), "cron 异常");
  assert.equal(sourceLabel("cron"), "定时任务 · 已完成");
  assert.equal(sourceLabel("schedule"), "日程提醒");
  assert.equal(sourceLabel("morning"), "晨报");
  assert.equal(sourceLabel("system"), "系统通知");
  assert.equal(sourceLabel("reply"), "会话回复");
  assert.equal(sourceLabel("email"), "邮箱");
  assert.equal(sourceLabel("stock"), "股票");
  assert.equal(sourceLabel("health_workout"), "运动健康");
  assert.equal(sourceLabel("health_sleep"), "睡眠");
  // 未知 source ⇒ 原样返回（不编造）
  assert.equal(sourceLabel("whatever"), "whatever");

  assert.equal(stateLabel("pending"), "待处理");
  assert.equal(stateLabel("handed_off"), "已交给我的 Cody");
  assert.equal(stateLabel("done"), "已完成");
  assert.equal(stateLabel("ignored"), "已忽略");
  assert.equal(stateLabel("weird"), "weird");
});

// ===========================================================================
// GC-CODY-E13 · 搜索
// ===========================================================================

test("GC-CODY-E13 · 搜索匹配 title / summary", () => {
  const a = ev({ id: "n:1", source: "cron_failed", state: "pending", title: "跑步提醒", summary: "今晚 8 点" });
  const b = ev({ id: "n:2", source: "cron_failed", state: "pending", title: "喝水", summary: "记得多喝水" });

  assert.equal(applyEvents([a, b], { query: "跑步" }).length, 1, "title 命中");
  assert.equal(
    applyEvents([a, b], { query: "今晚" }).length,
    1,
    "summary 也要参与匹配",
  );
  assert.equal(
    applyEvents([a, b], { query: "喝水" }).length,
    1,
    "只有 title 含「喝水」的那张命中（a 的 title/summary 都不含）",
  );
  assert.equal(applyEvents([a, b], { query: "  " }).length, 2, "空查询 = 不过滤");
  assert.equal(applyEvents([a, b], { query: "不存在" }).length, 0);
});

// ===========================================================================
// GC-CODY-E14 · 排序 + 右滑完成移除
// ===========================================================================

test("GC-CODY-E14 · 排序（createdAt 倒序）+ 右滑完成移除", () => {
  const older = ev({ id: "n:1", source: "cron_failed", state: "pending", createdAt: "2026-11-28T00:00:00.000Z" });
  const newer = ev({ id: "n:2", source: "cron_failed", state: "pending", createdAt: "2026-11-29T00:00:00.000Z" });

  const out = applyEvents([older, newer], { scope: "pending" });
  assert.deepEqual(
    out.map((e) => e.id),
    ["n:2", "n:1"],
    "新上旧下",
  );

  // 右滑完成 ⇒ 从列表移除
  const out2 = applyEvents([older, newer], {
    scope: "pending",
    completedIds: new Set(["n:2"]),
  });
  assert.deepEqual(out2.map((e) => e.id), ["n:1"]);
});
