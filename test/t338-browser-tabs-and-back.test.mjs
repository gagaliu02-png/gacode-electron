// [T-338] 「工具状态不可观测」三个缺口 —— 端侧单测
//
// 三条都来自跨会话的真实使用反馈（已核实为真）：
//
//   缺口 1  没有「列出已打开 tab」的能力 ⇒ 模型只能靠 `reused` 布尔猜
//   缺口 2  `pc_browser_back` 同步读 location.href ⇒ 回的是**回退前**的旧 URL，
//           且没有可回退历史时 history.back() 静默无变化
//   缺口 3  `pc_browser_open` 只回 `reused:true` ⇒ 不知道复用到了哪个 tab / 它现在在哪一页
//
// ## 覆盖断言
//
//   T338-10  `pc_browser_tabs` 返回本 scope 的 tab 列表（active 排最前）
//   T338-11  ⛔ `pc_browser_tabs` 不返回别的 scope 的 tab（隔离 / 不跨会话泄露）
//   T338-12  空列表 ⇒ `status:'ok'` + `tabs: []`（「没有 tab」是合法状态，不是错误）
//   T338-13  ⛔ `pc_browser_tabs` 不带 active 时按 lastUsedAt 倒序（次级排序）
//   T338-20  `pc_browser_back`：url 没变 且 history.length <= 1 ⇒ 明确报错「没有可回退的历史」
//   T338-21  ★ `pc_browser_back` 成功时返回的 `url` 是 **urlAfter**（不是 urlBefore）
//           —— 这条最关键：它把「同步读 location.href」那个 bug 钉死
//   T338-22  `pc_browser_back`：url 没变 但 history.length > 1 ⇒ 报错「回退没有生效」
//   T338-23  `judgeBackNavigation` 纯函数口径（url 变了 ⇒ 一律算成功，不看 history.length）
//   T338-30  `pc_browser_open` 复用分支的返回体含 `reusedFrom`（tabId / title / 实时 url）
//   T338-31  ★ 复用分支的 `reusedFrom.url` / `message` 用**实时**值（池里登记值过时也要用实时）
//
// ⚠️ 不 import electron —— `browser.ts` 里 electron 只有 `import type`（类型剥离会整条删），
//    池用假对象注入，不起真窗口。虽然 `browser.ts` 会 `import type { BrowserDiagnosticsReport }`,
//    那同样是 type-only ⇒ 照样能被 node 直接加载。
//
// 运行: node --test test/t338-browser-tabs-and-back.test.mjs   (完全离线)

import test from 'node:test';
import assert from 'node:assert/strict';

const {
  pcBrowserTabs,
  pcBrowserOpen,
  pcBrowserBack,
  pcBrowserSnapshot,
  judgeBackNavigation,
  collectScopeTabs,
  setBrowserTabPool,
  browserScopeFor,
} = await import('../electron/client-tools/browser.ts');

// ── 假 BrowserView / 假条目（跟 pc-browser-act-m2.test.mjs 同款，只做本模块会碰的成员）──
function fakeView(destroyed = false) {
  return { webContents: { isDestroyed: () => destroyed } };
}
function fakeEntry({ url, scope, title = '', createdAt = 1, lastUsedAt, destroyed = false }) {
  const e = { view: fakeView(destroyed), url, createdAt, title, origin: 'agent', sessionId: null };
  if (scope !== undefined) e.scope = scope;
  if (lastUsedAt !== undefined) e.lastUsedAt = lastUsedAt;
  return e;
}

/**
 * 装一个假池。
 *
 * @param entries Map<tabId, entry>（或返回 Map 的函数 —— 用于「复用后 rebuild」场景）
 * @param opts.liveUrls  {tabId: 实时 location.href}；没给的 tab ⇒ 脚本返回 undefined
 * @param opts.activeTabId  该 scope 的 active
 * @param opts.backAfter    「history.back 之后」的状态（用于 back 的两拍读）
 * @param opts.backBefore   「history.back 之前」的状态（默认 = liveUrls[tabId] +
 *                          historyLength 由 opts.historyLength 决定）
 */
