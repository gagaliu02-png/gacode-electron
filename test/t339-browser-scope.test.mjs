// [T-339] PC 浏览器 scope（作用域）隔离单测
//
// ## 要解决的问题（三条串台症状）
//   ① A 会话开的浏览器在 B 会话也能看到；
//   ② 侧边栏面板和 `/browser` 抽屉共用同一批 tab；
//   ③ 关面板不销毁 tab；且任何一个 scope 上报矩形都会把所有 tab 挪到同一处。
//
// ## 契约
//   scope 字符串：`session:<chatId>` = 侧边栏面板（每会话独立）；`drawer` = `/browser` 抽屉。
//   ⚠️ **不传 scope ⇒ `'drawer'`**（老调用方 / `/browser` 路由行为不变）。
//
// ## 覆盖断言
//   SCOPE-1  两个 scope 各开 tab ⇒ `list(scopeA)` 只返回 A 的
//   SCOPE-2  A 上报矩形 ⇒ 只影响 A 的 tab，B 的 tab 仍停泊
//   SCOPE-3  `setContentRect(null, scopeA)` ⇒ **只停泊 A**，B 的 docked 状态不变
//   SCOPE-4  `destroyScope('session:x')` ⇒ 该 scope 全销毁，另一个 scope 不受影响
//   SCOPE-5  scope 不存在 ⇒ `destroyScope` 静默返回 0（幂等，不抛）
//   SCOPE-6  不传 scope ⇒ 落在 `'drawer'`（向后兼容）
//   SCOPE-7  `parkScope` 只停泊该 scope（关面板不误伤别人）
//   SCOPE-8  `relayout` 用各 scope 自己的矩形；没报过矩形的 scope 不兜底成整个窗口
//   SCOPE-9  `findReusableTabId` 按 scope 匹配：session 不复用抽屉的、抽屉不复用 session 的
//   SCOPE-10 `pc_browser_open` 把 `session:<id>` / `'drawer'` 传给池
//
// ⚠️ 本文件**不 import electron** —— `browser-views.ts` 只 `import type`（被剥掉）
//    ⇒ node --test 能直接加载。池用假对象注入，不起真窗口。
//
// 运行: node --test test/t339-browser-scope.test.mjs   (完全离线)

import test from 'node:test';
import assert from 'node:assert/strict';

const {
  BrowserViewPool,
  DEFAULT_SCOPE,
  normalizeScope,
  sessionScope,
} = await import('../electron/browser-views.ts');

const {
  browserScopeFor,
  findReusableTabId,
  normalizeBrowserUrl,
  pcBrowserOpen,
  setBrowserTabPool,
  DEFAULT_BROWSER_SCOPE,
} = await import('../electron/client-tools/browser.ts');

// ── 假宿主 / 假 view（跟 pc-browser-dock.test.mjs 同款写法）──────────────
function makeHost() {
  const state = { added: [], removed: [], top: null };
  return {
    state,
    isDestroyed: () => false,
    addBrowserView: (v) => state.added.push(v),
    removeBrowserView: (v) => state.removed.push(v),
    setTopBrowserView: (v) => { state.top = v; },
    getContentBounds: () => ({ width: 1280, height: 800 }),
  };
}

function liveView() {
  const v = {
    bounds: null,
    destroyed: false,
    setBounds(rect) { this.bounds = rect; },
    webContents: {
      isDestroyed: () => v.destroyed,
      focus: () => {},
      getTitle: () => 'T',
      destroy() { v.destroyed = true; },
    },
  };
  return v;
}

/** 建一个池并在 `scope` 下开一条 tab ⇒ 返回 { pool, view } */
function openIn(pool, tabId, scope, url = 'https://a.test/') {
  const view = liveView();
  pool.add(tabId, view, { url, origin: 'agent', scope });
  return view;
}

const RECT_A = { x: 256, y: 96, width: 900, height: 600 };
const RECT_B = { x: 0, y: 0, width: 600, height: 400 };

// ===========================================================================
// SCOPE-1 · list 按 scope 过滤
// ===========================================================================

