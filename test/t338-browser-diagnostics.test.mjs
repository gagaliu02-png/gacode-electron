// [T-338 Step1] PC 浏览器**加载诊断**单测 —— 「这个页面为什么打不开 / 白屏」
//
// ## 要解决的问题（当前完全做不到）
//   ① `did-fail-load` 全仓**一个都没监听** ⇒ 页面加载失败事后查不到；
//   ② `console-message` 只挂在**主窗口**上 ⇒ BrowserView 里页面报错收不到；
//   ③ HTTP 状态码（403/404/500）根本没记录；
//   ⇒ 白屏时 `pc_browser_snapshot` 回 `{text:"", elements:[]}`，模型看到一片空白，
//     无法判断是 404、超时、被墙、还是 JS 崩了。
//
// ## 契约（Step 1 只做诊断，不做语义树/分页/点击校验）
//   · 每条 tab 带一份 `diagnostics`（HTTP 状态码 / 主框架错误 / 子资源失败 / console / 加载态）；
//   · 内存上限**硬性生效**：console ≤ 50、failedLoads ≤ 20（超出丢最旧）；
//   · 导航换页 ⇒ **清空**旧诊断（否则会看到上一个页面的错误）；
//   · 对外给一句话结论 `summary`（模型不用自己推理）。
//
// ## 覆盖断言
//   T338-1  console 上限 50 条（超了丢最旧）
//   T338-2  failedLoads 上限 20 条（超了丢最旧）
//   T338-3  resetDiagnostics 真的清空（含 console / 失败 / 状态码 / 加载态）
//   T338-4  httpStatus=404 ⇒ summary 里出现 "404" 且 state=failed
//   T338-5  loadError 存在 ⇒ state='failed'
//   T338-6  正常加载 ⇒ state='ok'
//   T338-7  ⛔ -3 ERR_ABORTED **不**记成主框架失败（归类逻辑在池层，直接打）
//   T338-8  还在加载 ⇒ state='loading' 且 ok=false（「没打开」≠「打开了」）
//   T338-9  console 只收 warning/error（verbose/info 不占预算）
//   T338-10 输出瘦身：snapshot 带 ≤10 条；pc_browser_diagnose 带全量
//   T338-11 主进程**真的挂了**这些监听（静态断言 main.ts）
//   T338-12 没接线 / 无 tab ⇒ 明确 error（不假装「页面正常」）
//
// ⚠️ 本文件**不 import electron** —— `browser-views.ts` / `browser.ts` 里的 electron
//    都是 `import type`（类型剥离后消失）⇒ node --test 能直接加载。
//
// 运行: node --test test/t338-browser-diagnostics.test.mjs   (完全离线)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  BrowserViewPool,
  DIAGNOSTICS_LIMITS,
  emptyDiagnostics,
  diagnosticsState,
  summarizeDiagnostics,
  humanizeNetError,
  httpStatusPhrase,
  loadFailurePatch,
  consoleMessagePatch,
  isBenignLoadErrorCode,
  toDiagnosticsReport,
} = await import('../electron/browser-views.ts');

const {
  pcBrowserSnapshot,
  pcBrowserDiagnose,
  buildSnapshotOutput,
  compactDiagnosticsForSnapshot,
  setBrowserTabPool,
} = await import('../electron/client-tools/browser.ts');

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

/** 建一个池 + 一条 tab ⇒ `{ pool, tabId }` */
function makePool(tabId = 't1') {
  const pool = new BrowserViewPool(makeHost());
  pool.add(tabId, liveView(), { url: 'https://a.test/', origin: 'agent' });
  return { pool, tabId };
}

/** 灌 n 条 console（模拟大页面刷屏）。 */
function fillConsole(pool, tabId, n, level = 'error') {
  for (let i = 0; i < n; i += 1) {
    pool.appendDiagnostics(tabId, {
      console: { level, message: `boom-${i}`, line: i, source: 'https://a.test/app.js' },
    });
  }
}