function installPool(entries, opts = {}) {
  const calls = { evalScripts: [], scripts: 0 };
  const liveUrls = opts.liveUrls || {};
  let backRan = false;
  const pool = {
    open: async () => ({ tabId: 'never', title: '' }),
    entries: () => (typeof entries === 'function' ? entries() : entries),
    titleOf: (tabId) => {
      const map = typeof entries === 'function' ? entries() : entries;
      return map.get(tabId)?.title || '';
    },
    activeTabId: () => opts.activeTabId ?? null,
    evalInTab: async (tabId, script) => {
      calls.evalScripts.push(script);
      calls.scripts += 1;
      // ① pc_browser_tabs / open 复用分支读实时 URL
      if (script === 'location.href') return liveUrls[tabId];
      // ② back 的状态探针（注入前 / 注入后各一次，用 backRan 区分）
      if (String(script).includes('historyLength')) {
        if (!backRan) {
          return {
            url: opts.backBeforeUrl ?? liveUrls[tabId] ?? '',
            title: opts.backBeforeTitle ?? '',
            historyLength: opts.historyLength ?? 2,
          };
        }
        return {
          url: opts.backAfterUrl ?? opts.backBeforeUrl ?? liveUrls[tabId] ?? '',
          title: opts.backAfterTitle ?? '',
          historyLength: opts.historyLengthAfter ?? opts.historyLength ?? 2,
        };
      }
      // ③ back 的注入脚本（只调 history.back()）
      if (String(script).includes('history.back')) {
        backRan = true;
        return true;
      }
      return undefined;
    },
  };
  setBrowserTabPool(pool);
  return calls;
}

/** 读 stdout 的那一行 JSON（端侧 ≤1KB 紧凑 JSON）。 */
function outOf(r) {
  assert.equal(r.status, 'ok', `期望 ok，实际 error: ${r.error}`);
  assert.ok(typeof r.stdout === 'string' && r.stdout.length > 0, 'ok 结果必须有 stdout');
  return JSON.parse(r.stdout);
}

// ===========================================================================
// 缺口 1 · pc_browser_tabs
// ===========================================================================

test('T338-10 ★ pc_browser_tabs 返回本 scope 的 tab 列表（active 排最前）', async () => {
  const sid = 'chat-10';
  const scope = browserScopeFor({ sessionId: sid });
  const entries = new Map([
    ['tab-a', fakeEntry({ url: 'https://a.example/', scope, title: 'A', createdAt: 1, lastUsedAt: 100 })],
    ['tab-b', fakeEntry({ url: 'https://b.example/', scope, title: 'B', createdAt: 2, lastUsedAt: 300 })],
    ['tab-c', fakeEntry({ url: 'https://c.example/', scope, title: 'C', createdAt: 3, lastUsedAt: 200 })],
  ]);
  // active = tab-a（lastUsedAt 最小 ⇒ 能证明「active 优先」不是碰巧）
  installPool(entries, { activeTabId: 'tab-a' });

  const r = await pcBrowserTabs({}, { sessionId: sid });
  const out = outOf(r);

  assert.equal(out.tool, 'pc_browser_tabs');
  assert.equal(out.scope, scope, '要如实回报自己列的是一哪个 scope');
  assert.equal(out.count, 3);
  assert.deepEqual(out.tabs.map((t) => t.tabId), ['tab-a', 'tab-b', 'tab-c'],
    '★ active 的排最前，其余按 lastUsedAt 倒序（300 → 200）');
  assert.equal(out.tabs[0].active, true);
  assert.equal(out.tabs[1].active, false);
  // 每项字段齐全
  for (const t of out.tabs) {
    assert.deepEqual(Object.keys(t).sort(), ['active', 'scope', 'tabId', 'title', 'url'].sort());
    assert.equal(t.scope, scope);
  }
  assert.equal(out.tabs[0].url, 'https://a.example/');
  assert.equal(out.tabs[1].title, 'B', '标题要如实回（复用/列表都不能回空串）');
  setBrowserTabPool(null);
});

test('T338-10b ★ 实时 URL 优先于池里登记值（页面自己跳走过 ⇒ 登记值过时）', async () => {
  const entries = new Map([
    ['tab-a', fakeEntry({ url: 'https://stale.example/', scope: 'drawer', title: 'X' })],
  ]);
  installPool(entries, { liveUrls: { 'tab-a': 'https://live.example/page2' }, activeTabId: 'tab-a' });

  const out = outOf(await pcBrowserTabs({}, { sessionId: null }));
  assert.equal(out.tabs[0].url, 'https://live.example/page2', '要报**实时**地址，不是池里登记的旧地址');
  setBrowserTabPool(null);
});

