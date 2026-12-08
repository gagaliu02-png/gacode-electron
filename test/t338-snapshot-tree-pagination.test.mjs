// [2026-12-08 · T-338 Step4/5] snapshot 轻量语义树 + 元素表分页 单测
//
// ## 为什么两件事一起做
//
//   Step4 的语义树会**增加**返回体积（每个元素多一层 JSON 结构）⇒ 不配分页就撑爆 token。
//   所以同一次改动里同时落：`tree` 字段（增量信息）+ `page/snapshotId`（控制体积 + 翻页稳定）。
//
// ## 覆盖断言
//
//   TREE-1  parentIndex 正确（嵌套按钮/输入框；按钮里的 span 不成层）
//   TREE-2  tree 的 ref 与 elements 的编号**一一对应**（⛔ 不能新造编号体系）
//   TREE-3  elements 扁平表的顺序和编号**未被改变**（兼容 pc_browser_act 的 e12）
//   TREE-4  容器（非可交互、包住可交互子元素）作为中间节点，role:'group' 且**无 ref**
//   TREE-8  depth 上限：超深链被截断（不无限递归）
//   PAGE-1  offset=0/limit=2 ⇒ 只回 2 个，hasMore=true，nextOffset=2
//   PAGE-2  offset>=total ⇒ 空表 + hasMore:false（不是错误）
//   PAGE-3  text 只在 offset=0 时返回
//   PAGE-4  snapshotId 不一致 ⇒ stale 错误；一致 ⇒ 正常翻页
//   PAGE-5  超 32KB 时降级（先砍 tree 再砍 elements），但 snapshot 仍返回
//   LIVE-*  用 node:vm **真跑** INTERACTIVE_COLLECTOR_JS（脚本写错必须测得出来）
//
// ⚠️ 不 import electron —— browser.ts 里 electron 是 `import type`，可被 node 直接加载。

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const {
  SNAPSHOT_SCRIPT,
  SNAPSHOT_LIMITS,
  INTERACTIVE_COLLECTOR_JS,
  buildElementIndex,
  buildSnapshotOutput,
  buildSnapshotTree,
  computeSnapshotId,
  isSnapshotStale,
  resolveSnapshotPaging,
  isFreshElementRef,
  pcBrowserSnapshot,
  setBrowserTabPool,
  clearElementIndex,
} = await import('../electron/client-tools/browser.ts');

// ===========================================================================
// 最小 DOM stub（只实现注入脚本用到的那几个 API）
// ===========================================================================

/**
 * 造一个元素。
 *
 * @param o.tag      标签名
 * @param o.parent   父元素（**必须**接上，parentIndex 靠它算）
 * @param o.rect     矩形（脚本用它算坐标 + 判可见）
 * @param o.cursor   computedStyle.cursor（'pointer' ⇒ 视为可交互）
 */
function mkEl(o = {}) {
  const {
    tag = 'div', text = '', value = '', attrs = {},
    rect = { left: 0, top: 0, width: 100, height: 40 },
    parent = null, cursor = 'auto', visible = true,
  } = o;
  return {
    tagName: tag.toUpperCase(),
    innerText: text,
    value,
    _attrs: attrs,
    _rect: rect,
    _style: {
      visibility: visible ? 'visible' : 'hidden',
      display: visible ? 'block' : 'none',
      opacity: '1',
      cursor,
    },
    parentElement: parent,
    isContentEditable: attrs.contenteditable === 'true',
    shadowRoot: null,
    contentDocument: null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
    getBoundingClientRect() { return this._rect; },
  };
}

/**
 * 让注入脚本在**平铺的元素表**上跑。
 *
 * ⚠️ 真实 DOM 里 `querySelectorAll('*')` 是**文档序**（祖先先于后代）——
 *    这里传入的数组必须自己按这个顺序排（测试里显式构造，不靠运气）。
 */
