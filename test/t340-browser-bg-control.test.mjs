// [T-340-pc] PC 浏览器「后台操控不抢焦点」单测
//
// ## 要解决的问题
//   ① `activeTabId` 原来是**池级单值** ⇒ A 会话的 dock/park/focus 会把 B 会话的
//      "当前标签"挤掉 ⇒ agent 兜底选 tab 时串台；
//   ② agent 每次截图 / 注入输入前都 `activate`（= 停靠 + 置顶 + `webContents.focus()`）
//      ⇒ 把用户的窗口顶到前台，用户正在别的应用里打字时被打断。
//
// ## 真机实测结论（2026-12-08 探针，别推翻）
//   把 BrowserView 停泊到 x=-1100（用户看不见）后：
//     capturePage()                → 1800×1200  ✅ 正常出图
//     CDP Input.dispatchKeyEvent   → 收到 ["a"]  ✅ 无需焦点
//     sendInputEvent               → 收到 ["b"]  ✅ 无需焦点
//   ⇒ 抢焦点对截图/输入**毫无帮助**（MiniMax 那套渲染租约是因为它们用 `<webview>` guest
//     被 Electron 限制；我们用 `BrowserView`，没有这个限制）。
//
// ## 覆盖断言
//   BG-1  per-scope active 隔离：setActiveTab(A, scopeA) ⇒ getActiveTabId(scopeB) === null
//   BG-2  A scope dock 不影响 B scope 的 active
//   BG-3  destroy(tabA) 只清 scopeA 的 active，scopeB 不变
//   BG-4  不传 scope 的旧调用 ⇒ 落在 DEFAULT_SCOPE（向后兼容）
//   BG-5  静态断言：`electron/main.ts` 的 `capture:` 实现里**不再**出现
//         `activate(` / `setTopBrowserView` / `.focus(`（防止以后被人加回去）
//   BG-6  静态断言：`input:` 实现里同样不抢焦点（T-340-pc 第 4 步）
//   BG-7  park / forget 也按 scope 清（不只 destroy）
//
// ⚠️ 本文件**不 import electron** —— `browser-views.ts` 只 `import type`（被剥掉）
//    ⇒ node --test 能直接加载。池用假对象注入，不起真窗口。
//
// 运行: node --test test/t340-browser-bg-control.test.mjs   (完全离线)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  BrowserViewPool,
  DEFAULT_SCOPE,
  sessionScope,
} = await import('../electron/browser-views.ts');

// ── 假宿主 / 假 view（跟 t339-browser-scope.test.mjs 同款写法）────────────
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

const SCOPE_A = sessionScope('S1');
const SCOPE_B = sessionScope('S2');

// ===========================================================================
// BG-1 · per-scope active 隔离
// ===========================================================================

test('BG-1 setActiveTab(A, scopeA) ⇒ 只有 scopeA 的 active 是 A', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', SCOPE_A, 'https://a1.test/');
  openIn(pool, 'b1', SCOPE_B, 'https://b1.test/');

  pool.setActiveTab('a1', SCOPE_A);
  assert.equal(pool.getActiveTabId(SCOPE_A), 'a1', 'scopeA 的 active = a1');
  assert.equal(pool.getActiveTabId(SCOPE_B), null, '★ scopeB 仍是 null（没被 A 挤掉）');

  // B 自己切 ⇒ 两边各记各的，互不影响
  pool.setActiveTab('b1', SCOPE_B);
  assert.equal(pool.getActiveTabId(SCOPE_A), 'a1');
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1');

  // B 清掉自己的 active ⇒ A 不受影响
  pool.setActiveTab(null, SCOPE_B);
  assert.equal(pool.getActiveTabId(SCOPE_B), null);
  assert.equal(pool.getActiveTabId(SCOPE_A), 'a1', '★ 清 B 不许误伤 A');

  // list 的 active 标记也按**条目自己的 scope** 比
  const rows = new Map(pool.list().map((t) => [t.tabId, t]));
  assert.equal(rows.get('a1').active, true, 'scopeA 里 a1 是 active');
  assert.equal(rows.get('b1').active, false, '★ scopeB 里 b1 不是 active（池级单值会误判）');
});

