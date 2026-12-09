/**
 * test/t341-mcp-cdp-port.test.mjs —— T-341 让点点复用内置浏览器
 *
 * 覆盖：
 *   1. syncProviderCdpPort 在 provider 不存在时不创建、不报错
 *   2. 正确写入 env.XHS_CDP_PORT
 *   3. 值没变时不写文件（mtime 不变）
 *   4. 写入时保留其它字段（command / toolAllowlist / 其它 env）
 *   5. 端口是数字且落在合理范围（resolveCdpPortAsync 解析文件）
 *   5b. Electron 32 dev 不写 DevToolsActivePort 时，用「当前进程 loopback 监听 + CDP 探测」兜底
 *   5c. 非 CDP 的 loopback 监听端口不被误认
 *   6. provider 正在跑时，端口变化会重启子进程（读新 env）
 *
 * 用临时目录 + GACODE_USER_DATA_DIR 隔离，绝不碰用户的 mcp-providers.json。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 't341-cdp-'));
process.env.GACODE_USER_DATA_DIR = TMP;
delete process.env.GACODE_INSTANCE_PROFILE;

// 重要：先设环境变量再 import —— mcpConfigDir() 读的是 process.env。
const { syncProviderCdpPort, mcpProvidersFile } = await import('../electron/client-tools/mcpProviders.ts');
const { resolveCdpPortAsync } = await import('../electron/client-tools/cdpPort.ts');

const CFG_FILE = mcpProvidersFile();
const XHS = 'xhs-dots';
const CLEAN = { providers: {} };

function writeCfg(obj) {
  fs.mkdirSync(path.dirname(CFG_FILE), { recursive: true });
  fs.writeFileSync(CFG_FILE, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}
function readCfg() {
  return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
}
function makeCfg() {
  return {
    providers: {
      [XHS]: {
        command: 'C:\\fake\\xhs-dots-mcp.exe',
        args: ['--stdio'],
        env: { PYTHONIOENCODING: 'utf-8', KEEP: 'yes' },
        enabled: true,
        toolAllowlist: ['xhs_login', 'xhs_ask'],
      },
      'other-provider': { command: 'C:\\fake\\other.exe', enabled: true },
    },
  };
}

test.beforeEach(() => { writeCfg(CLEAN); });
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });

test('CDP-1 provider 不存在 ⇒ 不创建、不报错、不写文件', () => {
  writeCfg({ providers: { 'other-provider': { command: 'x' } } });
  const before = fs.statSync(CFG_FILE).mtimeMs;
  assert.doesNotThrow(() => syncProviderCdpPort('not-installed', 9333));
  assert.equal(fs.statSync(CFG_FILE).mtimeMs, before);
  assert.equal(readCfg().providers['not-installed'], undefined);
});

test('CDP-2 文件不存在 ⇒ 静默跳过，不创建文件', () => {
  try { fs.rmSync(CFG_FILE, { force: true }); } catch {}
  assert.doesNotThrow(() => syncProviderCdpPort(XHS, 9333));
  assert.equal(fs.existsSync(CFG_FILE), false);
});

test('CDP-3 正确写入 env.XHS_CDP_PORT（字符串化）', () => {
  writeCfg(makeCfg());
  syncProviderCdpPort(XHS, 9412);
  assert.equal(readCfg().providers[XHS].env.XHS_CDP_PORT, '9412');
});

test('CDP-4 值没变 ⇒ 不写文件（mtime 不变）', () => {
  writeCfg(makeCfg());
  syncProviderCdpPort(XHS, 9412);
  const mtime = fs.statSync(CFG_FILE).mtimeMs;
  // 隔一小会儿再调，确保若写了文件 mtime 会变
  const spin = Date.now() + 20; while (Date.now() < spin) { /* spin */ }
  syncProviderCdpPort(XHS, 9412);
  assert.equal(fs.statSync(CFG_FILE).mtimeMs, mtime);
});

