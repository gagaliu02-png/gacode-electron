// [T-170-cody · PC 端 · B3] Cody Today 聚合页**渲染决策层**断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-CODY-U1  邮件骨架可见性（三条判据，缺一不可）
//   GC-CODY-U2  空态文案（四种情况）+ 「清除筛选」按钮显隐
//   GC-CODY-U3  卡片配色语义（cron=绿 / cron_failed=红 / 其余=品牌橙）
//   GC-CODY-U4  审批失败文案（四类 reason + HTTP 码兜底 + 网络兜底）
//   GC-CODY-U5  删除反馈文案（含 skipped 部分未删）
//   GC-CODY-U6  卡片点击路由决策（审批卡不跳页面）
//   GC-CODY-U7  handoff 成功后的落点
//   GC-CODY-U8  深链预选 tab（脏值不切 / all 不切）
//
// 运行: node --test test/cody-today-ui.test.mjs  (完全离线, 零网络)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");

const dir = makeTmpDir("verify-cody-ui");

// ⚠️ `cody-ui.ts` 是**零 import** 的纯逻辑层 ⇒ 直接加载它即可。
const codyUi = await import(
  writeModule(dir, "cody-ui", readFileSync(join(REPO, "src/lib/cody-ui.ts"), "utf8"))
);

// ===========================================================================
// GC-CODY-U1 · 邮件骨架可见性（安卓 T-232 A8 / T-241b）
// ===========================================================================

test("GC-CODY-U1 · 邮件骨架可见性 —— 三条判据缺一不可", () => {
  const { shouldShowMailSkeleton } = codyUi;

  // ① mailSlot 必须是 skeleton（pending / off 都不画）
  assert.equal(
    shouldShowMailSkeleton("pending", null, []),
    false,
    "pending（首屏请求还没回来）不画骨架 —— 交给 Loading 骨架",
  );
  assert.equal(
    shouldShowMailSkeleton("off", null, []),
    false,
    "off（已确认没有 / 已退场）不画骨架",
  );

  // ② 只在「全部」tab 留位
  assert.equal(
    shouldShowMailSkeleton("skeleton", "email", []),
    false,
    "选了具体分类 tab ⇒ 不留邮件占位（安卓 T-241b：每个 page 都挂空白条的坑）",
  );
  assert.equal(
    shouldShowMailSkeleton("skeleton", "all", []),
    true,
    "「全部」tab（sourceFilter='all'）⇒ 留位",
  );

  // ③ 用**原始数据**判有没有邮件卡（不能用筛选后的 visible）
  assert.equal(
    shouldShowMailSkeleton("skeleton", null, [{ source: "email" }]),
    false,
    "原始数据里已有邮件卡 ⇒ 不画骨架",
  );
  assert.equal(
    shouldShowMailSkeleton("skeleton", null, [{ source: "cron" }]),
    true,
    "原始数据里没有邮件卡 ⇒ 画骨架占位",
  );

  // 组合：skeleton + 全部 + 无邮件卡 ⇒ 画
  assert.equal(
    shouldShowMailSkeleton("skeleton", null, [{ source: "system" }]),
    true,
  );
});

// ===========================================================================
// GC-CODY-U2 · 空态文案
// ===========================================================================

test("GC-CODY-U2 · 空态文案 —— 四种情况要能分清", () => {
  const { emptyStateTitle, emptyStateHasClearAction } = codyUi;

  assert.equal(
    emptyStateTitle({ query: "邮件" }),
    "没有匹配「邮件」的卡片",
    "有搜索词 ⇒ 搜错了",
  );
  assert.equal(
    emptyStateTitle({ sourceFilter: "stock" }),
    "这个分类暂时没有内容",
    "选了分类 ⇒ 这个分类本来就没东西",
  );
  assert.equal(
    emptyStateTitle({ scope: "pending" }),
    "没有待处理的事",
    "全部 tab + pending scope",
  );
  assert.equal(
    emptyStateTitle({ scope: "all" }),
    "暂时没有内容",
    "全部 tab + all scope",
  );

  // 「清除筛选」按钮只在**真有筛选条件**时给
  assert.equal(
    emptyStateHasClearAction({ query: "x" }),
    true,
    "有搜索词 ⇒ 给清除筛选",
  );
  assert.equal(
    emptyStateHasClearAction({ sourceFilter: "stock" }),
    true,
    "选了分类 ⇒ 给清除筛选",
  );
  assert.equal(
    emptyStateHasClearAction({ scope: "pending" }),
    false,
    "没待处理 ⇒ **不该**给「清除筛选」（没东西可清）",
  );
});