test('T338-11 ⛔ pc_browser_tabs 不返回别的 scope 的 tab（跨会话隔离）', async () => {
  const mine = browserScopeFor({ sessionId: 'chat-A' });
  const theirs = browserScopeFor({ sessionId: 'chat-B' });
  const entries = new Map([
    ['tab-mine', fakeEntry({ url: 'https://mine.example/', scope: mine, title: 'Mine' })],
    ['tab-theirs', fakeEntry({ url: 'https://secret.example/', scope: theirs, title: '别人的页面' })],
    ['tab-drawer', fakeEntry({ url: 'https://drawer.example/', scope: 'drawer', title: '抽屉' })],
  ]);
  installPool(entries, { activeTabId: 'tab-mine' });

  const out = outOf(await pcBrowserTabs({}, { sessionId: 'chat-A' }));
  assert.deepEqual(out.tabs.map((t) => t.tabId), ['tab-mine'],
    '★ 只列本 session scope —— 别的会话 / 抽屉的页面一律不许泄露');
  assert.equal(out.count, 1);
  assert.ok(!JSON.stringify(out).includes('secret.example'), '⛔ 别人的 URL 一个字都不能出现');
  setBrowserTabPool(null);
});

test('T338-11b 老池 / 无 scope 的条目按通配处理（向后兼容，不误判成别人的）', () => {
  // entry.scope === undefined ⇒ 老池 / 单测假条目 ⇒ 视为通配（跟 findReusableTabId 同口径）
  const tabs = collectScopeTabs(
    new Map([['tab-old', fakeEntry({ url: 'https://old.example/' })]]),
    'session:whatever',
    null,
  );
  assert.deepEqual(tabs.map((t) => t.tabId), ['tab-old']);
  assert.equal(tabs[0].scope, 'session:whatever', '回填当前 scope（模型看到的永远是自己的 scope）');
});

test('T338-12 ★ pc_browser_tabs 空列表 ⇒ status:ok + 空数组（不是错误）', async () => {
  installPool(new Map(), { activeTabId: null });
  const r = await pcBrowserTabs({}, { sessionId: 'chat-empty' });
  assert.equal(r.status, 'ok', '「没有 tab」是合法状态 —— 不许报错');
  const out = outOf(r);
  assert.deepEqual(out.tabs, []);
  assert.equal(out.count, 0);
  assert.match(String(out.message), /没有打开的标签/, '空列表也要给一句人话，并指向 pc_browser_open');
  setBrowserTabPool(null);
});

test('T338-12b 已销毁的 tab 不算「开着的」（用户关掉了）', async () => {
  installPool(new Map([
    ['tab-dead', fakeEntry({ url: 'https://dead.example/', scope: 'drawer', destroyed: true })],
    ['tab-live', fakeEntry({ url: 'https://live.example/', scope: 'drawer' })],
  ]), { activeTabId: 'tab-live' });
  const out = outOf(await pcBrowserTabs({}, { sessionId: null }));
  assert.deepEqual(out.tabs.map((t) => t.tabId), ['tab-live']);
  setBrowserTabPool(null);
});

test('T338-13 没有 active ⇒ 全按 lastUsedAt 倒序（缺 lastUsedAt 退到 createdAt）', () => {
  const tabs = collectScopeTabs(new Map([
    ['t1', fakeEntry({ url: 'https://1/', scope: 'drawer', createdAt: 10 })],
    ['t2', fakeEntry({ url: 'https://2/', scope: 'drawer', createdAt: 99, lastUsedAt: 50 })],
    ['t3', fakeEntry({ url: 'https://3/', scope: 'drawer', createdAt: 5, lastUsedAt: 70 })],
  ]), 'drawer', null);
  assert.deepEqual(tabs.map((t) => t.tabId), ['t3', 't2', 't1']);
});

