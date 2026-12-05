// [T-306-mcode · B 块] 端侧 MCode 工具单测（纯 Node，离线）
//
// 覆盖：
//  M-01 参数规则：send/read/control 与服务端 schema 同口径（含 reply_to 注入字段放行）
//  M-02 能力串：mcode-code 是独立键，不借 claude-code；两处口径由同一 builder 产出
//  M-03 桥错误映射：401/403 / 404 / 429 / 503 / 网络错 / 缺 token
//  M-04 spawn 语义：worker_id 续用不新开 thread；resume=true 无 worker 拒绝
//  M-05 reporter：done ⇒ 一次 D3（source=local-mcode-code）；worker_not_found ⇒ 失败结账
//  M-06 token 纪律：不进 URL / error / 结果体；只走 Authorization 头
//
// 运行: node --test test/pc-mcode-tools.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();

const { validateClientToolArgs } = await import('../electron/client-tools/clientToolArgs.ts');
const { buildCapabilityString } = await import('../electron/client-tools/jobCapability.ts');
const bridge = await import('../electron/client-tools/mcodeBridge.ts');
const { McodeJobReporter } = await import('../electron/client-tools/mcodeJobReporter.ts');

const FAKE_TOKEN = 'admin-token-do-not-print';
const fakeEnv = {
  MCODE_BRIDGE_ADMIN_TOKEN: FAKE_TOKEN,
};
function fakeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gacode-mcode-'));
  fs.mkdirSync(path.join(dir, '.gaclaw'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.gaclaw', 'mcode-env.txt'),
    `MCODE_BRIDGE_TOKEN=reader\nMCODE_BRIDGE_ADMIN_TOKEN=${FAKE_TOKEN}\n`,
    { mode: 0o600 },
  );
  return dir;
}

/** 造一个注入 fetch 的 fake bridge：记录请求（token 只记有没有，不记值）。 */
function makeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url: String(url),
      method: init?.method || 'GET',
      hasAuth: typeof init?.headers?.Authorization === 'string'
        && init.headers.Authorization.startsWith('Bearer '),
      authHeader: init?.headers?.Authorization || '',
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    const out = handler(String(url), init);
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      json: async () => out.body,
    };
  };
  return { fetchImpl, calls };
}

const BASE_DEPS = (fetchImpl, homeDir) => ({
  baseUrl: 'http://127.0.0.1:7358',
  env: fakeEnv,
  homeDir: homeDir || fakeHome(),
  fetchImpl,
  timeoutMs: 2000,
});

// ═══════════════════════════════════════════════════════════════════════

test('M-01a · pc_mcode_send 参数：text 必填，服务端注入的 task_id/pending_id/reply_to 放行', () => {
  const good = validateClientToolArgs('pc_mcode_send', {
    text: '做点事', worker_id: 'w-1', effort: 'high', permission: 'full',
    taskId: 'T-306', pending_id: 'p-1', reply_to_business_session_id: 's-1',
    reply_channel: 'inbox',
  });
  assert.equal(good.ok, true, JSON.stringify(good));

  const missing = validateClientToolArgs('pc_mcode_send', {});
  assert.equal(missing.ok, false);
  assert.ok(missing.missing.includes('text'));
  const bad = validateClientToolArgs('pc_mcode_send', { text: 'x', effort: 'insane' });
  assert.equal(bad.ok, false);
  assert.ok(bad.invalid.includes('effort'));
  const polluted = validateClientToolArgs('pc_mcode_send', { text: 'x', delivery_id: 'evil' });
  assert.equal(polluted.ok, false);
  assert.ok(polluted.unknown.includes('delivery_id'));
});

test('M-01b · pc_mcode_send 参数：resume 允许 string|boolean；files 必须 string[]', () => {
  assert.equal(validateClientToolArgs('pc_mcode_send', { text: 'x', resume: true }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_send', { text: 'x', resume: 'sess-1' }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_send', { text: 'x', resume: 3 }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_send', { text: 'x', files: ['a', 'b'] }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_send', { text: 'x', files: [1] }).ok, false);
});