// ===========================================================================
// GC-CODY-U3 · 卡片配色语义
// ===========================================================================

test("GC-CODY-U3 · 卡片配色 —— cron=绿 / cron_failed=红 / 其余=品牌橙", () => {
  const { cardAccent, accentTextClass } = codyUi;

  assert.equal(cardAccent("cron"), "success", "cron 完成态用成功语义（绿）");
  assert.equal(cardAccent("cron_failed"), "danger", "cron 异常用危险语义（红）");
  assert.equal(cardAccent("email"), "brand");
  assert.equal(cardAccent("health_sleep"), "brand");
  assert.equal(cardAccent("system"), "brand");
  assert.equal(cardAccent("unknown_source"), "brand");

  // ⚠️ **配色铁律**：品牌橙不能当成功色 ⇒ success 绝不能是 text-brand
  assert.equal(
    accentTextClass("success"),
    "text-success",
    "成功语义必须走 text-success（不是品牌橙）",
  );
  assert.equal(accentTextClass("danger"), "text-danger");
  assert.equal(accentTextClass("brand"), "text-brand");
});

// ===========================================================================
// GC-CODY-U4 · 审批失败文案（契约 §5）
// ===========================================================================

test("GC-CODY-U4 · 审批失败文案 —— 四类 reason 可区分", () => {
  const { approvalErrorText } = codyUi;

  // ① 服务端给了 reason ⇒ 按 reason 精确说
  assert.equal(
    approvalErrorText(
      { status: 404, details: { reason: "expired", waitTimeoutMs: 30000 } },
      "批准",
    ),
    "这次审批已超过 30 秒有效窗口，工具已放弃执行；请重新发起请求",
    "expired 要说清窗口多长",
  );
  assert.equal(
    approvalErrorText({ status: 404, details: { reason: "not_owner" } }, "批准"),
    "这张审批不属于当前用户",
  );
  assert.equal(
    approvalErrorText(
      { status: 404, details: { reason: "upstream_missing" } },
      "批准",
    ),
    "这条审批在服务端已不存在（可能已被处理或已超时）",
  );
  assert.equal(
    approvalErrorText(
      { status: 503, details: { reason: "upstream_failed" } },
      "批准",
    ),
    "服务端暂时不可用，请稍后重试",
    "upstream_failed 是**可重试**的",
  );

  // ② 服务端给了 message ⇒ 优先用它（契约 §5.2）
  assert.equal(
    approvalErrorText(
      {
        status: 404,
        message: "这次审批已超过 30 秒有效窗口，工具已放弃执行",
        details: { reason: "expired" },
      },
      "批准",
    ),
    "这次审批已超过 30 秒有效窗口，工具已放弃执行",
    "服务端自己的 message 优先",
  );

  // ③ 老服务端没给 details ⇒ 按 HTTP 码兜底
  assert.equal(
    approvalErrorText({ status: 404 }, "批准"),
    "这次审批已失效（可能已过期或已被处理），刷新后这张卡会消失",
  );
  assert.equal(
    approvalErrorText({ status: 401 }, "批准"),
    "登录已过期，请重新登录",
  );
  assert.equal(
    approvalErrorText({ status: 503 }, "批准"),
    "服务端暂时不可用，请稍后重试",
  );

  // ④ 兜底句要用动作词
  assert.equal(
    approvalErrorText({ status: 400 }, "拒绝"),
    "拒绝失败，请重试",
  );
});

// ===========================================================================
// GC-CODY-U5 · 删除反馈文案
// ===========================================================================

