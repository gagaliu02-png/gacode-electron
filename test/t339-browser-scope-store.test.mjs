// [T-339-pc] **浏览器 tab 账本的 scope 隔离**回归（离线，不渲染 React、不起 Electron）。
//
// 断言：
//   S1  两个 scope 各自 upsert ⇒ 快照互不污染
//   S2  同一 scope 的 listener 只在该 scope 变化时被调用
//   S3  clearScope('session:a') ⇒ 只清 a，b 还在
//   S4  consumePendingSelectId(scope) 按 scope 隔离
//   S5  sessionBrowserScope('abc') === 'session:abc'
//   S6  不传 scope 的旧调用等价于 'drawer'（默认 scope）
//   S7  默认快照引用稳定（useSyncExternalStore 不会死循环）
//   S8  removeExternalTab 按 scope 隔离 + removeExternalTabEverywhere 全 scope 摘
//   S9  setExternalActiveTab 按 scope 隔离
//   S10 setBrowserPaneTabs / getBrowserPaneTabs（关面板再开恢复原网页）+ clearScope 一并清
//   S11 normalizeBrowserScope：空串 / 空白 / null ⇒ 默认 scope
//   S12 老签名（不带 scope）与新签名（带 scope）都落在同一个 drawer 账上
//   S13 ★ 切 session ⇒ 销毁**旧** session 的 scope（新 session 不受影响）
//   S14 ★ 「面板关闭保留」：不做切 session 同步 ⇒ tab 账原样在（重开恢复原网页）
//   S15 syncBrowserScopeForSession 对空白 / null / 空串 chatId 的处理
//
// 运行: node --test test/t339-browser-scope-store.test.mjs

import test from "node:test";
import assert from "node:assert/strict";

// ⚠️ `browser-tabs.ts` 只有一句 `import type {...} from "@shared/types"`（会被类型剥离掉），
//   没有无扩展名的**值**导入 ⇒ 和 `test/pc-browser-dock.test.mjs` 同款做法，
//   直接静态 import 即可，不需要 ts-resolve hook。
import {
  DEFAULT_BROWSER_SCOPE,
  __resetBrowserTabsForTest,
  clearScope,
  consumePendingSelectId,
  getBrowserPaneTabs,
  getBrowserTabsSnapshot,
  normalizeBrowserScope,
  peekPendingSelectId,
  removeExternalTab,
  removeExternalTabEverywhere,
  sessionBrowserScope,
  setBrowserPaneTabs,
  setExternalActiveTab,
  setExternalTabs,
  subscribeBrowserTabs,
  syncBrowserScopeForSession,
  upsertExternalTab,
} from "../src/lib/browser-tabs.ts";

const SCOPE_A = sessionBrowserScope("a");
const SCOPE_B = sessionBrowserScope("b");

/** 造一个 tab 入参。 */
function tab(tabId, url, origin = "agent") {
  return { tabId, url, title: "", origin };
}

test("S1 ★ 两个 scope 各自 upsert ⇒ 快照互不污染", () => {
  __resetBrowserTabsForTest();
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_A).tabs, []);

  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/1"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/1"));
  upsertExternalTab(SCOPE_A, tab("t-a2", "https://a.example.com/2"));

  const snapA = getBrowserTabsSnapshot(SCOPE_A);
  const snapB = getBrowserTabsSnapshot(SCOPE_B);

  assert.deepEqual(
    snapA.tabs.map((t) => t.id),
    ["t-a1", "t-a2"],
    "A 只看得见自己的两个 tab",
  );
  assert.deepEqual(snapB.tabs.map((t) => t.id), ["t-b1"], "B 只有自己那一个");
  // 标题缺省 ⇒ 用 hostname 兜（hostFromUrl）
  assert.equal(snapA.tabs[0].title, "a.example.com");
  // drawer 完全没被碰过
  assert.deepEqual(getBrowserTabsSnapshot().tabs, [], "drawer 不该被会话 scope 污染");
});

