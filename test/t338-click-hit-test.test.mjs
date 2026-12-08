// [2026-12-08 · T-338] pc_browser_act **click 命中校验**单测
//
// ## 为什么要有
//
// 旧实现发完 mouseMove/mouseDown/mouseUp 就 `return ok` —— 中间零 await、零校验。
// 坐标被遮罩层挡住 / 元素已经不在那儿 ⇒ 模型**永远不知道**，以为点成功了继续往下走。
//
// ## 覆盖断言
//
//   HIT-1  命中目标 ⇒ 正常点击，且 **mouseMove/mouseDown/mouseUp 三个事件真的注入了**
//   HIT-2  `elementFromPoint` 返回 null ⇒ 报 `unreachable`，**一个事件都不许注入**
//   HIT-3  命中元素 `pointer-events: none` ⇒ 报 `unreachable`
//   HIT-4  命中的是完全不同的元素（via=text 有期望）⇒ 报 `covered`，**不注入**
//   HIT-5  `via=shot-coordinate` ⇒ **不报 covered**（只判 unreachable）
//   HIT-6  探针跑不起来 / 回传形状不对 ⇒ 放行但如实标 `verified:false`（⛔ 不假装校验过）
//   HIT-7  `judgeClickHit` 纯函数判定表
//   PROBE-* 用 node:vm **真跑**探针脚本（⛔ 光靠假池回固定值，脚本写错也测不出来）
//
// ⚠️ 不 import electron —— browser.ts 里 electron 是 `import type`，可被 node 直接加载。

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const {
  pcBrowserAct,
  pcBrowserShot,
  setBrowserTabPool,
  buildClickHitProbeScript,
  judgeClickHit,
  COVER_CHECK_VIAS,
  clearShotMeta,
} = await import('../electron/client-tools/browser.ts');

/** 探针脚本里的固定标识（假池靠它区分「定位脚本」与「命中探针」）。 */
const PROBE_MARK = 'gacode:click-hit-probe';

const fakeEntry = () => ({
  view: { webContents: { isDestroyed: () => false } },
  url: 'https://x/',
  createdAt: 1,
});

/**
 * 装一个假池。
 * @param {object} o
 *   locate  定位脚本（text:/e12/css/@x,y）的返回值，或 (script) => 值
 *   probe   命中探针脚本的返回值，或 (script) => 值；`{ __throw: 'msg' }` = 让 evalInTab 抛错
 *   capture 截图（只有 @shot: 那条用例要）
 */
function installPool({ locate, probe, capture } = {}) {
  const calls = { evalScripts: [], inputs: [] };
  setBrowserTabPool({
    open: async () => ({ tabId: 'x', title: '' }),
    entries: () => new Map([['t', fakeEntry()]]),
    titleOf: () => 'T',
    evalInTab: async (_tabId, script) => {
      calls.scripts = calls.scripts || [];
      calls.evalScripts.push(script);
      if (script.includes(PROBE_MARK)) {
        if (typeof probe === 'function') return probe(script);
        if (probe && probe.__throw) throw new Error(probe.__throw);
        return probe;
      }
      if (typeof locate === 'function') return locate(script);
      return locate;
    },
    input: (_tabId, ev) => { calls.inputs.push(ev); },
    ...(capture ? { capture } : {}),
  });
  return calls;
}

const reset = () => setBrowserTabPool(null);

/** via=text 的定位结果（假池直接回，绕开真实 DOM）。 */
const locatedByText = {
  found: true, x: 120, y: 80, vw: 1000, vh: 800,
  tag: 'button', text: '登录', via: 'text', matches: 1,
  rect: { left: 100, top: 60, width: 40, height: 40 },
};

/** 探针「点在目标上」的回传。 */
const hitTarget = (over = {}) => ({
  ok: true,
  hit: { tag: 'button', id: 'login', cls: 'btn', text: '登录', role: '', pointerEvents: 'auto' },
  matched: true, matchedBy: 'rect-self', uncertain: null, chainDepth: 3,
  ...over,
});

// ===========================================================================
// HIT-1 · 命中目标 ⇒ 正常点击（★ 断言必须「正着来」：事件真的注入了）
// ===========================================================================

