/**
 * test/t341-mcp-status.test.mjs — [T-341 · MCP-3] MCP 状态面板的数据层验收
 *
 * 覆盖：① 未配置 provider ② 已配置未启动 ③ 配置读坏不抛 ④ 返回体不含敏感字段。
 * 真实调用 `listProviderStatus()`（Node 24 原生 strip-types 直接 import .ts）；
 * 另做静态断言，确保 IPC 聚合层没有把配置对象整块透出去。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't341-mcp-status-'));
process.env.GACODE_USER_DATA_DIR = tmp;

const { listProviderStatus, mcpProvidersFile } = await import(
  new URL('../electron/client-tools/mcpProviders.ts', import.meta.url).href
);
const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/ipc.ts'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron/preload.ts'), 'utf8');

test('配置里没有的 provider 不会凭空出现（configured:false 的语义）', () => {
  const rows = listProviderStatus();
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 0, '空配置 + 没启动过 ⇒ 空列表（UI 显示「没有配置任何 MCP 服务」）');
});

test('配置坏了 / 文件不存在：不抛，返回空列表', () => {
  const file = mcpProvidersFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  assert.doesNotThrow(() => listProviderStatus());
  assert.deepEqual(listProviderStatus(), []);
  fs.unlinkSync(file);
  assert.doesNotThrow(() => listProviderStatus());
  assert.deepEqual(listProviderStatus(), []);
});

test('已配置但没启动的 provider：configured:true, running:false, pid:null', () => {
  const file = mcpProvidersFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // ⚠️ 故意塞进 command/env —— 它们绝不能出现在状态返回体里。
  fs.writeFileSync(file, JSON.stringify({
    providers: {
      'demo-server': {
        command: 'C:/secret/path/node.exe',
        args: ['--token', 'SECRET_ARG'],
        env: { OPENAI_API_KEY: 'sk-SECRET-DO-NOT-LEAK' },
        cwd: 'C:/Users/secret',
        toolAllowlist: ['read_file'],
      },
    },
  }), 'utf8');

  const rows = listProviderStatus();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.providerId, 'demo-server');
  assert.equal(row.configured, true);
  assert.equal(row.running, false);
  assert.equal(row.pid, null);
  assert.equal(row.lastUsedAt, null);
  assert.equal(row.toolCount, null, '没启动过 ⇒ 不知道工具数（不调用 listProviderTools，避免偷偷 spawn）');
});

test('返回体不含 command / args / env / cwd / token（配置里的敏感字段一个都不许漏）', () => {
  const rows = listProviderStatus();
  const json = JSON.stringify(rows);
  for (const needle of ['command', 'args', 'env', 'cwd', 'SECRET_ARG', 'sk-SECRET-DO-NOT-LEAK', 'C:/Users/secret']) {
    assert.equal(json.includes(needle), false, `状态返回体泄露了 ${needle}: ${json}`);
  }
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [
      'configured', 'lastUsedAt', 'pid', 'providerId', 'running', 'toolCount',
    ]);
  }
});

test('IPC 聚合层只透传脱敏快照：不把 readProviders() 结果整块返回', () => {
  assert.match(ipcSrc, /ipcMain\.handle\('gacode:mcp-status'/);
  assert.match(ipcSrc, /providers: listProviderStatus\(\)/);
  assert.doesNotMatch(ipcSrc, /providers:\s*readProviders\(\)/, 'IPC 不能返回原始配置（含 command/env）');
  assert.match(ipcSrc, /minimaxHook:/);
  assert.match(ipcSrc, /claudeHook:/);
  assert.match(ipcSrc, /qmt:\s*\{\s*available:/);
  assert.doesNotMatch(ipcSrc, /token:\s*(token|h\.token|mcode)/, '聚合体里不能有 token 字段');
});

test('preload + 渲染层接线存在', () => {
  assert.match(preloadSrc, /getMcpStatus:\s*\(\):\s*Promise<McpStatusSnapshot>/);
  assert.match(preloadSrc, /ipcRenderer\.invoke\('gacode:mcp-status'\)/);
  const card = fs.readFileSync(path.join(ROOT, 'src/components/client-tools/McpStatusCard.tsx'), 'utf8');
  assert.match(card, /window\.gacode\?\.getMcpStatus/);
  assert.match(card, /setInterval/);
  const page = fs.readFileSync(path.join(ROOT, 'src/routes/MyComputer.tsx'), 'utf8');
  assert.match(page, /<McpStatusCard\s*\/>/);
  // 注释里提到「不再渲染 <LocalTasksCard />」是正常的；只看真正的 JSX 渲染行。
  assert.doesNotMatch(page, /^\s*<LocalTasksCard\s*\/>\s*$/m);
});

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});