test("GC-CODY-U5 · 删除反馈 —— 如实说「部分未删」", () => {
  const { batchDeleteToastText, singleDeleteToastText, deleteConfirmMessage } =
    codyUi;

  assert.equal(batchDeleteToastText(3, 0), "已删除 3 张卡片");
  assert.equal(
    batchDeleteToastText(2, 1),
    "已删除 2 张卡片，1 张未能删除",
    "服务端返回 skipped ⇒ 必须如实说，不能假装全删了",
  );

  assert.equal(singleDeleteToastText(true), "已删除");
  assert.equal(singleDeleteToastText(false), "删除失败，卡片已恢复");

  // 二次确认文案：要带上标题 + 说明不可逆
  const msg = deleteConfirmMessage("某封邮件");
  assert.ok(msg.includes("某封邮件"), "确认文案要带卡片标题");
  assert.ok(
    msg.includes("不会再出现在 Cody Today 里"),
    "确认文案要说清后果",
  );
  // 超长标题截断到 40 字
  const longMsg = deleteConfirmMessage("x".repeat(100));
  assert.ok(
    !longMsg.includes("x".repeat(41)),
    "超长标题要截断（别把整段塞进弹窗）",
  );
});

// ===========================================================================
// GC-CODY-U6 · 卡片点击路由决策
// ===========================================================================

test("GC-CODY-U6 · 卡片点击 —— 审批卡不跳页面", () => {
  const { shouldNavigateOnCardClick, APPROVAL_TAP_HINT } = codyUi;

  assert.equal(
    shouldNavigateOnCardClick("approval"),
    false,
    "审批卡点了**不跳页面**（契约 §7.2：原地调接口）",
  );
  assert.equal(shouldNavigateOnCardClick("session"), true);
  assert.equal(shouldNavigateOnCardClick("schedule"), true);
  assert.equal(shouldNavigateOnCardClick("detail"), true);
  assert.equal(shouldNavigateOnCardClick("handoff"), true);
  assert.equal(shouldNavigateOnCardClick("none"), true);

  assert.ok(
    APPROVAL_TAP_HINT.includes("批准"),
    "审批卡点了要给提示（不能「点了没反应」）",
  );
});

// ===========================================================================
// GC-CODY-U7 · handoff 成功后的落点
// ===========================================================================

test("GC-CODY-U7 · 交给我的 Cody ⇒ 成功后直接跳 Cody 会话", () => {
  const { handoffSuccessTarget, handoffToastText } = codyUi;

  assert.equal(handoffSuccessTarget("42"), "42");
  assert.equal(
    handoffSuccessTarget("  "),
    null,
    "拿不到 session id ⇒ 不跳（只弹提示）",
  );
  assert.equal(handoffSuccessTarget(null), null);
  assert.equal(handoffSuccessTarget(undefined), null);

  assert.equal(handoffToastText(true), "已交给我的 Cody");
  assert.equal(handoffToastText(false), "转交失败，请稍后重试");
});

// ===========================================================================
// GC-CODY-U8 · 深链预选 tab
// ===========================================================================

test("GC-CODY-U8 · 深链预选 tab —— 脏值不切 / all 不切", () => {
  const { resolveInitialTab } = codyUi;
  const known = ["cron", "system", "email", "health_workout"];

  assert.equal(resolveInitialTab("email", known), "email", "已知分类要切");
  assert.equal(
    resolveInitialTab("all", known),
    null,
    "「全部」是默认值 ⇒ 不用切",
  );
  assert.equal(
    resolveInitialTab("bogus", known),
    null,
    "未知分类**不切**（切过去是空 tab）",
  );
  assert.equal(resolveInitialTab("", known), null);
  assert.equal(resolveInitialTab(null, known), null);
  assert.equal(resolveInitialTab(undefined, known), null);
  assert.equal(resolveInitialTab("  email  ", known), "email", "要 trim");
});

// ===========================================================================
// GC-CODY-U9 · 审批成功文案
// ===========================================================================

test("GC-CODY-U9 · 审批成功文案", () => {
  const { approvalSuccessText } = codyUi;
  assert.equal(approvalSuccessText("approve"), "已批准，Cody 会继续执行");
  assert.equal(approvalSuccessText("reject"), "已拒绝这次操作");
});

// ===========================================================================
// GC-CODY-U10 · 骨架退场时长（安卓 MAIL_SKELETON_EXPIRY_MS）
// ===========================================================================

test("GC-CODY-U10 · 邮件骨架 8 秒自动退场（对齐安卓）", () => {
  const { MAIL_SKELETON_EXPIRY_MS } = codyUi;
  assert.equal(
    MAIL_SKELETON_EXPIRY_MS,
    8_000,
    "安卓同款 8 秒（用户反馈过「提示很久」）",
  );
});
