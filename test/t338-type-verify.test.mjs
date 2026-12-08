// [2026-12-07 · T-338] pc_browser_act **type 落地校验**单测
//
// ## 为什么要测
//
// 旧版 type 分支发完 char 事件就报「已输入 N 个字符」—— 字到底进没进输入框**完全不知道**
// （disabled / 没聚焦成功 / 自定义输入组件 / 输入法拦截 都会静默假成功）。
//
// ## 覆盖断言
//
//   TV-1   注入前 disabled            ⇒ 报错，且**一个 char 事件都没注入**
//   TV-2   注入前 readonly            ⇒ 报错，不注入
//   TV-3   注入前不是可输入元素       ⇒ 报错，不注入（错误信息带命中的标签）
//   TV-4   正常输入 before='' → 'hi'  ⇒ ok + verified:true + 值证据
//   TV-5   注入后值没变               ⇒ 报错「没有落地」（带当前焦点元素）
//   TV-6   值变了但不含输入文本       ⇒ 报错「输入内容异常」
//   TV-7   注入前后两个脚本**都**清 data-gacode-probe 标记
//   TV-8   探针不可用                 ⇒ 不误报，如实 verified:false（兼容老假池）
//   TV-9   注入后按标记找不回元素     ⇒ 不误报，如实 verified:false
//   TV-10  探针回报该坐标上没有元素   ⇒ 报错，不注入
//   TV-11  注入抛异常                 ⇒ 照样跑读回脚本清标记，最终报错
//   TV-12  掩码/格式化输入框          ⇒ 顺序子序列命中，不误报
//   TV-13  **真实执行**注入脚本（node:vm + 最小 DOM）：值真落地 + 标记清干净
//   TV-14  **真实执行**：disabled 早退路径也清标记
//   TV-15  **真实执行**：contenteditable 读 textContent
//   TV-16  **真实执行**：残留的旧标记被扫掉
//
// ⚠️ 不 import electron —— browser.ts 里 electron 是 `import type`，node 可直接加载。

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const {
  pcBrowserAct,
  setBrowserTabPool,
  buildTypeProbeBeforeScript,
  buildTypeProbeAfterScript,
} = await import('../electron/client-tools/browser.ts');

const POS = { found: true, x: 100, y: 200, tag: 'input', text: '' };
const entries = () => new Map([
  ['t', { view: { webContents: { isDestroyed: () => false } }, url: 'https://x/', createdAt: 1 }],
]);
const reset = () => setBrowserTabPool(null);

/** 按脚本里的固定标识分流：基线探针 / 读回探针 / 坐标定位。 */
function installProbePool({ before, after, pos = POS, inputThrows = false }) {
  const calls = { scripts: [], inputs: [], beforeScripts: [], afterScripts: [] };
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries,
    evalInTab: async (_tabId, script) => {
      calls.scripts.push(script);
      if (script.includes('gacode:type-probe:before')) { calls.beforeScripts.push(script); return before; }
      if (script.includes('gacode:type-probe:after')) { calls.afterScripts.push(script); return after; }
      return pos;
    },
    input: (_tabId, ev) => {
      if (inputThrows) throw new Error('sendInputEvent 炸了');
      calls.inputs.push(ev);
    },
  });
  return calls;
}

const charEvents = (calls) => calls.inputs.filter((i) => i.type === 'char');
/** 一条「可输入、没禁用、值是 X」的基线探针结果。 */
const okBefore = (over = {}) => ({
  ok: true, editable: true, tag: 'input', disabled: false, readOnly: false, before: '', marker: 'm1', ...over,
});

// ===========================================================================
// TV-1 / TV-2 / TV-3 · 注入前预检：不可输入 ⇒ 报错且**绝不注入**
// ===========================================================================

