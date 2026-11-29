// [T-207] A2 PC · Cody 聚合页纯函数口径（逐条对应安卓已验收行为）。
// 运行: node --import ./test/helpers/register.mjs --test test/t207-cody-events.test.mjs
//
// ⚠️ 这些断言是**产品口径**，不是实现细节 —— 每一条都对应一个安卓端真出现过的 bug。
//    改断言前先读 `src/lib/cody-events.ts` 里对那条口径的注释。
//
// ⚠️ 真 import 源码（不是源码扫描）：源码内部 import 不写扩展名，
//    靠 test/helpers/ts-resolve.mjs 补 ⇒ 必须带 --import 那个 register。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyEventFilter,
  canShowHandoff,
  parseCardTarget,
  detailTypeFor,
  detailTitleFor,
  invertSelection,
  removeEvents,
  normalizeEvent,
  normalizeEventPage,
} from '../src/lib/cody-events.ts';

/** 造一张卡，只覆盖关心的字段。 */
function card(over = {}) {
  return {
    id: 'n:1',
    kind: 'card',
    source: 'cron',
    title: '定时任务',
    summary: '摘要',
    createdAt: '2026-11-29T10:00:00.000Z',
    canHandoff: false,
    ...over,
  };
}

const base = { scope: 'all', query: '', sourceFilter: null, events: [] };

// ── 可见性口径 ────────────────────────────────────────────────────────

test('T-207-1 reply 卡在「全部」和「会话回复」tab 可见，任何 scope 都不空', () => {
  const ev = card({ id: 'm:9', kind: 'reply', source: 'reply', sessionId: 's1' });
  // 「全部」tab（sourceFilter=null）与「会话回复」tab —— 两个 scope 都必须可见
  for (const sourceFilter of [null, 'reply']) {
    for (const scope of ['pending', 'all']) {
      const out = applyEventFilter({ ...base, scope, sourceFilter, events: [ev] });
      assert.equal(out.length, 1, `scope=${scope} filter=${sourceFilter} 时 reply 被滤掉了`);
    }
  }
  // ⚠️ 选了别的分类（如 cron）时 reply 不出现 —— 这是安卓同款行为（过 matchesSource 一道），
  //    不是 bug：用户在「定时任务」tab 里不应看到会话回复。
  const filteredOut = applyEventFilter({ ...base, scope: 'all', sourceFilter: 'cron', events: [ev] });
  assert.equal(filteredOut.length, 0);
});

test('T-207-2 告知类卡（邮件/运动/睡眠/股票/晨报/日报）在 pending 视图也不被滤掉', () => {
  // 服务端对这类卡不写 state（缺省=普通告知卡）⇒ 老的 pending 口径会把它们全滤掉。
  const sources = ['email', 'health_workout', 'health_sleep', 'stock', 'morning', 'daily_brief'];
  for (const s of sources) {
    const ev = card({ id: `n:${s}`, source: s, state: null });
    const out = applyEventFilter({ ...base, scope: 'pending', events: [ev] });
    assert.equal(out.length, 1, `source=${s} 在 pending 视图被滤掉了`);
  }
});

test('T-207-3 「全部」tab 维持待处理口径：done 的 cron 卡在 pending 视图不出现', () => {
  const done = card({ id: 'n:done', source: 'cron', state: 'done' });
  assert.equal(applyEventFilter({ ...base, scope: 'pending', events: [done] }).length, 0);
  // 但 all 视图能看到
  assert.equal(applyEventFilter({ ...base, scope: 'all', events: [done] }).length, 1);
});

test('T-207-4 选了具体分类 ⇒ 该分类全部可见（含已完成）', () => {
  const done = card({ id: 'n:done', source: 'cron', state: 'done' });
  const out = applyEventFilter({
    ...base,
    scope: 'pending',
    sourceFilter: 'cron',
    events: [done],
  });
  assert.equal(out.length, 1, '选了「定时任务」tab 后已完成的 cron 应可见');
});

test('T-207-5 cron 筛选是分组键：同时匹配正常完成与异常', () => {
  const ok = card({ id: 'n:ok', source: 'cron', state: 'done' });
  const failed = card({ id: 'n:bad', source: 'cron_failed', state: 'pending' });
  const out = applyEventFilter({ ...base, sourceFilter: 'cron', events: [ok, failed] });
  assert.equal(out.length, 2, '「定时任务」tab 应同时包含正常与异常');
});

// ── 排序与搜索 ────────────────────────────────────────────────────────

test('T-207-6 createdAt 倒序（新上旧下）', () => {
  const old = card({ id: 'n:old', createdAt: '2026-11-01T00:00:00.000Z' });
  const mid = card({ id: 'n:mid', createdAt: '2026-11-15T00:00:00.000Z' });
  const recent = card({ id: 'n:new', createdAt: '2026-11-29T00:00:00.000Z' });
  const out = applyEventFilter({ ...base, events: [old, recent, mid] });
  assert.deepEqual(out.map((e) => e.id), ['n:new', 'n:mid', 'n:old']);
});

test('T-207-7 搜索命中标题与摘要，大小写不敏感', () => {
  const a = card({ id: 'n:a', title: 'Weekly Report', summary: 'x' });
  const b = card({ id: 'n:b', title: 'y', summary: '包含 weekly 关键词' });
  const c = card({ id: 'n:c', title: '无关', summary: '无关' });
  const out = applyEventFilter({ ...base, query: 'WEEKLY', events: [a, b, c] });
  assert.deepEqual(out.map((e) => e.id).sort(), ['n:a', 'n:b']);
});