test("S2 ★ 同一 scope 的 listener 只在该 scope 变化时被调用", () => {
  __resetBrowserTabsForTest();
  let aCalls = 0;
  let bCalls = 0;
  const offA = subscribeBrowserTabs(SCOPE_A, () => {
    aCalls += 1;
  });
  const offB = subscribeBrowserTabs(SCOPE_B, () => {
    bCalls += 1;
  });

  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  assert.equal(aCalls, 1, "A 变了 ⇒ A 的 listener 收一次");
  assert.equal(bCalls, 0, "B 的 listener 不该被打扰");

  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));
  assert.equal(aCalls, 1);
  assert.equal(bCalls, 1);

  // 默认 scope（drawer）的写入也不该惊动任何会话 scope 的 listener
  upsertExternalTab(tab("t-d1", "https://drawer.example.com/"));
  assert.equal(aCalls, 1);
  assert.equal(bCalls, 1);

  offA();
  upsertExternalTab(SCOPE_A, tab("t-a2", "https://a.example.com/2"));
  assert.equal(aCalls, 1, "退订之后不再收到通知");
  assert.equal(bCalls, 1);

  offB();
});

test("S3 ★ clearScope('session:a') ⇒ 只清 a，b 还在", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));
  setExternalActiveTab(SCOPE_B, "t-b1");
  setBrowserPaneTabs(SCOPE_A, {
    tabs: [{ id: "pane-1", title: "A", url: "https://a.example.com/" }],
    activeId: "pane-1",
  });
  setBrowserPaneTabs(SCOPE_B, {
    tabs: [{ id: "pane-2", title: "B", url: "https://b.example.com/" }],
    activeId: "pane-2",
  });

  let aCalls = 0;
  const offA = subscribeBrowserTabs(SCOPE_A, () => {
    aCalls += 1;
  });

  clearScope(SCOPE_A);

  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_A).tabs, [], "A 清空");
  assert.equal(getBrowserTabsSnapshot(SCOPE_A).activeId, null);
  assert.equal(getBrowserPaneTabs(SCOPE_A), null, "A 的 pane 清单也清掉");
  assert.equal(aCalls, 1, "清空要广播一次");

  // B 毫发无伤
  assert.deepEqual(
    getBrowserTabsSnapshot(SCOPE_B).tabs.map((t) => t.id),
    ["t-b1"],
  );
  assert.equal(getBrowserTabsSnapshot(SCOPE_B).activeId, "t-b1");
  assert.deepEqual(getBrowserPaneTabs(SCOPE_B)?.tabs.map((t) => t.id), ["pane-2"]);

  // 已经清空过 ⇒ 再清不广播（幂等）
  clearScope(SCOPE_A);
  assert.equal(aCalls, 1, "没东西可清 ⇒ 不该广播");

  offA();
});

test("S4 ★ consumePendingSelectId 按 scope 隔离（只动自己那条）", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b2", "https://b.example.com/2"));

  assert.equal(peekPendingSelectId(SCOPE_A), "t-a1");
  assert.equal(peekPendingSelectId(SCOPE_B), "t-b2", "同 scope 只记最新那个");

  // 抽屉 scope 从没被 agent 开过 ⇒ 没有 pending
  assert.equal(consumePendingSelectId(), null, "默认 scope 没 pending");

  assert.equal(consumePendingSelectId(SCOPE_A), "t-a1");
  assert.equal(consumePendingSelectId(SCOPE_A), null, "消费一次就清掉");
  // 消费 A 不影响 B
  assert.equal(peekPendingSelectId(SCOPE_B), "t-b2");
  assert.equal(consumePendingSelectId(SCOPE_B), "t-b2");

  // 用户自己（renderer）开的 tab **不**记 pending（不许抢屏）
  upsertExternalTab(SCOPE_A, tab("t-a3", "https://a.example.com/3", "renderer"));
  assert.equal(peekPendingSelectId(SCOPE_A), null);
});