test('T338-14 回传前硬限长：超 TABS_LIMITS.MAX_TABS ⇒ 截断并如实说还有多少', async () => {
  const { TABS_LIMITS } = await import('../electron/client-tools/browser.ts');
  const total = TABS_LIMITS.MAX_TABS + 5;
  const entries = new Map();
  for (let i = 0; i < total; i += 1) {
    entries.set(`tab-${i}`, fakeEntry({
      url: `https://site${i}.example/${'p'.repeat(400)}`,   // 超长 url ⇒ 要截
      scope: 'drawer',
      title: 'T'.repeat(200),                               // 超长标题 ⇒ 要截
      createdAt: i,
      lastUsedAt: i,
    }));
  }
  installPool(entries, { activeTabId: `tab-${total - 1}` });
  const r = await pcBrowserTabs({}, { sessionId: null });
  const out = outOf(r);

  assert.equal(out.count, total, 'count 报**总数**（模型的真相）');
  assert.equal(out.tabs.length, TABS_LIMITS.MAX_TABS, '⛔ 回传硬限（本文件纪律：不塞无上限内容进上下文）');
  assert.equal(out.truncated, 5);
  assert.match(String(out.more), /还有 5 个标签未列出/);
  assert.equal(out.tabs[0].tabId, `tab-${total - 1}`, 'active 仍排最前（截断不改变排序）');
  assert.ok(out.tabs[0].title.length <= TABS_LIMITS.TITLE_CHARS + 1, `标题要截断（实际 ${out.tabs[0].title.length}）`);
  assert.ok(out.tabs[0].url.length <= TABS_LIMITS.URL_CHARS + 1, `URL 要截断（实际 ${out.tabs[0].url.length}）`);
  assert.ok(Buffer.byteLength(r.stdout, 'utf8') < 16 * 1024, '整体 stdout 不能顶爆上下文');
  setBrowserTabPool(null);
});

// ===========================================================================
// 缺口 2 · pc_browser_back 落地确认
// ===========================================================================

test('T338-20 ★ 没有可回退的历史（url 没变 且 history.length <= 1）⇒ 明确报错', async () => {
  installPool(new Map([
    ['tab-1', fakeEntry({ url: 'https://first.example/', scope: 'drawer' })],
  ]), {
    liveUrls: { 'tab-1': 'https://first.example/' },
    backBeforeUrl: 'https://first.example/',
    backAfterUrl: 'https://first.example/',   // history.back() 什么也没做
    historyLength: 1,
    activeTabId: 'tab-1',
  });

  const r = await pcBrowserBack({ tabId: 'tab-1' }, { sessionId: null });
  assert.equal(r.status, 'error', '⛔ 回退没生效绝不许回 ok');
  assert.match(r.error, /没有可回退的历史/);
  assert.match(r.error, /pc_browser_open/, '要告诉模型下一步该干什么（直接开目标页）');
  setBrowserTabPool(null);
});

test('T338-21 ★★★ 回退成功时返回的 url 是 urlAfter（不是 urlBefore）', async () => {
  const before = 'https://site.example/detail/42';
  const after = 'https://site.example/list?page=2';
  const calls = installPool(new Map([
    ['tab-1', fakeEntry({ url: before, scope: 'drawer' })],
  ]), {
    liveUrls: { 'tab-1': before },
    backBeforeUrl: before,
    backAfterUrl: after,
    backAfterTitle: '列表页',
    historyLength: 5,
    activeTabId: 'tab-1',
  });

  const out = outOf(await pcBrowserBack({ tabId: 'tab-1' }, { sessionId: null }));

  assert.equal(out.tool, 'pc_browser_back');
  assert.equal(out.tabId, 'tab-1');
  // ★ 核心断言：改造前这里拿的是**同步读**的旧值（= before），回退等于没回
  assert.equal(out.url, after, '★ url 必须是**回退后**的真实地址');
  assert.equal(out.urlAfter, after);
  assert.equal(out.urlBefore, before, 'urlBefore 保留 ⇒ 模型能看出「退到哪儿」');
  assert.notEqual(out.url, out.urlBefore);
  assert.equal(out.title, '列表页');
  assert.match(String(out.message), /已回退到上一页/);
  assert.ok(String(out.message).includes(after), 'message 里要带真实新地址');

  // 注入前后各读一次状态：一共 2 次「状态读」+ 1 次 back 注入
  const probes = calls.evalScripts.filter((s) => String(s).includes('historyLength')).length;
  const backs = calls.evalScripts.filter((s) => String(s).includes('history.back')).length;
  assert.equal(backs, 1, 'history.back 只发一次');
  assert.ok(probes >= 2, `注入前后都要读状态（实际 ${probes} 次）`);
  // ⛔ 注入脚本里不许再同步读 location.href（那正是旧 bug）
  const backScript = calls.evalScripts.find((s) => String(s).includes('history.back'));
  assert.ok(!/location\.href/.test(String(backScript)), '⛔ back 脚本里不许同步读 location.href（拿到的是旧值）');
  setBrowserTabPool(null);
});

