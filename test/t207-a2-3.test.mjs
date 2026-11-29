// [T-207 A2-3] Cody 详情页路由与端点的接线守卫。
// 运行: node --import ./test/helpers/register.mjs --test test/t207-a2-3.test.mjs
//
// ⚠️ 这组断言守的是**接线**（路由/端点/字段名），不是业务逻辑 ——
//    业务逻辑在 t207-cody-events / t207-cody-detail 里用真 import 覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const read = (p) => readFileSync(join(HERE, '..', p), 'utf8');

const API = read('src/lib/cody-api.ts');
const APP = read('src/App.tsx');
const SHELL = read('src/components/layout/AppShell.tsx');
const DETAIL = read('src/routes/CodyDetail.tsx');
const TODAY = read('src/routes/CodyToday.tsx');

test('T-207-37 侧栏有 Cody 入口，且路由存在', () => {
  assert.match(SHELL, /label:\s*"Cody"[\s\S]{0,80}to:\s*"\/cody"/);
  assert.match(APP, /path="\/cody"/);
  assert.match(APP, /path="\/cody\/detail\/:type\/:eventId"/);
});

test('T-207-38 端点路径逐条对齐服务端（改端点必须同步改断言）', () => {
  // assistant 前缀
  assert.match(API, /`\$\{BASE\}\/events\?\$\{qs\.toString\(\)\}`/);
  assert.match(API, /`\$\{BASE\}\/events\/\$\{encodeURIComponent\(eventId\)\}\/handoff`/);
  assert.match(API, /`\$\{BASE\}\/events\/dismiss`/);
  assert.match(API, /`\$\{BASE\}\/cody\/session`/);
  assert.match(API, /`\$\{BASE\}\/health\/\$\{kind\}/);
  assert.match(API, /`\$\{BASE\}\/stock\/holdings`/);
  assert.match(API, /`\$\{BASE\}\/mail-draft`/);
  assert.match(API, /`\$\{BASE\}\/daily-brief`/);
  // 邮件域（不在 assistant 前缀下）
  assert.match(API, /`\/mail\/accounts\/\$\{encodeURIComponent\(accountId\)\}\/mails\//);
  assert.match(API, /`\/mail\/accounts\/\$\{encodeURIComponent\(accountId\)\}\/send`/);
});

test('T-207-39 服务端出参外壳是 { ok, data }，必须从 data 取而不是直接用 raw', () => {
  assert.match(API, /function pickData<T>\(raw: unknown\)/);
  // 关键端点都过 pickData
  assert.match(API, /const data = pickData<HandoffResult>\(raw\)/);
  assert.match(API, /const data = pickData<\{ id\?: string; title\?: string \}>\(raw\)/);
});

test('T-207-40 /cody/session 出参字段是 id 不是 sessionId（服务端 replyOk({id,...})）', () => {
  assert.match(API, /if \(!data\?\.id\) return null;/);
  assert.doesNotMatch(API, /if \(!data\?\.sessionId\) return null;/);
});

test('T-207-41 删除走批量端点，单张走 DELETE 且 origin 在 query 不在 body', () => {
  assert.match(API, /new URLSearchParams\(\{ origin \}\)/);
  assert.match(API, /\{ method: "DELETE" \}/);
  // 批量端点一次事务，超 100 分批
  assert.match(API, /CODY_DISMISS_BATCH = 100/);
});

test('T-207-42 交接附言超 200 字端上先挡（服务端 400 不静默截断）', () => {
  assert.match(API, /if \(trimmed && trimmed\.length > 200\)/);
});

test('T-207-43 邮件发信必须看 success 字段（业务失败也是 HTTP 200）', () => {
  assert.match(API, /return \{ success: data\?\.success === true, message: data\?\.message \};/);
  assert.match(DETAIL, /if \(res\.success\)/);
});

test('T-207-44 详情页只认五类，不认识的给兜底提示而不是空白', () => {
  assert.match(DETAIL, /DETAIL_TYPES as readonly string\[\]\)\.includes\(detailType\)/);
  assert.match(DETAIL, /这个详情类型暂不支持/);
});

test('T-207-45 「让 Cody 帮我回」不能覆盖用户已写内容', () => {
  // 安卓同口径：draft 回来时若输入框已有内容，追加/保留而不是替换
  assert.match(DETAIL, /setReply\(\(prev\) => \(prev\.trim\(\) \? prev : res\.draft\)\)/);
});

test('T-207-46 聚合页回前台自动刷新，但不做定时轮询', () => {
  assert.match(TODAY, /window\.addEventListener\("focus", maybeRefresh\)/);
  assert.match(TODAY, /document\.addEventListener\("visibilitychange", maybeRefresh\)/);
  // 30s 节流
  assert.match(TODAY, /< 30_000/);
  // ⚠️ 不许出现 setInterval 轮询
  assert.doesNotMatch(TODAY, /setInterval\(/);
});

test('T-207-47 运动/睡眠详情按 eventId 反解 sourceKey 取当次（服务端 sourceKey 不带前缀）', () => {
  assert.match(DETAIL, /const sourceKey = workoutSourceKey\(eventId\)/);
  assert.match(DETAIL, /const sourceKey = sleepSourceKey\(eventId\)/);
  assert.match(DETAIL, /String\(r\?\.sourceKey\) === sourceKey/);
});

test('T-207-48 三个页面都有 ErrorBoundary 兜底（黑屏取证 T-206 的延续）', () => {
  assert.match(TODAY, /<ErrorBoundary/);
  assert.match(DETAIL, /<ErrorBoundary/);
});