test("S5 sessionBrowserScope(chatId) = session:<chatId>", () => {
  assert.equal(sessionBrowserScope("abc"), "session:abc");
  assert.equal(sessionBrowserScope("UPPER_case-123"), "session:UPPER_case-123");
  assert.notEqual(sessionBrowserScope("abc"), sessionBrowserScope("abd"));
  // 默认 scope 不会跟任何会话撞车
  assert.equal(sessionBrowserScope("drawer") === DEFAULT_BROWSER_SCOPE, false);
});

test("S6 不传 scope 的旧调用等价于 'drawer'", () => {
  __resetBrowserTabsForTest();
  assert.equal(DEFAULT_BROWSER_SCOPE, "drawer");

  // 旧签名：upsertExternalTab(tab)
  upsertExternalTab(tab("t-old", "https://old.example.com/"));
  assert.deepEqual(
    getBrowserTabsSnapshot().tabs.map((t) => t.id),
    ["t-old"],
    "落到默认 scope",
  );
  assert.deepEqual(
    getBrowserTabsSnapshot(DEFAULT_BROWSER_SCOPE).tabs.map((t) => t.id),
    ["t-old"],
    "显式传 drawer 读到同一份",
  );
  // consumePendingSelectId() / peekPendingSelectId() 不传 ⇒ drawer
  assert.equal(peekPendingSelectId(), "t-old");
  assert.equal(consumePendingSelectId(), "t-old");

  // setExternalTabs 的旧签名（只给 list）
  setExternalTabs([
    {
      tabId: "t-old2",
      url: "https://old2.example.com/",
      title: "",
      origin: "renderer",
      active: true,
      sessionId: null,
    },
  ]);
  assert.deepEqual(getBrowserTabsSnapshot().tabs.map((t) => t.id), ["t-old2"]);
  assert.equal(getBrowserTabsSnapshot().activeId, "t-old2");

  // removeExternalTab 的旧签名（只给 tabId）
  removeExternalTab("t-old2");
  assert.deepEqual(getBrowserTabsSnapshot().tabs, []);

  // setExternalActiveTab 的旧签名
  upsertExternalTab(tab("t-old3", "https://old3.example.com/"));
  setExternalActiveTab("t-old3");
  assert.equal(getBrowserTabsSnapshot().activeId, "t-old3");
  assert.equal(getBrowserTabsSnapshot().tabs[0].active, true);
  setExternalActiveTab(null);
  assert.equal(getBrowserTabsSnapshot().activeId, null);
});

test("S6b 新签名（带 scope）与旧签名落在**同一份** drawer 账上", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(DEFAULT_BROWSER_SCOPE, tab("t-new", "https://new.example.com/"));
  // 旧签名读得到它
  assert.deepEqual(getBrowserTabsSnapshot().tabs.map((t) => t.id), ["t-new"]);
  // 反过来：旧签名写的，新签名也读得到
  upsertExternalTab(tab("t-legacy", "https://legacy.example.com/"));
  assert.deepEqual(
    getBrowserTabsSnapshot(DEFAULT_BROWSER_SCOPE).tabs.map((t) => t.id),
    ["t-new", "t-legacy"],
  );
});

test("S7 默认快照引用稳定（没写过 ⇒ 同一个对象，useSyncExternalStore 不会死循环）", () => {
  __resetBrowserTabsForTest();
  const snap1 = getBrowserTabsSnapshot(SCOPE_A);
  const snap2 = getBrowserTabsSnapshot(SCOPE_A);
  assert.equal(snap1, snap2, "同一 scope 未写入 ⇒ 引用必须稳定");

  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  const snap3 = getBrowserTabsSnapshot(SCOPE_A);
  assert.notEqual(snap3, snap2, "写入后必须换新引用（否则 React 不重渲染）");
  assert.equal(snap3, getBrowserTabsSnapshot(SCOPE_A), "写完之后再读引用又稳定了");
});

test("S8 removeExternalTab 按 scope 隔离；removeExternalTabEverywhere 全 scope 摘", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(SCOPE_A, tab("same-id", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("same-id", "https://b.example.com/"));

  removeExternalTab(SCOPE_A, "same-id");
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_A).tabs, [], "A 里摘掉了");
  assert.deepEqual(
    getBrowserTabsSnapshot(SCOPE_B).tabs.map((t) => t.id),
    ["same-id"],
    "B 里的同名 id 不受影响（scope 隔离）",
  );

  // 主进程说「这个 tab 关了」但没给 scope ⇒ 所有 scope 都摘一遍
  removeExternalTabEverywhere("same-id");
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_B).tabs, []);
});