test('BG-1b setActiveTab 不存在的 tab ⇒ 静默忽略（不建脏格）', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', SCOPE_A);
  pool.setActiveTab('nope', SCOPE_A);
  assert.equal(pool.getActiveTabId(SCOPE_A), null);
  assert.equal(pool.getActiveTabId(SCOPE_B), null);
});

// ===========================================================================
// BG-2 · A scope dock 不影响 B scope 的 active
// ===========================================================================

test('BG-2 A scope dock / park 不影响 B scope 的 active', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', SCOPE_A);
  openIn(pool, 'b1', SCOPE_B);
  pool.setContentRect(RECT_A, SCOPE_A);
  pool.setContentRect(RECT_B, SCOPE_B);

  // B 先有 active（dock 会记 active）
  assert.equal(pool.dock('b1'), true);
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1');

  // A dock 自己的 tab ⇒ 只改 scopeA 那一格
  assert.equal(pool.dock('a1'), true);
  assert.equal(pool.getActiveTabId(SCOPE_A), 'a1');
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1', '★ A dock 不许挤掉 B 的 active');

  // A 被停泊（用户关掉 A 的面板）⇒ 只清 scopeA
  pool.park('a1');
  assert.equal(pool.getActiveTabId(SCOPE_A), null);
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1', '★ A park 不许清 B 的 active');

  // A 整个 scope 被停掉（parkScope）⇒ B 依旧
  pool.setContentRect(null, SCOPE_A);
  assert.equal(pool.get('b1').docked, true);
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1');
});

// ===========================================================================
// BG-3 / BG-7 · destroy / forget 只清自己 scope 的 active
// ===========================================================================

test('BG-3 destroy(tabA) 只清 scopeA 的 active，scopeB 不变', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', SCOPE_A);
  openIn(pool, 'b1', SCOPE_B);
  pool.setActiveTab('a1', SCOPE_A);
  pool.setActiveTab('b1', SCOPE_B);
  assert.equal(pool.getActiveTabId(SCOPE_A), 'a1');
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1');

  assert.equal(pool.destroy('a1'), true);
  assert.equal(pool.getActiveTabId(SCOPE_A), null, 'scopeA 的 active 跟着清');
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1', '★ scopeB 的 active 不许被牵连');

  // destroyScope 同理（走的是 destroy）
  assert.equal(pool.destroyScope(SCOPE_B), 1);
  assert.equal(pool.getActiveTabId(SCOPE_B), null);
});

test('BG-7 forget(tabA) 只清 scopeA 的 active（webContents 自己销毁那条路）', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'a1', SCOPE_A);
  openIn(pool, 'b1', SCOPE_B);
  pool.setActiveTab('a1', SCOPE_A);
  pool.setActiveTab('b1', SCOPE_B);

  assert.equal(pool.forget('a1'), true);
  assert.equal(pool.getActiveTabId(SCOPE_A), null);
  assert.equal(pool.getActiveTabId(SCOPE_B), 'b1', '★ scopeB 不受影响');

  // 全清时两张表都清干净（没有残留脏值）
  pool.destroyAll();
  assert.equal(pool.getActiveTabId(SCOPE_B), null);
  assert.equal(pool.getActiveTabId(DEFAULT_SCOPE), null);
});

// ===========================================================================
// BG-4 · 不传 scope ⇒ DEFAULT_SCOPE（向后兼容）
// ===========================================================================

