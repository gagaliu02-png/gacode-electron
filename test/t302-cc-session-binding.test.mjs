/**
 * T302 · CC↔业务会话绑定账：持久、结算/重启后仍在。
 * 运行: node --test test/t302-cc-session-binding.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't302-binding-'));
process.env.GACODE_USER_DATA_DIR = TMP;

const {
  bindCcSession, boundBusinessSessionId, _resetCcSessionBindingsForTest,
} = await import('../electron/client-tools/ccSessionBinding.ts');

test.beforeEach(() => { _resetCcSessionBindingsForTest(); });

test('T302-B1 · 没绑定 ⇒ null（用户自己开的 CC 会话不转题）', () => {
  assert.strictEqual(boundBusinessSessionId('random-session'), null);
});

test('T302-B2 · 绑定后能查到；后写覆盖先写；重启（清缓存重新 import 之外）落盘仍在', () => {
  bindCcSession('cc-1', 'biz-1');
  assert.strictEqual(boundBusinessSessionId('cc-1'), 'biz-1');
  bindCcSession('cc-1', 'biz-2');
  assert.strictEqual(boundBusinessSessionId('cc-1'), 'biz-2');
  const raw = fs.readFileSync(path.join(TMP, 'cc-session-bindings.json'), 'utf8');
  assert.ok(raw.includes('cc-1') && raw.includes('biz-2'), '★ 绑定已落盘（进程重启仍认得）');
});