test('M-01c · pc_mcode_read anyOf + pc_mcode_control action 枚举', () => {
  assert.equal(validateClientToolArgs('pc_mcode_read', {}).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_read', { job_id: 'p-1' }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_read', { worker_id: 'w-1', since_seq: 3 }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_read', { worker_id: 'w-1', since_seq: -1 }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_control', { worker_id: 'w-1', action: 'close' }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_control', { worker_id: 'w-1', action: 'rm' }).ok, false);
});

test('M-02 · 能力串：mcode-code 是独立键、不借 claude-code（老串逐字不变）', () => {
  const base = { pty: true, job: true };
  assert.equal(buildCapabilityString(base), 'client-tools=1,pty=1,fs=1,screen=1,os=1,job=1');
  assert.equal(
    buildCapabilityString({ ...base, claudeCode: true }),
    'client-tools=1,pty=1,fs=1,screen=1,os=1,job=1,claude-code=1',
  );
  assert.equal(
    buildCapabilityString({ ...base, mcodeCode: true }),
    'client-tools=1,pty=1,fs=1,screen=1,os=1,job=1,mcode-code=1',
  );
  assert.equal(
    buildCapabilityString({ ...base, claudeCode: true, mcodeCode: true }),
    'client-tools=1,pty=1,fs=1,screen=1,os=1,job=1,claude-code=1,mcode-code=1',
  );
  // 两处口径 = 同一 builder；deviceClient / renderer 都只取 deviceCapabilities() 这一份。
  const deviceSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/deviceClient.ts'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(ROOT, 'src/lib/client-capabilities.ts'), 'utf8');
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/ipc.ts'), 'utf8');
  assert.match(deviceSrc, /buildCapabilityString\(\{[\s\S]*?mcodeCode/);
  assert.match(ipcSrc, /client-tool-capabilities[\s\S]*?deviceCapabilities\(\)/);
  assert.match(rendererSrc, /clientTools\?\.capabilities\?\.\(\)/);
  assert.doesNotMatch(rendererSrc, /mcode-code=1/, 'renderer 不许自己另拼一份能力串');
});

test('M-03 · 桥错误映射：401/403/404/429/503/网络/缺 token 全部可读失败', async () => {
  const cases = [
    [401, {}, 'bridge_auth_failed'],
    [403, {}, 'bridge_auth_failed'],
    [404, { error: 'WORKER_NOT_FOUND', message: 'gone' }, 'worker_not_found'],
    [429, { error: 'CONCURRENCY_LIMIT', message: 'busy' }, 'concurrency_limit'],
    [503, { error: 'MCODE_UNAVAILABLE', message: 'no cli' }, 'mcode_unavailable'],
    [400, { error: 'PROMPT_REJECTED', message: 'bad' }, 'prompt_rejected'],
  ];
  for (const [status, body, code] of cases) {
    const { fetchImpl } = makeFetch(() => ({ status, body }));
    await assert.rejects(
      () => bridge.mcodeReadEvents('w-1', {}, BASE_DEPS(fetchImpl)),
      (e) => e.code === code && !JSON.stringify(e).includes(FAKE_TOKEN),
    );
  }
  // 网络错 ⇒ bridge_request_failed（不静默挂单）
  await assert.rejects(
    () => bridge.mcodeReadEvents('w-1', {}, BASE_DEPS(async () => { throw new Error('ECONNREFUSED'); })),
    (e) => e.code === 'bridge_request_failed',
  );
  // 没有 token ⇒ bridge_not_configured（不猜、不报 token 值）
  await assert.rejects(
    () => bridge.mcodeReadEvents('w-1', {}, {
      ...BASE_DEPS(makeFetch(() => ({ status: 200, body: {} })).fetchImpl),
      env: {}, homeDir: os.tmpdir(),
    }),
    (e) => e.code === 'bridge_not_configured' && !e.message.includes(FAKE_TOKEN),
  );
  // 非 loopback 地址硬拒（不许打生产）
  await assert.rejects(
    () => bridge.mcodeSpawn({ text: 'x' }, {
      ...BASE_DEPS(makeFetch(() => ({ status: 200, body: {} })).fetchImpl),
      baseUrl: 'https://www.gaga.sale/api/v1',
    }),
    (e) => e.code === 'bridge_not_configured',
  );
});

test('M-04 · spawn 语义：worker_id 续用不传 resume；resume=true 无 worker 拒绝', async () => {
  const { fetchImpl, calls } = makeFetch((_url, init) => {
    if (init?.method === 'POST') return { status: 200, body: { ok: true, workerId: 'w-new', sessionId: null } };
    return { status: 200, body: { ok: true, events: [], nextSeq: 0, done: false, status: 'running' } };
  });
  const deps = BASE_DEPS(fetchImpl);
  const r = await bridge.mcodeSpawn({ text: '续做', workerId: 'w-old', resume: true, taskId: 'T-1' }, deps);
  assert.equal(r.workerId, 'w-new');
  const body = calls[0].body;
  assert.equal(body.workerId, 'w-old');
  assert.equal(body.resume, undefined, 'worker_id 续用不许再传 resume（会开新 thread）');
  assert.equal(body.taskId, 'T-1');

  await assert.rejects(
    () => bridge.mcodeSpawn({ text: 'x', resume: true }, deps),
    (e) => e.code === 'prompt_rejected' && /worker_id/.test(e.message),
  );
});

test('M-05 · reporter：done ⇒ 一次 D3（source=local-mcode-code），失败终态也结账', async () => {
  const reports = [];
  const deps = {
    fetchImpl: makeFetch((url) => {
      if (url.includes('/worker/events')) {
        return {
          status: 200,
          body: {
            ok: true,
            events: [{ seq: 1, type: 'exec.completed', workerId: 'w-1' }],
            nextSeq: 1,
            done: true,
            status: 'done',
            sessionId: 'sess-1',
            result: { status: 'succeeded', output: '做完了' },
            error: null,
          },
        };
      }
      return { status: 200, body: { ok: true } };
    }).fetchImpl,
    env: fakeEnv,
    homeDir: fakeHome(),
    baseUrl: 'http://127.0.0.1:7358',
  };
  const reporter = new McodeJobReporter();
  reporter.start(async (jobId, payload) => { reports.push({ jobId, payload }); return true; }, deps);
  reporter.track({ pendingId: 'p-1', workerId: 'w-1', taskId: 'T-1' });
  await reporter.tick();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].jobId, 'p-1');
  assert.equal(reports[0].payload.status, 'ok');
  assert.match(reports[0].payload.stdout, /source=local-mcode-code/);
  assert.match(reports[0].payload.stdout, /做完了/);
  await reporter.tick();
  assert.equal(reports.length, 1, '同一 job 只回传一次');
  reporter.stop();

  // worker 不存在 ⇒ 立刻失败结账（不静默挂单）
  const fails = [];
  const r2 = new McodeJobReporter();
  r2.start(async (jobId, payload) => { fails.push({ jobId, payload }); return true; }, {
    ...deps,
    fetchImpl: makeFetch(() => ({ status: 404, body: { error: 'WORKER_NOT_FOUND', message: 'gone' } })).fetchImpl,
  });
  r2.track({ pendingId: 'p-2', workerId: 'gone' });
  await r2.tick();
  assert.equal(fails.length, 1);
  assert.equal(fails[0].payload.status, 'error');
  assert.match(fails[0].payload.error, /worker_not_found/);
  r2.stop();
});

test('M-06 · token 纪律：只走 Authorization 头；不进 URL / error / D3 回传体', async () => {
  const { fetchImpl, calls } = makeFetch((_url, init) => {
    if (init?.method === 'POST') return { status: 200, body: { ok: true, workerId: 'w-1', sessionId: null } };
    return { status: 200, body: { ok: true, events: [], nextSeq: 0, done: false, status: 'running' } };
  });
  const home = fakeHome();
  await bridge.mcodeSpawn({ text: 'x' }, BASE_DEPS(fetchImpl, home));
  for (const c of calls) {
    assert.equal(c.url.includes(FAKE_TOKEN), false);
    assert.equal(c.hasAuth, true);
    assert.equal(c.authHeader, `Bearer ${FAKE_TOKEN}`);
    assert.equal(JSON.stringify(c.body).includes(FAKE_TOKEN), false);
  }
  // 失败对象也不含 token
  const { fetchImpl: badFetch } = makeFetch(() => ({ status: 503, body: { error: 'MCODE_UNAVAILABLE', message: 'no cli' } }));
  let errText = '';
  try { await bridge.mcodeSpawn({ text: 'x' }, BASE_DEPS(badFetch, home)); } catch (e) { errText = JSON.stringify(e); }
  assert.equal(errText.includes(FAKE_TOKEN), false);
  // executor 的五个 case 必须存在（源码级断言，防漏接线）
  const executorSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/executor.ts'), 'utf8');
  for (const tool of [
    'pc_mcode_send', 'pc_mcode_read', 'pc_mcode_control', 'pc_mcode_list', 'pc_mcode_append',
  ]) {
    assert.match(executorSrc, new RegExp(`case '${tool}'`));
  }
});

// ═══════════════════════════════════════════════════════════════════════
// [T-306-mcode 增量] pc_mcode_list / pc_mcode_append
// ═══════════════════════════════════════════════════════════════════════

test('M-07 · pc_mcode_list 参数规则：limit/offset 可选整数，拒绝内部字段', () => {
  assert.equal(validateClientToolArgs('pc_mcode_list', {}).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_list', { limit: 10, offset: 5 }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_list', { limit: 0 }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_list', { offset: -1 }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_list', { delivery_id: 'evil' }).ok, false);
});

