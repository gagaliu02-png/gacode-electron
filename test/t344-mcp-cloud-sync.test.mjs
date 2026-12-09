import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = path.join(ROOT, '.tmp', 'mcp-cloud-sync-test');
fs.mkdirSync(TMP, { recursive: true });
fs.writeFileSync(path.join(TMP, 'mcp-providers.json'), JSON.stringify({ providers: {} }));
process.env.GACODE_USER_DATA_DIR = TMP;

const { upsertProvider } = await import(pathToFileURL(path.join(ROOT, 'electron/client-tools/mcpProviders.ts')).href);
const mod = await import(pathToFileURL(path.join(ROOT, 'electron/client-tools/mcpCloudSync.ts')).href);

test('buildMcpCloudSnapshot：不上传 command/args/env；只含勾选的工具 schema', async () => {
  upsertProvider('demo', {
    command: 'secret.exe',
    args: ['--token', 'abc'],
    env: { SECRET: 'x' },
    toolAllowlist: ['allowed'],
  });
  // listProviderTools 会探测进程；这里只断言结构，不依赖真实 MCP server。
  const snap = await mod.buildMcpCloudSnapshot({ getDeviceId: () => 'test-device-0001' });
  const raw = JSON.stringify(snap);
  assert.equal(raw.includes('secret.exe'), false);
  assert.equal(raw.includes('--token'), false);
  assert.equal(raw.includes('SECRET'), false);
  assert.equal(snap.deviceId.length > 0, true);
  const demo = snap.providers.find((p) => p.providerId === 'demo');
  assert.ok(demo, 'demo provider 应在快照里');
  assert.deepEqual(demo.toolAllowlist, ['allowed']);
  assert.deepEqual(demo.tools, [], '没探测到工具时不伪造 schema');
});

test('mcpCloudSync.ts 走设备通道，不上报可执行字段', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/client-tools/mcpCloudSync.ts'), 'utf8');
  assert.match(src, /deviceClient\.authFetch/);
  assert.match(src, /\$\{dc\.apiBase\(\)\}\$\{SNAPSHOT_PATH\}/);
  assert.doesNotMatch(src, /command\s*[:=]/);
});