test('HIT-1 命中目标 ⇒ 返回 ok，且 mouseMove/mouseDown/mouseUp 三个 trusted 事件真的注入了', async () => {
  let probeScript = '';
  const calls = installPool({
    locate: locatedByText,
    probe: (script) => {
      probeScript = script;
      return hitTarget();
    },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: 'text:登录' });
  assert.equal(r.status, 'ok', r.error);

  // ① 探针真的发出去了，而且带上了「期望是谁」（否则 covered 无从判断）
  assert.ok(calls.evalScripts.some((s) => s.includes(PROBE_MARK)), '★ click 前必须跑命中探针');
  assert.ok(probeScript.includes('"rect":{"left":100'), '★ 探针必须拿到定位步骤给的目标框');
  assert.ok(probeScript.includes('"text":"登录"'), '★ 探针必须拿到期望文字');

  // ② 事件序列与坐标（正着断言，不是"没报错"）
  assert.deepEqual(calls.inputs.map((i) => i.type), ['mouseMove', 'mouseDown', 'mouseUp']);
  assert.deepEqual(calls.inputs[0], { type: 'mouseMove', x: 120, y: 80 });
  assert.deepEqual(calls.inputs[1], { type: 'mouseDown', x: 120, y: 80, button: 'left', clickCount: 1 });
  assert.deepEqual(calls.inputs[2], { type: 'mouseUp', x: 120, y: 80, button: 'left', clickCount: 1 });
  for (const ev of calls.inputs) assert.ok(!('isTrusted' in ev), 'trusted 由 sendInputEvent 决定');

  // ③ 如实回报校验结果
  const out = JSON.parse(r.stdout);
  assert.equal(out.target.x, 120);
  assert.equal(out.target.tag, 'button');
  assert.equal(out.hit.verified, true, '校验过了就要说校验过了');
  assert.equal(out.hit.matchedBy, 'rect-self');
  reset();
});

// ===========================================================================
// HIT-2 / HIT-3 · unreachable
// ===========================================================================

test('HIT-2 elementFromPoint 返回 null ⇒ 报 unreachable，且一个事件都不注入', async () => {
  const calls = installPool({
    locate: locatedByText,
    probe: { ok: false, code: 'unreachable', detail: 'elementFromPoint 返回 null（坐标可能在视口外，或该处被特殊层占用）' },
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: 'text:登录' });
  assert.equal(r.status, 'error', '点空了必须报错，不能静默成功');
  assert.match(r.error, /unreachable/);
  assert.match(r.error, /\(120,80\)/, '错误里要带上坐标');
  assert.match(r.error, /pc_browser_snapshot/, '要给下一步建议');
  assert.equal(calls.inputs.length, 0, '⛔ 落空就不许注入任何事件');
  reset();
});

test('HIT-3 命中元素 pointer-events:none ⇒ 报 unreachable（元素在，但点不到）', async () => {
  const calls = installPool({
    locate: locatedByText,
    probe: hitTarget({
      hit: { tag: 'div', id: '', cls: 'ghost', text: '', role: '', pointerEvents: 'none' },
      matched: true, matchedBy: 'rect-self',
    }),
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: 'text:登录' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /unreachable/);
  assert.match(r.error, /pointer-events/);
  assert.equal(calls.inputs.length, 0, '⛔ 点不到就不许注入');
  reset();
});

// ===========================================================================
// HIT-4 · covered
// ===========================================================================

test('HIT-4 命中的是完全不同的元素（via=text 有期望）⇒ 报 covered，且不注入', async () => {
  const calls = installPool({
    locate: locatedByText,
    probe: hitTarget({
      hit: { tag: 'div', id: 'login-mask', cls: 'mask', text: '请先登录后继续', role: '', pointerEvents: 'auto' },
      matched: false, matchedBy: null,
    }),
  });

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: 'text:登录' });
  assert.equal(r.status, 'error', '被遮挡必须报错');
  assert.match(r.error, /covered/);
  assert.match(r.error, /<div>/, '要说清楚命中的是谁');
  assert.match(r.error, /请先登录后继续/, '要带上命中元素的文字');
  assert.match(r.error, /不是目标 <button>/, '要带上期望目标');
  assert.match(r.error, /遮罩|弹窗/);
  assert.match(r.error, /pc_browser_snapshot/, '要给下一步建议');
  assert.equal(calls.inputs.length, 0, '⛔ 被挡住的点击不许注入');
  reset();
});