test('M-08 · mcodeListWorkers：调 /workers、映射字段、分页提示如实标 truncated', async () => {
  const { fetchImpl, calls } = makeFetch(() => ({
    status: 200,
    body: {
      ok: true,
      workers: [
        {
          workerId: 'w-1', sessionId: 's-1', status: 'running', cwd: 'D:/x',
          model: null, startedAt: 123, lastSeq: 7, error: null, pendingQueue: 1,
          secretInternalField: 'must-not-leak',
        },
        { workerId: 'w-2', sessionId: null, status: 'done', cwd: 'D:/y' },
      ],
    },
  }));
  const deps = BASE_DEPS(fetchImpl);
  const full = await bridge.mcodeListWorkers({}, deps);
  assert.equal(full.total, 2);
  assert.equal(full.truncated, false);
  assert.deepEqual(full.workers.map((w) => w.workerId), ['w-1', 'w-2']);
  assert.equal(full.workers[0].lastSeq, 7);
  assert.equal(full.workers[0].pendingQueue, 1);
  assert.equal(JSON.stringify(full).includes('secretInternalField'), false, '只挑公开字段');
  assert.ok(calls[0].url.endsWith('/workers'));
  assert.equal(calls[0].hasAuth, true);

  const page = await bridge.mcodeListWorkers({ limit: 1, offset: 0 }, deps);
  assert.deepEqual(page.workers.map((w) => w.workerId), ['w-1']);
  assert.equal(page.total, 2);
  assert.equal(page.truncated, true, '还有没返回的 worker ⇒ 标全量提示');
});