test('T338-22 有历史但 url 没变（SPA 拦截）⇒ 报错「回退没有生效」', async () => {
  const same = 'https://spa.example/app';
  installPool(new Map([
    ['tab-1', fakeEntry({ url: same, scope: 'drawer' })],
  ]), {
    liveUrls: { 'tab-1': same },
    backBeforeUrl: same,
    backAfterUrl: same,
    historyLength: 7,   // 有历史 ⇒ 不是「第一页」那种情况
    activeTabId: 'tab-1',
  });

  const r = await pcBrowserBack({ tabId: 'tab-1' }, { sessionId: null });
  assert.equal(r.status, 'error');
  assert.match(r.error, /回退没有生效/);
  assert.match(r.error, /SPA/);
  assert.match(r.error, /pc_browser_snapshot/, '要告诉模型先确认页面现状');
  setBrowserTabPool(null);
});

test('T338-23 judgeBackNavigation 口径：url 变了就一律算成功（history.length 不参与）', () => {
  // url 变了 ⇒ 成功，即便 history.length 报 1（不可靠但这里被忽略）
  assert.equal(judgeBackNavigation({
    urlBefore: 'https://a/', urlAfter: 'https://b/', historyLength: 1,
  }), null, 'url 变了 ⇒ 成功（history.length 只在 url 没变时才看）');

  // url 没变 + 无历史
  assert.match(
    String(judgeBackNavigation({ urlBefore: 'https://a/', urlAfter: 'https://a/', historyLength: 1 })),
    /没有可回退的历史/,
  );
  // url 没变 + 读不到 history.length（NaN）⇒ 走「没生效」那条（不能瞎断言「第一页」）
  assert.match(
    String(judgeBackNavigation({ urlBefore: 'https://a/', urlAfter: 'https://a/', historyLength: NaN })),
    /回退没有生效/,
  );
  // url 没变 + 有历史
  assert.match(
    String(judgeBackNavigation({ urlBefore: 'https://a/', urlAfter: 'https://a/', historyLength: 3 })),
    /回退没有生效/,
  );
  // urlAfter 读空（tab 刚被关）⇒ 同样不能算成功
  assert.match(
    String(judgeBackNavigation({ urlBefore: 'https://a/', urlAfter: '', historyLength: 5 })),
    /回退没有生效/,
  );
});

test('T338-24 回退未接线 / 池未接线 ⇒ 明确 error（不静默挂起）', async () => {
  setBrowserTabPool(null);
  const r1 = await pcBrowserBack({}, { sessionId: null });
  assert.equal(r1.status, 'error');
  assert.match(r1.error, /浏览器池还没接线/);

  // evalInTab 未接线
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries: () => new Map([['t', fakeEntry({ url: 'https://x/', scope: 'drawer' })]]),
  });
  const r2 = await pcBrowserBack({}, { sessionId: null });
  assert.equal(r2.status, 'error');
  assert.match(r2.error, /不支持回退/);
  setBrowserTabPool(null);
});

// ===========================================================================
// 缺口 3 · pc_browser_open 复用分支回报更多
// ===========================================================================

test('T338-30 ★ 复用分支的返回体含 reusedFrom（tabId / title / 当前 URL）', async () => {
  const live = fakeEntry({ url: 'https://example.com/', scope: 'drawer', title: 'Example Domain' });
  installPool(new Map([['tab-user', live]]), {
    liveUrls: { 'tab-user': 'https://example.com/' },
  });

  const out = outOf(await pcBrowserOpen({ url: 'https://example.com/' }, { sessionId: null }));
  assert.equal(out.reused, true);
  assert.equal(out.tabId, 'tab-user');
  assert.ok(out.reusedFrom, '★ 复用分支必须回 reusedFrom（不然模型不知道复用到什么）');
  assert.deepEqual(out.reusedFrom, {
    tabId: 'tab-user',
    title: 'Example Domain',
    url: 'https://example.com/',
  });
  assert.match(String(out.message), /已复用已打开的标签「Example Domain」/);
  setBrowserTabPool(null);
});

