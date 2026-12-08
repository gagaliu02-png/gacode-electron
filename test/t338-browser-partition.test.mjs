/**
 * test/t338-browser-partition.test.mjs —— T-338 Step6 浏览器登录态持久化
 *
 * ## 背景
 *
 * 用户 2026-12-08 拍板：「我们的浏览器要能记住用户的 cookie，能不能导入后面再说。」
 *
 * ⇒ 方案从「导入 Chrome cookie」改成「独立 persist partition」：
 *    - `persist:` 前缀 ⇒ 登录态落盘到 `userData/Partitions/gacode-browser/`，跨重启保留
 *    - 全局一个、不按 scope 分（登录态是用户级的，不是会话级的）
 *    - 不碰任何 cookie 数据，Chromium 自己写盘
 *
 * ## 这组测试防什么
 *
 * ① 以后有人把 `partition` 删了 ⇒ 退回 `defaultSession`，登录态会污染主窗口（既有隐患复发）
 * ② 以后有人把 `persist:` 前缀去掉 ⇒ 变成内存 session，重启就丢登录态（功能静默失效）
 * ③ 以后有人按 scope 拆 partition ⇒ 各会话登录态不共享，用户体验退化
 *
 * ⚠️ 这些都是**静态断言**（读源码 + 正则）。因为 partition 的真实效果（落盘、跨重启保留）
 *    只有真机验证能覆盖，单测做不到。静态断言只能保证「代码没被改回去」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MAIN_SRC = fs.readFileSync(path.join(ROOT, 'electron/main.ts'), 'utf8');
const VIEWS_SRC = fs.readFileSync(path.join(ROOT, 'electron/browser-views.ts'), 'utf8');

// ── 常量定义 ──────────────────────────────────────────────────────────────

test('PART-1 BROWSER_PARTITION 定义在 browser-views.ts 且带 persist: 前缀', () => {
  const m = VIEWS_SRC.match(/export const BROWSER_PARTITION\s*=\s*'([^']+)'/);
  assert.ok(m, '找不到 BROWSER_PARTITION 定义');
  const value = m[1];
  assert.match(
    value,
    /^persist:/,
    `分区名必须是 persist: 前缀（内存 session 重启即丢登录态），实际是「${value}」`,
  );
  assert.equal(value, 'persist:gacode-browser');
});

test('PART-2 分区名不含 scope 变量（登录态是用户级，不能按会话拆）', () => {
  const m = VIEWS_SRC.match(/export const BROWSER_PARTITION\s*=\s*(.+?);/s);
  assert.ok(m, '找不到 BROWSER_PARTITION 定义');
  const rhs = m[1];
  assert.doesNotMatch(
    rhs,
    /\$\{|scope|sessionId|chatId/,
    `分区名不能按 scope/session 动态拼接 —— 否则各会话登录态不共享。实际定义：${rhs}`,
  );
});

// ── 使用点 ────────────────────────────────────────────────────────────────

test('PART-3 创建 BrowserView 的 webPreferences 里传了 partition', () => {
  // 从 `new BrowserView({` 起，按花括号配平切出那段对象字面量
  const start = MAIN_SRC.indexOf('new BrowserView({');
  assert.ok(start >= 0, '找不到 new BrowserView({ 调用点');

  let depth = 0;
  let end = -1;
  for (let i = MAIN_SRC.indexOf('{', start); i < MAIN_SRC.length; i += 1) {
    const ch = MAIN_SRC[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > start, 'new BrowserView({ 的花括号没配平（切不出块）');

  const block = MAIN_SRC.slice(start, end + 1);
  // 剔掉注释，避免「注释里提了 partition」让断言变成永远真
  const noComment = block
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');

  assert.match(
    noComment,
    /partition\s*:/,
    'new BrowserView 的 webPreferences 里**没有** partition —— '
    + '会退回 defaultSession，浏览器登录态与主窗口互相污染（本次修的既有隐患）',
  );
  assert.match(
    noComment,
    /partition\s*:\s*BROWSER_PARTITION/,
    'partition 必须用 BROWSER_PARTITION 常量，不要就地写死字符串（改一处口径要一致）',
  );
});

test('PART-4 main.ts 确实 import 了 BROWSER_PARTITION', () => {
  const importBlock = MAIN_SRC.slice(0, MAIN_SRC.indexOf("from './browser-views'"));
  assert.match(
    importBlock,
    /BROWSER_PARTITION/,
    'main.ts 没有从 browser-views 导入 BROWSER_PARTITION',
  );
});

// ── 缓存隔离（partition 的另一半收益） ────────────────────────────────────

test('PART-5 分区名与主窗口 defaultSession 不同（不会共用存储）', () => {
  const m = VIEWS_SRC.match(/export const BROWSER_PARTITION\s*=\s*'([^']+)'/);
  assert.ok(m);
  const value = m[1];
  // Electron 的默认 session 名就是空串 / 'default'；分区名绝不能落回这两个
  assert.notEqual(value, '');
  assert.notEqual(value, 'default');
  assert.notEqual(value, 'persist:default');
});