function runCollector(elements, { w = 1000, h = 800 } = {}) {
  const body = { querySelectorAll: (sel) => (sel === '*' ? elements : []) };
  return vm.runInNewContext(
    `(() => {
      ${INTERACTIVE_COLLECTOR_JS}
      return { interactive: __collectInteractive(${SNAPSHOT_LIMITS.MAX_ELEMENTS}), groups: __GROUPS };
    })()`,
    {
      document: { body, documentElement: body },
      innerWidth: w,
      innerHeight: h,
      getComputedStyle: (e) => e._style,
    },
    { timeout: 2000 },
  );
}

/** 真跑整个 SNAPSHOT_SCRIPT（连文本抽取一起）。 */
function runSnapshotScript(elements, { w = 1000, h = 800, title = 'T', url = 'https://x/' } = {}) {
  const body = { querySelectorAll: (sel) => (sel === '*' ? elements : []) };
  const ctx = {
    document: {
      title,
      body,
      documentElement: body,
      location: { href: url },
      createTreeWalker: () => ({ nextNode: () => null }),
    },
    location: { href: url },
    innerWidth: w,
    innerHeight: h,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (e, pseudo) => (pseudo ? { content: 'none' } : e._style),
    NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
  };
  return vm.runInNewContext(SNAPSHOT_SCRIPT, ctx, { timeout: 3000 });
}

const flatOk = (arr) => Array.isArray(arr);

// ===========================================================================
// TREE-1 · parentIndex 计算
// ===========================================================================

test('TREE-1 parentIndex：嵌套按钮/输入框算出最近的可交互祖先；按钮里的 span 不成层', () => {
  // DOM：form > button(登录) > span(纯文字) + form > input(邮箱)
  const form = mkEl({ tag: 'form', rect: { left: 0, top: 0, width: 400, height: 200 } });
  const btn = mkEl({ tag: 'button', text: '登录', parent: form, cursor: 'pointer', rect: { left: 10, top: 10, width: 80, height: 30 } });
  const span = mkEl({ tag: 'span', text: '登录', parent: btn, rect: { left: 20, top: 15, width: 40, height: 10 } });
  const input = mkEl({ tag: 'input', parent: form, rect: { left: 10, top: 60, width: 200, height: 30 }, attrs: { placeholder: '邮箱' } });

  // ⚠️ 文档序：form, btn, span, input
  const out = runCollector([form, btn, span, input]);
  const els = out.interactive;
  assert.equal(els.length, 2, 'span 不可交互 ⇒ 不进编号表');

  assert.equal(els[0].tag, 'button');
  assert.equal(els[0].parentIndex, null, 'button 没有可交互祖先 ⇒ 根');
  // ★ 关键：input 的最近可交互祖先是 form？form 不可交互 ⇒ null；但它有容器祖先 form
  assert.equal(els[1].tag, 'input');
  assert.equal(els[1].parentIndex, null, 'form 不可交互 ⇒ 不是 parentIndex（是 groupIndex）');
  assert.equal(typeof els[1].groupIndex, 'number', 'form 应作为容器出现在 groupIndex');

  // 嵌套可交互：可交互 div 里再放一个 button ⇒ button 的 parentIndex 指向外层 div
  const outer = mkEl({ tag: 'div', parent: form, cursor: 'pointer', rect: { left: 0, top: 100, width: 400, height: 80 } });
  const inner = mkEl({ tag: 'button', text: '提交', parent: outer, rect: { left: 10, top: 110, width: 60, height: 30 } });
  const out2 = runCollector([form, outer, inner]);
  const e2 = out2.interactive;
  assert.equal(e2.length, 2);
  assert.equal(e2[0].tag, 'div');
  assert.equal(e2[0].parentIndex, null);
  assert.equal(e2[1].tag, 'button');
  assert.equal(e2[1].parentIndex, 0, '★ 嵌套可交互：button 的父是外层可交互 div（表内下标 0）');
});

