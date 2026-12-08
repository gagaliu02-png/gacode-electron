// [T-335-pc · 第二阶段] **session 级面板账本**的纯逻辑 + 隔离回归（离线，不渲染 React）。
//
// 断言：
//   P1 默认态 / openTabs 有序去重 / activeTab 正确
//   P2 关面板保留 openTabs + activeTab ⇒ 重开原样恢复
//   P3 **按 session 隔离**：A 开的面板 B 看不到，切回 A 原样恢复（互斥也不跨 session）
//   P4 非法 tab key 被挡掉（不给 workspace 挂 browser）
//   P5 快照引用稳定（没变更时 getSnapshot 必须返回同一个对象）+ 订阅会收到通知
//   P6 面板宽度是全局偏好（px，不按 session 分）
//   P7 纯函数不原地改入参（applyOpenTab / applyClosePanel）
//   P8 resolveActiveTab 的兜底链
//   P9 ★ **两个面板互斥**：开一个 ⇒ 另一个自动关，tab 原样保留（重开恢复）
//   P10 宽度 clamp 公式 [240, min(800, 视口 − 256 − 480)]
//   P11 setPanelWidth 落账前 clamp + 没变化不广播
//   P12 resetPanelWidth（双击手柄）回默认宽度
//   P13 reclampPanelWidths（窗口 resize）重新 clamp
//
// 运行: node --test test/t335-session-panel-store.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import {
  APP_SIDEBAR_WIDTH,
  CHAT_MIN_WIDTH,
  DEFAULT_SESSION_PANELS,
  PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_TABS,
  __resetPanelStoreForTest,
  applyClosePanel,
  applyExclusiveOpen,
  applyOpenTab,
  clampPanelWidth,
  closePanel,
  createDefaultPanelState,
  createDefaultSessionPanels,
  getPanelStoreSnapshot,
  isKnownPanelTab,
  openTab,
  otherPanelId,
  reclampPanelWidths,
  resetPanelWidth,
  resolveActiveTab,
  resolvePanelMaxWidth,
  setActiveSession,
  setPanelWidth,
  subscribePanelStore,
  togglePanel,
} from "../src/lib/session-panel-store.ts";

const SESSION_A = "sess-a";
const SESSION_B = "sess-b";

/** 宽屏视口（面板最大宽度只受硬上限 800 约束）。 */
const WIDE_VIEWPORT = 1920;

function stateOf(sessionId) {
  return getPanelStoreSnapshot().stateBySessionId[sessionId] ?? DEFAULT_SESSION_PANELS;
}

test("P1 默认态：两个面板都关着、openTabs 为空", () => {
  __resetPanelStoreForTest();
  assert.equal(DEFAULT_SESSION_PANELS.workspace.isOpen, false);
  assert.equal(DEFAULT_SESSION_PANELS.sidebar.isOpen, false);
  assert.deepEqual(DEFAULT_SESSION_PANELS.sidebar.openTabs, []);
  assert.equal(DEFAULT_SESSION_PANELS.sidebar.activeTab, null);
  // 没碰过的 session 读到的就是默认态（同一个引用 ⇒ 不会把 useSyncExternalStore 打进死循环）
  assert.equal(stateOf(SESSION_A), DEFAULT_SESSION_PANELS);
});

test("P1b openTab：openTabs 有序 + 去重，activeTab 指向刚开的 tab", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "files");
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["files"]);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "files");
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, true);

  openTab(SESSION_A, "sidebar", "browser");
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["files", "browser"]);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "browser");

  // 重复开同一个 tab ⇒ 不追加第二份，只切 active
  openTab(SESSION_A, "sidebar", "files");
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["files", "browser"]);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "files");
});

test("P1c openTab 不传 tab ⇒ 恢复上次的 activeTab（一个都没开过才回落面板默认 tab）", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "files");
  openTab(SESSION_A, "sidebar"); // 不传
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "files");

  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar"); // 从没开过
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, PANEL_TABS.sidebar[0].key);
});

test("P2 关面板保留 openTabs / activeTab ⇒ 重开原样恢复", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "files");
  closePanel(SESSION_A, "sidebar");
  const closed = stateOf(SESSION_A).sidebar;
  assert.equal(closed.isOpen, false);
  assert.deepEqual(closed.openTabs, ["files"]);
  assert.equal(closed.activeTab, "files");

  togglePanel(SESSION_A, "sidebar"); // 再点一次入口按钮
  const reopened = stateOf(SESSION_A).sidebar;
  assert.equal(reopened.isOpen, true);
  assert.equal(reopened.activeTab, "files", "重开必须回到关之前的 tab");
});

