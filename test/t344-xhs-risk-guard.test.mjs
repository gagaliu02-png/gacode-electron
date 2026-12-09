/**
 * test/t344-xhs-risk-guard.test.mjs —— T-344 xhs-dots 端侧 P0 风控护栏
 *
 * 覆盖：
 *   1. 非 xhs-dots provider 完全不走 guard（连时钟都不读）
 *   2. 全局最小间隔 1s / 冷却分组（ask 10s、login 30s、misc 5s）
 *   3. 全局串行：第二个调用排队等，上一个没跑完绝不并发
 *   4. 排队超时被拒（不无限排队）
 *   5. 限额：xhs_ask 每小时 20 / 每天 60；其它工具每小时 60
 *   6. 风险熔断：命中信号 → 冷却 5min → 10min（封顶 30min），期间所有工具被拒
 *      状态码必须有 HTTP/状态上下文（裸 429/461/471 不熔断）；provider 抛错也要扫
 *   7. 状态持久化：重启（新 guard 实例 + 同一 stateFile）不洗白熔断/额度；坏文件 fail closed
 *   8. fail closed：护栏自己坏了 ⇒ 拒绝；provider 自己的报错原样上抛
 *   9. 日志/提示/状态文件不含 cookie / token / 工具入参 / 返回正文
 *  10. 接线：executor.ts 的 pcMcpCall 真的包了 guard；护栏拒绝与工具故障文案分开
 *
 * 纯模块测试：不依赖 Electron、不起服务、不 sleep 真实时间（假时钟）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

// 单测环境没有 electron ⇒ mcpConfigDir() 落到临时目录，绝不碰用户真实 userData。
process.env.GACODE_USER_DATA_DIR = path.join(HERE, '.tmp-t344');
delete process.env.GACODE_INSTANCE_PROFILE;

const {
  createXhsRiskGuard,
  XhsRiskGuardError,
  XHS_PROVIDER_ID,
  XHS_FUSE_MESSAGE,
  XHS_QUEUE_TIMEOUT_MS,
  mcpCallErrorText,
} = await import('../electron/client-tools/mcpRiskGuard.ts');

const XHS = XHS_PROVIDER_ID;
const OK = { content: [{ type: 'text', text: 'ok' }], isError: false };
const TMP_DIR = process.env.GACODE_USER_DATA_DIR;

/** 每个用例一份独立 stateFile（重启测试靠显式共享同一个文件）。 */
let stateSerial = 0;

/** 假时钟 + 假 sleep（每个 poll 推进 25ms，行为与生产一致但不用真等）。 */
function harness(opts = {}) {
  let t = 1_700_000_000_000;
  const logs = [];
  const stateFile = opts.stateFile ?? path.join(TMP_DIR, `state-${++stateSerial}.json`);
  const common = {
    now: () => { if (opts.clockDown) throw new Error('clock down'); return t; },
    sleep: (ms) => new Promise((resolve) => {
      setImmediate(() => { t += ms; resolve(); });
    }),
    logRisk: (e) => {
      if (opts.logDown) throw new Error('log down');
      logs.push(e);
    },
    stateFile,
  };
  const make = (extra = {}) => createXhsRiskGuard({ ...common, ...extra });
  return {
    guard: make(),
    make,
    logs,
    stateFile,
    advance: (ms) => { t += ms; },
    now: () => t,
  };
}

/** 让出 n 个 macrotask 轮次（让排队中的调用真的去轮询）。 */
function tick(n = 1) {
  return new Promise((resolve) => {
    let i = 0;
    const step = () => { if (++i >= n) resolve(); else setImmediate(step); };
    setImmediate(step);
  });
}

// ── 1. 非 xhs-dots 不走 guard ──────────────────────────────────────────────