test('SCOPE-1 两个 scope 各开 tab ⇒ list(scopeA) 只返回 A 的', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', sessionScope('S1'), 'https://a1.test/');
  openIn(pool, 'a2', sessionScope('S1'), 'https://a2.test/');
  openIn(pool, 'b1', 'drawer', 'https://b1.test/');

  assert.deepEqual(pool.list(sessionScope('S1')).map((t) => t.tabId).sort(), ['a1', 'a2']);
  assert.deepEqual(pool.list('drawer').map((t) => t.tabId), ['b1']);
  assert.deepEqual(pool.list(sessionScope('S2')), [], '没开过 tab 的会话 ⇒ 空表');
  // 不传 scope ⇒ 全部（向后兼容）
  assert.equal(pool.list().length, 3);
  // 摘要里带 scope（渲染层要按它分账）
  for (const t of pool.list()) assert.equal(typeof t.scope, 'string');
});

// ===========================================================================
// SCOPE-2 / SCOPE-3 · 矩形按 scope 分表
// ===========================================================================

test('SCOPE-2 A 上报矩形 ⇒ 只影响 A 的 tab，B 的 tab 仍停泊', () => {
  const pool = new BrowserViewPool(makeHost());
  const va = openIn(pool, 'a1', sessionScope('S1'));
  const vb = openIn(pool, 'b1', 'drawer');

  pool.setContentRect(RECT_A, sessionScope('S1'));

  assert.equal(pool.dock('a1'), true);
  assert.deepEqual(va.bounds, RECT_A, 'A 停到 A 自己上报的矩形');

  // B 的 scope 从没上报过矩形 ⇒ 停不进去（⛔ 绝不兜底成整个窗口）
  assert.equal(pool.dock('b1'), false, 'B 没有自己的矩形 ⇒ 不许 dock');
  assert.equal(pool.get('b1').docked, false);
  assert.notDeepEqual(vb.bounds, { x: 0, y: 0, width: 1280, height: 800 });
  assert.notDeepEqual(vb.bounds, RECT_A, '⛔ B 不许抢 A 的矩形');
  assert.ok(vb.bounds && vb.bounds.x < 0, 'B 只能停泊（移出可视区）');

  // A 改矩形 ⇒ B 不受牵连（B 的停泊位一个像素都不动）
  const bBefore = { ...vb.bounds };
  pool.setContentRect(RECT_B, sessionScope('S1'));
  assert.deepEqual(va.bounds, RECT_B);
  assert.deepEqual(vb.bounds, bBefore, 'B 的停泊位没被 A 的矩形改掉');
  assert.equal(pool.getContentRect('drawer'), null, 'B 的 scope 仍然没有矩形');
});

test('SCOPE-3 setContentRect(null, scopeA) ⇒ 只停泊 A，B 的 docked 状态不变', () => {
  const pool = new BrowserViewPool(makeHost());
  const va = openIn(pool, 'a1', sessionScope('S1'));
  const vb = openIn(pool, 'b1', 'drawer');
  pool.setContentRect(RECT_A, sessionScope('S1'));
  pool.setContentRect(RECT_B, 'drawer');
  assert.equal(pool.dock('a1'), true);
  assert.equal(pool.dock('b1'), true);
  assert.equal(pool.get('b1').docked, true);

  // 用户关掉 A 会话的面板 ⇒ A 的矩形置 null
  pool.setContentRect(null, sessionScope('S1'));

  assert.equal(pool.get('a1').docked, false, 'A 必须被停泊');
  assert.ok(va.bounds.x < 0, 'A 移出可视区');
  assert.equal(va.bounds.width, RECT_A.width, '⛔ 停泊不许缩尺寸（页面会重排）');
  assert.equal(pool.get('b1').docked, true, '★ B 的 docked 状态不许被 A 影响');
  assert.deepEqual(vb.bounds, RECT_B, '★ B 仍然停在 B 自己的矩形里');
  assert.equal(pool.getContentRect(sessionScope('S1')), null, 'A 的矩形已清');
  assert.deepEqual(pool.getContentRect('drawer'), RECT_B, 'B 的矩形还在');
});

// ===========================================================================
// SCOPE-4 / SCOPE-5 · destroyScope
// ===========================================================================