test('TREE-1b parentIndex 在过滤后**重映射**：祖先被过滤掉/不可见 ⇒ 子元素成根（下标不越界）', () => {
  const form = mkEl({ tag: 'form', rect: { left: 0, top: 0, width: 400, height: 200 } });
  // 外层可交互 div 但**看不见** ⇒ 不进编号表
  const hidden = mkEl({ tag: 'div', parent: form, cursor: 'pointer', visible: false, rect: { left: 0, top: 0, width: 100, height: 50 } });
  const btn = mkEl({ tag: 'button', text: '里面', parent: hidden, rect: { left: 10, top: 10, width: 60, height: 20 } });

  const out = runCollector([form, hidden, btn]);
  assert.equal(out.interactive.length, 1, '隐藏的父不进表');
  assert.equal(out.interactive[0].tag, 'button');
  assert.equal(out.interactive[0].parentIndex, null, '父被过滤 ⇒ 该元素成根（不是悬空下标）');
});

// ===========================================================================
// TREE-2 / TREE-3 · ref 与编号一一对应；扁平表顺序未被改变
// ===========================================================================

const sampleRows = () => [
  { tag: 'button', text: '登录', role: 'button', x: 10, y: 20, left: 10, top: 20, width: 40, height: 20, parentIndex: null, groupIndex: 0 },
  { tag: 'input', text: '', placeholder: '邮箱', role: 'textbox', x: 30, y: 40, left: 20, top: 30, width: 100, height: 20, parentIndex: null, groupIndex: 0 },
  { tag: 'a', text: '忘记密码', x: 50, y: 70, left: 40, top: 60, width: 80, height: 20, parentIndex: null, groupIndex: null },
];

test('TREE-2 tree 的 ref 与 elements 的编号**一一对应**（⛔ 不新造编号体系）', () => {
  const raw = { title: 'T', url: 'https://a/', text: '', elements: sampleRows(), groups: [] };
  const d = JSON.parse(buildSnapshotOutput({ tabId: 't', raw }));
  const elemIds = d.elements.map((e) => e.id);
  assert.deepEqual(elemIds, ['e1', 'e2', 'e3'], '扁平表编号照旧');

  const collect = (nodes, acc = []) => {
    for (const n of nodes) { if (n.ref) acc.push(n.ref); collect(n.children, acc); }
    return acc;
  };
  const treeRefs = collect(d.tree.roots);
  assert.deepEqual([...treeRefs].sort(), [...elemIds].sort(),
    '★ 树里的 ref 集合必须== 元素表的编号集合（一个不多一个不少）');
});

test('TREE-3 elements 扁平表的顺序与编号未被改变（兼容 act 的 e12）', () => {
  clearElementIndex('t338');
  const rows = [
    { tag: 'button', text: '甲' },
    { tag: 'input', placeholder: '乙' },
    { tag: 'a', text: '丙' },
  ];
  const idx = buildElementIndex('t338', rows);
  assert.deepEqual(idx.map((x) => x.id), ['e1', 'e2', 'e3']);
  assert.deepEqual(idx.map((x) => x.tag), ['button', 'input', 'a'], '顺序按原始数组');
  assert.equal(isFreshElementRef('t338', 'e2'), true, '编号表内存态照旧可用（act 依赖）');

  // ⛔ 危险字段仍然不进表（老契约）
  const json = JSON.stringify(buildElementIndex('t338', [
    { tag: 'input', text: '', href: 'https://evil/?t=SECRET', value: 'P@ss' },
  ]));
  assert.doesNotMatch(json, /SECRET|P@ss|href/);
});

test('TREE-4 容器作为中间节点：role:group、无 ref、不占 e 编号', () => {
  const raw = {
    title: 'T', url: 'https://a/', text: '',
    elements: sampleRows(),
    groups: [{ tag: 'form', name: '登录表单', parentIndex: null, parentGroup: null }],
  };
  const d = JSON.parse(buildSnapshotOutput({ tabId: 't', raw }));
  const roots = d.tree.roots;
  assert.equal(roots.length, 2, '根有两个：form 容器 + 没容器的 e3');
  const form = roots.find((n) => n.role === 'group');
  assert.ok(form, '容器作为中间节点出现在根上');
  assert.equal(form.name, '登录表单');
  assert.equal(form.ref, undefined, '★ 容器没有 ref（不占 e 编号）');
  assert.equal(form.children.length, 2, 'e1/e2 挂在容器下（它们 groupIndex=0）');
  assert.equal(form.children[0].ref, 'e1');
  assert.equal(form.children[1].ref, 'e2');
  // e3（groupIndex=null）在根上
  const rootRefs = roots.filter((n) => n.ref).map((n) => n.ref);
  assert.deepEqual(rootRefs, ['e3']);
  // ⛔ 内部键不外泄
  assert.doesNotMatch(JSON.stringify(d.tree), /_key/);
});