test('RG-1 非 xhs-dots provider 不走 guard：连时钟都不读、0ms 连发也放行', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return { content: [{ type: 'text', text: 'captcha 429' }], isError: false }; };
  const r1 = await h.guard.guard('other-provider', 'xhs_ask', invoke);
  const r2 = await h.guard.guard('other-provider', 'xhs_ask', invoke); // 0ms 间隔
  assert.equal(calls, 2, '非 xhs-dots 必须原样放行');
  assert.equal(r1.isError, false, '非 xhs-dots 不该被熔断改写');
  assert.equal(r2.content[0].text, 'captcha 429', '非 xhs-dots 不该被插熔断提示');
  assert.equal(h.logs.length, 0, '非 xhs-dots 不该产生风险日志');
});

test('RG-1b 非 xhs-dots 连坏掉的时钟都不碰（guard 只保护 xhs-dots）', async () => {
  const h = harness({ clockDown: true });
  const r = await h.guard.guard('other-provider', 'xhs_ask', async () => OK);
  assert.equal(r.isError, false);
});

// ── 2. 冷却 / 最小间隔 ────────────────────────────────────────────────────

test('RG-2 全局最小间隔：两个不同分组的工具 0ms 连发也被拒', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  await h.guard.guard(XHS, 'xhs_ask', invoke);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_sessions', invoke), /调用太频繁/);
  assert.equal(calls, 1, '被拒的调用不许真的发出去');
});

test('RG-3 xhs_ask 冷却 10s：1s 后仍被拦，10s 后放行', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  await h.guard.guard(XHS, 'xhs_ask', invoke);
  h.advance(1_000);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_ask', invoke), /冷却中/);
  h.advance(9_000); // 距首次 10s
  await h.guard.guard(XHS, 'xhs_ask', invoke);
  assert.equal(calls, 2);
});

test('RG-4 登录组共用 30s：xhs_login 之后 xhs_login_status 也要等', async () => {
  const h = harness();
  const invoke = async () => OK;
  await h.guard.guard(XHS, 'xhs_login', invoke);
  h.advance(5_000);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_login_status', invoke), /冷却中/);
  h.advance(25_000); // 距首次 30s
  await h.guard.guard(XHS, 'xhs_login_status', invoke);
});

test('RG-5 misc 组 5s：xhs_sessions 之后 xhs_history 也要等', async () => {
  const h = harness();
  const invoke = async () => OK;
  await h.guard.guard(XHS, 'xhs_sessions', invoke);
  h.advance(1_000);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_history', invoke), /冷却中/);
  h.advance(4_000);
  await h.guard.guard(XHS, 'xhs_history', invoke);
});

test('RG-5b 未知工具按 5s 兜底冷却', async () => {
  const h = harness();
  const invoke = async () => OK;
  await h.guard.guard(XHS, 'xhs_brand_new_tool', invoke);
  h.advance(1_000);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_brand_new_tool', invoke), /冷却中/);
});

// ── 3. 全局串行 ───────────────────────────────────────────────────────────

test('RG-6 全局串行：上一个没跑完，第二个排队等待、绝不并发', async () => {
  const h = harness();
  const order = [];
  let releaseA;
  const a = h.guard.guard(XHS, 'xhs_ask', async () => {
    order.push('A:start');
    await new Promise((r) => { releaseA = r; });
    order.push('A:end');
    return OK;
  });
  await tick(2);
  assert.deepEqual(order, ['A:start'], 'A 应该已经拿到执行槽');

  const b = h.guard.guard(XHS, 'xhs_sessions', async () => {
    order.push('B:start');
    return OK;
  });
  // 让 B 真的轮询一会儿（每次 poll 推进 25ms 假时钟 ⇒ 60 次足够过 1s 全局间隔）
  await tick(60);
  assert.deepEqual(order, ['A:start'], 'A 没跑完之前 B 不许并发执行');

  releaseA();
  await a;
  await b;
  assert.deepEqual(order, ['A:start', 'A:end', 'B:start'], 'B 必须等 A 结束后才执行');
});