test('TV-1 目标 input 是 disabled ⇒ 报错，且一个 char 事件都没注入', async () => {
  const calls = installProbePool({
    before: okBefore({ disabled: true }),
    after: { found: true, after: '', activeTag: 'body' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hello' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /禁用状态（disabled）/);
  assert.match(r.error, /前置条件/);
  assert.equal(charEvents(calls).length, 0, '★ 预检不过 ⇒ 绝不注入任何 char 事件');
  assert.equal(calls.inputs.length, 0, '连聚焦点击都不发');
  assert.equal(calls.afterScripts.length, 1, '★ 早退也要跑读回脚本 —— 它负责清标记');
  reset();
});

test('TV-2 目标 input 是 readonly ⇒ 报错，不注入', async () => {
  const calls = installProbePool({
    before: okBefore({ readOnly: true }),
    after: { found: true, after: '', activeTag: 'input' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hello' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /只读（readonly）/);
  assert.equal(charEvents(calls).length, 0);
  assert.equal(calls.afterScripts.length, 1, '★ 早退也要清标记');
  reset();
});

test('TV-3 目标位置不是可输入元素（点偏了）⇒ 报错，不注入', async () => {
  const calls = installProbePool({
    before: okBefore({ editable: false, tag: 'label' }),
    after: { found: true, after: '', activeTag: 'body' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hello' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /不是可输入元素（命中的是 <label>）/);
  assert.match(r.error, /pc_browser_snapshot/);
  assert.equal(charEvents(calls).length, 0);
  assert.equal(calls.afterScripts.length, 1, '★ 早退也要清标记');
  reset();
});

// ===========================================================================
// TV-4 · 正常输入 ⇒ ok + verified:true + 值证据
// ===========================================================================

test("TV-4 正常输入：before='' → after='hi' ⇒ ok + verified:true + 值证据", async () => {
  const calls = installProbePool({
    before: okBefore({ marker: 'm4' }),
    after: { found: true, after: 'hi', activeTag: 'input' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hi' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, true, '★ 真的落地了才 verified');
  assert.equal(out.chars, 2);
  assert.equal(out.valueBefore, '');
  assert.equal(out.valueAfter, 'hi');
  assert.match(out.message, /已输入 2 个字符（目标框值已从空变为「hi」）/);

  assert.deepEqual(charEvents(calls).map((c) => c.key), ['h', 'i'], '逐字符 trusted 注入');
  assert.equal(calls.beforeScripts.length, 1, '注入前必须先记基线');
  assert.equal(calls.afterScripts.length, 1, '注入后必须读回');
  assert.ok(calls.afterScripts[0].includes('"m4"'), '★ 读回脚本要带上注入前打的那条标记');
  reset();
});

// ===========================================================================
// TV-5 / TV-6 · 注入后判定：没落地 / 内容异常
// ===========================================================================

test('TV-5 注入后值没变（after === before）⇒ 报错「没有落地」，带当前焦点元素', async () => {
  const calls = installProbePool({
    before: okBefore({ before: 'abc' }),
    after: { found: true, after: 'abc', activeTag: 'body' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hello' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /没有落地/);
  assert.match(r.error, /当前焦点在 <body>/);
  assert.match(r.error, /没聚焦成功|输入法拦截/);
  assert.equal(charEvents(calls).length, 5, '预检过了 ⇒ 注入照常发生（问题出在落地，不是被拦住）');
  reset();
});

test('TV-6 值变了但不含输入文本 ⇒ 报错「输入内容异常」', async () => {
  const calls = installProbePool({
    before: okBefore({ before: 'abc' }),
    after: { found: true, after: 'abcXYZ', activeTag: 'input' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hello' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /输入内容异常/);
  assert.match(r.error, /「abcXYZ」/);
  assert.match(r.error, /「hello」/);
  reset();
});

// ===========================================================================
// TV-7 · 标记清理（脚本层）
// ===========================================================================

test('TV-7 注入前后两个脚本都负责清 data-gacode-probe 标记', async () => {
  const beforeScript = buildTypeProbeBeforeScript(10, 20);
  const afterScript = buildTypeProbeAfterScript('m7');

  assert.match(beforeScript, /gacode:type-probe:before/);
  assert.match(afterScript, /gacode:type-probe:after/);
  // 注入前：先扫掉上一轮万一没清干净的残留
  assert.match(beforeScript, /removeAttribute\('data-gacode-probe'\)/, '★ 基线脚本也要清残留标记');
  // 注入后：无条件清（命中元素 + 页面上所有残留）
  assert.match(afterScript, /removeAttribute\('data-gacode-probe'\)/, '★ 读回脚本必须清标记');
  assert.match(afterScript, /data-gacode-probe/, '读回脚本按标记找回元素');
  // marker 走 JSON.stringify，绝不裸拼
  assert.match(afterScript, /var m = "m7";/);
  // 空 marker ⇒ 只做清理
  assert.match(buildTypeProbeAfterScript(''), /var m = "";/);
});

// ===========================================================================
// TV-8 / TV-9 / TV-10 / TV-11 · 边界：不误报 + 异常路径也清标记
// ===========================================================================

test('TV-8 探针不可用（假池对所有脚本都回坐标）⇒ 不误报，如实 verified:false', async () => {
  // ⛔ 老假池（pc-browser-act-m2）就是这种：evalInTab 对任何脚本都回同一个 pos 对象
  const calls = installProbePool({ before: POS, after: POS });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: '你好abc' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, false, '没校验就如实说没校验');
  assert.equal(out.chars, 5);
  assert.equal(charEvents(calls).length, 5, '退回旧行为：照常逐字符注入');
  assert.ok(!calls.scripts.some((s) => s.includes('你好abc')), '⛔ 文本绝不进 JS');
  reset();
});

test('TV-9 注入后按标记找不回元素（DOM 重排）⇒ 不误报，verified:false', async () => {
  installProbePool({
    before: okBefore({ marker: 'm9' }),
    after: { found: false, after: null, activeTag: 'body' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hi' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, false);
  assert.match(out.verifyNote, /重排|重渲染/);
  reset();
});

test('TV-10 探针回报该坐标上没有任何元素 ⇒ 报错，不注入', async () => {
  const calls = installProbePool({
    before: { ok: false, reason: 'point-not-found' },
    after: { found: false, after: null, activeTag: 'body' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hi' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /没有可输入元素/);
  assert.equal(calls.inputs.length, 0, '一个字都不注入');
  reset();
});

test('TV-11 注入抛异常 ⇒ 照样跑读回脚本清标记，最终报错', async () => {
  const calls = installProbePool({
    before: okBefore({ marker: 'm11' }),
    after: { found: true, after: '', activeTag: 'body' },
    inputThrows: true,
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: 'hi' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /操作页面失败/);
  assert.equal(calls.afterScripts.length, 1, '★ finally 里必须清标记（异常路径也清）');
  reset();
});

// ===========================================================================
// TV-12 · 宽松判据：掩码 / 格式化输入框不误报
// ===========================================================================

test('TV-12 掩码输入框（13800138000 → "138 0013 8000"）⇒ 顺序子序列命中，不误报', async () => {
  installProbePool({
    before: okBefore({ before: '' }),
    after: { found: true, after: '138 0013 8000', activeTag: 'input' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: 'e1', text: '13800138000' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, true);
  assert.equal(out.valueAfter, '138 0013 8000');
  reset();
});

// ===========================================================================
// TV-13 ~ TV-16 · **真实执行**注入脚本（node:vm + 最小 DOM stub）
//
// 上面那些测试用假 evalInTab 直接喂探针结果 ⇒ 脚本本身的逻辑（elementFromPoint /
// closest / 读值 / 打标记 / 清标记）根本没被跑到。这里让它真的跑一遍。
// ===========================================================================

function matchesSel(sel, el) {
  return sel.split(',').map((s) => s.trim()).some((part) => {
    const attr = /^\[([a-zA-Z-]+)="(.*)"\]$/.exec(part);
    if (attr) return el.getAttribute(attr[1]) === attr[2];
    return el.tagName.toLowerCase() === part.toLowerCase();
  });
}

function makeEl({ tag = 'input', value = '', text = null, disabled = false, readOnly = false, contenteditable = false, attrs = {} } = {}) {
  const attributes = { ...attrs };
  return {
    tagName: tag.toUpperCase(),
    value,
    textContent: text,
    disabled,
    readOnly,
    isContentEditable: contenteditable === true,
    shadowRoot: null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attributes, k) ? attributes[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attributes, k); },
    setAttribute(k, v) { attributes[k] = String(v); },
    removeAttribute(k) { delete attributes[k]; },
    closest(sel) { return matchesSel(sel, this) ? this : null; },
    querySelectorAll() { return []; },
  };
}

/** 让 evalInTab **真的执行**注入脚本；`input` 把 char 事件写进元素（模拟真实输入）。 */
function installLivePool(el, { activeTag = 'input', hit = true } = {}) {
  const calls = { scripts: [], inputs: [], el };
  const document = {
    elementFromPoint: () => (hit ? el : null),
    querySelector(sel) {
      const m = /^\[data-gacode-probe="(.*)"\]$/.exec(sel);
      if (!m) return null;
      return el.getAttribute('data-gacode-probe') === m[1] ? el : null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-gacode-probe]') return el.hasAttribute('data-gacode-probe') ? [el] : [];
      if (sel === '*') return [el];
      return [];
    },
    activeElement: { tagName: activeTag.toUpperCase() },
  };
  const ctx = { document, innerWidth: 1000, innerHeight: 800 };
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries,
    evalInTab: async (_tabId, script) => {
      calls.scripts.push(script);
      return vm.runInNewContext(script, ctx, { timeout: 2000 });
    },
    input: (_tabId, ev) => {
      calls.inputs.push(ev);
      if (ev.type !== 'char') return;
      // 模拟真实输入：char 事件把字符写进目标元素
      if (el.isContentEditable) el.textContent = (el.textContent || '') + ev.key;
      else el.value += ev.key;
    },
  });
  return calls;
}

test('TV-13 真实执行探针脚本：值真的落地 + 标记清干净', async () => {
  const el = makeEl({ tag: 'input', value: '' });
  const calls = installLivePool(el);

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: '@100,200', text: 'hi' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, true);
  assert.equal(out.valueBefore, '');
  assert.equal(out.valueAfter, 'hi');
  assert.equal(el.value, 'hi', 'char 事件真的写进了元素');
  assert.equal(el.hasAttribute('data-gacode-probe'), false, '★ 标记必须清干净');
  assert.equal(charEvents(calls).length, 2);
  reset();
});

test('TV-14 真实执行：disabled ⇒ 不注入 + 早退路径也清标记', async () => {
  const el = makeEl({ tag: 'input', value: '', disabled: true });
  const calls = installLivePool(el);

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: '@100,200', text: 'hi' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /禁用状态（disabled）/);
  assert.equal(calls.inputs.length, 0, '预检不过 ⇒ 一个事件都不注入');
  assert.equal(el.value, '', '值没被动过');
  assert.equal(el.hasAttribute('data-gacode-probe'), false, '★ 早退路径也必须清标记');
  reset();
});

test('TV-15 真实执行：contenteditable 读 textContent（不是 value）', async () => {
  const el = makeEl({ tag: 'div', contenteditable: true, text: '' });
  installLivePool(el);

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: '@100,200', text: 'ok' });
  assert.equal(r.status, 'ok', r.error);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verified, true);
  assert.equal(out.valueAfter, 'ok');
  assert.equal(el.textContent, 'ok');
  assert.equal(el.hasAttribute('data-gacode-probe'), false);
  reset();
});

test('TV-16 真实执行：上一轮残留的旧标记被扫掉，不会串台', async () => {
  const el = makeEl({ tag: 'input', value: '', attrs: { 'data-gacode-probe': '__gacode_type_probe_stale' } });
  installLivePool(el);

  const r = await pcBrowserAct({ tabId: 't', action: 'type', target: '@100,200', text: 'hi' });
  assert.equal(r.status, 'ok', r.error);
  assert.equal(JSON.parse(r.stdout).verified, true);
  assert.equal(el.getAttribute('data-gacode-probe'), null, '★ 旧标记 + 本轮标记都要清干净');
  reset();
});