// ===========================================================================
// TREE-8 · depth 上限
// ===========================================================================

test('TREE-8 超深链被 depth 上限截断（不无限递归）', () => {
  // 造 12 层嵌套可交互 div（每层都是 cursor:pointer）
  const raw = { title: 'T', url: 'https://deep/', text: '', elements: [], groups: [] };
  const elements = [];
  for (let i = 0; i < 12; i += 1) {
    elements.push({
      tag: 'div', text: `层${i}`, x: 10, y: 10 + i, left: 0, top: i * 10, width: 100, height: 10,
      parentIndex: i === 0 ? null : i - 1, groupIndex: null,
    });
  }
  raw.elements = elements;
  const d = JSON.parse(buildSnapshotOutput({ tabId: 't', raw }));

  const maxDepth = (nodes) => nodes.reduce((a, n) => Math.max(a, n.depth, maxDepth(n.children)), -1);
  assert.ok(maxDepth(d.tree.roots) <= SNAPSHOT_LIMITS.TREE_MAX_DEPTH,
    `★ 树深不得超过上限 ${SNAPSHOT_LIMITS.TREE_MAX_DEPTH}，实际 ${maxDepth(d.tree.roots)}`);
  assert.equal(d.tree.truncated, true, '截断了就要如实标');

  // 直接调纯函数也一样（幂等、不会栈溢出）
  const tree = buildSnapshotTree({
    rows: elements.map((e, i) => ({ ...e, id: `e${i + 1}`, role: '', name: e.text, placeholder: '', rect: null })),
    groups: [],
    offset: 0,
    limit: 200,
  });
  assert.ok(maxDepth(tree.roots) <= SNAPSHOT_LIMITS.TREE_MAX_DEPTH);
});

// ===========================================================================
// PAGE-* · 分页
// ===========================================================================

const manyRows = (n) => Array.from({ length: n }, (_, i) => ({
  tag: 'button', text: `按钮${i}`, x: i, y: i, left: 0, top: i, width: 10, height: 10,
  parentIndex: null, groupIndex: null,
}));

test('PAGE-1 offset=0/limit=2 ⇒ 只回 2 个，hasMore=true，nextOffset=2', () => {
  const raw = { title: 'T', url: 'https://p/', text: '正文', elements: manyRows(5) };
  const p1 = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, pageLimit: 2 }));
  assert.equal(p1.elements.length, 2);
  assert.deepEqual(p1.elements.map((e) => e.id), ['e1', 'e2']);
  assert.deepEqual(p1.page, { offset: 0, limit: 2, total: 5, hasMore: true, nextOffset: 2 });

  // 第二页：带 snapshotId + offset
  const p2 = JSON.parse(buildSnapshotOutput({
    tabId: 'p', raw, pageLimit: 2, offset: p1.page.nextOffset,
  }));
  assert.deepEqual(p2.elements.map((e) => e.id), ['e3', 'e4'], '★ 编号接着上一页，不重新从 e1 开始');
  assert.deepEqual(p2.page, { offset: 2, limit: 2, total: 5, hasMore: true, nextOffset: 4 });

  const p3 = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, pageLimit: 2, offset: 4 }));
  assert.deepEqual(p3.elements.map((e) => e.id), ['e5']);
  assert.equal(p3.page.hasMore, false);
  assert.equal(p3.page.nextOffset, null);
});