/** 灌 n 条子资源失败。 */
function fillFailedLoads(pool, tabId, n) {
  for (let i = 0; i < n; i += 1) {
    pool.appendDiagnostics(tabId, {
      failedLoads: { url: `https://cdn.test/x${i}.png`, code: -2, desc: 'ERR_FAILED' },
    });
  }
}

// ===========================================================================
// T338-1 / T338-2 · 上限硬性生效（超出丢最旧）
// ===========================================================================

test('T338-1 console 上限 50 条（超了丢最旧）', () => {
  const { pool, tabId } = makePool();
  assert.equal(DIAGNOSTICS_LIMITS.CONSOLE, 50);

  fillConsole(pool, tabId, 120);
  const d = pool.getDiagnostics(tabId);
  assert.equal(d.console.length, 50, '⛔ 上限必须硬性生效（大页面刷屏不许把内存/上下文撑爆）');
  // 丢的是**最旧**的 ⇒ 留下的是最后 50 条
  assert.equal(d.console[0].message, 'boom-70');
  assert.equal(d.console[49].message, 'boom-119');
  assert.deepEqual(
    d.console.map((c) => c.message),
    Array.from({ length: 50 }, (_, i) => `boom-${70 + i}`),
    '留的必须正好是最后 50 条（顺序也不许乱）',
  );
});

test('T338-2 failedLoads 上限 20 条（超了丢最旧）', () => {
  const { pool, tabId } = makePool();
  assert.equal(DIAGNOSTICS_LIMITS.FAILED_LOADS, 20);

  fillFailedLoads(pool, tabId, 57);
  const d = pool.getDiagnostics(tabId);
  assert.equal(d.failedLoads.length, 20);
  assert.equal(d.failedLoads[0].url, 'https://cdn.test/x37.png');
  assert.equal(d.failedLoads[19].url, 'https://cdn.test/x56.png');
});

// ===========================================================================
// T338-3 · resetDiagnostics 真的清空
// ===========================================================================

test('T338-3 resetDiagnostics 清空所有诊断（不带上一层页面的错误）', () => {
  const { pool, tabId } = makePool();
  pool.appendDiagnostics(tabId, {
    httpStatus: 500,
    loadError: { code: -105, desc: 'ERR_NAME_NOT_RESOLVED', url: 'https://old.test/' },
    didFinishLoad: true,
    navStartedAt: 111,
    currentUrl: 'https://old.test/',
  });
  fillConsole(pool, tabId, 5);
  fillFailedLoads(pool, tabId, 3);
  assert.ok(pool.getDiagnostics(tabId).console.length === 5, '前置：确实写进去了');

  assert.equal(pool.resetDiagnostics(tabId, 'https://new.test/'), true);
  const d = pool.getDiagnostics(tabId);
  assert.equal(d.httpStatus, null, '状态码清空');
  assert.equal(d.loadError, null, '★ 主框架错误清空（否则新页面会带着旧 404）');
  assert.deepEqual(d.failedLoads, [], '子资源失败清空');
  assert.deepEqual(d.console, [], 'console 清空');
  assert.equal(d.didFinishLoad, false, '加载态回到 false');
  assert.equal(d.navStartedAt, null);
  assert.equal(d.currentUrl, 'https://new.test/', '新 URL 记下来');

  // tab 不存在 ⇒ 返回 false（不抛）
  assert.equal(pool.resetDiagnostics('nope'), false);
});

// ===========================================================================
// T338-4 / T338-5 / T338-6 / T338-8 · 三态判定 + summary
// ===========================================================================

