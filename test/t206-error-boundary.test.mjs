// [T-206] PC 全局 ErrorBoundary + 渲染/异步错误落盘守卫。
// 运行: node --test test/t206-error-boundary.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MAIN = readFileSync(join(HERE, '..', 'src/main.tsx'), 'utf8');
const EB = readFileSync(join(HERE, '..', 'src/components/ui/ErrorBoundary.tsx'), 'utf8');

test('T-206-1 main.tsx 必须导入并用 ErrorBoundary 包住 App', () => {
  assert.match(MAIN, /import\s*\{[^}]*ErrorBoundary[^}]*\}\s*from\s*"\.\/components\/ui\/ErrorBoundary"/);
  assert.match(MAIN, /<ErrorBoundary[\s\S]*?<App\s*\/>[\s\S]*?<\/ErrorBoundary>/);
});

test('T-206-2 ErrorBoundary.componentDidCatch 必须写 diagLog', () => {
  assert.match(EB, /import\s*\{[^}]*diagLog[^}]*\}\s*from\s*"\.\.\/\.\.\/lib\/diag"/);
  const catchIdx = EB.lastIndexOf('componentDidCatch');
  assert.ok(catchIdx >= 0, '找不到 componentDidCatch');
  const after = EB.slice(catchIdx, catchIdx + 900);
  assert.match(after, /diagLog\(\s*"error-boundary"/);
  assert.match(after, /componentStack/);
});

test('T-206-3 main.tsx 必须安装 window error / unhandledrejection 落盘监听', () => {
  assert.match(MAIN, /addEventListener\(\s*"error"/);
  assert.match(MAIN, /addEventListener\(\s*"unhandledrejection"/);
  assert.match(MAIN, /diagLog\(\s*"window-error"/);
  assert.match(MAIN, /diagLog\(\s*"unhandled-rejection"/);
});

test('T-206-4 落盘只记错误元数据, 不把用户正文变量塞进去', () => {
  // 关键字符串里只允许固定 tag + name/message/stack/lineno 等元数据, 不接受 fetch body / input value。
  const relevant = MAIN + EB;
  assert.doesNotMatch(relevant, /diagLog\([^)]*\bbody\b/);
  assert.doesNotMatch(relevant, /diagLog\([^)]*value/);
});