test('PAGE-2 offset>=total ⇒ 空表 + hasMore:false（⛔ 不是错误）', () => {
  const raw = { title: 'T', url: 'https://p/', text: '', elements: manyRows(3) };
  for (const offset of [3, 99]) {
    const d = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, offset, pageLimit: 2 }));
    assert.deepEqual(d.elements, [], `offset=${offset} 应回空表`);
    assert.equal(d.page.hasMore, false);
    assert.equal(d.page.nextOffset, null);
    assert.equal(d.page.total, 3, 'total 照实报');
  }
  // ⛔ 不抛也算通过：上面 JSON.parse 没炸就说明是正常返回
  // 负数 offset 按 0
  const neg = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, offset: -5, pageLimit: 2 }));
  assert.equal(neg.page.offset, 0);
  assert.equal(neg.elements.length, 2);
});

test('PAGE-2b limit 上限 200（模型传 9999 也压到 200）', () => {
  const raw = { title: 'T', url: 'https://p/', text: '', elements: manyRows(250) };
  const d = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, pageLimit: 9999 }));
  assert.equal(d.page.limit, SNAPSHOT_LIMITS.PAGE_LIMIT_MAX);
  assert.equal(d.elements.length, Math.min(200, SNAPSHOT_LIMITS.MAX_ELEMENTS));
});

test('PAGE-3 text 只在 offset=0 时返回（后续页省 token）', () => {
  const raw = { title: 'T', url: 'https://p/', text: '这是一段正文'.repeat(50), elements: manyRows(5) };
  const p1 = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, pageLimit: 2 }));
  assert.ok(p1.text.length > 0, '第一页带正文');
  const p2 = JSON.parse(buildSnapshotOutput({ tabId: 'p', raw, pageLimit: 2, offset: 2 }));
  assert.equal(p2.text, '', '★ 后续页不带正文');
});

test('PAGE-3b resolveSnapshotPaging：首页 limit=正文字节（老语义），翻页 limit=页大小', () => {
  // 首页（没有 offset / snapshotId）⇒ limit 仍是正文字节数
  assert.deepEqual(
    resolveSnapshotPaging({ limit: 3000 }),
    { textLimit: 3000, offset: undefined, pageLimit: undefined },
    '★ 老契约：limit 表示正文预算',
  );
  // 首页 + 显式 pageLimit ⇒ 两个各管各的
  assert.deepEqual(
    resolveSnapshotPaging({ limit: 3000, pageLimit: 20 }),
    { textLimit: 3000, offset: undefined, pageLimit: 20 },
  );
  // 翻页（有 offset）⇒ limit 变成页大小，正文不再带
  assert.deepEqual(
    resolveSnapshotPaging({ offset: 100, limit: 50 }),
    { textLimit: undefined, offset: 100, pageLimit: 50 },
  );
  // 翻页（有 snapshotId）同理
  assert.deepEqual(
    resolveSnapshotPaging({ snapshotId: 'abc123', limit: 20 }),
    { textLimit: undefined, offset: undefined, pageLimit: 20 },
  );
  // 无参数 ⇒ 全 undefined（走默认）
  assert.deepEqual(resolveSnapshotPaging({}), { textLimit: undefined, offset: undefined, pageLimit: undefined });
});

test('PAGE-3c pc_browser_snapshot 老行为不变：limit 在首页仍限制正文字节', async () => {
  const longText = 'x'.repeat(20000);
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries: () => new Map([['t', { view: { webContents: { isDestroyed: () => false } }, url: 'https://x/', createdAt: 1 }]]),
    evalInTab: async () => ({ title: 'T', url: 'https://x/', text: longText, elements: [], groups: [] }),
  });
  const r = await pcBrowserSnapshot({ tabId: 't', limit: 3000 });
  assert.equal(r.status, 'ok', r.error);
  const d = JSON.parse(r.stdout);
  assert.equal(d.text.length, 3000, '★ limit 在首页仍是正文字节数（GC-P31-13 契约）');
  assert.equal(d.elements.length, 0);
  setBrowserTabPool(null);
});