test('T338-4 httpStatus=404 ⇒ state=failed 且 summary 里出现 "404"', () => {
  const diag = { ...emptyDiagnostics(), httpStatus: 404, didFinishLoad: true };
  assert.equal(diagnosticsState(diag), 'failed', '⚠️ httpStatus >= 400 也算 failed');

  const report = toDiagnosticsReport(diag, { url: 'https://a.test/x', now: 1000 });
  assert.equal(report.ok, false, 'ok=false（404 不是「正常打开」）');
  assert.equal(report.httpStatus, 404);
  assert.equal(report.load.state, 'failed');
  assert.match(report.summary, /404/, '★ summary 必须让模型一眼看见 404');
  assert.match(report.summary, /不存在/, 'summary 还要给一句人话原因');
  assert.equal(report.load.error, undefined, 'HTTP 失败 ≠ 主框架 net error（不带 error 字段）');

  // 403 走「防盗链 / 需要登录」那条人话
  const r403 = toDiagnosticsReport({ ...emptyDiagnostics(), httpStatus: 403, didFinishLoad: true });
  assert.equal(r403.load.state, 'failed');
  assert.match(r403.summary, /403/);
  assert.match(r403.summary, /防盗链|需要登录|被封/);

  // 500 也 failed
  assert.equal(diagnosticsState({ ...emptyDiagnostics(), httpStatus: 500, didFinishLoad: true }), 'failed');
});

test('T338-5 loadError 存在 ⇒ state=failed 且 summary 给网络人话', () => {
  const diag = {
    ...emptyDiagnostics(),
    loadError: { code: -105, desc: 'ERR_NAME_NOT_RESOLVED', url: 'https://typo.example/' },
    didFinishLoad: true, // 就算 did-finish-load 来过（错误页也触发），失败仍然优先
  };
  assert.equal(diagnosticsState(diag), 'failed', '★ loadError 优先级高于 didFinishLoad');

  const report = toDiagnosticsReport(diag, { url: 'https://typo.example/' });
  assert.equal(report.ok, false);
  assert.equal(report.load.state, 'failed');
  assert.equal(report.load.error.code, -105);
  assert.match(report.summary, /页面加载失败/);
  assert.match(report.summary, /域名解析失败/, '★ -105 要翻成「域名解析失败（可能被墙）」这种人话');
  assert.match(report.summary, /-105/, '原始 net error 也要留着（排查用）');
});

test('T338-6 正常加载 ⇒ state=ok', () => {
  const diag = { ...emptyDiagnostics(), httpStatus: 200, didFinishLoad: true, currentUrl: 'https://a.test/' };
  assert.equal(diagnosticsState(diag), 'ok');

  const report = toDiagnosticsReport(diag, { url: 'https://a.test/' });
  assert.equal(report.ok, true);
  assert.equal(report.load.state, 'ok');
  assert.deepEqual(report.console, []);
  assert.deepEqual(report.failedLoads, []);
  assert.match(report.summary, /页面正常加载/);
  assert.match(report.summary, /HTTP 200/);
});

test('T338-8 还在加载 ⇒ state=loading 且 ok=false', () => {
  const diag = { ...emptyDiagnostics(), navStartedAt: 1_000 };
  assert.equal(diagnosticsState(diag), 'loading');

  const report = toDiagnosticsReport(diag, { now: 6_000 });
  assert.equal(report.ok, false, '★ 还在加载算「没打开」（模型要分清这两件事）');
  assert.equal(report.load.state, 'loading');
  assert.match(report.summary, /仍在加载/);
  assert.match(report.summary, /5 秒/, '要说清等了多久（判断「是不是卡死」）');
});

test('T338-6b 加载完但 console 有错 ⇒ state=ok 但 summary 点明白屏风险', () => {
  const diag = {
    ...emptyDiagnostics(),
    httpStatus: 200,
    didFinishLoad: true,
    console: [
      { level: 'warning', message: 'deprecated api', line: 1, source: 'a.js' },
      { level: 'error', message: 'Uncaught ReferenceError: x is not defined', line: 42, source: 'app.js' },
    ],
  };
  // ⚠️ 口径：HTTP 正常 + 加载完 ⇒ state 仍是 ok（页面确实打开了），但 summary 必须点出白屏风险
  assert.equal(diagnosticsState(diag), 'ok');
  const report = toDiagnosticsReport(diag);
  assert.match(report.summary, /1 条错误/, '只数 error，不数 warning');
  assert.match(report.summary, /ReferenceError/, '首条错误要露出来（模型据此判断是不是 JS 崩了）');
});