test('T338-31 ★ 复用分支用**实时** URL / 标题（池里登记值过时也不采信）', async () => {
  // 场景：用户在 agent 开的 tab 里点了链接跳到详情页 ⇒ 池里登记的 url 还是列表页
  const stale = fakeEntry({ url: 'https://shop.example/list', scope: 'drawer', title: '列表页' });
  installPool(new Map([['tab-user', stale]]), {
    liveUrls: { 'tab-user': 'https://shop.example/detail/9' },
  });

  const out = outOf(await pcBrowserOpen({ url: 'https://shop.example/list' }, { sessionId: null }));
  assert.equal(out.reused, true);
  assert.equal(out.reusedFrom.url, 'https://shop.example/detail/9',
    '★ reusedFrom.url 必须是该 tab **当前的**地址（实时值），不是池里登记的旧地址');
  assert.ok(String(out.message).includes('https://shop.example/detail/9'),
    'message 也要带实时地址（模型读 message 就能知道现在在哪一页）');
  // 请求的 url 仍如实回（模型要能对账「我要的」vs「实际在的」）
  assert.equal(out.url, 'https://shop.example/list');
  setBrowserTabPool(null);
});

test('T338-31b 读不到实时值 ⇒ 退回池里登记值（不编空串）', async () => {
  const entry = fakeEntry({ url: 'https://example.com/', scope: 'drawer', title: 'Example' });
  installPool(new Map([['tab-user', entry]]), { liveUrls: {} });  // evalInTab 返回 undefined

  const out = outOf(await pcBrowserOpen({ url: 'https://example.com/' }, { sessionId: null }));
  assert.equal(out.reusedFrom.url, 'https://example.com/', '读不到实时值就用登记值兜底');
  setBrowserTabPool(null);
});

test('T338-31c 池没接线 evalInTab ⇒ 复用分支照样能用（不因读实时值而崩）', async () => {
  const entry = fakeEntry({ url: 'https://example.com/', scope: 'drawer', title: 'Example' });
  setBrowserTabPool({
    open: async () => ({ tabId: 'never', title: '' }),
    entries: () => new Map([['tab-user', entry]]),
    titleOf: () => 'Example',
    // ⛔ 没有 evalInTab（老主进程）
  });
  const out = outOf(await pcBrowserOpen({ url: 'https://example.com/' }, { sessionId: null }));
  assert.equal(out.reused, true);
  assert.equal(out.reusedFrom.url, 'https://example.com/');
  setBrowserTabPool(null);
});

test('T338-31d 新开分支不变（没有 reusedFrom 键）', async () => {
  const entries = new Map();
  setBrowserTabPool({
    open: async (url) => {
      entries.set('tab-new', fakeEntry({ url, scope: 'drawer', title: 'New' }));
      return { tabId: 'tab-new', title: 'New' };
    },
    entries: () => entries,
    titleOf: () => 'New',
  });
  const out = outOf(await pcBrowserOpen({ url: 'https://new.example/' }, { sessionId: null }));
  assert.equal(out.reused, false);
  assert.equal(out.tabId, 'tab-new');
  assert.equal(out.reusedFrom, undefined, '新开分支不该有 reusedFrom（没复用任何东西）');
  setBrowserTabPool(null);
});

// ===========================================================================
// 护栏：新工具不该影响既有工具
// ===========================================================================

test('T338-40 pc_browser_snapshot 仍能正常选 tab（改动没破坏既有路径）', async () => {
  const entries = new Map([['tab-1', fakeEntry({ url: 'https://x/', scope: 'drawer' })]]);
  setBrowserTabPool({
    open: async () => ({ tabId: 'never', title: '' }),
    entries: () => entries,
    activeTabId: () => 'tab-1',
    evalInTab: async () => ({ text: 'hello', elements: [], scroll: { x: 0, y: 0 } }),
  });
  const r = await pcBrowserSnapshot({}, { sessionId: null });
  assert.equal(r.status, 'ok');
  assert.equal(JSON.parse(r.stdout).tool, 'pc_browser_snapshot');
  setBrowserTabPool(null);
});