// ===========================================================================
// PAGE-4 · snapshotId 稳定性
// ===========================================================================

test('PAGE-4 computeSnapshotId 口径：url/title/elements/scroll 参与；正文不参与', () => {
  const base = () => ({
    title: 'T', url: 'https://a/', text: '正文A',
    elements: [{ tag: 'button', text: '登录', x: 1, y: 2, left: 0, top: 0, width: 10, height: 10 }],
    scroll: { x: 0, y: 0 },
  });
  const id1 = computeSnapshotId(base());
  assert.match(id1, /^[0-9a-f]{12}$/, '12 位 hex');

  // 正文变了 ⇒ 指纹不变（正文受 cursor 分页影响，不该参与）
  const t = base(); t.text = '完全不同的正文';
  assert.equal(computeSnapshotId(t), id1);

  // url / title / scroll / 元素变了 ⇒ 指纹变
  for (const mutate of [
    (x) => { x.url = 'https://b/'; },
    (x) => { x.title = '别的标题'; },
    (x) => { x.scroll = { x: 0, y: 100 }; },
    (x) => { x.elements[0].text = '注册'; },
    (x) => { x.elements[0].left = 999; },
    (x) => { x.elements.push({ tag: 'a', text: 'x' }); },
  ]) {
    const y = base();
    mutate(y);
    assert.notEqual(computeSnapshotId(y), id1, `改 ${JSON.stringify(y)} 后指纹应变化`);
  }
});

test('PAGE-4b isSnapshotStale：不传 / 空串 ⇒ 不校验；不一致 ⇒ stale', () => {
  assert.equal(isSnapshotStale(undefined, 'abc'), false, '第一页不传 ⇒ 不校验');
  assert.equal(isSnapshotStale(null, 'abc'), false);
  assert.equal(isSnapshotStale('', 'abc'), false);
  assert.equal(isSnapshotStale('  ', 'abc'), false);
  assert.equal(isSnapshotStale('abc', 'abc'), false, '一致 ⇒ 正常翻页');
  assert.equal(isSnapshotStale('abc', 'xyz'), true, '不一致 ⇒ stale');
});

test('PAGE-4c pc_browser_snapshot：snapshotId 不一致 ⇒ 返回 stale 错误（⛔ 不静默翻页）', async () => {
  const entry = () => ({ view: { webContents: { isDestroyed: () => false } }, url: 'https://x/', createdAt: 1 });
  let calls = 0;
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries: () => new Map([['t', entry()]]),
    evalInTab: async () => {
      calls += 1;
      return {
        title: 'T', url: 'https://x/', text: '正文',
        // 第二次起把元素换掉（模拟页面变了）
        elements: calls === 1
          ? [{ tag: 'button', text: 'A', x: 1, y: 1, left: 0, top: 0, width: 10, height: 10 }]
          : [{ tag: 'button', text: 'B', x: 1, y: 1, left: 0, top: 0, width: 10, height: 10 }],
        groups: [], viewport: { w: 800, h: 600 }, scroll: { x: 0, y: 0 }, scale: 1,
      };
    },
  });

  const first = await pcBrowserSnapshot({ tabId: 't' });
  assert.equal(first.status, 'ok', first.error);
  const id = JSON.parse(first.stdout).snapshotId;

  // ① 同一页（页面没变）⇒ 带 snapshotId 翻页正常
  calls = 0;
  const same = await pcBrowserSnapshot({ tabId: 't', snapshotId: id });
  assert.equal(same.status, 'ok', `页面没变不该报错: ${same.error}`);

  // ② 页面变了 ⇒ stale
  calls = 1;   // 下一次 eval 会回 B
  const stale = await pcBrowserSnapshot({ tabId: 't', snapshotId: id, offset: 1 });
  assert.equal(stale.status, 'error');
  assert.match(stale.error, /stale/);
  assert.match(stale.error, /snapshotId/);
  assert.match(stale.error, /pc_browser_snapshot/, '要给下一步建议');

  // ③ 不带 snapshotId ⇒ 永不 stale（第一页行为不变）
  const noId = await pcBrowserSnapshot({ tabId: 't' });
  assert.equal(noId.status, 'ok', noId.error);
  setBrowserTabPool(null);
});