// ── 交接 / 多选 ───────────────────────────────────────────────────────

test('T-207-8 交接按钮只看 canHandoff，不要求 state=pending（告知卡也要能交）', () => {
  // 安卓 T-199 真 bug：老判据要求 state==pending ⇒ 邮件/运动/睡眠卡的按钮永远不显示。
  const informational = card({ id: 'n:e', source: 'email', state: null, canHandoff: true });
  assert.equal(canShowHandoff(informational), true);
  // 已经交过的隐藏
  assert.equal(canShowHandoff(informational, new Set(['n:e'])), false);
  // 服务端说不能交的不显示
  assert.equal(canShowHandoff(card({ canHandoff: false })), false);
});

test('T-207-9 反选只翻转当前可见的卡', () => {
  const next = invertSelection(new Set(['n:visible', 'n:hidden']), ['n:visible', 'n:other']);
  assert.deepEqual(
    [...next].sort(),
    ['n:hidden', 'n:other'],
    '可见的 n:visible 被取消、n:other 被选上、不可见的 n:hidden 保持选中',
  );
});

test('T-207-10 批量删除是真删（从列表移除）', () => {
  const evs = [card({ id: 'n:1' }), card({ id: 'n:2' }), card({ id: 'n:3' })];
  const out = removeEvents(evs, new Set(['n:1', 'n:3']));
  assert.deepEqual(out.map((e) => e.id), ['n:2']);
});

// ── 跳转目标 ──────────────────────────────────────────────────────────

test('T-207-11 正常完成的 cron ⇒ 跳 session', () => {
  const ev = card({ source: 'cron', action: { type: 'deep_link', value: 'session:s-42' } });
  assert.deepEqual(parseCardTarget(ev), { kind: 'session', sessionId: 's-42' });
});

test('T-207-12 日程提醒 ⇒ 跳日程详情页', () => {
  const ev = card({ source: 'schedule', action: { type: 'deep_link', value: 'schedule:778' } });
  assert.deepEqual(parseCardTarget(ev), { kind: 'schedule', scheduleId: '778' });
});

test('T-207-13 异常的 cron ⇒ 交给 Cody', () => {
  const ev = card({ source: 'cron_failed', action: { type: 'deep_link', value: 'cron:204' } });
  assert.deepEqual(parseCardTarget(ev), { kind: 'handoff' });
});

test('T-207-14 五类告知卡 ⇒ 各自详情页', () => {
  for (const [source, type] of [
    ['email', 'email'],
    ['morning', 'morning'],
    ['stock', 'stock'],
    ['health_workout', 'health_workout'],
    ['health_sleep', 'health_sleep'],
  ]) {
    assert.deepEqual(parseCardTarget(card({ source })), { kind: 'detail', detailType: type });
  }
});

test('T-207-15 外链卡 ⇒ url；解析不出来 ⇒ null（不猜不乱跳）', () => {
  const url = card({ source: 'system', action: { type: 'url', value: 'https://example.com/x' } });
  assert.deepEqual(parseCardTarget(url), { kind: 'url', url: 'https://example.com/x' });

  const nothing = card({ source: 'system', action: { type: 'none' } });
  assert.equal(parseCardTarget(nothing), null);
});

test('T-207-16 无 action 但有 sessionId ⇒ 回退跳该 session', () => {
  const ev = card({ source: 'system', action: null, sessionId: 's-fallback' });
  assert.deepEqual(parseCardTarget(ev), { kind: 'session', sessionId: 's-fallback' });
});

test('T-207-17 详情路由只认五类，其余返回 null（复用现有页面）', () => {
  assert.equal(detailTypeFor('cron'), null);
  assert.equal(detailTypeFor('schedule'), null);
  assert.equal(detailTypeFor('reply'), null);
  assert.equal(detailTypeFor('email'), 'email');
  assert.equal(detailTitleFor('health_sleep'), '睡眠');
});

// ── 归一化容错 ────────────────────────────────────────────────────────

test('T-207-18 坏行跳过，不让一行脏数据毁掉整页', () => {
  const page = normalizeEventPage({
    items: [
      { id: 'n:1', kind: 'card', source: 'cron', title: 't', summary: 's', createdAt: '2026-11-29T00:00:00Z' },
      null,
      { id: '', kind: 'card', source: 'cron', title: 't', summary: 's', createdAt: '2026-11-29T00:00:00Z' },
      { id: 'n:2', kind: 'bogus', source: 'cron', title: 't', summary: 's', createdAt: '2026-11-29T00:00:00Z' },
      'not-an-object',
    ],
    nextCursor: null,
  });
  assert.equal(page.items.length, 1, '只有第一条是合法的');
  assert.equal(page.nextCursor, null);
});

test('T-207-19 缺字段归一化：title/summary 兜空串，canHandoff 兜 false', () => {
  const ev = normalizeEvent({ id: 'n:9', kind: 'card', createdAt: '2026-11-29T00:00:00Z' });
  assert.equal(ev.title, '');
  assert.equal(ev.summary, '');
  assert.equal(ev.canHandoff, false);
  assert.equal(ev.source, 'system');
});

test('T-207-20 未知 action.type 退化成 none（不崩）', () => {
  const ev = normalizeEvent({
    id: 'n:9',
    kind: 'card',
    createdAt: '2026-11-29T00:00:00Z',
    action: { type: 'weird', value: 'x' },
  });
  assert.equal(ev.action.type, 'none');
});