test("P3 ★ 按 session 隔离：A 开的面板 B 看不到；切回 A 原样恢复", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "browser");

  // B 会话：完全没碰过 ⇒ 默认态（面板都关着）
  assert.equal(stateOf(SESSION_B).sidebar.isOpen, false);
  assert.equal(stateOf(SESSION_B).workspace.isOpen, false);

  // 在 B 里开一个别的 tab
  openTab(SESSION_B, "sidebar", "files");
  assert.deepEqual(stateOf(SESSION_B).sidebar.openTabs, ["files"]);
  // A 的账不受影响（还开着、还是 browser）
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["browser"]);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "browser");
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, true);

  // 切回 A：原样恢复（不需要任何「存回/恢复」握手）
  setActiveSession(SESSION_A);
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, true);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "browser");

  // A 里再开工作区 ⇒ 只关 **A 自己**的侧边栏；B 的侧边栏照常开着（互斥不跨 session）
  openTab(SESSION_A, "workspace", "progress");
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, false);
  assert.equal(stateOf(SESSION_B).sidebar.isOpen, true);
  assert.equal(stateOf(SESSION_B).sidebar.activeTab, "files");
});

test("P4 非法 tab key 被挡掉（不给 workspace 挂 browser / 不给 sidebar 挂 progress）", () => {
  __resetPanelStoreForTest();
  assert.equal(isKnownPanelTab("workspace", "browser"), false);
  assert.equal(isKnownPanelTab("sidebar", "browser"), true);
  assert.equal(isKnownPanelTab("sidebar", "progress"), false);

  openTab(SESSION_A, "workspace", "browser");
  // 认不出来 ⇒ 回落面板默认 tab（progress），绝不把 browser 塞进 workspace
  assert.deepEqual(stateOf(SESSION_A).workspace.openTabs, ["progress"]);
  assert.equal(stateOf(SESSION_A).workspace.activeTab, "progress");
});

test("P4b 没有 sessionId 且全局指针为空 ⇒ 不写账（不造一个 null key 的条目）", () => {
  __resetPanelStoreForTest();
  openTab(null, "sidebar", "browser");
  assert.deepEqual(getPanelStoreSnapshot().stateBySessionId, {});
});

test("P4c sessionId 传 null ⇒ 回落全局 activeSessionId", () => {
  __resetPanelStoreForTest();
  setActiveSession(SESSION_A);
  openTab(null, "sidebar", "files");
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["files"]);
});

test("P5 快照引用稳定 + 订阅会收到通知", () => {
  __resetPanelStoreForTest();
  const before = getPanelStoreSnapshot();
  assert.equal(getPanelStoreSnapshot(), before, "没变更时必须返回同一个引用");

  let notified = 0;
  const off = subscribePanelStore(() => {
    notified += 1;
  });
  openTab(SESSION_A, "sidebar", "browser");
  assert.equal(notified, 1, "写入必须广播一次");
  assert.notEqual(getPanelStoreSnapshot(), before, "写入后必须换新快照");

  // 关一个已经关着的面板（互斥：开 sidebar 时 workspace 本来就被关掉了）⇒ 不写账、不广播
  closePanel(SESSION_A, "workspace");
  assert.equal(notified, 1, "没有实际变更时不该广播");

  off();
  openTab(SESSION_A, "sidebar", "files");
  assert.equal(notified, 1, "退订之后不该再收到通知");
});

test("P6 面板宽度是全局偏好（px，不按 session 分）", () => {
  __resetPanelStoreForTest();
  assert.deepEqual(getPanelStoreSnapshot().panelWidths, {
    workspace: 320,
    sidebar: 480,
  });
  assert.deepEqual(PANEL_DEFAULT_WIDTH, { workspace: 320, sidebar: 480 });
  setPanelWidth("sidebar", 600, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 600);
  assert.equal(getPanelStoreSnapshot().panelWidths.workspace, 320);
  // 不受 session 账本影响
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, false);
});

test("P7 纯函数不原地改入参（applyOpenTab / applyClosePanel）", () => {
  const panel = createDefaultPanelState();
  const opened = applyOpenTab(panel, "browser");
  assert.deepEqual(panel, createDefaultPanelState(), "入参不许被改");
  assert.equal(opened.isOpen, true);
  assert.equal(opened.activeTab, "browser");

  const closed = applyClosePanel(opened);
  assert.equal(closed.isOpen, false);
  assert.deepEqual(closed.openTabs, ["browser"], "关面板不动 openTabs");
  assert.equal(opened.isOpen, true, "入参不许被改");
  assert.equal(applyClosePanel(closed), closed, "已经关着 ⇒ 原引用返回");
});