// ===========================================================================
// PAGE-5 · 总量兜底降级（tree 先砍）
// ===========================================================================

test('PAGE-5 超 32KB 时降级但仍返回（先砍 tree 再砍 elements，不是报错）', () => {
  const hugeText = '汉'.repeat(20000);                 // 60KB
  const hugeElements = Array.from({ length: 500 }, (_, i) => ({
    tag: 'button', text: `按钮${i}` + 'x'.repeat(300), x: i, y: i,
    left: 0, top: i, width: 10, height: 10, parentIndex: null, groupIndex: null,
  }));
  const out = buildSnapshotOutput({
    tabId: 'limit',
    raw: { title: 'T', url: 'https://e/', text: hugeText, elements: hugeElements, groups: [] },
  });
  assert.ok(Buffer.byteLength(out, 'utf8') <= SNAPSHOT_LIMITS.TOTAL_BYTES,
    `stdout 超 ${SNAPSHOT_LIMITS.TOTAL_BYTES / 1024}KB: ${Buffer.byteLength(out, 'utf8')}`);
  const d = JSON.parse(out);
  assert.ok(Buffer.byteLength(d.text, 'utf8') <= SNAPSHOT_LIMITS.TEXT_BYTES);
  assert.equal(d.truncated, true);
  assert.ok(d.elements.length >= 1, '⛔ 元素表是操作命脉 —— 不能砍空');
  assert.ok(d.page.total > 0);
});

test('PAGE-5b TOTAL_BYTES 已放宽到 32KB/页（语义树要占空间）', () => {
  assert.equal(SNAPSHOT_LIMITS.TOTAL_BYTES, 32 * 1024);
  assert.equal(SNAPSHOT_LIMITS.TEXT_BYTES, 8 * 1024, '正文仍守 8KB');
});

// ===========================================================================
// LIVE-* · 用 node:vm **真跑**注入脚本（脚本写错必须测得出来）
// ===========================================================================

test('LIVE-1 真跑 SNAPSHOT_SCRIPT：元素表带 parentIndex/groupIndex，且编号与 act 同源', () => {
  const form = mkEl({ tag: 'form', rect: { left: 0, top: 0, width: 400, height: 200 } });
  const outer = mkEl({ tag: 'div', parent: form, cursor: 'pointer', rect: { left: 0, top: 0, width: 400, height: 100 } });
  const btn = mkEl({ tag: 'button', text: '登录', parent: outer, rect: { left: 10, top: 10, width: 80, height: 30 } });
  const span = mkEl({ tag: 'span', text: '登录', parent: btn, rect: { left: 20, top: 15, width: 40, height: 10 } });
  const input = mkEl({ tag: 'input', parent: form, rect: { left: 10, top: 120, width: 200, height: 30 }, attrs: { placeholder: '邮箱' } });

  const snap = runSnapshotScript([form, outer, btn, span, input]);
  assert.equal(snap.elements.length, 3, 'span 不可交互 ⇒ 不进编号表');
  const byTag = Object.fromEntries(snap.elements.map((e, i) => [`${e.tag}#${i}`, e]));

  // 编号严格按表内顺序 e1..e3（buildElementIndex 会按同样规则编号）
  const idx = buildElementIndex('live', snap.elements);
  assert.deepEqual(idx.map((x) => x.id), ['e1', 'e2', 'e3']);
  assert.deepEqual(idx.map((x) => x.tag), ['div', 'button', 'input']);

  // parentIndex：button 的父是外层可交互 div（下标 0）
  assert.equal(snap.elements[0].parentIndex, null, '外层 div 是根');
  assert.equal(snap.elements[1].parentIndex, 0, '★ button 挂在可交互 div 下');
  assert.equal(snap.elements[2].parentIndex, null, 'form 不可交互 ⇒ 不是 parentIndex');

  // groups：form 落表（不占 e 编号）
  assert.ok(flatOk(snap.groups));
  assert.ok(snap.groups.length >= 1, 'form 应作为容器出现在 groups 里');
  assert.equal(snap.groups[0].tag, 'form');
  assert.equal(typeof snap.elements[2].groupIndex, 'number', 'input 的容器祖先是 form');
  // ⛔ 容器不在元素表里
  assert.ok(!snap.elements.some((e) => e.tag === 'form'), '⛔ 容器不占 e 编号');
});

