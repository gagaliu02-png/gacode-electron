// [T-207 A2-2] Cody 详情页数据映射口径（服务端 payload → 展示模型）。
// 运行: node --test test/t207-cody-detail.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  providerLabel,
  fmtDuration,
  fmtKm,
  fmtDateTime,
  workoutSourceKey,
  sleepSourceKey,
  parseMailEventId,
} from '../src/lib/cody-events.ts';
import {
  toWorkoutVM,
  workoutSummary,
  toSleepVM,
  sleepTrend,
  toStockVM,
  toMailVM,
  toBriefVM,
} from '../src/lib/cody-detail.ts';

// ── 基础格式化 ────────────────────────────────────────────────────────

test('T-207-21 provider 判定与显示名：coros 冒号/横杠两种形态都算 COROS', () => {
  // 服务端 providerLabel 用 /^coros[-:]/i —— 端上必须同口径，
  // 否则出现「卡片写 COROS、详情页写小米」（用户实测报过）。
  assert.equal(providerLabel('coros:w:481'), '高驰 COROS');
  assert.equal(providerLabel('coros-s-2026'), '高驰 COROS');
  assert.equal(providerLabel('xiaomi:w:1'), '小米手环');
  assert.equal(providerLabel(null), '小米手环');
});

test('T-207-22 时长/距离格式化：0 与非法值都给 "—"，不显示 0', () => {
  assert.equal(fmtDuration(83), '1 小时 23 分');
  assert.equal(fmtDuration(45), '45 分钟');
  assert.equal(fmtDuration(60), '1 小时');
  assert.equal(fmtDuration(0), '—');
  assert.equal(fmtDuration(null), '—');
  assert.equal(fmtKm(5000), '5.00 km');
  assert.equal(fmtKm(0), '—');
});