test('RG-7 排队超时：占用超过 10s 仍未轮到 ⇒ 拒绝，不无限排队', async () => {
  const h = harness();
  let releaseA;
  let bCalled = false;
  const a = h.guard.guard(XHS, 'xhs_ask', async () => {
    await new Promise((r) => { releaseA = r; });
    return OK;
  });
  await tick(2);

  await assert.rejects(
    () => h.guard.guard(XHS, 'xhs_sessions', async () => { bCalled = true; return OK; }),
    /排队超过/,
  );
  assert.equal(bCalled, false, '超时的调用不许发出去');
  assert.equal(XHS_QUEUE_TIMEOUT_MS, 10_000);

  releaseA();
  await a;
});

// ── 4. 限额 ───────────────────────────────────────────────────────────────

test('RG-8 xhs_ask 每小时上限 20：第 21 次被拒', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  for (let i = 0; i < 20; i += 1) {
    await h.guard.guard(XHS, 'xhs_ask', invoke);
    h.advance(10_000);
  }
  assert.equal(calls, 20);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_ask', invoke), /本小时上限（20 次\/小时）/);
  assert.equal(calls, 20, '超限的调用不许发出去');
});

test('RG-9 xhs_ask 每天上限 60：跨小时窗口后第 61 次被拒', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  for (let batch = 0; batch < 3; batch += 1) {
    for (let i = 0; i < 20; i += 1) {
      await h.guard.guard(XHS, 'xhs_ask', invoke);
      h.advance(10_000);
    }
    h.advance(60 * 60 * 1000); // 进下一个小时窗口
  }
  assert.equal(calls, 60);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_ask', invoke), /今日上限（60 次\/天）/);
  assert.equal(calls, 60);
});

test('RG-10 其它工具共用每小时 60 档：换工具名也绕不过去', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  const names = ['xhs_sessions', 'xhs_history', 'xhs_cookie', 'xhs_logout'];
  for (let i = 0; i < 60; i += 1) {
    await h.guard.guard(XHS, names[i % names.length], invoke);
    h.advance(5_000);
  }
  assert.equal(calls, 60);
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_sessions', invoke), /本小时上限（60 次\/小时）/);
  assert.equal(calls, 60);
});

// ── 5. 风险熔断 ───────────────────────────────────────────────────────────

test('RG-11 命中风险信号 ⇒ 本次标错 + 熔断 5min，期间所有工具被拒', async () => {
  const h = harness();
  const risk = async () => ({
    content: [{ type: 'text', text: '需要完成安全验证，verifyuuid=abc' }],
    isError: false,
  });

  const r = await h.guard.guard(XHS, 'xhs_ask', risk);
  assert.equal(r.isError, true, '命中风控的这次必须按错误返回');
  assert.equal(r.content[0].text, XHS_FUSE_MESSAGE, '熔断提示必须排在最前面');
  assert.equal(r.content[1].text, '需要完成安全验证，verifyuuid=abc', '原始返回要保留');
  assert.equal(h.logs.length, 1);
  // 一段文本可能同时命中多个信号 ⇒ 按 XHS_RISK_PATTERNS 的顺序记第一个命中项。
  assert.equal(h.logs[0].kind, 'verifyuuid');
  assert.equal(h.logs[0].status, null);
  assert.equal(h.logs[0].strike, 1);
  assert.equal(h.logs[0].cooldownSec, 300);

  h.advance(60_000); // 1min 后仍在 5min 冷却里
  let called = false;
  await assert.rejects(
    () => h.guard.guard(XHS, 'xhs_sessions', async () => { called = true; return OK; }),
    /已暂停/,
  );
  assert.equal(called, false, '熔断期间任何 xhs-dots 工具都不许发出去');
});

