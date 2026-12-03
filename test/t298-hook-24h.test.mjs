/**
 * T-298 · 「题目挂 24 小时」的三层超时契约钉。
 *
 * ## 为什么要钉
 *
 *   24h 等待是**三层串联**的，任何一层比上一层长 ⇒ 外层先掐 ⇒ 题目作废：
 *     hook timeout（CLI 等 CLI 的上限）  >  桥 QUESTION_WAIT_MS  >  gaclaw pending TTL
 *
 *   ⚠️ 这是 2026-12-03 实测踩过的：45s 时三层都 45/45/120s，勉强对；
 *      改 24h 时若只改一层，就会出现"桥还在等、服务端已超时"或反之。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = path.resolve(HERE, '..');
const readSrc = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// ⚠️ 不 import claudeCodeHookService.ts —— 它依赖 electron 的 deviceClient（无头环境加载不了）。
//   ⇒ 桥可以 import（纯 node 模块），service 的常量从源码里取。
const { QUESTION_WAIT_MS } = await import('../electron/client-tools/claudeCodeHookBridge.ts');

function readConst(src, name) {
  const idx = src.indexOf('export const ' + name);
  if (idx < 0) throw new Error('找不到常量 ' + name);
  const rest = src.slice(idx + ('export const ' + name).length);
  const m = rest.match(/=\s*([^;]+);/);
  if (!m) throw new Error('常量 ' + name + ' 没有值');
  return eval(m[1].replace(/_/g, ''));
}
const HOOK_TIMEOUT_SEC = readConst(readSrc('electron/client-tools/claudeCodeHookService.ts'), 'HOOK_TIMEOUT_SEC');

test('T298-1 · ★ hook timeout = 24 小时', () => {
  assert.strictEqual(HOOK_TIMEOUT_SEC, 24 * 3600, '★ 用户拍板挂 24 小时');
});

test('T298-2 · ★ 桥的等待上限 ≈ 23h50m（比 hook 短 ⇒ 内层先超时）', () => {
  const bridgeMs = QUESTION_WAIT_MS;
  assert.ok(bridgeMs < HOOK_TIMEOUT_SEC * 1000,
    `★ 桥(${bridgeMs}ms) 必须小于 hook(${HOOK_TIMEOUT_SEC * 1000}ms)，否则 hook 先超时、题目作废`);
  assert.ok(bridgeMs > 23 * 3600_000, '★ 要接近 24 小时，不能是短超时');
});

test('T298-3 · ★ gaclaw pending TTL 比桥短（内层先超时 ⇒ 外层拿到"没等到"而非断连）', () => {
  // ⚠️ worktree 下 REPO/.. 不是项目根 ⇒ 显式指向项目根下的 gaclaw。
  const gaclawPath = 'D:/gaga/gaclaw-project/gaclaw/src/llm/cc-question.js';
  if (!fs.existsSync(gaclawPath)) {
    // 别的机器/别的布局 ⇒ 跳过（不算失败，这条是跨仓一致性检查）。
    return;
  }
  const gaclaw = fs.readFileSync(gaclawPath, 'utf8');
  const m = gaclaw.match(/const DEFAULT_TTL_MS = ([^;]+);/);
  assert.ok(m, '★ 要能读到 gaclaw 的 DEFAULT_TTL_MS');
  const ttl = eval(m[1].replace(/_/g, ''));
  assert.ok(ttl <= QUESTION_WAIT_MS,
    `★ gaclaw TTL(${ttl}) 必须 ≤ 桥(${QUESTION_WAIT_MS})，否则服务端先作废、桥还在等`);
});

test('T298-4 · ★ autoInstall 会**刷新**已装 hook 的 timeout（否则老配置永远停在 60s）', () => {
  const svc = readSrc('electron/client-tools/claudeCodeHookService.ts');
  assert.ok(/if \(installed\) \{[\s\S]{0,600}timeoutSec: HOOK_TIMEOUT_SEC/.test(svc),
    '★ 已装时必须用同一个 URL 重装一次以刷新 timeout');
  assert.ok(svc.includes("action: 'refreshed'"), '★ 要能报出 refreshed（区别于首次 installed）');
});

test('T298-5 · ★ install 用的就是 24h 的 HOOK_TIMEOUT_SEC', () => {
  const svc = readSrc('electron/client-tools/claudeCodeHookService.ts');
  assert.ok(/timeoutSec: HOOK_TIMEOUT_SEC/.test(svc), '★ install 必须用常量，别写死 60');
  assert.ok(!/timeoutSec: 60/.test(svc), '★ 不许残留 60s 的写死值');
});