test('BG-4 不传 scope 的旧调用 ⇒ 落在 DEFAULT_SCOPE', () => {
  const pool = new BrowserViewPool(makeHost());
  openIn(pool, 'd1', undefined, 'https://d1.test/'); // opts.scope 缺省 ⇒ drawer
  assert.equal(pool.get('d1').scope, DEFAULT_SCOPE);

  pool.setActiveTab('d1'); // 老签名：不传 scope
  assert.equal(pool.getActiveTabId(), 'd1', '不传 scope 读默认 scope 那一格');
  assert.equal(pool.getActiveTabId(DEFAULT_SCOPE), 'd1', '两边必须是同一格');

  // 老签名清 active ⇒ 也清默认 scope
  pool.setActiveTab(null);
  assert.equal(pool.getActiveTabId(), null);
  assert.equal(pool.getActiveTabId(DEFAULT_SCOPE), null);

  // 归一化：空串 / 空白 ⇒ 默认 scope（不建第二格）
  pool.setActiveTab('d1');
  assert.equal(pool.getActiveTabId(''), 'd1');
  assert.equal(pool.getActiveTabId('   '), 'd1');

  // 会话 scope 与默认 scope 互相独立
  openIn(pool, 's1', SCOPE_A);
  pool.setActiveTab('s1', SCOPE_A);
  assert.equal(pool.getActiveTabId(SCOPE_A), 's1');
  assert.equal(pool.getActiveTabId(), 'd1', '★ 会话的 active 不许覆盖抽屉的');
});

// ===========================================================================
// BG-5 / BG-6 · 静态断言：主进程 capture / input 不许再抢焦点
// ===========================================================================

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_TS = path.join(HERE, '..', 'electron', 'main.ts');

/**
 * 从源码里抠出 `key:` 那个**对象字面量属性**的完整实现块（按花括号配平）。
 *
 * @param src 整个文件源码
 * @param key 属性名（如 `'capture'`）
 * @returns 该属性的源码片段（不含外层逗号）
 */
function extractPropertyBlock(src, key) {
  const re = new RegExp(`\\n\\s*${key}:\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{`);
  const m = re.exec(src);
  assert.ok(m, `没找到 main.ts 里的 \`${key}:\` 实现 —— 属性可能被改名/删了`);
  const start = m.index;
  const braceStart = src.indexOf('{', start + m[0].length - 1);
  let depth = 0;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`\`${key}:\` 的块没配平（源码被截断了？）`);
}

test('BG-5 ⛔ capture 实现里不再 activate / setTopBrowserView / .focus(', () => {
  const src = fs.readFileSync(MAIN_TS, 'utf8');
  const block = extractPropertyBlock(src, 'capture');

  // 先确认抠对了块（防止正则漂到别处去 ⇒ 断言变成永远真）
  assert.match(block, /capturePage\(/, '抠出来的块必须真的在截图');
  assert.match(block, /已关闭/, '块里应有「tab 已关闭」的护栏');

  assert.ok(!/\.activate\s*\(/.test(block), '⛔ [T-340-pc] capture 里不许再 activate（抢用户焦点）');
  assert.ok(!/setTopBrowserView/.test(block), '⛔ [T-340-pc] capture 里不许再 setTopBrowserView');
  assert.ok(!/\.focus\s*\(/.test(block), '⛔ [T-340-pc] capture 里不许再 focus');
  assert.ok(!/browserPool\.focus/.test(block), '⛔ [T-340-pc] capture 里不许再 browserPool.focus');
});

test('BG-6 ⛔ input 实现里不抢焦点（停泊状态下 sendInputEvent 照样打中）', () => {
  const src = fs.readFileSync(MAIN_TS, 'utf8');
  const block = extractPropertyBlock(src, 'input');
  assert.match(block, /sendInputEvent/, '抠出来的块必须真的在注入输入');

  assert.ok(!/setTopBrowserView/.test(block), '⛔ [T-340-pc] input 里不许 setTopBrowserView');
  assert.ok(!/\.focus\s*\(/.test(block), '⛔ [T-340-pc] input 里不许 focus');
});

test('BG-5b 端侧工具里不再有写前 activate 调用（三处已删）', () => {
  const tools = fs.readFileSync(path.join(HERE, '..', 'electron', 'client-tools', 'browser.ts'), 'utf8');
  // ⚠️ `activate?(tabId: string): boolean;` 这条**接口声明**保留（向后兼容老池），
  //    但不许再有 `pool.activate?.(...)` 这种**调用**。
  assert.ok(!/pool\.activate\?\.\(/.test(tools), '⛔ [T-340-pc] 端侧不许再调 pool.activate');
  assert.ok(/activate\?\(tabId: string\)/.test(tools), '接口声明保留（兼容老池），别删');
});
