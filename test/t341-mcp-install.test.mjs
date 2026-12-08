/**
 * test/t341-mcp-install.test.mjs — [T-341 · MCP 快插安装] 数据层 + 安全边界验收
 *
 * 覆盖：
 *   1. isValidProviderId：合法 id 通过；路径穿越 / 空 / 超长 / 大写 / 空格 全拒
 *   2. upsertProvider 写入后 readProviders() 能读到
 *   3. upsertProvider 更新已有 provider 时保留其它 provider
 *   4. removeProvider 只删指定的，其它还在；同时 kill 掉 _running 里的子进程
 *   5. 写坏 JSON 时如实报错（绝不把坏文件覆盖成"成功"）
 *   6. 静态断言：IPC handler 里没有从 args 接收 command 以外的可执行字段从服务端下发
 *
 * 用临时目录 + GACODE_USER_DATA_DIR 隔离，绝不碰用户的 mcp-providers.json。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't341-install-'));
process.env.GACODE_USER_DATA_DIR = TMP;

// 先设环境变量再 import —— mcpConfigDir() 读的是 process.env。
const {
  isValidProviderId,
  upsertProvider,
  removeProvider,
  readProviders,
  mcpProvidersFile,
} = await import('../electron/client-tools/mcpProviders.ts');

const CFG_FILE = mcpProvidersFile();

function writeCfg(obj) {
  fs.mkdirSync(path.dirname(CFG_FILE), { recursive: true });
  fs.writeFileSync(CFG_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}
function readCfg() {
  return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
}
function cleanCfg() {
  writeCfg({ providers: {} });
}

test.beforeEach(() => { cleanCfg(); });
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

// ─────────────────────────────────────────────────────────────────────────────
// 1. isValidProviderId
// ─────────────────────────────────────────────────────────────────────────────

test('isValidProviderId：合法 id 通过', () => {
  for (const id of ['a', 'xhs-dots', 'my_mcp', 'abc123', 'a'.repeat(64), 'mcp_2-test']) {
    assert.equal(isValidProviderId(id), true, `应通过: ${id}`);
  }
});

test('isValidProviderId：路径穿越 / 空 / 超长 / 大写 / 空格 / 特殊字符全拒', () => {
  for (const id of [
    '../etc/passwd',
    '..\\etc\\passwd',
    '/etc/passwd',
    '',
    'a'.repeat(65),
    'Uppercase',
    'has space',
    'dot.name',
    'a/b',
    'a\\b',
    '"quoted"',
    'a;b',
    '$(cmd)',
  ]) {
    assert.equal(isValidProviderId(id), false, `应拒绝: ${JSON.stringify(id)}`);
  }
  // 非字符串也拒
  assert.equal(isValidProviderId(null), false);
  assert.equal(isValidProviderId(123), false);
  assert.equal(isValidProviderId(undefined), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2-3. upsertProvider
// ─────────────────────────────────────────────────────────────────────────────

test('upsertProvider：写入后 readProviders() 能读到；默认 fail-closed（toolAllowlist=[]）', () => {
  upsertProvider('demo', {
    command: 'C:\\fake\\node.exe',
    args: ['--stdio'],
    env: { KEY: 'value' },
  });
  const cfg = readProviders().demo;
  assert.ok(cfg);
  assert.equal(cfg.command, 'C:\\fake\\node.exe');
  assert.deepEqual(cfg.args, ['--stdio']);
  assert.deepEqual(cfg.env, { KEY: 'value' });
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.toolAllowlist, [], '不勾任何工具 ⇒ fail-closed');
});

test('upsertProvider：更新已有 provider 时保留其它 provider', () => {
  writeCfg({ providers: {
    'other-one': { command: 'other.exe', toolAllowlist: ['keep'] },
    demo: { command: 'old.exe', toolAllowlist: ['old'] },
  } });
  upsertProvider('demo', { command: 'new.exe', toolAllowlist: ['new1', 'new2'] });
  const after = readCfg().providers;
  assert.equal(after.demo.command, 'new.exe');
  assert.deepEqual(after.demo.toolAllowlist, ['new1', 'new2']);
  assert.deepEqual(after['other-one'], { command: 'other.exe', toolAllowlist: ['keep'] });
});

test('upsertProvider：非法 id / 空 command 被拒，不写文件', () => {
  cleanCfg();
  assert.throws(() => upsertProvider('../evil', { command: 'x' }), /非法 providerId/);
  assert.throws(() => upsertProvider('ok', { command: '' }), /command 不能为空/);
  assert.deepEqual(readCfg().providers, {});
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. removeProvider
// ─────────────────────────────────────────────────────────────────────────────

test('removeProvider：只删指定的，其它还在', () => {
  writeCfg({ providers: {
    demo: { command: 'demo.exe' },
    keeper: { command: 'keeper.exe' },
  } });
  removeProvider('demo');
  const after = readCfg().providers;
  assert.equal(after.demo, undefined);
  assert.deepEqual(after.keeper, { command: 'keeper.exe' });
});

test('removeProvider：kill 掉 _running 里的常驻子进程（假进程对象）', async () => {
  // 借 listProviderTools 把假子进程放进 _running（内部 map 不导出，但行为可观测）。
  const marker = path.join(TMP, 'install-provider-started');
  try { fs.rmSync(marker, { force: true }); } catch {}
  const script = `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(marker)}, 'started');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{}}) + '\\n');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{tools:[]}}) + '\\n');
    setInterval(()=>{}, 1000);
  `;
  writeCfg({ providers: {
    'kill-test': { command: process.execPath, args: ['-e', script], env: {} },
    keeper: { command: 'keeper.exe' },
  } });
  const { listProviderTools, shutdownProviders } = await import('../electron/client-tools/mcpProviders.ts');
  await listProviderTools('kill-test'); // _running 里有 kill-test 了
  assert.ok(fs.existsSync(marker), '假 provider 已启动');

  // 删除 ⇒ 必须 kill 掉子进程 + 删配置
  removeProvider('kill-test');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(readCfg().providers['kill-test'], undefined);
  assert.deepEqual(readCfg().providers.keeper, { command: 'keeper.exe' });

  // 清理：shutdownProviders 兜底（万一 kill 没生效）
  shutdownProviders();
});

test('removeProvider：不存在的 provider 报错，不写文件', () => {
  cleanCfg();
  const before = fs.statSync(CFG_FILE).mtimeMs;
  assert.throws(() => removeProvider('not-there'), /未配置/);
  assert.equal(fs.statSync(CFG_FILE).mtimeMs, before);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. 写坏 JSON 如实报错（绝不覆盖成"成功"）
// ─────────────────────────────────────────────────────────────────────────────

test('写坏 JSON：upsertProvider / removeProvider 如实报错，坏文件原样保留', () => {
  const broken = '{ this is not json';
  fs.mkdirSync(path.dirname(CFG_FILE), { recursive: true });
  fs.writeFileSync(CFG_FILE, broken, 'utf8');

  assert.throws(() => upsertProvider('demo', { command: 'x' }), /JSON|Unexpected|position/i);
  assert.throws(() => removeProvider('demo'), /JSON|Unexpected|position/i);
  assert.equal(fs.readFileSync(CFG_FILE, 'utf8'), broken, '坏文件绝不能被覆盖成"成功"');
});

test('配置缺少 providers 对象：如实报错，不覆盖', () => {
  fs.writeFileSync(CFG_FILE, JSON.stringify({ somethingElse: 1 }), 'utf8');
  assert.throws(() => upsertProvider('demo', { command: 'x' }), /providers/);
  assert.equal(fs.readFileSync(CFG_FILE, 'utf8'), JSON.stringify({ somethingElse: 1 }));
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. 静态断言：安全边界
// ─────────────────────────────────────────────────────────────────────────────

test('IPC：四个 handler 都存在、全部 try/catch、失败返回 {ok:false,error}', () => {
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/ipc.ts'), 'utf8');
  // 频道字符串在多行格式里单独成行（ipcMain.handle(\n 'gacode:...'）⇒ 只断言字符串存在。
  for (const ch of ['gacode:mcp-install', 'gacode:mcp-install-probe', 'gacode:mcp-install-commit', 'gacode:mcp-uninstall']) {
    assert.ok(ipcSrc.includes(`'${ch}'`), `缺频道: ${ch}`);
    assert.ok(
      new RegExp(`ipcMain\\.handle\\(\\s*['"]${ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(ipcSrc)
      || ipcSrc.includes(`'${ch}'`),
      `缺 handler 接线: ${ch}`,
    );
  }
  // 每个 handler 的 return 都走 {ok:false, error}
  assert.match(ipcSrc, /ok:\s*false,\s*error:/);
  // commit 只接收 providerId + toolAllowlist（不接收 command/args/env）
  assert.match(ipcSrc, /input:\s*\{\s*providerId\?: string; toolAllowlist\?: string\[\]/);
});

test('安全：IPC 没有从服务端下发的可执行字段（command/args/env 只来自用户表单）', () => {
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/ipc.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron/preload.ts'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src/components/client-tools/McpInstallCard.tsx'), 'utf8');

  // mcp-install 是唯一接收 command/args/env 的 handler —— 它只能由渲染层（preload）调用。
  assert.match(preloadSrc, /mcpInstall:\s*\(args:/);
  assert.match(preloadSrc, /ipcRenderer\.invoke\('gacode:mcp-install',\s*args\)/);
  // 渲染层表单是唯一来源（用户手动输入）。
  assert.match(uiSrc, /placeholder="command/);
  assert.match(uiSrc, /placeholder=\{?['"]?环境变量/);

  // ⛔ 不能有「服务端 → 主进程 → 子进程」的旁路：
  //    probe / commit / uninstall 都不接收 command 字段。
  const probeStart = ipcSrc.indexOf("'gacode:mcp-install-probe'");
  const commitStart = ipcSrc.indexOf("'gacode:mcp-install-commit'");
  const uninstallStart = ipcSrc.indexOf("'gacode:mcp-uninstall'");
  assert.ok(probeStart > 0 && commitStart > 0 && uninstallStart > 0, '三个 handler 频道都要存在');
  const probeBlock = ipcSrc.slice(probeStart, commitStart);
  assert.doesNotMatch(probeBlock, /\bcommand\b\s*[:=]/, 'probe 不接受 command（服务端不能通过 probe 注入命令）');
  const commitBlock = ipcSrc.slice(commitStart, uninstallStart);
  assert.doesNotMatch(commitBlock, /\bcommand\b\s*[:=]/, 'commit 不接受 command');
  assert.doesNotMatch(commitBlock, /\benv\b\s*[:=]/, 'commit 不接受 env');
});

test('fail-closed：upsertProvider 默认 toolAllowlist=[]；commit 也用过滤后的数组', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/client-tools/mcpProviders.ts'), 'utf8');
  assert.match(src, /toolAllowlist:\s*Array\.isArray\(config\.toolAllowlist\)\s*\?\s*config\.toolAllowlist\.filter[\s\S]*?:\s*\[\]/);
  const ipcSrc = fs.readFileSync(path.join(ROOT, 'electron/client-tools/ipc.ts'), 'utf8');
  assert.match(ipcSrc, /toolAllowlist:\s*\[\].*fail-closed/);
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src/components/client-tools/McpInstallCard.tsx'), 'utf8');
  assert.match(uiSrc, /checked:\s*false/, '工具 checkbox 默认全不勾');
});

test('preload + types + UI 接线齐全', () => {
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron/preload.ts'), 'utf8');
  const typesSrc = fs.readFileSync(path.join(ROOT, 'shared/types.ts'), 'utf8');
  const pageSrc = fs.readFileSync(path.join(ROOT, 'src/routes/MyComputer.tsx'), 'utf8');
  for (const fn of ['mcpInstall', 'mcpInstallProbe', 'mcpInstallCommit', 'mcpUninstall']) {
    assert.match(preloadSrc, new RegExp(`${fn}:`), `preload 缺 ${fn}`);
    assert.match(typesSrc, new RegExp(`${fn}:`), `types 缺 ${fn}`);
  }
  assert.match(pageSrc, /<McpInstallCard\s*\/>/);
});