test('SCOPE-4 destroyScope 只销毁该 scope 的 tab，另一个 scope 不受影响', () => {
  const host = makeHost();
  const pool = new BrowserViewPool(host);
  const va1 = openIn(pool, 'a1', sessionScope('S1'));
  const va2 = openIn(pool, 'a2', sessionScope('S1'));
  const vb = openIn(pool, 'b1', 'drawer');

  const n = pool.destroyScope(sessionScope('S1'));
  assert.equal(n, 2, '返回销毁数量');
  assert.equal(pool.list(sessionScope('S1')).length, 0);
  assert.equal(pool.has('a1'), false);
  assert.equal(pool.has('a2'), false);
  assert.equal(va1.webContents.isDestroyed(), true, 'view 的 webContents 被销毁');
  assert.equal(va2.webContents.isDestroyed(), true);

  // 另一个 scope 完好
  assert.equal(pool.has('b1'), true);
  assert.equal(vb.webContents.isDestroyed(), false);
  assert.deepEqual(pool.list('drawer').map((t) => t.tabId), ['b1']);
  // active 跟着清（a2 曾是 active 的话不留脏值）
  assert.equal(pool.getActiveTabId(), null);
});

test('SCOPE-5 scope 不存在 / 没 tab ⇒ destroyScope 静默返回 0（幂等，不抛）', () => {
  const pool = new BrowserViewPool(makeHost());
  assert.equal(pool.destroyScope('session:nobody'), 0);
  assert.equal(pool.destroyScope(''), 0);
  openIn(pool, 'b1', 'drawer');
  assert.equal(pool.destroyScope('session:nobody'), 0, '别的 scope 有 tab 也不误伤');
  assert.equal(pool.has('b1'), true);
  assert.equal(pool.destroyScope('drawer'), 1);
  assert.equal(pool.destroyScope('drawer'), 0, '再销毁一次 ⇒ 0（幂等）');
});

// ===========================================================================
// SCOPE-6 · 默认 scope 是 drawer（向后兼容）
// ===========================================================================

test('SCOPE-6 不传 scope ⇒ 落在 drawer（老调用方行为不变）', () => {
  assert.equal(DEFAULT_SCOPE, 'drawer');
  assert.equal(DEFAULT_BROWSER_SCOPE, 'drawer');
  assert.equal(normalizeScope(undefined), 'drawer');
  assert.equal(normalizeScope(null), 'drawer');
  assert.equal(normalizeScope(''), 'drawer');
  assert.equal(normalizeScope('   '), 'drawer');
  assert.equal(normalizeScope(123), 'drawer');
  assert.equal(normalizeScope('  session:S1  '), 'session:S1', '合法 scope 原样保留（去空白）');
  assert.equal(sessionScope('S1'), 'session:S1');

  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'noScope', undefined); // opts.scope 缺省
  assert.equal(pool.get('noScope').scope, 'drawer');
  assert.deepEqual(pool.list('drawer').map((t) => t.tabId), ['noScope']);

  // 老语义：不传 scope 上报矩形 / parkAll 仍然影响这批 tab
  pool.setContentRect({ x: 0, y: 0, width: 900, height: 600 });
  assert.equal(pool.dock('noScope'), true);
  pool.setContentRect(null);
  assert.equal(pool.get('noScope').docked, false, '不传 scope 的 null ⇒ 停泊 drawer');
});

// ===========================================================================
// SCOPE-7 / SCOPE-8 · parkScope / relayout
// ===========================================================================

test('SCOPE-7 parkScope 只停泊该 scope（关面板不误伤别的会话）', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', sessionScope('S1'));
  openIn(pool, 'b1', 'drawer');
  pool.setContentRect(RECT_A, sessionScope('S1'));
  pool.setContentRect(RECT_B, 'drawer');
  pool.dock('a1');
  pool.dock('b1');

  assert.equal(pool.parkScope(sessionScope('S1')), 1);
  assert.equal(pool.get('a1').docked, false);
  assert.equal(pool.get('b1').docked, true, '★ 抽屉的 tab 不许被侧边栏停掉');
  assert.equal(pool.parkScope('session:nobody'), 0);
});