// ===========================================================================
// HIT-5 · @shot: 坐标通道只判 unreachable，不判 covered
// ===========================================================================

test('HIT-5 via=shot-coordinate ⇒ 命中别的元素也**不报 covered**（只判 unreachable）', async () => {
  // 真实走一遍 @shot: 通道：先截图拿 meta，再按截图坐标点
  const calls = installPool({
    locate: (script) => (script.includes('devicePixelRatio')
      ? { vw: 800, vh: 600, sx: 0, sy: 0, dpr: 2 }
      : { found: true, vw: 800, h: 600 }),
    // 探针回「点的完全不是目标」—— 但这条通道本来就只有坐标 ⇒ 不许报 covered
    probe: hitTarget({
      hit: { tag: 'div', id: 'mask', cls: 'mask', text: '遮罩', role: '', pointerEvents: 'auto' },
      matched: false, matchedBy: null,
    }),
    capture: async () => ({ png: Buffer.from('PNGDATA'), width: 1600, height: 1200 }),
  });

  const shot = await pcBrowserShot({ tabId: 't' });
  assert.equal(shot.status, 'ok', shot.error);
  fs.unlinkSync(shot.artifacts[0].path);

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: '@shot:400,200' });
  assert.equal(r.status, 'ok', `shot 通道不许报 covered: ${r.error}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.target.type, 'shot-coordinate');
  assert.equal(out.target.x, 200);
  assert.equal(out.target.y, 100);
  assert.deepEqual(calls.inputs.map((i) => i.type), ['mouseMove', 'mouseDown', 'mouseUp'], '★ 事件照常注入');
  const down = calls.inputs.find((i) => i.type === 'mouseDown');
  assert.deepEqual({ x: down.x, y: down.y }, { x: 200, y: 100 });

  clearShotMeta('t');
  reset();
});

test('HIT-5b via=shot-coordinate + elementFromPoint=null ⇒ 仍然报 unreachable', async () => {
  const calls = installPool({
    locate: (script) => (script.includes('devicePixelRatio')
      ? { vw: 800, vh: 600, sx: 0, sy: 0, dpr: 2 }
      : { found: true, vw: 800, h: 600 }),
    probe: { ok: false, code: 'unreachable', detail: 'elementFromPoint 返回 null' },
    capture: async () => ({ png: Buffer.from('PNGDATA'), width: 1600, height: 1200 }),
  });
  const shot = await pcBrowserShot({ tabId: 't' });
  assert.equal(shot.status, 'ok', shot.error);
  fs.unlinkSync(shot.artifacts[0].path);

  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: '@shot:400,200' });
  assert.equal(r.status, 'error');
  assert.match(r.error, /unreachable/);
  assert.equal(calls.inputs.length, 0);
  clearShotMeta('t');
  reset();
});

test('HIT-5c via=coordinate（@x,y）⇒ 同样只判 unreachable，不判 covered', async () => {
  const calls = installPool({
    locate: { found: true, vw: 1000, vh: 800 },
    probe: hitTarget({
      hit: { tag: 'div', id: 'mask', cls: 'mask', text: '遮罩', role: '', pointerEvents: 'auto' },
      matched: false, matchedBy: null,
    }),
  });
  const r = await pcBrowserAct({ tabId: 't', action: 'click', target: '@300,450' });
  assert.equal(r.status, 'ok', `坐标通道不许报 covered: ${r.error}`);
  assert.deepEqual(calls.inputs.map((i) => i.type), ['mouseMove', 'mouseDown', 'mouseUp']);
  reset();
});

// ===========================================================================
// HIT-6 · 探针跑不起来 ⇒ 放行但如实标注（⛔ 不假装校验过）
// ===========================================================================

test('HIT-6 探针抛错 / 回传形状不对 ⇒ 照常点击，但 stdout 里 verified:false', async () => {
  for (const [name, probe] of [
    ['evalInTab 抛错', { __throw: '页面正在导航' }],
    ['回传 null', null],
    ['回传老形状（没有 ok）', { found: true, x: 1, y: 2, tag: 'button' }],
    ['探针自己没跑成', { ok: false, code: 'probe_unavailable', detail: '没有 elementFromPoint' }],
  ]) {
    const calls = installPool({ locate: locatedByText, probe });
    const r = await pcBrowserAct({ tabId: 't', action: 'click', target: 'text:登录' });
    assert.equal(r.status, 'ok', `${name}: 探针没跑成不能阻断点击 —— ${r.error}`);
    assert.deepEqual(calls.inputs.map((i) => i.type), ['mouseMove', 'mouseDown', 'mouseUp'], `${name}: 事件照常注入`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hit.verified, false, `${name}: ⛔ 不许假装校验过`);
    assert.ok(out.hit.note, `${name}: 要写明为什么没校验`);
    reset();
  }
});

// ===========================================================================
// HIT-7 · judgeClickHit 纯函数判定表
// ===========================================================================

test('HIT-7 judgeClickHit 判定表：宁可漏报不要误报', () => {
  const hit = { tag: 'div', text: 'x', pointerEvents: 'auto' };
  // 探针没跑成 ⇒ 放行
  assert.equal(judgeClickHit(null, { via: 'text' }).code, null);
  assert.equal(judgeClickHit('boom', { via: 'text' }).code, null);
  assert.equal(judgeClickHit({ ok: false, code: 'probe_error' }, { via: 'text' }).code, null);
  assert.equal(judgeClickHit({ ok: false, code: 'probe_error' }, { via: 'text' }).verified, false);
  // 明确点不到 ⇒ unreachable
  assert.equal(judgeClickHit({ ok: false, code: 'unreachable' }, { via: 'text' }).code, 'unreachable');
  assert.equal(judgeClickHit({ ok: true, hit: { ...hit, pointerEvents: 'none' } }, { via: 'text' }).code, 'unreachable');
  // matched 严格 false 才 covered
  assert.equal(judgeClickHit({ ok: true, hit, matched: false }, { via: 'text' }).code, 'covered');
  assert.equal(judgeClickHit({ ok: true, hit, matched: null }, { via: 'text' }).code, null, '判断不了 ⇒ 放行');
  assert.equal(judgeClickHit({ ok: true, hit, matched: true }, { via: 'text' }).code, null);
  assert.equal(judgeClickHit({ ok: true, hit }, { via: 'text' }).code, null, '没 matched 字段 ⇒ 放行');
  // uncertain ⇒ 放行
  assert.equal(judgeClickHit({ ok: true, hit, matched: false, uncertain: 'iframe' }, { via: 'text' }).code, null);
  // 只有坐标的定位方式 ⇒ 永远不报 covered
  for (const via of ['shot-coordinate', 'coordinate', undefined]) {
    assert.equal(
      judgeClickHit({ ok: true, hit, matched: false }, { via }).code, null,
      `via=${via} 不许报 covered`,
    );
  }
  assert.deepEqual([...COVER_CHECK_VIAS].sort(), ['css', 'element', 'text']);
});

// ===========================================================================
// PROBE-* · 用 node:vm **真跑**探针脚本（脚本写错也必须测得出来）
// ===========================================================================

function mkEl(o = {}) {
  const {
    tag = 'div', id = '', cls = '', text = '', value = '',
    attrs = {}, rect = { left: 0, top: 0, width: 100, height: 40 },
    parent = null, pointerEvents = 'auto', pseudo = {}, host = null, shadowRoot = null,
  } = o;
  return {
    tagName: tag.toUpperCase(), id, className: cls,
    _text: text, value, _attrs: attrs, _rect: rect, _pe: pointerEvents, _pseudo: pseudo,
    parentElement: parent,
    shadowRoot,
    get textContent() { return this._text; },
    get innerText() { return this._text; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    getBoundingClientRect() { return this._rect; },
    getRootNode() { return { host }; },
  };
}

/** stack = 由顶到底的命中顺序（第一个包含该点的元素胜出）。 */
function runProbe(script, { stack = [], w = 1000, h = 800, body = null } = {}) {
  const document = {
    elementFromPoint: (x, y) => {
      for (const e of stack) {
        const r = e._rect;
        if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) return e;
      }
      return null;
    },
  };
  const ctx = {
    document, innerWidth: w, innerHeight: h,
    getComputedStyle: (e, pseudo) => (pseudo
      ? { content: (e._pseudo && e._pseudo[pseudo]) || 'none' }
      : { pointerEvents: e._pe }),
  };
  const out = vm.runInNewContext(script, ctx, { timeout: 2000 });
  assert.equal(typeof out, 'object', '探针必须回对象');
  return out;
}

const BTN_RECT = { left: 100, top: 60, width: 40, height: 40 };
const BTN_CENTER = { x: 120, y: 80 };

test('PROBE-1 命中目标本身 ⇒ matched:true（rect-self）', () => {
  const body = mkEl({ tag: 'body', text: '整页文字 登录 都在这儿', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const btn = mkEl({ tag: 'button', id: 'login', cls: 'btn', text: '登录', rect: BTN_RECT, parent: body });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [btn, body] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.tag, 'button');
  assert.equal(r.hit.pointerEvents, 'auto');
  assert.equal(r.matched, true);
  assert.equal(r.matchedBy, 'rect-self');
  assert.equal(r.uncertain, null);
});

test('PROBE-2 命中的是目标**内部**的子元素 ⇒ matched:true（rect-ancestor）', () => {
  const body = mkEl({ tag: 'body', text: '整页', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const btn = mkEl({ tag: 'button', text: '登录', rect: BTN_RECT, parent: body });
  const span = mkEl({ tag: 'span', text: '登录', rect: { left: 110, top: 70, width: 10, height: 10 }, parent: btn });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [span, btn, body] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.tag, 'span', '命中的是里层的 span');
  assert.equal(r.matched, true);
  assert.equal(r.matchedBy, 'rect-ancestor');
});

test('PROBE-3 遮罩层盖住目标 ⇒ matched:false（即使 body 文字里有目标文字）', () => {
  const body = mkEl({ tag: 'body', text: '整页文字里也有 登录 两个字', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const btn = mkEl({ tag: 'button', text: '登录', rect: BTN_RECT, parent: body });
  const mask = mkEl({
    tag: 'div', id: 'login-mask', cls: 'mask', text: '请先登录后继续',
    rect: { left: 0, top: 0, width: 1000, height: 800 }, parent: body,
  });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [mask, btn, body] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.tag, 'div');
  assert.equal(r.hit.id, 'login-mask');
  assert.equal(r.hit.text, '请先登录后继续');
  assert.equal(r.matched, false, '★ body/html 不许算「祖先匹配」，否则永远报不出 covered');
  assert.equal(r.matchedBy, null);
});

test('PROBE-4 elementFromPoint 返回 null ⇒ ok:false / code:unreachable', () => {
  const script = buildClickHitProbeScript(500, 500, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unreachable');
  assert.match(r.detail, /elementFromPoint/);
});

test('PROBE-5 命中元素 pointer-events:none ⇒ hit.pointerEvents 如实回报', () => {
  const ghost = mkEl({ tag: 'div', cls: 'ghost', rect: BTN_RECT, pointerEvents: 'none' });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [ghost] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.pointerEvents, 'none');
  assert.equal(judgeClickHit(r, { via: 'text' }).code, 'unreachable');
});

test('PROBE-6 目标已经不在那儿了（换成别的元素）⇒ matched:false', () => {
  const body = mkEl({ tag: 'body', text: '别的页面', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  // 目标没了，原地换成一个**框不一样**的无关元素（框一样时探针有意放行，见 buildClickHitProbeScript 注释）
  const other = mkEl({ tag: 'p', text: '一段无关的文字', rect: { left: 90, top: 50, width: 300, height: 200 }, parent: body });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [other, body] });
  assert.equal(r.matched, false);
  assert.equal(r.hit.tag, 'p');
});

test('PROBE-7 shadow DOM：命中 host ⇒ 往里取到真正的元素，祖先链跨回 host 判命中', () => {
  const body = mkEl({ tag: 'body', text: '', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const host = mkEl({ tag: 'my-btn', text: '', rect: BTN_RECT, parent: body });
  const inner = mkEl({ tag: 'span', text: '登录', rect: { left: 110, top: 70, width: 10, height: 10 }, parent: null, host });
  host.shadowRoot = { elementFromPoint: () => inner };
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'my-btn', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [host, body] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.tag, 'span', '要钻进 shadowRoot 取真正被点到的元素');
  assert.equal(r.matched, true, '★ shadow 里的点击不能误报 covered');
  assert.equal(r.matchedBy, 'rect-ancestor');
});

test('PROBE-8 命中 iframe 且期望框在它里面 ⇒ 不判 covered（uncertain）', () => {
  const frame = mkEl({ tag: 'iframe', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [frame] });
  assert.equal(r.ok, true);
  assert.equal(r.hit.tag, 'iframe');
  assert.equal(r.matched, null, 'iframe 内部读不到 ⇒ 判断不了');
  assert.ok(r.uncertain, '要写明为什么判断不了');
  assert.equal(judgeClickHit(r, { via: 'text' }).code, null);
});

test('PROBE-9 命中 iframe 但期望框压根不在它里面 ⇒ 一定被挡（matched:false）', () => {
  // iframe 盖住了点击点 (120,80)，但只盖住目标框的一部分 ⇒ 期望框不在它里面
  const frame = mkEl({ tag: 'iframe', rect: { left: 100, top: 60, width: 30, height: 30 } });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [frame] });
  assert.equal(r.hit.tag, 'iframe');
  assert.equal(r.matched, false);
});

test('PROBE-9b 遮罩层文字里就写着目标文字 ⇒ 照样报 covered（⛔ 不许拿文字当"命中"）', () => {
  const body = mkEl({ tag: 'body', text: '整页', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const mask = mkEl({
    tag: 'div', id: 'mask', text: '请先登录',  // 目标文字「登录」就出现在遮罩自己的文字里
    rect: { left: 0, top: 0, width: 1000, height: 800 }, parent: body,
  });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '登录', rect: BTN_RECT });
  const r = runProbe(script, { stack: [mask, body] });
  assert.equal(r.matched, false, '★ 有框时文字不许当命中');
  assert.equal(r.matchedBy, null);
});

test('PROBE-10 伪元素 / aria-label 定位的目标也认得出来（不误报 covered）', () => {
  // 目标文字来自 ::after（定位步骤的 __ownText 会带上伪元素内容），DOM 里没有文字节点
  const body = mkEl({ tag: 'body', text: '', rect: { left: 0, top: 0, width: 1000, height: 800 } });
  const btn = mkEl({
    tag: 'div', text: '', rect: BTN_RECT, parent: body,
    pseudo: { '::after': '"我知道了"' },
  });
  const script = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'div', text: '我知道了', rect: BTN_RECT });
  const r = runProbe(script, { stack: [btn, body] });
  assert.equal(r.matched, true);

  // aria-label 同理
  const icon = mkEl({ tag: 'button', text: '', attrs: { 'aria-label': '关闭' }, rect: BTN_RECT, parent: body });
  const s2 = buildClickHitProbeScript(BTN_CENTER.x, BTN_CENTER.y, { tag: 'button', text: '关闭', rect: BTN_RECT });
  assert.equal(runProbe(s2, { stack: [icon, body] }).matched, true);
});

test('PROBE-11 探针脚本是只读的（⛔ 不许出现会改页面/发事件的调用）', () => {
  const script = buildClickHitProbeScript(1, 2, { tag: 'button', text: '登录', rect: BTN_RECT });
  for (const banned of ['.click()', 'setAttribute', 'removeAttribute', 'innerHTML', 'dispatchEvent', 'addEventListener', 'location.href']) {
    assert.ok(!script.includes(banned), `⛔ 探针里不许出现 ${banned}`);
  }
});

test('PROBE-12 探针在「没有 elementFromPoint 的环境」里回 probe_unavailable（放行，不炸）', () => {
  const script = buildClickHitProbeScript(1, 2, null);
  const out = vm.runInNewContext(script, { document: {}, innerWidth: 100, innerHeight: 100 }, { timeout: 2000 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'probe_unavailable');
  assert.equal(judgeClickHit(out, { via: 'text' }).code, null);
  assert.equal(judgeClickHit(out, { via: 'text' }).verified, false);
});