test('M-09 · append：只回投递回执，不建 pending / 不订阅 reporter / 不写 work_unit', async () => {
  const { fetchImpl, calls } = makeFetch(() => ({ status: 200, body: { ok: true, queued: true } }));
  const deps = BASE_DEPS(fetchImpl);
  const r = await bridge.mcodeAppendToWorker('w-1', '补充一下', deps);
  assert.equal(r.queued, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/worker/send'));
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { workerId: 'w-1', text: '补充一下' });

  // 源码级证明：pcMcodeAppend 函数体里没有后台派单 / 结算 / 订阅路径。
  const executorSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/executor.ts'), 'utf8');
  const m = executorSrc.match(/async function pcMcodeAppend\([\s\S]*?\n\}/);
  assert.ok(m, '应找到 pcMcodeAppend 函数体');
  for (const banned of [
    'mcodeJobReporter', 'reportJobResult', 'work_unit', 'pendingId', 'mcodeSpawn', 'mcodeReadEvents',
  ]) {
    assert.equal(m[0].includes(banned), false, `append 不得触碰 ${banned}`);
  }
  // 参数规则：worker_id/text 必填，task_id 只是关联键
  assert.equal(validateClientToolArgs('pc_mcode_append', { worker_id: 'w-1', text: 'x' }).ok, true);
  assert.equal(validateClientToolArgs('pc_mcode_append', { text: 'x' }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_append', { worker_id: 'w-1' }).ok, false);
  assert.equal(validateClientToolArgs('pc_mcode_append', { worker_id: 'w-1', text: 'x', task_id: 'T-9' }).ok, true);
});

test('M-10 · 新工具复用既有错误码映射 + token 不进日志/回传体', async () => {
  // list：503 ⇒ mcode_unavailable（与既有 send/read/control 同码）
  const { fetchImpl: badFetch } = makeFetch(() => ({
    status: 503, body: { error: 'MCODE_UNAVAILABLE', message: 'no cli' },
  }));
  await assert.rejects(
    () => bridge.mcodeListWorkers({}, BASE_DEPS(badFetch)),
    (e) => e.code === 'mcode_unavailable' && !JSON.stringify(e).includes(FAKE_TOKEN),
  );
  // append：404 WORKER_NOT_FOUND ⇒ worker_not_found（同码）
  const { fetchImpl: missingFetch, calls } = makeFetch(() => ({
    status: 404, body: { error: 'WORKER_NOT_FOUND', message: 'gone' },
  }));
  await assert.rejects(
    () => bridge.mcodeAppendToWorker('gone', 'x', BASE_DEPS(missingFetch)),
    (e) => e.code === 'worker_not_found',
  );
  for (const c of calls) {
    assert.equal(c.url.includes(FAKE_TOKEN), false);
    assert.equal(c.authHeader, `Bearer ${FAKE_TOKEN}`);
    assert.equal(JSON.stringify(c.body).includes(FAKE_TOKEN), false);
  }
});