test("P8 resolveActiveTab 的兜底链", () => {
  const empty = createDefaultPanelState();
  assert.equal(resolveActiveTab(empty, "sidebar"), null, "关着且没 tab ⇒ null");
  assert.equal(
    resolveActiveTab({ ...empty, isOpen: true }, "sidebar"),
    PANEL_TABS.sidebar[0].key,
    "开着但一个 tab 都没开 ⇒ 面板默认 tab",
  );
  assert.equal(
    resolveActiveTab({ ...empty, openTabs: ["files"], activeTab: null }, "sidebar"),
    "files",
    "activeTab 掉了 ⇒ 第一个已开的 tab",
  );
  assert.equal(
    resolveActiveTab({ ...empty, openTabs: ["files"], activeTab: "browser" }, "sidebar"),
    "files",
    "activeTab 不在 openTabs 里 ⇒ 第一个已开的 tab",
  );
});

// ── 第二阶段新增：互斥 ──────────────────────────────────────────────────────

test("P9 ★ 两个面板互斥：开一个 ⇒ 另一个自动关，openTabs / activeTab 原样保留", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "files");
  openTab(SESSION_A, "sidebar", "browser"); // openTabs=[files, browser], active=browser

  openTab(SESSION_A, "workspace", "progress");
  const afterWorkspace = stateOf(SESSION_A);
  assert.equal(afterWorkspace.workspace.isOpen, true);
  assert.equal(afterWorkspace.sidebar.isOpen, false, "开工作区必须关掉侧边栏");
  assert.deepEqual(
    afterWorkspace.sidebar.openTabs,
    ["files", "browser"],
    "被关面板的 openTabs 原样保留（不是清空）",
  );
  assert.equal(
    afterWorkspace.sidebar.activeTab,
    "browser",
    "被关面板的 activeTab 原样保留",
  );

  // 反过来：开侧边栏 ⇒ 工作区自动关
  openTab(SESSION_A, "sidebar");
  const afterSidebar = stateOf(SESSION_A);
  assert.equal(afterSidebar.sidebar.isOpen, true);
  assert.equal(afterSidebar.sidebar.activeTab, "browser", "重开恢复关之前的 tab");
  assert.equal(afterSidebar.workspace.isOpen, false, "开侧边栏必须关掉工作区");
  assert.deepEqual(afterSidebar.workspace.openTabs, ["progress"]);
  assert.equal(afterSidebar.workspace.activeTab, "progress");
});

test("P9b togglePanel：点已开的 = 只关它；点另一个 = 关当前 + 开另一个", () => {
  __resetPanelStoreForTest();
  openTab(SESSION_A, "sidebar", "files");
  togglePanel(SESSION_A, "sidebar"); // 已开 ⇒ 关它自己
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, false);
  assert.equal(stateOf(SESSION_A).workspace.isOpen, false, "关面板不会把另一个打开");

  openTab(SESSION_A, "sidebar", "files");
  togglePanel(SESSION_A, "workspace"); // 点另一个 ⇒ 关当前 + 开它
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, false);
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["files"]);
  assert.equal(stateOf(SESSION_A).workspace.isOpen, true);
  assert.equal(stateOf(SESSION_A).workspace.activeTab, "progress");
});

test("P9c applyExclusiveOpen 纯函数：不改入参；另一个面板本来就关着 ⇒ 原引用", () => {
  assert.equal(otherPanelId("workspace"), "sidebar");
  assert.equal(otherPanelId("sidebar"), "workspace");

  const base = createDefaultSessionPanels();
  const withSidebar = { ...base, sidebar: applyOpenTab(base.sidebar, "browser") };
  const next = applyExclusiveOpen(withSidebar, "workspace", "progress");
  assert.equal(next.workspace.isOpen, true);
  assert.equal(next.workspace.activeTab, "progress");
  assert.equal(next.sidebar.isOpen, false);
  assert.deepEqual(next.sidebar.openTabs, ["browser"]);
  assert.equal(withSidebar.sidebar.isOpen, true, "入参不许被改");
  assert.equal(withSidebar.workspace.isOpen, false, "入参不许被改");

  // 另一个面板本来就关着 ⇒ 那个分支原引用返回（没被白白换新）
  const onlyWorkspace = applyExclusiveOpen(base, "workspace", "progress");
  assert.equal(onlyWorkspace.sidebar, base.sidebar);
});

// ── 第二阶段新增：宽度 clamp ────────────────────────────────────────────────

