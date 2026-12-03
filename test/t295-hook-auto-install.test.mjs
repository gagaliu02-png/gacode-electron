/**
 * T-295 · hook 随 Gacode **自动配置** 的回归钉。
 *
 * ## 覆盖
 *
 *   T295-A  ★ 判据：本机有 Claude Code（`~/.claude/sessions/` 在不在）才自动装
 *   T295-B  ★ 自动装是**幂等**的：已装过就不重复写盘
 *   T295-C  ★ 退出登录 ⇒ 自动卸（只删自己那条，别人配的 hook 一条不碰）
 *   T295-D  ★ 桥没起、_installedUrl 也没有 ⇒ 仍能按 marker 卸掉残留那条
 *   T295-E  ★ IPC 接线：有 token ⇒ 起桥 + 自动装；无 token ⇒ 自动卸 + 停桥
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── HOME 隔离（必须在 import 被测模块前设好）────────────────────────────
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'gacode-t295-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

const {
  mergeHook, removeHook, installHook, uninstallHook, claudeSettingsFile, HOOK_MARKER,
} = await import('../electron/client-tools/claudeCodeHookInstall.ts');

const REPO = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const readSrc = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// ═══════════════════════════════════════════════════════════════════════

test('T295-A · ★ 判据用 hasClaudeCodeSessions（~/.claude/sessions 目录）', () => {
  const svc = readSrc('electron/client-tools/claudeCodeHookService.ts');
  assert.ok(svc.includes("import { hasClaudeCodeSessions } from './claudeCodeSession.ts'"),
    '★ service 必须引入 Claude Code 检测');
  assert.ok(/if \(!hasClaudeCodeSessions\(\)\) \{[\s\S]{0,200}skipped/.test(svc),
    '★ 没有 Claude Code ⇒ 必须跳过、绝不写用户配置');
});

test('T295-B · ★ 自动装幂等：已装过不重复装，但会**刷新 timeout**（T-298）', () => {
  const svc = readSrc('electron/client-tools/claudeCodeHookService.ts');
  // ★ [T-298] 已装时不再"直接跳过"——要刷新 timeout（老配置是 60s，现在是 24h）。
  assert.ok(/if \(installed\) \{[\s\S]{0,700}timeoutSec: HOOK_TIMEOUT_SEC/.test(svc),
    '★ 已装时要用同一个 URL 重装一次，把 timeout 刷成 24h');
  assert.ok(svc.includes("action: 'refreshed'"),
    '★ 要能区分 refreshed（刷新）与 installed（首次装）');
  // 首次装的分支仍在
  assert.ok(/const r = await install\(\{\}\)/.test(svc), '★ 首次装仍走 install()');
});

test('T295-C · ★ 卸载只删自己那条（别人配的 hook 一条不碰）', () => {
  const ours = { matcher: '*', hooks: [{ type: 'http', url: `http://127.0.0.1:9999/hook/permission?token=x&src=${HOOK_MARKER}` }] };
  const theirs = { matcher: 'Bash', hooks: [{ type: 'http', url: 'http://127.0.0.1:7777/their-own' }] };
  const existing = { hooks: { PermissionRequest: [theirs, ours] } };
  const { merged, removed } = removeHook(existing, ours.hooks[0].url);
  assert.strictEqual(removed, 1);
  assert.strictEqual(merged.hooks.PermissionRequest.length, 1, '★ 只剩别人的那条');
  assert.strictEqual(merged.hooks.PermissionRequest[0].hooks[0].url, 'http://127.0.0.1:7777/their-own');
});

test('T295-D · ★ 桥没起也能按 marker 卸掉残留那条', async () => {
  // 写一份带我们那条的 settings.json
  const url = `http://127.0.0.1:43127/hook/permission?token=abc&src=${HOOK_MARKER}`;
  fs.mkdirSync(path.dirname(claudeSettingsFile()), { recursive: true });
  fs.writeFileSync(claudeSettingsFile(), JSON.stringify({
    hooks: {
      PermissionRequest: [
        { matcher: '*', hooks: [{ type: 'http', url: 'http://127.0.0.1:7777/their-own' }] },
        { matcher: '*', hooks: [{ type: 'http', url }] },
      ],
    },
  }, null, 2), 'utf8');

  // 模拟「桥没起、_installedUrl 为空」⇒ 传一个只含 marker 的假 URL
  const r = uninstallHook({ url: `http://127.0.0.1/${HOOK_MARKER}` });
  assert.ok(r.ok, r.error || r.summary);
  const after = JSON.parse(fs.readFileSync(claudeSettingsFile(), 'utf8'));
  assert.strictEqual(after.hooks.PermissionRequest.length, 1, '★ 只剩别人的那条');
  assert.strictEqual(after.hooks.PermissionRequest[0].hooks[0].url, 'http://127.0.0.1:7777/their-own');
});

test('T295-E · ★ IPC 接线：有 token ⇒ 起桥 + 自动装；无 token ⇒ 自动卸 + 停桥', () => {
  const ipc = readSrc('electron/client-tools/ipc.ts');
  const onToken = ipc.slice(ipc.indexOf("ipcMain.handle('gacode:client-tool-set-token'"));
  const onTokenBlock = onToken.slice(0, onToken.indexOf("ipcMain.handle('gacode:claude-hook-status'"));
  assert.ok(/ensureStarted\(\)[\s\S]{0,300}autoInstall\(\)/.test(onTokenBlock),
    '★ 有 token ⇒ 起桥之后自动装');
  assert.ok(/autoUninstall\(\)[\s\S]{0,300}stop\(\)/.test(onTokenBlock),
    '★ 无 token ⇒ 先自动卸、再停桥');
});

test('T295-F · ★ 装 hook 时只动 PermissionRequest，别的字段逐字保留', () => {
  const existing = {
    model: 'xxx',
    permissions: { allow: ['Bash(ls)'] },
    hooks: {
      UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: 'codegraph.cmd prompt-hook' }] }],
    },
  };
  const url = `http://127.0.0.1:43127/hook/permission?token=abc&src=${HOOK_MARKER}`;
  const { merged, replaced } = mergeHook(existing, { matcher: '*', hooks: [{ type: 'http', url }] }, url, 'PermissionRequest');
  assert.strictEqual(replaced, 0);
  assert.deepStrictEqual(merged.model, 'xxx', '★ 别的字段逐字保留');
  assert.deepStrictEqual(merged.permissions, { allow: ['Bash(ls)'] });
  assert.strictEqual(merged.hooks.UserPromptSubmit.length, 1, '★ 别的 hook 事件一条不碰');
  assert.strictEqual(merged.hooks.PermissionRequest.length, 1);
});
