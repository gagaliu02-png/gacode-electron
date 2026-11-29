// [T-205] PC attach/续传快照回填护栏：旧回复不能在已有正文的新轮里重放。
// 运行: node --test test/t205-attach-snapshot-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DETAIL = readFileSync(join(HERE, '..', 'src/routes/ChatDetail.tsx'), 'utf8');

function extractRenderAttachSnapshot(src) {
  const start = src.indexOf('const renderAttachSnapshot = useCallback(');
  assert.ok(start >= 0, '找不到 renderAttachSnapshot');
  // useCallback 的结尾是 `  );\n\n  /**`：RC-5 注释缩进/文案以后可能变，这里只认函数结束。
  const end = src.indexOf('\n  );', start);
  assert.ok(end > start, '找不到 renderAttachSnapshot 结尾');
  return src.slice(start, end);
}

test('T-205-1 renderAttachSnapshot 必须有“目标气泡为空才回填”守卫', () => {
  const block = extractRenderAttachSnapshot(DETAIL);
  assert.match(block, /streamingContentRef\.current\.trim\(\)/);
  assert.match(block, /reason=target-has-content/);
});

test('T-205-2 renderAttachSnapshot 必须有“同轮次才回填”守卫', () => {
  const block = extractRenderAttachSnapshot(DETAIL);
  assert.match(block, /snapshotTurnKey/);
  assert.match(block, /currentTurnKey/);
  assert.match(block, /reason=turn-key-mismatch/);
});

test('T-205-3 三个快照回填调用点都必须传 turnKey', () => {
  const calls = [...DETAIL.matchAll(/renderAttachSnapshot\(([\s\S]*?)\);/g)].map((m) => m[1]);
  assert.equal(calls.length, 3, `期望 3 个调用点，实际 ${calls.length}`);
  for (const [i, call] of calls.entries()) {
    assert.match(call, /turnKey/, `调用点 ${i + 1} 没有传 turnKey`);
  }
});

test('T-205-4 老服务端/老记录无 turnKey 时不能被守卫误伤', () => {
  const block = extractRenderAttachSnapshot(DETAIL);
  // 双 truthy 判据：任一缺 turnKey 都不能触发 mismatch 跳过。
  assert.match(block, /snapshotTurnKey\s*&&\s*currentTurnKey/);
});
