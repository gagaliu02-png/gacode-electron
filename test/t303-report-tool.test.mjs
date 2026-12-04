/**
 * T-303 · 任务收尾工具 `report` 的回归钉。
 *
 * ## 它治什么（2026-12-04 真机实证）
 *   CC 主动回报时**只传 idempotencyKey、漏 taskId** ⇒ 服务端记成 agent_message
 *   ⇒ 派单永不结算 ⇒ 「等待后台任务完成…」横幅挂 24 小时。
 *   ⇒ 做成工具：参数当场校验，漏什么立刻报错给 CC。
 *
 * 运行: node --test test/t303-report-tool.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { handleCcTool } = await import('../electron/client-tools/ccSessionToolService.ts');

/** 造一个 deps：捕获上行请求。 */
function deps(status = 200, data = { ok: true }) {
  const calls = [];
  const d = {
    apiBase: () => 'https://api.invalid/api/v1',
    accessToken: () => 'test-token',
    deviceId: () => 'device-1',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) };
    },
  };
  d.calls = calls;
  return d;
}

test('T303-1 · ★ 缺 taskId ⇒ 报错并说清要去哪拿', async () => {
  const d = deps();
  await assert.rejects(
    () => handleCcTool('report', { status: 'completed', summary: '干完了' }, d),
    (e) => {
      assert.strictEqual(e.code, 'INVALID_ARGUMENT');
      assert.match(e.message, /taskId/);
      assert.match(e.message, /不是 idempotencyKey/, '★ 必须点明这两者不是一回事');
      return true;
    },
  );
  assert.strictEqual(d.calls.length, 0, '★ 校验不过不许发请求');
});

test('T303-2 · ★ status 非法 ⇒ 报错并列出合法值', async () => {
  const d = deps();
  await assert.rejects(
    () => handleCcTool('report', { taskId: 't1', status: 'done', summary: 'x' }, d),
    (e) => {
      assert.strictEqual(e.code, 'INVALID_ARGUMENT');
      assert.match(e.message, /completed \/ partial \/ failed/);
      return true;
    },
  );
  assert.strictEqual(d.calls.length, 0);
});

test('T303-3 · ★ 缺 summary ⇒ 报错', async () => {
  const d = deps();
  await assert.rejects(
    () => handleCcTool('report', { taskId: 't1', status: 'completed' }, d),
    (e) => {
      assert.strictEqual(e.code, 'INVALID_ARGUMENT');
      assert.match(e.message, /summary/);
      return true;
    },
  );
});

test('T303-4 · ★ 合法参数 ⇒ 走 D3 结算端点（不是 cc/messages）', async () => {
  const d = deps();
  const r = await handleCcTool('report', {
    taskId: '897f5e6018015e04aa42d5e3',
    status: 'completed',
    summary: '已修好',
    result: '详细正文',
  }, d);
  assert.strictEqual(d.calls.length, 1);
  const url = d.calls[0].url;
  assert.match(url, /\/devices\/tasks\/897f5e6018015e04aa42d5e3\/result$/,
    '★ 必须打 D3 结算端点 —— 打 cc/messages 只会变成不结算的 agent_message');
  assert.ok(!/\/devices\/cc\/messages/.test(url), '★ 不能误投成普通消息');
  const body = d.calls[0].body;
  assert.strictEqual(body.status, 'ok');
  const stdout = JSON.parse(body.stdout);
  assert.strictEqual(stdout.task_id, '897f5e6018015e04aa42d5e3');
  assert.strictEqual(stdout.status, 'completed');
  assert.strictEqual(stdout.report_mode, 'mcp_tool');
  assert.strictEqual(r.settled, true);
  assert.strictEqual(r.taskId, '897f5e6018015e04aa42d5e3');
});

test('T303-5 · ★ failed 也带 error 字段（服务端按它记失败）', async () => {
  const d = deps();
  await handleCcTool('report', { taskId: 't9', status: 'failed', summary: '跑挂了' }, d);
  const body = d.calls[0].body;
  assert.strictEqual(body.status, 'error');
  assert.strictEqual(body.error, '跑挂了');
});

test('T303-6 · ★ 409（已结算过）⇒ 当成功返回，别让 CC 重试', async () => {
  const d = deps(409, { ok: false, error: 'ALREADY_SETTLED' });
  const r = await handleCcTool('report', { taskId: 't2', status: 'completed', summary: 'ok' }, d);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.alreadySettled, true);
});