test('RG-12 熔断升级 5min → 10min；干净调用后计数归零', async () => {
  const h = harness();
  const risk = async () => ({ content: [{ type: 'text', text: 'captcha' }], isError: false });
  const ok = async () => OK;

  await h.guard.guard(XHS, 'xhs_ask', risk); // strike 1 ⇒ 5min
  h.advance(6 * 60 * 1000);
  await h.guard.guard(XHS, 'xhs_ask', risk); // strike 2 ⇒ 10min
  assert.equal(h.logs[1].strike, 2);
  assert.equal(h.logs[1].cooldownSec, 600);

  h.advance(6 * 60 * 1000); // 只过了 6min，10min 冷却没过
  await assert.rejects(() => h.guard.guard(XHS, 'xhs_sessions', ok), /已暂停/);

  h.advance(5 * 60 * 1000); // 过了 11min
  await h.guard.guard(XHS, 'xhs_sessions', ok); // 干净调用 ⇒ strike 归零
  h.advance(6 * 60 * 1000);
  await h.guard.guard(XHS, 'xhs_ask', risk); // 重新从 strike 1 起算
  assert.equal(h.logs[2].strike, 1);
  assert.equal(h.logs[2].cooldownSec, 300);
});

test('RG-13 各类风险信号都能识别（含 429/461/471 状态码）', async () => {
  const cases = [
    { text: 'HTTP 429 Too Many Requests', kind: 'http_429', status: 429 },
    { text: 'HTTP 461', kind: 'http_461', status: 461 },
    { text: 'HTTP 471', kind: 'http_471', status: 471 },
    { text: 'redirected to https://www.xiaohongshu.com/website-login/captcha', kind: 'website_login_captcha', status: null },
    { text: 'captcha needed', kind: 'captcha', status: null },
    { text: 'verifyuuid=deadbeef', kind: 'verifyuuid', status: null },
    { text: 'verifytype=slide', kind: 'verifytype', status: null },
    { text: '请输入验证码', kind: '验证码', status: null },
    { text: '账号触发风控', kind: '风控', status: null },
    { text: '安全验证', kind: '安全验证', status: null },
    { text: 'risk control triggered', kind: 'risk_control', status: null },
    { text: 'blocked by security check', kind: 'blocked', status: null },
  ];
  for (const c of cases) {
    const h = harness();
    await h.guard.guard(XHS, 'xhs_ask', async () => ({
      content: [{ type: 'text', text: c.text }],
      isError: false,
    }));
    assert.equal(h.logs.length, 1, `没识别出：${c.text}`);
    assert.equal(h.logs[0].kind, c.kind, `kind 不对：${c.text}`);
    assert.equal(h.logs[0].status, c.status, `status 不对：${c.text}`);
  }
});

test('RG-14 raw 里的 stdout/stderr 片段也要扫（不只 content）', async () => {
  const h = harness();
  await h.guard.guard(XHS, 'xhs_ask', async () => ({
    content: [],
    isError: false,
    raw: { stderr: 'Traceback ... verifytype=slide ...' },
  }));
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].kind, 'verifytype');
});

test('RG-15 普通报错（Target.createTarget: Not supported）不该误触发熔断', async () => {
  const h = harness();
  const r = await h.guard.guard(XHS, 'xhs_login_status', async () => ({
    content: [{ type: 'text', text: 'Error executing tool xhs_login_status' }],
    isError: true,
  }));
  assert.equal(r.isError, true);
  assert.equal(h.logs.length, 0, '技术报错不是风控信号');
  h.advance(1_000);
  await h.guard.guard(XHS, 'xhs_sessions', async () => OK); // 没被熔断
});

// ── 6. fail closed ────────────────────────────────────────────────────────

test('RG-16 护栏自己坏了 ⇒ 拒绝（绝不放行）', async () => {
  const clockDown = harness({ clockDown: true });
  let called = false;
  await assert.rejects(
    () => clockDown.guard.guard(XHS, 'xhs_ask', async () => { called = true; return OK; }),
    (e) => e instanceof XhsRiskGuardError && /护栏内部异常/.test(e.message),
  );
  assert.equal(called, false);

  const logDown = harness({ logDown: true });
  await assert.rejects(
    () => logDown.guard.guard(XHS, 'xhs_ask', async () => ({
      content: [{ type: 'text', text: 'captcha' }],
      isError: false,
    })),
    (e) => e instanceof XhsRiskGuardError,
  );
});