test("S9 setExternalActiveTab 按 scope 隔离", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));

  setExternalActiveTab(SCOPE_A, "t-a1");
  assert.equal(getBrowserTabsSnapshot(SCOPE_A).activeId, "t-a1");
  assert.equal(getBrowserTabsSnapshot(SCOPE_B).activeId, null, "B 的 active 不受影响");

  // 同一个值再写一次 ⇒ 不广播（引用不变）
  let calls = 0;
  const off = subscribeBrowserTabs(SCOPE_A, () => {
    calls += 1;
  });
  setExternalActiveTab(SCOPE_A, "t-a1");
  assert.equal(calls, 0, "没变化不该广播");
  off();
});

test("S10 setBrowserPaneTabs / getBrowserPaneTabs（关面板再开恢复原网页）", () => {
  __resetBrowserTabsForTest();
  assert.equal(getBrowserPaneTabs(SCOPE_A), null, "没存过 ⇒ null（新 scope 空白）");

  setBrowserPaneTabs(SCOPE_A, {
    tabs: [
      { id: "pane-1", title: "首页", url: "https://www.bing.com" },
      { id: "pane-2", title: "示例", url: "https://example.com/x" },
    ],
    activeId: "pane-2",
  });

  const saved = getBrowserPaneTabs(SCOPE_A);
  assert.deepEqual(saved?.tabs.map((t) => t.url), [
    "https://www.bing.com",
    "https://example.com/x",
  ]);
  assert.equal(saved?.activeId, "pane-2");
  // 另一个 session 看不到它（每个会话独立）
  assert.equal(getBrowserPaneTabs(SCOPE_B), null);
  assert.equal(getBrowserPaneTabs(), null, "drawer 也没被写");

  // 入参不被原地改（走的是拷贝）
  const input = {
    tabs: [{ id: "pane-3", title: "X", url: "https://x.example.com/" }],
    activeId: "pane-3",
  };
  setBrowserPaneTabs(SCOPE_B, input);
  const readB = getBrowserPaneTabs(SCOPE_B);
  assert.notEqual(readB, input, "存的是新对象，不是入参本身");
  assert.notEqual(readB?.tabs, input.tabs, "tab 数组也是拷贝");
});

test("S11 normalizeBrowserScope：空串 / 空白 / null / undefined ⇒ 默认 scope", () => {
  assert.equal(normalizeBrowserScope(), "drawer");
  assert.equal(normalizeBrowserScope(null), "drawer");
  assert.equal(normalizeBrowserScope(""), "drawer");
  assert.equal(normalizeBrowserScope("   "), "drawer");
  assert.equal(normalizeBrowserScope("drawer"), "drawer");
  assert.equal(normalizeBrowserScope(" session:a "), "session:a", "两侧空白被 trim");
  // 空串 scope 的写入落到 drawer，而不是造一个 "" key
  __resetBrowserTabsForTest();
  upsertExternalTab("", tab("t-x", "https://x.example.com/"));
  assert.deepEqual(getBrowserTabsSnapshot().tabs.map((t) => t.id), ["t-x"]);
  assert.deepEqual(getBrowserTabsSnapshot("").tabs.map((t) => t.id), ["t-x"]);
});

test("S12 setExternalTabs 带 scope：只替换该 scope 的整表", () => {
  __resetBrowserTabsForTest();
  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));

  setExternalTabs(SCOPE_B, [
    {
      tabId: "t-b9",
      url: "https://b9.example.com/",
      title: "B9",
      origin: "renderer",
      active: true,
      sessionId: "b",
    },
  ]);
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_B).tabs.map((t) => t.id), ["t-b9"]);
  assert.equal(getBrowserTabsSnapshot(SCOPE_B).activeId, "t-b9");
  assert.deepEqual(
    getBrowserTabsSnapshot(SCOPE_A).tabs.map((t) => t.id),
    ["t-a1"],
    "A 的账不被整表替换影响",
  );
});