test("P10 宽度 clamp：[240, min(800, 视口宽 − 左侧导航栏 256 − 聊天列保底 480)]", () => {
  assert.equal(APP_SIDEBAR_WIDTH, 256);
  assert.equal(CHAT_MIN_WIDTH, 480);
  assert.equal(PANEL_MIN_WIDTH, 240);
  assert.equal(PANEL_MAX_WIDTH, 800);

  // 上限
  assert.equal(resolvePanelMaxWidth(null), 800, "拿不到视口 ⇒ 只受硬上限约束");
  assert.equal(resolvePanelMaxWidth(WIDE_VIEWPORT), 800, "1920 − 256 − 480 = 1184 > 800");
  assert.equal(resolvePanelMaxWidth(1280), 544, "1280 − 256 − 480 = 544");
  assert.equal(resolvePanelMaxWidth(1000), 264, "1000 − 256 − 480 = 264");
  assert.equal(resolvePanelMaxWidth(600), 240, "窗口窄到放不下 ⇒ 最小宽度兜底");

  // 夹取
  assert.equal(clampPanelWidth(50, WIDE_VIEWPORT), 240, "低于最小 ⇒ 240");
  assert.equal(clampPanelWidth(5000, WIDE_VIEWPORT), 800, "高于硬上限 ⇒ 800");
  assert.equal(clampPanelWidth(5000, 1280), 544, "高于视口上限 ⇒ 视口上限");
  assert.equal(clampPanelWidth(480, 1280), 480, "区间内 ⇒ 原值");
  assert.equal(clampPanelWidth(480, 1000), 264, "默认 480 在 1000 宽窗口里要收窄");
  assert.equal(clampPanelWidth(320.6, WIDE_VIEWPORT), 321, "取整");
  assert.equal(clampPanelWidth(Number.NaN, WIDE_VIEWPORT), 240, "非数字 ⇒ 最小宽度");
});

test("P11 setPanelWidth：落账前 clamp；没变化 / 非数字 ⇒ 不写账不广播", () => {
  __resetPanelStoreForTest();
  let notified = 0;
  const off = subscribePanelStore(() => {
    notified += 1;
  });

  setPanelWidth("sidebar", 5000, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 800);
  assert.equal(notified, 1);

  setPanelWidth("workspace", 10, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.workspace, 240);
  assert.equal(notified, 2);

  setPanelWidth("sidebar", 600, 1280);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 544, "视口上限优先于硬上限");
  assert.equal(notified, 3);

  // clamp 完跟账里一样（同一个值再写一次）⇒ 不写账、不广播
  setPanelWidth("sidebar", 600, 1280);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 544, "clamp 完没变 ⇒ 账不变");
  assert.equal(notified, 3, "没有实际变更时不该广播");

  // 视口变宽后同一个值就是「真的变了」⇒ 要落账
  setPanelWidth("sidebar", 600, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 600);
  assert.equal(notified, 4);

  // 非数字 ⇒ 直接忽略
  setPanelWidth("sidebar", Number.NaN, WIDE_VIEWPORT);
  setPanelWidth("sidebar", Number.POSITIVE_INFINITY, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 600);
  assert.equal(notified, 4);

  off();
});

test("P12 resetPanelWidth（双击手柄）：回默认宽度（照样 clamp）", () => {
  __resetPanelStoreForTest();
  setPanelWidth("sidebar", 700, WIDE_VIEWPORT);
  setPanelWidth("workspace", 700, WIDE_VIEWPORT);
  resetPanelWidth("sidebar", WIDE_VIEWPORT);
  resetPanelWidth("workspace", WIDE_VIEWPORT);
  assert.deepEqual(getPanelStoreSnapshot().panelWidths, {
    workspace: 320,
    sidebar: 480,
  });

  // 窗口窄的时候双击：默认值也要被 clamp
  resetPanelWidth("sidebar", 1000);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 264);
});

test("P13 reclampPanelWidths（窗口 resize）：重新 clamp；没变化不广播", () => {
  __resetPanelStoreForTest();
  setPanelWidth("sidebar", 800, WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 800);

  let notified = 0;
  const off = subscribePanelStore(() => {
    notified += 1;
  });

  reclampPanelWidths(1280);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 544, "窗口变窄 ⇒ 面板收窄");
  assert.equal(notified, 1);

  reclampPanelWidths(1280);
  assert.equal(notified, 1, "没变化不该广播（多个消费方各挂一个 resize 监听也不打架）");

  // 窗口再变宽**不会**自动还原（只压小、不放大；用户双击手柄或重新拖）
  reclampPanelWidths(WIDE_VIEWPORT);
  assert.equal(getPanelStoreSnapshot().panelWidths.sidebar, 544);

  off();
});