test('SCOPE-8 relayout 用各 scope 自己的矩形；没报过的不兜底成整个窗口', () => {
  const pool = new BrowserViewPool(makeHost());
  const va = openIn(pool, 'a1', sessionScope('S1'));
  const vb = openIn(pool, 'b1', 'drawer');
  // 只有 A 上报过矩形
  pool.setContentRect(RECT_A, sessionScope('S1'));
  pool.dock('a1');

  pool.relayout();
  assert.deepEqual(va.bounds, RECT_A, 'A 重放自己的矩形');
  assert.equal(vb.bounds, null, '★ B 从没落过位 ⇒ relayout 不为它猜一个整个窗口的矩形');
});

// ===========================================================================
// SCOPE-9 · findReusableTabId 按 scope 匹配
// ===========================================================================

function fakeEntryFor(url, extra = {}) {
  return {
    view: { webContents: { isDestroyed: () => false } },
    url,
    createdAt: extra.createdAt ?? 1,
    lastUsedAt: extra.lastUsedAt ?? 1,
    origin: extra.origin ?? 'agent',
    sessionId: extra.sessionId ?? null,
    scope: extra.scope,
  };
}

test('SCOPE-9 findReusableTabId：session 不复用抽屉的，抽屉也不复用 session 的', () => {
  const url = normalizeBrowserUrl('https://x.test/');
  const entries = [
    ['drawer', fakeEntryFor(url, { origin: 'renderer', scope: 'drawer' })],
    ['s1', fakeEntryFor(url, { sessionId: 'S1', scope: 'session:S1' })],
    ['s2', fakeEntryFor(url, { sessionId: 'S2', scope: 'session:S2' })],
  ];
  // 会话 S1 ⇒ 只在自己 scope 里找得到
  assert.equal(findReusableTabId(entries, url, { sessionId: 'S1' }), 's1');
  assert.equal(findReusableTabId(entries, url, { sessionId: 'S2' }), 's2');
  // 会话 S3 没开过 ⇒ 不复用别人的 session，也不复用抽屉 ⇒ null（让它自己开）
  assert.equal(findReusableTabId(entries, url, { sessionId: 'S3' }), null);
  // 抽屉（无 sessionId）⇒ 只复用抽屉里的
  assert.equal(findReusableTabId(entries, url, {}), 'drawer');

  // 老池（条目没 scope 字段）⇒ 通配，保持 T-339 之前的复用行为（DOCK-8 不弱化）
  const legacy = [
    ['other', fakeEntryFor(url, { sessionId: 'S2' })],
    ['user', fakeEntryFor(url, { origin: 'renderer' })],
    ['mine', fakeEntryFor(url, { sessionId: 'S1' })],
  ];
  assert.equal(findReusableTabId(legacy, url, { sessionId: 'S1' }), 'mine');
  assert.equal(findReusableTabId(legacy, url, { sessionId: 'S3' }), 'user');
  assert.equal(findReusableTabId(legacy, url, {}), 'user');
});

// ===========================================================================
// SCOPE-10 · pc_browser_open 传 scope
// ===========================================================================

test('SCOPE-10 pc_browser_open 把 session:<id> / drawer 传给池', async () => {
  const seen = [];
  setBrowserTabPool({
    open: async (url, opts) => { seen.push(opts); return { tabId: 't', title: '' }; },
    entries: () => new Map(),
    titleOf: () => '',
  });
  try {
    await pcBrowserOpen({ url: 'https://a.test/' }, { sessionId: 'S1' });
    await pcBrowserOpen({ url: 'https://b.test/' }, { sessionId: null });
    await pcBrowserOpen({ url: 'https://c.test/' });
    assert.deepEqual(seen.map((o) => o.scope), ['session:S1', 'drawer', 'drawer']);
    // ⚠️ sessionId 照旧传（端侧兜底选 tab 仍在用）
    assert.equal(seen[0].sessionId, 'S1');
    assert.equal(browserScopeFor({ sessionId: 'S1' }), 'session:S1');
    assert.equal(browserScopeFor({}), 'drawer');
    assert.equal(browserScopeFor(undefined), 'drawer');
  } finally {
    setBrowserTabPool(null);
  }
});