test('RG-17 provider 自己的报错原样上抛（不被护栏吞掉/改写）', async () => {
  const h = harness();
  await assert.rejects(
    () => h.guard.guard(XHS, 'xhs_ask', async () => { throw new Error('provider boom'); }),
    /provider boom/,
  );
  // 失败后执行槽必须还回去
  h.advance(11_000);
  await h.guard.guard(XHS, 'xhs_ask', async () => OK);
});

// ── 7. 日志 / 提示脱敏 ────────────────────────────────────────────────────

test('RG-18 日志与提示不含 cookie / token / 工具入参', async () => {
  const h = harness();
  const SECRET = 'SUPER_SECRET_VALUE';
  const r = await h.guard.guard(XHS, 'xhs_ask', async () => ({
    content: [{ type: 'text', text: `web_session=${SECRET} a1=${SECRET} 需要验证码` }],
    isError: true,
    raw: { stdout: `token=${SECRET}` },
  }));

  const logsDump = JSON.stringify(h.logs);
  for (const word of [SECRET, 'web_session', 'a1', 'token', 'stdout']) {
    assert.ok(!logsDump.includes(word), `风险日志泄露了 ${word}`);
  }
  assert.deepEqual(
    Object.keys(h.logs[0]).sort(),
    ['at', 'cooldownSec', 'kind', 'providerId', 'status', 'strike', 'toolName'],
    '风险日志只能是白名单字段',
  );
  assert.equal(h.logs[0].providerId, XHS);
  assert.equal(h.logs[0].toolName, 'xhs_ask');

  assert.equal(r.content[0].text, XHS_FUSE_MESSAGE);
  assert.ok(!XHS_FUSE_MESSAGE.includes(SECRET), '熔断提示不含凭据');

  const h2 = harness();
  await h2.guard.guard(XHS, 'xhs_ask', async () => OK);
  h2.advance(1_000);
  await assert.rejects(
    () => h2.guard.guard(XHS, 'xhs_ask', async () => OK),
    (e) => !e.message.includes(SECRET) && !e.message.includes('question'),
  );
});

// ── 8. 接线 ───────────────────────────────────────────────────────────────

test('RG-19 executor.ts 的 pcMcpCall 真的包了 guard', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/client-tools/executor.ts'), 'utf8');
  assert.match(src, /import \{[^}]*withXhsRiskGuard[^}]*\} from '\.\/mcpRiskGuard\.ts'/, 'executor 必须 import guard');
  const start = src.indexOf('async function pcMcpCall(');
  assert.ok(start >= 0, '找不到 pcMcpCall');
  const body = src.slice(start, start + 1200);
  assert.match(body, /withXhsRiskGuard\(\s*providerId,\s*toolName/, 'pcMcpCall 必须用 guard 包住调用');
  assert.ok(
    !/await callMcpTool\(providerId, toolName, input\)/.test(body),
    'pcMcpCall 不许绕过 guard 直接 await callMcpTool',
  );
});

test('RG-20 mcpProviders.ts 没被污染（其它 provider 行为不变）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/client-tools/mcpProviders.ts'), 'utf8');
  assert.ok(!src.includes('mcpRiskGuard'), 'callMcpTool 保持通用逻辑，不许塞风控');
});

test('RG-21 默认日志只落本机文件，且只含白名单字段', async () => {
  const { defaultXhsRiskLog } = await import('../electron/client-tools/mcpRiskGuard.ts');
  const dir = process.env.GACODE_USER_DATA_DIR;
  const file = path.join(dir, 'xhs-risk-events.log');
  try { fs.rmSync(file, { force: true }); } catch { /* 还没有 */ }

  defaultXhsRiskLog({
    providerId: XHS,
    toolName: 'xhs_ask',
    kind: 'http_429',
    status: 429,
    strike: 1,
    cooldownSec: 300,
    at: '2026-12-09T00:00:00.000Z',
  });

  const text = fs.readFileSync(file, 'utf8');
  const row = JSON.parse(text.trim());
  assert.deepEqual(Object.keys(row).sort(), ['at', 'cooldownSec', 'kind', 'providerId', 'status', 'strike', 'toolName']);
  assert.equal(row.status, 429);
});