test('LIVE-2 真跑 SNAPSHOT_SCRIPT：隐藏 / 屏幕外元素不进表（老契约不能破）', () => {
  const hidden = mkEl({ tag: 'button', text: '隐藏', cursor: 'pointer', visible: false, rect: { left: 0, top: 0, width: 10, height: 10 } });
  const offscreen = mkEl({ tag: 'button', text: '屏幕外', cursor: 'pointer', rect: { left: 3000, top: 3000, width: 10, height: 10 } });
  const ok = mkEl({ tag: 'button', text: '可见', rect: { left: 10, top: 10, width: 10, height: 10 } });
  const snap = runSnapshotScript([hidden, offscreen, ok]);
  assert.equal(snap.elements.length, 1);
  assert.equal(snap.elements[0].text, '可见');
  assert.equal(snap.elements[0].parentIndex, null);
});

test('LIVE-3 真跑 SNAPSHOT_SCRIPT 的输出能直接喂 buildSnapshotOutput（端到端形状对得上）', () => {
  const form = mkEl({ tag: 'form', rect: { left: 0, top: 0, width: 400, height: 200 } });
  const btn = mkEl({ tag: 'button', text: '登录', parent: form, rect: { left: 10, top: 10, width: 80, height: 30 } });
  const input = mkEl({ tag: 'input', parent: form, rect: { left: 10, top: 60, width: 200, height: 30 }, attrs: { placeholder: '邮箱' } });
  const snap = runSnapshotScript([form, btn, input]);

  const d = JSON.parse(buildSnapshotOutput({ tabId: 'live3', raw: snap }));
  assert.equal(d.tool, 'pc_browser_snapshot');
  assert.equal(d.elements.length, 2);
  assert.equal(d.page.total, 2);
  assert.equal(d.page.hasMore, false);
  assert.match(d.snapshotId, /^[0-9a-f]{12}$/);
  assert.ok(d.tree && Array.isArray(d.tree.roots));
  // 树的 ref 和元素表编号对齐
  const refs = [];
  const walk = (ns) => { for (const n of ns) { if (n.ref) refs.push(n.ref); walk(n.children); } };
  walk(d.tree.roots);
  assert.deepEqual(refs.sort(), ['e1', 'e2']);
  // 副作用：编号表已写下（act 能用）
  assert.equal(isFreshElementRef('live3', 'e1'), true);
});

test('LIVE-4 注入脚本仍是**只读**常量（⛔ 不碰 cookie/storage/网络）', () => {
  assert.equal(typeof SNAPSHOT_SCRIPT, 'string');
  assert.equal(typeof INTERACTIVE_COLLECTOR_JS, 'string');
  for (const banned of [
    'document.cookie', 'localStorage', 'sessionStorage', 'fetch(',
    'XMLHttpRequest', 'outerHTML', 'innerHTML =', '.click()', '.remove()',
  ]) {
    assert.ok(!SNAPSHOT_SCRIPT.includes(banned), `⛔ SNAPSHOT_SCRIPT 不该含 ${banned}`);
    assert.ok(!INTERACTIVE_COLLECTOR_JS.includes(banned), `⛔ 收集器不该含 ${banned}`);
  }
  // ⛔ 模板里不能有模型参数（那意味着参数会拼进 JS）
  assert.ok(!/\$\{(?!SNAPSHOT_LIMITS\.)/.test(INTERACTIVE_COLLECTOR_JS),
    '⛔ 收集器里只允许 ${SNAPSHOT_LIMITS.*} 这种常量插值');
});