test('T303-7 · ★ 5xx 真失败 ⇒ 抛出（CC 能看到原因）', async () => {
  const d = deps(502, { ok: false, message: '上游炸了' });
  await assert.rejects(
    () => handleCcTool('report', { taskId: 't3', status: 'completed', summary: 'ok' }, d),
    (e) => {
      assert.strictEqual(e.code, 'REPORT_FAILED');
      assert.match(e.message, /502/);
      return true;
    },
  );
});

test('T303-8 · ★ 桥路由与 MCP 工具名都注册了 report', async () => {
  const fs = await import('node:fs');
  const bridge = fs.readFileSync(new URL('../electron/client-tools/claudeCodeHookBridge.ts', import.meta.url), 'utf8');
  assert.ok(/CcToolRoute = 'list' \| 'read' \| 'send' \| 'report'/.test(bridge), '★ 桥路由要含 report');
  assert.ok(/list\|read\|send\|report/.test(bridge), '★ 桥的正则要认 /cc-tools/report');
  const mcp = fs.readFileSync(new URL('../electron/client-tools/gaclawMcpSetup.ts', import.meta.url), 'utf8');
  assert.ok(mcp.includes("MCP_REPORT_TOOL_NAME = 'mcp__gaclaw__report'"), '★ 要注册 mcp__gaclaw__report');
  assert.ok(mcp.includes('REPORT_TOOL'), '★ launcher 要分发 report');
});

// ═══════════════════════════════════════════════════════════════════════
// [T-303 · 第 1 层] send 带 taskId ⇒ 顺手结算（LLM 不保证会调 report）
// ═══════════════════════════════════════════════════════════════════════

/** 两个端点都要捕获：send 先打 cc/messages，再打 D3 结算。 */
function deps2() {
  const calls = [];
  const d = {
    apiBase: () => 'https://api.invalid/api/v1',
    accessToken: () => 'test-token',
    deviceId: () => 'device-1',
    fetchImpl: async (url, init) => {
      const u = String(url);
      calls.push({ url: u, body: JSON.parse(init.body) });
      const status = /\/tasks\/.+\/result$/.test(u) ? d.__settleStatus : 200;
      return { ok: status < 400, status, json: async () => ({ ok: true }), text: async () => '{}' };
    },
    __settleStatus: 200,
  };
  d.calls = calls;
  return d;
}

test('T303-9 · ★ send 带 taskId ⇒ 投递 + 结算（两条路都能收尾）', async () => {
  const d = deps2();
  const r = await handleCcTool('send', {
    toSessionId: '1227',
    content: '任务干完了',
    taskId: '897f5e6018015e04aa42d5e3',
  }, d);

  const urls = d.calls.map((c) => c.url);
  assert.ok(urls.some((u) => /\/devices\/cc\/messages$/.test(u)), '★ 必须投递消息（用户要看得到）');
  assert.ok(urls.some((u) => /\/devices\/tasks\/897f5e6018015e04aa42d5e3\/result$/.test(u)),
    '★ 带 taskId 必须顺手结算 —— 否则横幅挂 24h（本次真机 bug）');
  assert.strictEqual(r.settled, true);
});

test('T303-10 · ★ send 不带 taskId ⇒ 只投递，不结算（闲聊不该解账）', async () => {
  const d = deps2();
  await handleCcTool('send', { toSessionId: '1227', content: '随便聊两句' }, d);
  const urls = d.calls.map((c) => c.url);
  assert.ok(urls.some((u) => /\/devices\/cc\/messages$/.test(u)));
  assert.ok(!urls.some((u) => /\/tasks\/.+\/result$/.test(u)), '★ 没 taskId 不许动派单账');
});

test('T303-11 · ★ send 结算拿 409 ⇒ 视为已结，且不影响投递成功', async () => {
  const d = deps2();
  d.__settleStatus = 409;
  const r = await handleCcTool('send', {
    toSessionId: '1227', content: '回报', taskId: 't-dup',
  }, d);
  assert.strictEqual(r.ok, true, '★ 投递已成功，不许因结算 409 报错');
  assert.strictEqual(r.settled, true);
  assert.strictEqual(r.alreadySettled, true);
});

test('T303-12 · ★ send 结算失败也不许让投递报错（避免 CC 重发）', async () => {
  const d = deps2();
  d.__settleStatus = 500;
  const r = await handleCcTool('send', {
    toSessionId: '1227', content: '回报', taskId: 't-fail',
  }, d);
  assert.strictEqual(r.ok, true, '★ 消息已经发出去了，结算失败不能反过来报错');
  assert.strictEqual(r.settled, false);
  assert.match(String(r.settleError), /500/);
});