test('T-207-23 时间格式不带 T、不带 +0800', () => {
  const s = fmtDateTime('2026-11-29T10:30:00.000Z');
  assert.match(s, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(s.includes('T'), false);
  assert.equal(s.includes('+'), false);
});

// ── eventId 反解 ──────────────────────────────────────────────────────

test('T-207-24 sourceKey 按第一个冒号切，coros 的复合 key 不被截断', () => {
  assert.equal(workoutSourceKey('wk:coros:w:481299493329863256'), 'coros:w:481299493329863256');
  assert.equal(sleepSourceKey('sl:xiaomi:s:2026-11-09'), 'xiaomi:s:2026-11-09');
  assert.equal(workoutSourceKey('n:123'), null);
  assert.equal(sleepSourceKey('wk:x'), null);
});

test('T-207-25 邮件 id ml:<accountId>:<uid> 正确拆开', () => {
  assert.deepEqual(parseMailEventId('ml:acc-1:42'), { accountId: 'acc-1', uid: '42' });
  assert.equal(parseMailEventId('ml:bad'), null);
  assert.equal(parseMailEventId('n:1'), null);
});

// ── 运动详情 ──────────────────────────────────────────────────────────

const workoutRow = {
  sourceKey: 'coros:w:481',
  day: '2026-11-26',
  data: {
    activity_type: 'outdoor_running',
    start_at: '2026-11-26T09:36:00.000Z',
    duration_minutes: 32,
    distance_m: 5000,
    calories_kcal: 320,
    avg_heart_rate_bpm: 148,
    max_heart_rate_bpm: 172,
    avg_pace_sec_per_km: 342,
    avg_cadence_spm: 178,
    avg_stride_cm: 112,
    total_ascent_m: 45,
  },
};

test('T-207-26 运动详情：主数值=距离，8 项指标齐全且缺字段显示 "—"', () => {
  const vm = toWorkoutVM(workoutRow);
  assert.equal(vm.primary, '5.00 km');
  assert.equal(vm.provider, '高驰 COROS');
  assert.equal(vm.metrics.length, 8, '对齐 COROS 截图字段集 8 项');
  assert.equal(vm.metrics.find((m) => m.label === '平均配速').value, `5'42"`);

  // 缺字段的 records：整行仍要出现，值显示 "—"（用户明确要求不省略）
  const bare = toWorkoutVM({ sourceKey: 'xiaomi:w:9', day: null, data: { duration_minutes: 10 } });
  assert.equal(bare.metrics.length, 8);
  assert.equal(bare.metrics.find((m) => m.label === '平均心率').value, '—');
});

test('T-207-27 运动详情：无距离时主数值退回时长（不显示 "0 km"）', () => {
  const vm = toWorkoutVM({
    sourceKey: 'xiaomi:w:1',
    day: null,
    data: { duration_minutes: 40, distance_m: 0 },
  });
  assert.equal(vm.primary, '40 分钟');
});

test('T-207-28 运动汇总只算同 provider，跨 provider 不合并', () => {
  const rows = [
    { sourceKey: 'coros:w:1', day: '2026-11-26', data: { start_at: '2026-11-26T09:00:00Z', distance_m: 5000 } },
    { sourceKey: 'coros:w:2', day: '2026-11-27', data: { start_at: '2026-11-27T09:00:00Z', distance_m: 3000 } },
    { sourceKey: 'xiaomi:w:3', day: '2026-11-27', data: { start_at: '2026-11-27T10:00:00Z', distance_m: 9000 } },
  ];
  const now = new Date('2026-11-28T00:00:00Z');
  const coros = workoutSummary(rows, 'coros:w:1', now);
  assert.match(coros.week ?? '', /2 次/, 'COROS 本周只算自己那 2 次');
  assert.match(coros.week ?? '', /8\.00 km/, '小米的 9km 不许加进来');

  const xiaomi = workoutSummary(rows, 'xiaomi:w:3', now);
  assert.match(xiaomi.week ?? '', /1 次/);
});

test('T-207-29 运动汇总：没有任何记录 ⇒ null（UI 显示 "—"）', () => {
  const out = workoutSummary([], 'coros:w:1', new Date());
  assert.equal(out.week, null);
  assert.equal(out.month, null);
});

// ── 睡眠详情 ──────────────────────────────────────────────────────────

const sleepRow = {
  sourceKey: 'xiaomi:s:2026-11-28',
  day: '2026-11-28',
  data: {
    start_at: '2026-11-27T23:10:00.000Z',
    end_at: '2026-11-28T07:20:00.000Z',
    time_asleep_minutes: 450,
    sleep_score: 86,
    stages: [
      { stage: 'deep', minutes: 95 },
      { stage: 'light', minutes: 300 },
      { stage: 'rem', minutes: 55 },
    ],
  },
};

test('T-207-30 睡眠详情：时长/评分/入睡醒来时间/阶段人话', () => {
  const vm = toSleepVM(sleepRow);
  assert.equal(vm.durationText, '7 小时 30 分');
  assert.equal(vm.score, 86);
  assert.equal(vm.provider, '小米手环');
  assert.ok(vm.stages.some((s) => s.name === '深睡' && s.durationText === '1 小时 35 分'));
  assert.match(vm.bedtime, /^\d{2}:\d{2}$/);
});

test('T-207-31 睡眠趋势只含同 provider，且按时间新→旧', () => {
  const rows = [
    { sourceKey: 'coros:s:1', day: '2026-11-26', data: { start_at: '2026-11-26T23:00:00Z', time_asleep_minutes: 400, sleep_score: 70 } },
    { sourceKey: 'coros:s:2', day: '2026-11-27', data: { start_at: '2026-11-27T23:00:00Z', time_asleep_minutes: 450, sleep_score: 85 } },
    { sourceKey: 'xiaomi:s:3', day: '2026-11-27', data: { start_at: '2026-11-27T22:00:00Z', time_asleep_minutes: 300, sleep_score: 60 } },
  ];
  const trend = sleepTrend(rows, 'coros:s:1');
  assert.equal(trend.length, 2, '小米那条不许混进 COROS 趋势');
  assert.equal(trend[0].score, 85, '最新在前');
});

// ── 股票详情 ──────────────────────────────────────────────────────────

test('T-207-32 股票详情：表格行字段 + 涨红跌绿（A 股惯例，不用品牌橙）', () => {
  const vm = toStockVM({
    asOf: '2026-10-22T00:00:00.000Z',
    stale: true,
    items: [
      { code: '600519', name: '贵州茅台', price: 1500, profit: 1200, profitPercent: 3.5, marketValue: 35000 },
      { code: '000001', name: '平安银行', price: 11, profit: -200, profitPercent: -1.2, marketValue: 11000 },
    ],
  });
  assert.equal(vm.rows.length, 2);
  assert.equal(vm.rows[0].rising, true, '盈利 = 涨 = 红');
  assert.equal(vm.rows[1].rising, false, '亏损 = 跌 = 绿');
  assert.equal(vm.rows[0].changePercent, '+3.50%');
  assert.equal(vm.rows[1].changePercent, '-1.20%');
  assert.equal(vm.stale, true, '快照陈旧要能让 UI 标注');
  assert.equal(vm.asOf, '2026-10-22');
});

test('T-207-33 股票详情：无持仓/空对象不崩，给空态文案', () => {
  for (const input of [null, {}, { items: [] }]) {
    const vm = toStockVM(input);
    assert.equal(vm.rows.length, 0);
    assert.ok(vm.summary.length > 0);
  }
});

// ── 邮件 / 晨报 ───────────────────────────────────────────────────────

test('T-207-34 邮件详情：正文按空行切段，附件缺下载地址时标 null', () => {
  const vm = toMailVM({
    subject: '评审会',
    fromName: '张三',
    receivedAt: '2026-11-29T02:00:00.000Z',
    body: '第一段\n\n第二段\n\n第三段',
    attachments: [
      { name: 'a.pdf', sizeText: '120 KB', downloadUrl: 'https://x/a.pdf' },
      { filename: 'b.xlsx', size: 2048 },
    ],
  });
  assert.equal(vm.body.length, 3);
  assert.equal(vm.attachments.length, 2);
  assert.equal(vm.attachments[0].downloadUrl, 'https://x/a.pdf');
  assert.equal(vm.attachments[1].downloadUrl, null, '没有地址就是 null，UI 显示"暂不可下载"');
  assert.equal(vm.attachments[1].name, 'b.xlsx');
});

test('T-207-35 邮件详情：全空 payload 不崩，给兜底文案', () => {
  const vm = toMailVM(null);
  assert.equal(vm.subject, '（无主题）');
  assert.equal(vm.fromName, '未知发件人');
  assert.equal(vm.body.length, 0);
});

test('T-207-36 日报：天气/未读/待办都没数据时 sections 为空（UI 显示空态）', () => {
  assert.equal(toBriefVM(null).sections.length, 0);
  const vm = toBriefVM({
    unreadMailCount: 3,
    weather: { text: '晴', temperature: '18℃', mock: true },
    todos: ['写周报', { title: '开会' }],
  });
  assert.equal(vm.sections.length, 3);
  assert.ok(vm.sections.find((s) => s.title === '天气').items[0].includes('示例数据'), 'mock 要标注');
  assert.deepEqual(vm.sections.find((s) => s.title === '今日待办').items, ['写周报', '开会']);
});