// ── ★ 生命周期：切 session 销毁旧 scope；关面板保留 ──────────────────────────

test("S13 ★ 切 session ⇒ 销毁**旧** session 的 scope，新 session 的不受影响", () => {
  __resetBrowserTabsForTest();

  // 首次：记下「在看 a」—— 没有上一个，什么都不销毁
  assert.equal(syncBrowserScopeForSession("a"), null, "首次没有上一个可销毁");

  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  upsertExternalTab(SCOPE_B, tab("t-b1", "https://b.example.com/"));
  setBrowserPaneTabs(SCOPE_A, {
    tabs: [{ id: "pane-a", title: "A", url: "https://a.example.com/" }],
    activeId: "pane-a",
  });

  // a → b：旧 scope（session:a）被销毁
  assert.equal(syncBrowserScopeForSession("b"), SCOPE_A);
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_A).tabs, [], "a 的 tab 账清空");
  assert.equal(getBrowserPaneTabs(SCOPE_A), null, "a 的 pane 清单也清空（回去是空白）");

  // b 自己的账没被动（它此刻是「当前会话」）
  assert.deepEqual(
    getBrowserTabsSnapshot(SCOPE_B).tabs.map((t) => t.id),
    ["t-b1"],
    "目标 session 的 tab 不受影响",
  );

  // 同一个会话重复调 ⇒ 不动手（组件重渲染会反复调这个）
  assert.equal(syncBrowserScopeForSession("b"), null);
  assert.equal(syncBrowserScopeForSession("b"), null);
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_B).tabs.map((t) => t.id), ["t-b1"]);

  // b → 空（离开会话页）⇒ 销毁 b；再回 b 也是空白
  assert.equal(syncBrowserScopeForSession(null), SCOPE_B);
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_B).tabs, []);
  assert.equal(syncBrowserScopeForSession("b"), null, "空 → b 没有旧 scope 可销毁");
  assert.equal(syncBrowserScopeForSession("a"), SCOPE_B, "b → a 销毁 b（b 已经空了，幂等）");
});

test("S14 ★ 「面板关闭保留」：不动 syncBrowserScopeForSession，tab 账原样在", () => {
  __resetBrowserTabsForTest();
  syncBrowserScopeForSession("a");
  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  setBrowserPaneTabs(SCOPE_A, {
    tabs: [{ id: "pane-a", title: "A", url: "https://a.example.com/" }],
    activeId: "pane-a",
  });

  // 面板关闭 = 组件卸载，什么都不调 ⇒ 账还在（下次打开 BrowserPane 用 restorePaneTabState 恢复）
  assert.deepEqual(
    getBrowserTabsSnapshot(SCOPE_A).tabs.map((t) => t.id),
    ["t-a1"],
    "关面板不销毁 tab 账",
  );
  assert.equal(getBrowserPaneTabs(SCOPE_A)?.activeId, "pane-a", "关面板保留待恢复的页面");

  // 再开面板：同一个 session ⇒ syncBrowserScopeForSession 不动手
  assert.equal(syncBrowserScopeForSession("a"), null);
  assert.deepEqual(getBrowserTabsSnapshot(SCOPE_A).tabs.map((t) => t.id), ["t-a1"]);
});

test("S15 syncBrowserScopeForSession 对空白 / null chatId 的处理", () => {
  __resetBrowserTabsForTest();
  syncBrowserScopeForSession("  "); // 纯空白 = 没有会话
  assert.equal(syncBrowserScopeForSession(null), null, "没有会话 → 没有会话 ⇒ 不动手");
  assert.equal(syncBrowserScopeForSession("a"), null, "没有会话 → a 没有旧 scope 可销毁");

  upsertExternalTab(SCOPE_A, tab("t-a1", "https://a.example.com/"));
  assert.equal(syncBrowserScopeForSession(""), SCOPE_A, "a → 空串 等价于 a → 没有会话");
});