// ── 9. 状态码必须有上下文（裸数字不熔断）────────────────────────────────

test('RG-22 裸 429/461/471 和裸 blocked 都不熔断（正文误伤防护）', async () => {
  const texts = ['这篇笔记有 429 人点赞', '耗时 471s', '共 461 条记录', 'request blocked'];
  for (const text of texts) {
    const h = harness();
    const r = await h.guard.guard(XHS, 'xhs_ask', async () => ({
      content: [{ type: 'text', text }],
      isError: false,
    }));
    assert.equal(r.isError, false, `不该熔断：${text}`);
    assert.equal(h.logs.length, 0, `不该记风险日志：${text}`);
    h.advance(11_000);
    await h.guard.guard(XHS, 'xhs_ask', async () => OK); // 没进熔断
  }
});

test('RG-23 带上下文的状态码命中：HTTP / status: / status= / 状态码 / 响应', async () => {
  const cases = [
    { text: 'HTTP 429 Too Many Requests', kind: 'http_429', status: 429 },
    { text: 'status: 461', kind: 'http_461', status: 461 },
    { text: 'status=471', kind: 'http_471', status: 471 },
    { text: '状态码 429', kind: 'http_429', status: 429 },
    { text: '响应 471', kind: 'http_471', status: 471 },
    { text: '"code":429', kind: 'http_429', status: 429 },
  ];
  for (const c of cases) {
    const h = harness();
    await h.guard.guard(XHS, 'xhs_ask', async () => ({
      content: [{ type: 'text', text: c.text }],
      isError: false,
    }));
    assert.equal(h.logs.length, 1, `没识别出：${c.text}`);
    assert.equal(h.logs[0].kind, c.kind, `kind 不对：${c.text}`);
    assert.equal(h.logs[0].status, c.status, `status 不对：${c.text}`);
  }
});

// ── 10. 状态持久化（重启不能洗白）────────────────────────────────────────

test('RG-24 熔断中重启（新 guard 实例 + 同一 stateFile）仍被拒', async () => {
  const h = harness();
  await h.guard.guard(XHS, 'xhs_login', async () => ({
    content: [{ type: 'text', text: '需要用验证码' }],
    isError: false,
  }));
  assert.equal(h.logs.length, 1);
  assert.ok(fs.existsSync(h.stateFile), '状态必须落盘');

  // 模拟 app 重启：全新实例，只共享 stateFile。
  const h2 = harness({ stateFile: h.stateFile });
  let called = false;
  await assert.rejects(
    () => h2.guard.guard(XHS, 'xhs_sessions', async () => { called = true; return OK; }),
    /已暂停/,
  );
  assert.equal(called, false, '重启不许绕过熔断');
});

test('RG-25 当日额度重启不清零：21 次 xhs_ask 后新实例仍被拒', async () => {
  const h = harness();
  let calls = 0;
  const invoke = async () => { calls += 1; return OK; };
  for (let i = 0; i < 20; i += 1) {
    await h.guard.guard(XHS, 'xhs_ask', invoke);
    h.advance(10_000);
  }
  assert.equal(calls, 20);

  const h2 = harness({ stateFile: h.stateFile });
  // 新实例的时钟必须和 h 一致（h 每次循环后 advance 了 10s）；否则会先撞上 1s 全局间隔。
  // 这里直接读 h.now()，让 quota 检查先于冷却检查生效。
  h2.advance(h.now() - h2.now());
  await assert.rejects(() => h2.guard.guard(XHS, 'xhs_ask', invoke), /本小时上限（20 次\/小时）/);
  assert.equal(calls, 20, '重启后的超限调用不许发出去');
});