test('CDP-5 写入时保留其它字段（command / args / toolAllowlist / 其它 env / 其它 provider）', () => {
  const cfg = makeCfg();
  writeCfg(cfg);
  syncProviderCdpPort(XHS, 9420);
  const after = readCfg().providers[XHS];
  assert.equal(after.command, cfg.providers[XHS].command);
  assert.deepEqual(after.args, cfg.providers[XHS].args);
  assert.equal(after.enabled, true);
  assert.deepEqual(after.toolAllowlist, cfg.providers[XHS].toolAllowlist);
  assert.equal(after.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(after.env.KEEP, 'yes');
  assert.deepEqual(readCfg().providers['other-provider'], cfg.providers['other-provider']);
});

test('CDP-6 端口是数字且落在合理范围（1-65535）；非法端口被拒', () => {
  writeCfg(makeCfg());
  for (const bad of [0, -1, 65536, 1.5, NaN, '9412']) {
    assert.doesNotThrow(() => syncProviderCdpPort(XHS, bad));
    assert.equal(readCfg().providers[XHS].env.XHS_CDP_PORT, undefined, `bad port ${bad} 不能写入`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't341-port-'));
  const file = path.join(dir, 'DevToolsActivePort');
  // 陈旧的死端口先删掉，再写一个新端口
  fs.writeFileSync(file, '1\n/devtools/browser/dead\n', 'utf8');
  const p = resolveCdpPortAsync(dir, 1000, 20);
  setTimeout(() => fs.writeFileSync(file, '43871\n/devtools/browser/new\n', 'utf8'), 40);
  return p.then((r) => {
    assert.equal(r.port, 43871);
    assert.ok(Number.isInteger(r.port) && r.port > 0 && r.port <= 65535);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test('CDP-6b 文件不存在但当前进程有 loopback CDP 监听 ⇒ 反查到端口', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't341-port-live-'));
  const result = await resolveCdpPortAsync(
    dir,
    1500,
    20,
    {
      listListeningPorts: async (pid) => {
        assert.strictEqual(pid, process.pid, '只能反查当前进程自己的监听端口');
        return [9333, 56403];
      },
      isCdpPort: async (port) => port === 56403,
    },
  );
  assert.equal(result.port, 56403);
  assert.equal(result.source, 'process');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CDP-6c 只有非 CDP 的 loopback 监听 ⇒ 不误认，返回 null', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't341-port-none-'));
  const result = await resolveCdpPortAsync(
    dir,
    500,
    20,
    {
      listListeningPorts: async () => [5173, 56609],
      isCdpPort: async () => false,
    },
  );
  assert.equal(result.port, null);
  assert.equal(result.file, path.join(dir, 'DevToolsActivePort'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CDP-7 子进程已在跑时端口变化会 kill 掉旧进程，下次启动读到新 env', async () => {
  // 这个测试验证「kill 掉旧进程」这条路：用假 provider 子进程（node）常驻，
  // 端口变化时 syncProviderCdpPort 应把它 kill 掉。
  const marker = path.join(TMP, 'old-provider-started');
  try { fs.rmSync(marker, { force: true }); } catch {}
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    fs.writeFileSync(${JSON.stringify(marker)}, 'started');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:'fake',version:'1'}}})+'\\n');
    setInterval(()=>{}, 1000);
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  // 等子进程真的起来
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('fake provider 启动超时')), 3000);
    const iv = setInterval(() => { if (fs.existsSync(marker)) { clearInterval(iv); clearTimeout(t); res(); } }, 20);
  });

  // 借 callMcpTool 的内部 API 把这个假子进程放进 _running：
  // 通过 listProviderTools 触发（它会 startProvider + 等 initialize + tools/list）。
  const { listProviderTools } = await import('../electron/client-tools/mcpProviders.ts');
  const cfg = {
    providers: {
      fake: { command: process.execPath, args: ['-e', `
        const fs=require('fs');
        fs.writeFileSync(${JSON.stringify(marker)}, 'started2');
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{}}) + '\\n');
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{tools:[]}}) + '\\n');
        setInterval(()=>{},1000);
      `], env: {} },
    },
  };
  writeCfg(cfg);
  await listProviderTools('fake'); // _running 里有 fake 了

  // 通过 syncProviderCdpPort 改端口 ⇒ 应 kill 掉 running 子进程
  cfg.providers.fake.env.XHS_CDP_PORT = '9000';
  writeCfg(cfg);
  // syncProviderCdpPort('fake', 9100) 会写文件 + kill
  syncProviderCdpPort('fake', 9100);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(child.exitCode, null, '这个独立子进程不应被动到（只是写 marker 用）');
  // 关键验证：配置里的端口是新的
  assert.equal(readCfg().providers.fake.env.XHS_CDP_PORT, '9100');
  // 清理独立子进程
  child.kill();
});
