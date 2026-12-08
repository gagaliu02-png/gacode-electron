// [T-335-pc · 第一阶段] **session 级面板账本**的纯逻辑 + 隔离回归（离线，不渲染 React）。
//
// 断言：
//   P1 默认态 / openTabs 有序去重 / activeTab 正确
//   P2 关面板保留 openTabs + activeTab ⇒ 重开原样恢复
//   P3 **按 session 隔离**：A 开的面板 B 看不到，切回 A 原样恢复
//   P4 非法 tab key 被挡掉（不给 workspace 挂 browser）
//   P5 快照引用稳定（没变更时 getSnapshot 必须返回同一个对象）+ 订阅会收到通知
//   P6 宽度档位是全局偏好（不按 session 分）
//
// 运行: node --test test/t335-session-panel-store.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SESSION_PANELS,
  PANEL_TABS,
  __resetPanelStoreForTest,
  applyClosePanel,
  applyOpenTab,
  closePanel,
  createDefaultPanelState,
  getPanelStoreSnapshot,
  isKnownPanelTab,
  openTab,
  resolveActiveTab,
  setActiveSession,
  setPanelWide,
  subscribePanelStore,
  togglePanel,
} from "../src/lib/session-panel-store.ts";

const SESSION_A = "sess-a";
const SESSION_B = "sess-b";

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
  openTab(SESSION_A, "workspace", "progress");

  // B 会话：完全没碰过 ⇒ 默认态（面板都关着）
  assert.equal(stateOf(SESSION_B).sidebar.isOpen, false);
  assert.equal(stateOf(SESSION_B).workspace.isOpen, false);

  // 在 B 里开一个别的 tab
  openTab(SESSION_B, "sidebar", "files");
  assert.deepEqual(stateOf(SESSION_B).sidebar.openTabs, ["files"]);
  // A 的账不受影响
  assert.deepEqual(stateOf(SESSION_A).sidebar.openTabs, ["browser"]);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "browser");

  // 切回 A：原样恢复（不需要任何「存回/恢复」握手）
  setActiveSession(SESSION_A);
  assert.equal(stateOf(SESSION_A).sidebar.isOpen, true);
  assert.equal(stateOf(SESSION_A).sidebar.activeTab, "browser");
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

  // 关一个已经关着的面板 ⇒ 不写账、不广播
  closePanel(SESSION_A, "workspace");
  assert.equal(notified, 1, "没有实际变更时不该广播");

  off();
  openTab(SESSION_A, "sidebar", "files");
  assert.equal(notified, 1, "退订之后不该再收到通知");
});

test("P6 宽度档位是全局偏好（不按 session 分）", () => {
  __resetPanelStoreForTest();
  assert.equal(getPanelStoreSnapshot().widePanels.sidebar, false);
  setPanelWide("sidebar", true);
  assert.equal(getPanelStoreSnapshot().widePanels.sidebar, true);
  assert.equal(getPanelStoreSnapshot().widePanels.workspace, false);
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