test('RG-26 状态文件损坏 ⇒ fail closed（拒绝，不放行，不覆盖）', async () => {
  const h = harness();
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(h.stateFile, '{ this is not JSON', 'utf8');
  const before = fs.readFileSync(h.stateFile, 'utf8');

  let called = false;
  await assert.rejects(
    () => h.guard.guard(XHS, 'xhs_ask', async () => { called = true; return OK; }),
    (e) => e instanceof XhsRiskGuardError && /状态文件损坏|已拒绝调用/.test(e.message),
  );
  assert.equal(called, false, '坏状态文件不许放行');
  assert.equal(fs.readFileSync(h.stateFile, 'utf8'), before, '不许悄悄覆盖坏文件洗白熔断');
});

test('RG-27 状态文件只有时间戳/计数，绝不含正文/入参/凭据', async () => {
  const h = harness();
  const SECRET = 'SUPER_SECRET_STATE_VALUE';
  await h.guard.guard(XHS, 'xhs_ask', async () => ({
    content: [{ type: 'text', text: `cookie=${SECRET} 验证码` }],
    isError: false,
  }));

  const raw = fs.readFileSync(h.stateFile, 'utf8');
  assert.ok(!raw.includes(SECRET), '状态文件泄露了正文/凭据');
  const keys = Object.keys(JSON.parse(raw)).sort();
  assert.deepEqual(keys, ['counters', 'fuseUntil', 'lastCallAt', 'lastGroupAt', 'riskStrikes', 'version']);
});

// ── 11. provider 抛错也要扫风险信号 ──────────────────────────────────────

test('RG-28 invoke 抛 captcha 错误 ⇒ 熔断生效，但原错误原样上抛', async () => {
  const h = harness();
  const boom = new Error('transport failure: captcha required');
  const caught = await h.guard.guard(XHS, 'xhs_ask', async () => { throw boom; }).catch((e) => e);
  assert.equal(caught, boom, 'provider 的原错误不许被改写');
  assert.equal(h.logs.length, 1, '抛错里的 captcha 必须触发熔断');
  assert.equal(h.logs[0].kind, 'captcha');

  let called = false;
  await assert.rejects(
    () => h.guard.guard(XHS, 'xhs_sessions', async () => { called = true; return OK; }),
    /已暂停/,
  );
  assert.equal(called, false, '熔断后的调用不许发出去');
});

test('RG-29 invoke 抛 HTTP 429 错误 ⇒ 熔断并记 429', async () => {
  const h = harness();
  await h.guard.guard(XHS, 'xhs_ask', async () => { throw new Error('HTTP 429 from upstream'); }).catch(() => {});
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].kind, 'http_429');
  assert.equal(h.logs[0].status, 429);
});

// ── 12. guard 拒绝与工具故障分开回 ───────────────────────────────────────

test('RG-30 mcpCallErrorText：护栏拒绝前缀「风控护栏拒绝」，provider 故障保持原样', () => {
  const guardErr = new XhsRiskGuardError('xhs-dots 的 xhs_ask 冷却中：请 10s 后重试');
  const guardText = mcpCallErrorText(guardErr);
  assert.ok(guardText.startsWith('风控护栏拒绝：'), `实际文案：${guardText}`);
  assert.ok(guardText.includes('请 10s 后重试'), '具体原因和剩余秒数必须保留');

  const providerText = mcpCallErrorText(new Error('端侧 MCP 工具自身坏了'));
  assert.ok(providerText.startsWith('端侧 MCP 调用失败：'));
  assert.ok(!providerText.includes('风控护栏拒绝'));
});

test('RG-31 executor.ts 的 pcMcpCall 用 mcpCallErrorText 区分两类错误', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/client-tools/executor.ts'), 'utf8');
  const start = src.indexOf('async function pcMcpCall(');
  const body = src.slice(start, start + 1400);
  assert.match(body, /return fail\(mcpCallErrorText\(e\)\)/, 'pcMcpCall 必须用 mcpCallErrorText');
  assert.ok(!body.includes('端侧 MCP 调用失败：'), '不许在 pcMcpCall 里写死旧文案');
});

test.after(() => {
  try { fs.rmSync(path.join(HERE, '.tmp-t344'), { recursive: true, force: true }); } catch { /* 没建就算了 */ }
});