test('T338-6c 加载完但子资源挂了 ⇒ summary 点出缺图/样式', () => {
  const diag = {
    ...emptyDiagnostics(),
    httpStatus: 200,
    didFinishLoad: true,
    failedLoads: [{ url: 'https://cdn.test/a.png', code: -2, desc: 'ERR_FAILED' }],
  };
  const report = toDiagnosticsReport(diag);
  assert.match(report.summary, /子资源/);
  assert.match(report.summary, /a\.png/);
});

// ===========================================================================
// T338-7 · ⛔ -3 ERR_ABORTED 不算失败
// ===========================================================================

test('T338-7 -3 ERR_ABORTED 不记成失败（否则每次正常导航都误报）', () => {
  assert.equal(isBenignLoadErrorCode(-3), true);
  assert.equal(isBenignLoadErrorCode(-105), false);

  // 主框架被中断（用户点了别的链接 / 被重定向）⇒ **忽略**
  assert.equal(
    loadFailurePatch({ errorCode: -3, errorDescription: 'ERR_ABORTED', validatedURL: 'https://a.test/', isMainFrame: true }),
    null,
    '⛔ -3 主框架不许记成 loadError',
  );
  // 子资源被中断 ⇒ 同样忽略（不然 failedLoads 会被一堆 -3 刷满）
  assert.equal(
    loadFailurePatch({ errorCode: -3, errorDescription: 'ERR_ABORTED', validatedURL: 'https://cdn/x.png', isMainFrame: false }),
    null,
    '⛔ -3 子资源也不许记',
  );

  // 真实失败照常归类
  assert.deepEqual(
    loadFailurePatch({ errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', validatedURL: 'https://x.test/', isMainFrame: true }),
    { loadError: { code: -105, desc: 'ERR_NAME_NOT_RESOLVED', url: 'https://x.test/' } },
  );
  assert.deepEqual(
    loadFailurePatch({ errorCode: -2, errorDescription: 'ERR_FAILED', validatedURL: 'https://cdn/x.png', isMainFrame: false }),
    { failedLoads: { url: 'https://cdn/x.png', code: -2, desc: 'ERR_FAILED' } },
  );

  // 池层跑一遍：-3 走完整链路后诊断仍然是「干净」的
  const { pool, tabId } = makePool();
  pool.appendDiagnostics(tabId, { didFinishLoad: true });
  const patch = loadFailurePatch({ errorCode: -3, errorDescription: 'ERR_ABORTED', validatedURL: 'https://a.test/', isMainFrame: true });
  if (patch) pool.appendDiagnostics(tabId, patch);
  const d = pool.getDiagnostics(tabId);
  assert.equal(d.loadError, null, '★ -3 之后不许出现 loadError');
  assert.equal(d.failedLoads.length, 0);
  assert.equal(diagnosticsState(d), 'ok', '★ 正常中断后页面仍然是 ok');
});

// ===========================================================================
// T338-9 · console 只收 warning / error
// ===========================================================================

test('T338-9 console 只收 warning（2）/ error（3），verbose / info 不占预算', () => {
  assert.equal(consoleMessagePatch({ level: 0, message: 'v', line: 1, sourceId: 'a' }), null, 'verbose 不收');
  assert.equal(consoleMessagePatch({ level: 1, message: 'i', line: 1, sourceId: 'a' }), null, 'info 不收');

  const warn = consoleMessagePatch({ level: 2, message: 'w', line: 3, sourceId: 'a.js' });
  assert.deepEqual(warn, { console: { level: 'warning', message: 'w', line: 3, source: 'a.js' } });
  const err = consoleMessagePatch({ level: 3, message: 'e', line: 4, sourceId: 'b.js' });
  assert.deepEqual(err, { console: { level: 'error', message: 'e', line: 4, source: 'b.js' } });

  // 长消息 / 长 source 截断（防大页面撑爆）
  const long = consoleMessagePatch({ level: 3, message: 'x'.repeat(5000), line: 0, sourceId: 'y'.repeat(5000) });
  assert.equal(long.console.message.length, DIAGNOSTICS_LIMITS.MESSAGE_CHARS);
  assert.equal(long.console.source.length, DIAGNOSTICS_LIMITS.SOURCE_CHARS);
});

// ===========================================================================
// T338-10 · 两条出口的体积：snapshot ≤10 条，diagnose 全量
// ===========================================================================

test('T338-10 snapshot 带 ≤10 条诊断；pc_browser_diagnose 带全量', async () => {
  const { pool, tabId } = makePool();
  pool.appendDiagnostics(tabId, { httpStatus: 403, didFinishLoad: true });
  fillConsole(pool, tabId, 40);
  fillFailedLoads(pool, tabId, 25);
  const report = pool.buildDiagnosticsReport(tabId);
  assert.equal(report.console.length, 50 - 10, '前置：池里 40 条 console（没到 50 上限）');

  // ① snapshot 的瘦身版
  const compact = compactDiagnosticsForSnapshot(report, 0);
  assert.equal(compact.console.length, 10, '★ console 最多带 10 条（控制体积）');
  assert.equal(compact.failedLoads.length, 10, '★ failedLoads 最多带 10 条');
  assert.equal(compact.ok, false);
  assert.equal(compact.httpStatus, 403);
  assert.match(compact.summary, /403/, '结论必须带着走');
  assert.match(String(compact.more || ''), /pc_browser_diagnose/, '要告诉模型全量去哪儿拿');

  // 降级到 level 1 / 2 体积更小（总量兜底用）
  assert.equal(compactDiagnosticsForSnapshot(report, 1).console.length, 3);
  assert.equal(compactDiagnosticsForSnapshot(report, 1).failedLoads, undefined);
  assert.equal(compactDiagnosticsForSnapshot(report, 2).console, undefined);
  assert.equal(!!compactDiagnosticsForSnapshot(report, 2).summary, true, '⛔ 结论任何时候都不砍');

  // ② snapshot 输出里真的带上去了，且 stdout 不超 12KB
  const out = buildSnapshotOutput({
    tabId,
    raw: { title: 'T', url: 'https://a.test/', text: '', elements: [] },
    diagnostics: report,
  });
  const parsed = JSON.parse(out);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 12 * 1024, '⛔ 加诊断后仍不许超 12KB');
  assert.equal(parsed.diagnostics.console.length, 10);
  assert.equal(parsed.diagnostics.failedLoads.length, 10);

  // ③ pc_browser_diagnose ⇒ 全量（50 / 20 上限内的全部）
  setBrowserTabPool({
    open: async () => ({ tabId, title: '' }),
    entries: () => new Map([[tabId, { view: { webContents: { isDestroyed: () => false } }, url: 'https://a.test/', createdAt: 1 }]]),
    evalInTab: async () => ({}),
    diagnostics: (id) => pool.buildDiagnosticsReport(id),
  });
  try {
    const res = await pcBrowserDiagnose({}, { sessionId: null });
    assert.equal(res.status, 'ok');
    const full = JSON.parse(res.stdout);
    assert.equal(full.tool, 'pc_browser_diagnose');
    assert.equal(full.console.length, 40, '★ diagnose 不受 10 条限制（池里 40 条全给）');
    assert.equal(full.failedLoads.length, 20, '★ 受池层 20 条上限约束');
    assert.match(full.summary, /403/);
    assert.equal(full.ok, false);
    assert.ok(full.hint, '要给一句「接下来怎么办」');

    // snapshot 端到端也带上诊断
    setBrowserTabPool({
      open: async () => ({ tabId, title: '' }),
      entries: () => new Map([[tabId, { view: { webContents: { isDestroyed: () => false } }, url: 'https://a.test/', createdAt: 1 }]]),
      evalInTab: async () => ({ title: 'T', url: 'https://a.test/', text: '', elements: [] }),
      diagnostics: (id) => pool.buildDiagnosticsReport(id),
    });
    const snap = await pcBrowserSnapshot({}, { sessionId: null });
    assert.equal(snap.status, 'ok');
    const snapJson = JSON.parse(snap.stdout);
    assert.ok(snapJson.diagnostics, '★ 白屏时 snapshot 必须带诊断（否则模型只看到一片空白）');
    assert.equal(snapJson.diagnostics.console.length, 10);
    assert.match(snapJson.diagnostics.summary, /403/);
  } finally {
    setBrowserTabPool(null);
  }
});

// ===========================================================================
// T338-12 · 没接线 / 无 tab ⇒ 明确 error（不假装正常）
// ===========================================================================

test('T338-12 没接线 / 无 tab ⇒ 明确 error（绝不假装「页面正常」）', async () => {
  setBrowserTabPool(null);
  const noPool = await pcBrowserDiagnose({}, { sessionId: null });
  assert.equal(noPool.status, 'error');
  assert.match(noPool.error, /还没接线/);

  // 老主进程：池在，但**没有 `diagnostics` 成员** ⇒ 如实说不支持
  setBrowserTabPool({
    open: async () => ({ tabId: 't', title: '' }),
    entries: () => new Map([['t', { view: { webContents: { isDestroyed: () => false } }, url: 'https://a.test/', createdAt: 1 }]]),
    evalInTab: async () => ({}),
  });
  try {
    const res = await pcBrowserDiagnose({}, { sessionId: null });
    assert.equal(res.status, 'error');
    assert.match(res.error, /不提供加载诊断/);

    // 老主进程的 snapshot 里**不出现** diagnostics 键（不编一份「正常」）
    const snap = await pcBrowserSnapshot({}, { sessionId: null });
    assert.equal(snap.status, 'ok');
    assert.equal(JSON.parse(snap.stdout).diagnostics, undefined, '⛔ 读不到诊断就不塞这个键');
  } finally {
    setBrowserTabPool(null);
  }

  // 池接线了但 tab 已经被关 ⇒ 明确报「没有可诊断的页面」
  setBrowserTabPool({
    open: async () => ({ tabId: 't', title: '' }),
    entries: () => new Map(),
    evalInTab: async () => ({}),
    diagnostics: () => null,
  });
  try {
    const res = await pcBrowserDiagnose({ tabId: 'gone' }, { sessionId: null });
    assert.equal(res.status, 'error');
    assert.match(res.error, /没有可诊断的浏览器页面/);
  } finally {
    setBrowserTabPool(null);
  }
});

// ===========================================================================
// T338-11 · 主进程真的挂了这些监听（静态断言）
// ===========================================================================

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN_TS = path.join(HERE, '..', 'electron', 'main.ts');

test('T338-11 main.ts 真的监听 did-fail-load / console-message / did-navigate / did-*', () => {
  const src = fs.readFileSync(MAIN_TS, 'utf8');

  // 抠出挂诊断的那个函数块（防止断言跑到别的地方去）
  const fnStart = src.indexOf('function attachTabDiagnostics(');
  assert.ok(fnStart > 0, '没找到 attachTabDiagnostics —— 抗白屏的诊断监听可能被删了');
  // 取到下一个顶层 `}` 为止（函数体长度足够）
  const fnBody = src.slice(fnStart, fnStart + 4000);

  assert.match(fnBody, /did-fail-load/, '★ 必须监听 did-fail-load（之前全仓一个都没有）');
  assert.match(fnBody, /console-message/, '★ 必须监听 BrowserView 的 console-message（之前只挂在主窗口）');
  assert.match(fnBody, /did-navigate/, '要拿 HTTP 状态码');
  assert.match(fnBody, /did-start-loading/, '要记导航开始时间（判断「还在加载」）');
  assert.match(fnBody, /did-finish-load/, '要记加载完成');
  assert.match(fnBody, /loadFailurePatch/, '失败归类要走池层纯函数（-3 跳过那条）');
  assert.match(fnBody, /consoleMessagePatch/, 'console 归类要走池层纯函数');

  // 必须在 add 之后、且每条 tab 只挂一次（openBrowserTab 里唯一调用点）
  const calls = src.split('attachTabDiagnostics(').length - 1;
  assert.equal(calls, 2, 'attachTabDiagnostics 应只有「定义 + 调用」两处（⛔ 不许重复挂）');
});

test('T338-11b main.ts 把 diagnostics 接进池适配器（方案 A）', () => {
  const src = fs.readFileSync(MAIN_TS, 'utf8');
  const idx = src.indexOf('setBrowserTabPool({');
  assert.ok(idx > 0);
  const block = src.slice(idx, idx + 4000);
  assert.match(block, /diagnostics:\s*\(tabId/, '★ setBrowserTabPool 里必须接线 diagnostics');
  assert.match(block, /buildDiagnosticsReport/, '要读池里那份诊断');
});

// ===========================================================================
// 附 · 辅助函数单测（人话表）
// ===========================================================================

test('T338-A humanizeNetError / httpStatusPhrase 覆盖常见码', () => {
  assert.match(humanizeNetError(-105, 'ERR_NAME_NOT_RESOLVED'), /域名解析失败/);
  assert.match(humanizeNetError(-101, 'ERR_CONNECTION_RESET'), /被墙|重置/);
  assert.match(humanizeNetError(-7, 'ERR_TIMED_OUT'), /超时/);
  assert.match(humanizeNetError(-999, 'ERR_WEIRD'), /ERR_WEIRD/, '认不出来就回原描述');

  assert.match(httpStatusPhrase(403), /防盗链|需要登录/);
  assert.match(httpStatusPhrase(404), /不存在/);
  assert.match(httpStatusPhrase(502), /上游/);
  assert.match(httpStatusPhrase(511), /服务器错误|请求被拒绝/);
});

test('T338-B getDiagnostics 返回副本（外部改不动池）', () => {
  const { pool, tabId } = makePool();
  fillConsole(pool, tabId, 2);
  const a = pool.getDiagnostics(tabId);
  a.console.push({ level: 'error', message: 'injected', line: 0, source: '' });
  a.console[0].message = 'mutated';
  const b = pool.getDiagnostics(tabId);
  assert.equal(b.console.length, 2, '★ 外部 push 不该影响池');
  assert.notEqual(b.console[0].message, 'mutated', '★ 外部改对象不该影响池');
  assert.equal(pool.getDiagnostics('nope'), null, 'tab 不存在 ⇒ null（不造假诊断）');
});

test('T338-C appendDiagnostics 对已关掉的 tab 静默返回 false（不抛）', () => {
  const { pool } = makePool();
  assert.equal(pool.appendDiagnostics('nope', { httpStatus: 500 }), false);
  assert.equal(pool.appendDiagnostics('nope', { console: { level: 'error', message: 'x', line: 0, source: '' } }), false);
});

test('T338-D 非 HTTP 导航的状态码归一成 null（不装成真实状态码）', () => {
  const { pool, tabId } = makePool();
  pool.appendDiagnostics(tabId, { httpStatus: -1 });
  assert.equal(pool.getDiagnostics(tabId).httpStatus, null, '-1（非 HTTP 导航）⇒ null');
  pool.appendDiagnostics(tabId, { httpStatus: 0 });
  assert.equal(pool.getDiagnostics(tabId).httpStatus, null, '0 ⇒ null');
  pool.appendDiagnostics(tabId, { httpStatus: 204 });
  assert.equal(pool.getDiagnostics(tabId).httpStatus, 204, '真实状态码原样留');
});
