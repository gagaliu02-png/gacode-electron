/**
 * test/t342-auth-persistence.test.mjs —— 登录态保持（每次重启都要重登的修复）
 *
 * ## 用户报告
 *
 * 「现在 APP 每次重启都要重新登陆，很不科学，能不能设计成登陆过一次，
 *   下一次重启就自动登录啊」
 *
 * ## 根因（已定位）
 *
 * `auth.tsx` 的 hydrate 逻辑里，refresh 失败一律走 `clearPersistedRefreshToken()`
 * ⇒ 把 **30 天有效**的 refresh token 永久删掉。后果：
 *
 *   ① 任何一次网络抖动 / 服务端重启 / 代理切换 ⇒ token 被删
 *   ② 下次启动 `loadPersistedRefreshToken()` 返回 null ⇒ 直接判定未登录
 *   ③ 从此再也恢复不了 ⇒「每次重启都要重登」
 *
 * ## 修复原则
 *
 * **只在服务端明确拒绝（401/403）时才删；网络错误 / 超时 / 5xx 一律保留。**
 *
 * ## 这组测试防什么
 *
 * 静态断言 —— 防止以后有人图省事把「无条件删」改回去。真实的网络行为
 * （断网重试、服务端 5xx）只能在真机上验，这里保证代码结构正确。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const AUTH_SRC = fs.readFileSync(path.join(ROOT, 'src/lib/auth.tsx'), 'utf8');
const API_SRC = fs.readFileSync(path.join(ROOT, 'src/lib/api.ts'), 'utf8');

/** 剔掉注释，避免「注释里提了某个词」让断言变成永远真。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

// ── api.ts：错误要带状态码 ────────────────────────────────────────────────

test('AUTH-1 api.ts 导出 httpError，错误对象带 status', () => {
  const code = stripComments(API_SRC);
  assert.match(code, /export function httpError\s*\(\s*status:\s*number/, 'httpError 必须收 status 参数');
  assert.match(code, /err\.status\s*=\s*status/, 'httpError 必须把 status 挂到错误对象上');
});

test('AUTH-2 api.ts 导出 isAuthRejected，只认 401/403', () => {
  const code = stripComments(API_SRC);
  assert.match(code, /export function isAuthRejected/, '必须有 isAuthRejected');
  // 判据必须是 401 / 403；5xx 不算（那是服务端问题，token 本身有效）
  const fn = code.slice(code.indexOf('export function isAuthRejected'));
  const body = fn.slice(0, fn.indexOf('}') + 1);
  assert.match(body, /401/, '必须包含 401');
  assert.match(body, /403/, '必须包含 403');
  assert.doesNotMatch(
    body,
    /50\d/,
    '5xx 不能算「凭证被拒」—— 那是服务端出问题，token 仍然有效，删了就再也回不来',
  );
});

test('AUTH-3 request() 抛错时带状态码（不再抛裸 Error）', () => {
  const code = stripComments(API_SRC);
  // 找到 request 函数体里那两个 throw 点
  assert.match(
    code,
    /throw httpError\(res\.status/,
    'request() 必须用 httpError(res.status, ...) 抛错，否则调用方拿不到状态码',
  );
});

// ── auth.tsx：只有被拒才删盘 ──────────────────────────────────────────────

test('AUTH-4 hydrate 的 catch 分支按 isAuthRejected 分类处理', () => {
  const code = stripComments(AUTH_SRC);
  assert.match(code, /isAuthRejected\(/, 'hydrate 的 catch 必须调用 isAuthRejected 判断');
  assert.match(
    code,
    /if\s*\(\s*rejected\s*\)/,
    '必须有 rejected 分支（只有它为真才清盘）',
  );
});

test('AUTH-5 hydrate catch 里的清盘调用被 rejected 守卫包住', () => {
  const code = stripComments(AUTH_SRC);
  // 定位 hydrate 的 catch 块（从 `} catch (e) {` 到对应 finally）
  const catchIdx = code.indexOf('hydrate: refresh', 0);
  assert.ok(catchIdx > 0, '找不到 hydrate catch 分支');
  const seg = code.slice(catchIdx, catchIdx + 1600);

  // ⛔ 核心断言：clearPersistedRefreshToken 必须出现在 if (rejected) 之后
  const rejectedIdx = seg.indexOf('if (rejected)');
  const clearIdx = seg.indexOf('clearPersistedRefreshToken');
  assert.ok(rejectedIdx >= 0, 'catch 里找不到 if (rejected) 守卫');
  assert.ok(
    clearIdx > rejectedIdx,
    'clearPersistedRefreshToken 必须在 if (rejected) 块内 —— '
    + '无条件删盘会导致「每次重启都要重登」（本次修的 bug）',
  );
});

test('AUTH-6 clearAuth 的注册按 reason 决定是否删盘', () => {
  const code = stripComments(AUTH_SRC);
  assert.match(
    code,
    /registerAuthAccessors\(\s*\(\)\s*=>\s*accessToken\s*,\s*\(reason\)/,
    'registerAuthAccessors 的 clearer 必须接收 reason 参数',
  );
  assert.match(
    code,
    /reason\s*===\s*['"]rejected['"]/,
    '只有 reason === "rejected" 时才应该删盘',
  );
});

test('AUTH-7 onAuthExpired 不再无条件删盘', () => {
  const code = stripComments(AUTH_SRC);
  const idx = code.indexOf('onAuthExpired');
  assert.ok(idx > 0, '找不到 onAuthExpired');
  const seg = code.slice(idx, idx + 900);
  assert.doesNotMatch(
    seg,
    /clearPersistedRefreshToken/,
    'onAuthExpired（SSE 续期失败）拿不到确切状态码，不该删 30 天有效的凭证',
  );
});

test('AUTH-8 api.ts 的两次 clearAuth 语义不同（unknown vs rejected）', () => {
  const code = stripComments(API_SRC);
  assert.match(code, /clearAuth\(\s*['"]unknown['"]\s*\)/, 'refresh 失败（分不清）应传 unknown');
  assert.match(code, /clearAuth\(\s*['"]rejected['"]\s*\)/, '新 token 仍 401 应传 rejected');
});

// ── 诊断可观测性 ──────────────────────────────────────────────────────────

test('AUTH-9 hydrate 三个关键节点都落诊断日志（不含 token 值）', () => {
  const code = stripComments(AUTH_SRC);
  assert.match(code, /hydrate: 没有读到持久化 refreshToken/, '缺「读不到文件」的日志');
  assert.match(code, /hydrate: 读到持久化 refreshToken/, '缺「读到文件」的日志');
  assert.match(code, /refresh 被服务端拒绝|refresh 临时失败/, '缺失败原因分类日志');
  // ⛔ 绝不能把 token 值写进日志
  assert.doesNotMatch(
    code,
    /diagLog\([^)]*persisted\s*[,)]/,
    '诊断日志里不能直接塞 token 值（这个文件会被翻）',
  );
});
