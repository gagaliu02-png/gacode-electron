// [T-520 · 单 A] 端侧 `pc_pick_file`（画布「从电脑选择」原生文件选择框）单测 —— 纯 Node、完全离线
//
// ## 覆盖断言（对照 brief §2 单 A）
//
//   P1  选中 ⇒ status:'ok'、exitCode 0、stdout 单行 JSON 信封 { __pc_pick:1, path }（键集合精确，不含任何文件内容）
//   P1b 路径只 trim、不改写（中文 / 空格 / 正斜杠原样回传）
//   P2  取消（canceled:true / filePaths 为空）⇒ **成功** + { __pc_pick:1, cancelled:true }（不是错误）
//   P3  busy：第一个选择框还开着时第二次调用立即 pick_busy（不弹第二个）；第一个结束后锁释放
//   P4  路径非法 ⇒ invalid_path（相对路径 / .. / 控制字符 / 超长 / 空串 / 非字符串 / UNC / Unicode 空白）
//   P4b validatePickedPath 直接调：合法 ⇒ { path }，非法 ⇒ { error }
//   P5  openDialog 抛错 / reject ⇒ pick_failed；异常后锁释放
//   P6  focus 抛错不影响弹框
//   P7  buildPickStdout 两种形状 + 单行 JSON + __pc_pick === 1
//   P8  clientToolArgs：pc_pick_file 零参数规则的**实际**语义
//   P9  源码接线：executor import + case + DEFAULT_TIMEOUT_MS 50000；clientToolArgs 规则；
//       pickFile.ts 懒加载 electron（顶层无静态 import）、不传 parent window、锁在 finally 释放
//
// ⚠️ 全程注入假 openDialog / focus ⇒ 绝不加载 electron（默认实现是 `await import('electron')` 懒加载）。
// ⚠️ 特殊字符（NUL / DEL / U+00A0 / U+3000 / U+FEFF …）用 String.fromCharCode 造，源码里不写转义序列。
//
// 运行: node --test test/t520-pick-file-tool.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { pickFileTool, validatePickedPath, buildPickStdout, PICK_MAX_PATH_CHARS } =
  await import('../electron/client-tools/pickFile.ts');
const { validateClientToolArgs } = await import('../electron/client-tools/clientToolArgs.ts');

/** 按码点造字符（NUL / DEL / U+00A0 / U+3000 / U+FEFF …）。 */
const chr = (code) => String.fromCharCode(code);

/** 假 deps：openDialog 返回固定结果，log 记调用顺序。 */
function fakeDeps(result, log = []) {
  return {
    focus: () => { log.push('focus'); },
    openDialog: async () => { log.push('openDialog'); return result; },
  };
}

/** 去掉注释再查代码（避免头注释里的同名文字蒙混过关）。 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

// ===========================================================================
// P1 选中
// ===========================================================================
test('P1 选中 ⇒ ok + exitCode 0 + 单行 JSON 信封（__pc_pick:1 / path，键集合精确）；focus 先于 openDialog', async () => {
  const log = [];
  const picked = 'D:\\docs\\a b.html';
  const r = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: [picked] }, log));
  assert.equal(r.status, 'ok', `应成功: ${JSON.stringify(r)}`);
  assert.equal(r.exitCode, 0);
  assert.equal(r.error, undefined);
  assert.equal(typeof r.stdout, 'string');
  assert.ok(!r.stdout.includes('\n'), 'stdout 必须是单行 JSON');
  const env = JSON.parse(r.stdout);
  assert.equal(env.__pc_pick, 1);
  assert.equal(env.path, picked);
  assert.equal(env.cancelled, undefined);
  // 信封键精确集合（只回路径，绝不带任何文件内容键）
  assert.deepEqual(Object.keys(env).sort(), ['__pc_pick', 'path']);
  assert.deepEqual(log, ['focus', 'openDialog']);
});

test('P1b 路径只 trim、不改写（中文 / 空格 / 正斜杠原样回传，仍是单行）', async () => {
  const raw = '  E:/画布 素材/a b.html  ';
  const r = await pickFileTool({}, fakeDeps({ canceled: false, filePaths: [raw] }));
  assert.equal(r.status, 'ok', `应成功: ${JSON.stringify(r)}`);
  assert.ok(!r.stdout.includes('\n'));
  const env = JSON.parse(r.stdout);
  assert.equal(env.path, 'E:/画布 素材/a b.html');
  assert.deepEqual(Object.keys(env).sort(), ['__pc_pick', 'path']);
});

// ===========================================================================
// P2 取消（成功，不是错误）
// ===========================================================================
test('P2 取消 / 关掉选择框 ⇒ 成功（不是错误）+ { __pc_pick:1, cancelled:true }；锁已释放', async () => {
  for (const res of [{ canceled: true, filePaths: [] }, { canceled: false, filePaths: [] }]) {
    const r = await pickFileTool(null, fakeDeps(res));
    assert.equal(r.status, 'ok', `取消应成功: ${JSON.stringify(r)}`);
    assert.equal(r.exitCode, 0);
    assert.equal(r.error, undefined);
    assert.ok(!r.stdout.includes('\n'), 'stdout 必须是单行 JSON');
    const env = JSON.parse(r.stdout);
    assert.equal(env.__pc_pick, 1);
    assert.equal(env.cancelled, true);
    assert.equal(env.path, undefined);
    assert.deepEqual(Object.keys(env).sort(), ['__pc_pick', 'cancelled']);
  }
  // 取消后锁已释放
  const again = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: ['C:\\a.txt'] }));
  assert.equal(again.status, 'ok', '取消后应能再次弹框');
});

// ===========================================================================
// P3 busy（并发第二次）
// ===========================================================================
test('P3 已有选择框开着 ⇒ 第二次立即 pick_busy（不弹第二个）；第一个结束后锁释放', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let secondDialogCalls = 0;

  const first = pickFileTool(null, {
    focus: () => {},
    openDialog: async () => {
      await gate;                       // 模拟「用户还在选」
      return { canceled: false, filePaths: ['C:\\a.txt'] };
    },
  });
  const second = await pickFileTool(null, {
    focus: () => {},
    openDialog: async () => {
      secondDialogCalls += 1;
      return { canceled: false, filePaths: ['C:\\b.txt'] };
    },
  });
  assert.equal(second.status, 'error');
  assert.equal(second.error, 'pick_busy: 已有文件选择框打开');
  assert.equal(second.stdout, undefined);
  assert.equal(secondDialogCalls, 0, 'busy 时不得弹第二个选择框');

  release();
  const r1 = await first;
  assert.equal(r1.status, 'ok', `第一个应正常完成: ${JSON.stringify(r1)}`);
  assert.equal(JSON.parse(r1.stdout).path, 'C:\\a.txt');

  const third = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: ['C:\\c.txt'] }));
  assert.equal(third.status, 'ok', '锁应在第一个结束后释放');
});

// ===========================================================================
// P4 路径非法
// ===========================================================================
test('P4 路径非法 ⇒ invalid_path（相对 / .. / 控制字符 / 超长 / 空串 / 非字符串 / UNC / Unicode 空白）', async () => {
  const bads = [
    'relative\\a.txt',
    'a.txt',
    'C:',
    '\\\\server\\share\\a.txt',                       // UNC（不认）
    'C:\\a\\..\\b.txt',                               // .. 段（反斜杠）
    'C:/a/../b.txt',                                  // .. 段（正斜杠）
    'C:\\a\\..',
    'C:\\a\\bad' + chr(0x00) + '.txt',                // NUL
    'C:\\a\\bad' + chr(0x07) + '.txt',                // BEL
    'C:\\a\\line' + chr(0x0a) + '.txt',               // LF
    'C:\\a\\del' + chr(0x7f) + '.txt',                // DEL
    'C:\\a\\nbsp' + chr(0xa0) + '.txt',               // U+00A0
    'C:\\a\\ls' + chr(0x2028) + '.txt',               // U+2028 行分隔符（会破坏单行）
    'C:\\a\\ideo' + chr(0x3000) + '.txt',             // U+3000
    'C:\\a\\bom' + chr(0xfeff) + '.txt',              // U+FEFF
    'C:\\' + 'x'.repeat(4096) + '.txt',               // 超长（>4096）
    '',
    '   ',
    123,
    null,
    undefined,
    ['C:\\a.txt'],
    {},
  ];
  for (const bad of bads) {
    const r = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: [bad] }));
    assert.equal(r.status, 'error', `应拒: ${JSON.stringify(bad)?.slice(0, 80)}`);
    assert.ok(
      typeof r.error === 'string' && r.error.startsWith('invalid_path:'),
      `应以 invalid_path: 开头（实际 ${r.error}）: ${JSON.stringify(bad)?.slice(0, 80)}`,
    );
    assert.equal(r.stdout, undefined, 'invalid_path 不得带信封');
  }
  // 非法之后锁已释放
  const again = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: ['C:\\a.txt'] }));
  assert.equal(again.status, 'ok', 'invalid_path 后应能再次弹框');

  // 长度边界：恰好 4096 通过校验（4097 才拒）
  assert.equal(PICK_MAX_PATH_CHARS, 4096);
  const maxLen = 'C:\\' + 'x'.repeat(PICK_MAX_PATH_CHARS - 3);
  assert.equal(maxLen.length, 4096);
  const edge = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: [maxLen] }));
  assert.equal(edge.status, 'ok', `4096 边界应通过: ${JSON.stringify(edge)}`);
  assert.equal(JSON.parse(edge.stdout).path, maxLen);
  const over = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: [maxLen + 'x'] }));
  assert.equal(over.status, 'error');
  assert.ok(over.error.startsWith('invalid_path:'));
});

test('P4b validatePickedPath：合法 ⇒ { path }（只 trim）；非法 ⇒ { error } 以 invalid_path: 开头', () => {
  assert.deepEqual(validatePickedPath('C:\\docs\\a.txt'), { path: 'C:\\docs\\a.txt' });
  assert.deepEqual(validatePickedPath('  C:\\docs\\a.txt  '), { path: 'C:\\docs\\a.txt' });
  assert.deepEqual(validatePickedPath('c:/docs/a.txt'), { path: 'c:/docs/a.txt' });

  for (const bad of [null, undefined, 123, {}, ['C:\\a.txt'], '', '   ', 'a.txt', 'C:', '\\\\server\\share\\a.txt', 'C:\\a\\..\\b.txt']) {
    const v = validatePickedPath(bad);
    assert.ok('error' in v && !('path' in v), `应只回 error: ${JSON.stringify(bad)}`);
    assert.ok(v.error.startsWith('invalid_path:'), `应以 invalid_path: 开头: ${v.error}`);
  }
});

// ===========================================================================
// P5 openDialog 抛错
// ===========================================================================
test('P5 openDialog 抛错 / reject ⇒ pick_failed；异常后锁释放', async () => {
  const r1 = await pickFileTool(null, {
    focus: () => {},
    openDialog: () => { throw new Error('boom'); },
  });
  assert.equal(r1.status, 'error');
  assert.equal(r1.error, 'pick_failed: boom');
  assert.equal(r1.stdout, undefined);

  const r2 = await pickFileTool(null, {
    focus: () => {},
    openDialog: async () => { throw new Error('async boom'); },
  });
  assert.equal(r2.status, 'error');
  assert.equal(r2.error, 'pick_failed: async boom');

  // 非 Error 的抛出也要带出原文（契约：pick_failed: <message>）
  const r3 = await pickFileTool(null, {
    focus: () => {},
    openDialog: async () => { throw 'plain string'; },
  });
  assert.equal(r3.status, 'error');
  assert.equal(r3.error, 'pick_failed: plain string');

  // 异常后锁已释放
  const again = await pickFileTool(null, fakeDeps({ canceled: false, filePaths: ['C:\\a.txt'] }));
  assert.equal(again.status, 'ok', '异常后应能再次弹框');
});

// ===========================================================================
// P6 focus 抛错不影响
// ===========================================================================
test('P6 focus 抛错不影响弹框（仍然弹、仍然成功）', async () => {
  let dialogCalls = 0;
  const r = await pickFileTool(null, {
    focus: () => { throw new Error('focus boom'); },
    openDialog: async () => {
      dialogCalls += 1;
      return { canceled: false, filePaths: ['C:\\a.txt'] };
    },
  });
  assert.equal(r.status, 'ok', `focus 失败不应影响: ${JSON.stringify(r)}`);
  assert.equal(JSON.parse(r.stdout).path, 'C:\\a.txt');
  assert.equal(dialogCalls, 1);
});

// ===========================================================================
// P7 buildPickStdout
// ===========================================================================
test('P7 buildPickStdout：选中 / 取消两种形状，单行 JSON，__pc_pick === 1', () => {
  const picked = buildPickStdout({ path: 'D:\\a\\b.html' });
  assert.ok(!picked.includes('\n'), '选中信封必须单行');
  assert.deepEqual(JSON.parse(picked), { __pc_pick: 1, path: 'D:\\a\\b.html' });

  const cancelled = buildPickStdout({ cancelled: true });
  assert.ok(!cancelled.includes('\n'), '取消信封必须单行');
  assert.deepEqual(JSON.parse(cancelled), { __pc_pick: 1, cancelled: true });

  // 带换行 / 引号的路径（validatePickedPath 不会放行；这里只验 JSON.stringify 仍出单行）
  const weirdPath = 'D:\\a' + chr(0x0a) + '"b".html';
  const weird = buildPickStdout({ path: weirdPath });
  assert.ok(!weird.includes('\n'));
  assert.equal(JSON.parse(weird).path, weirdPath);
});

// ===========================================================================
// P8 clientToolArgs（实际语义）
// ===========================================================================
test('P8 clientToolArgs：pc_pick_file 零参数 —— 内部字段 fail-fast；普通未知键按现有 DSL 不判 unknown', () => {
  assert.equal(validateClientToolArgs('pc_pick_file', {}).ok, true);
  assert.equal(validateClientToolArgs('pc_pick_file', null).ok, true);

  for (const key of ['delivery_id', 'receipt', 'envelope', 'reply_to', 'pending_id', 'user_id']) {
    const r = validateClientToolArgs('pc_pick_file', { [key]: 'x' });
    assert.equal(r.ok, false, `${key} 必须被拒`);
    assert.ok(r.unknown.includes(key), `${key} 应判 unknown: ${JSON.stringify(r)}`);
  }

  // ⚠️ brief §2 写的是「任何键都算 unknown ⇒ fail-fast」，与实际代码不符：
  //    validateClientToolArgs 的 unknown 只收「服务端内部字段」（COMMON_INTERNAL_FIELDS /
  //    *reply* / *receipt* / *envelope*），普通未知键按现有 DSL 口径不误伤（T-517 F8 已锁这个口径）。
  //    本工具不读 args ⇒ 多余的普通键无副作用。此处按**实际行为**断言（详见回报）。
  const extra = validateClientToolArgs('pc_pick_file', { path: 'C:\\a.txt', note: 'x' });
  assert.equal(extra.ok, true, `普通未知键按现有 DSL 口径不误伤: ${JSON.stringify(extra)}`);

  // ★ [T-520 OCR r2 Low] nodeId 与同族文件工具（pc_read_file / pc_file_meta …）同口径：端侧收到即拒
  const withNodeId = validateClientToolArgs('pc_pick_file', { nodeId: '21' });
  assert.equal(withNodeId.ok, false, `nodeId 必须被拒: ${JSON.stringify(withNodeId)}`);
  assert.ok(withNodeId.invalid.includes('nodeId'), `nodeId 应判 invalid: ${JSON.stringify(withNodeId)}`);
});

// ===========================================================================
// P9 源码接线（剥注释后查代码）
// ===========================================================================
test('P9 源码接线：executor import + case + 超时 50000；clientToolArgs 规则；pickFile 懒加载 electron / 不传 parent / finally 释放锁', () => {
  const ex = stripComments(readSrc('electron/client-tools/executor.ts'));
  assert.ok(
    /import\s*\{[^}]*\bpickFileTool\b[^}]*\}\s*from\s*['"]\.\/pickFile\.ts['"]/.test(ex),
    'executor 必须从 ./pickFile.ts import pickFileTool',
  );
  assert.ok(/case 'pc_pick_file':\s*return pickFileTool\(args\);/.test(ex), '分发表必须有 case pc_pick_file');
  assert.ok(/pc_pick_file:\s*50000\b/.test(ex), 'DEFAULT_TIMEOUT_MS 必须有 pc_pick_file: 50000');

  const args = stripComments(readSrc('electron/client-tools/clientToolArgs.ts'));
  assert.ok(/pc_pick_file:\s*\{\s*forbidden:\s*\['nodeId'\]\s*\}/.test(args), 'clientToolArgs 必须有 pc_pick_file 规则（forbidden nodeId）');

  const pf = readSrc('electron/client-tools/pickFile.ts');
  assert.ok(
    !/^\s*import\s[^\n]*from\s*['"]electron['"]/m.test(pf),
    'pickFile.ts 顶层不得静态 import electron（单测绝不加载 electron）',
  );
  assert.ok(/await import\('electron'\)/.test(pf), '默认实现必须懒加载 electron');
  assert.ok(/dialog\.showOpenDialog\(\s*\{/.test(pf), 'showOpenDialog 必须是单参（不传 parent window）');
  assert.ok(/properties:\s*\['openFile'\]/.test(pf), '选择框必须是单文件（openFile）');
  // ★ [T-520 OCR r1 Medium] 默认 focus 不再用 app.focus({steal:true})（macOS 专属，Windows 上空操作）
  //   ⇒ 用 BrowserWindow.getAllWindows()[0] 做 restore/show/focus。
  assert.ok(
    /BrowserWindow\.getAllWindows\(\)\[0\]/.test(pf) && /win\.restore\(\)/.test(pf)
      && /win\.show\(\)/.test(pf) && /win\.focus\(\)/.test(pf),
    '默认 focus 必须还原/显示/聚焦主窗口（BrowserWindow.getAllWindows()[0]）',
  );
  assert.ok(!/app\.focus\(/.test(stripComments(pf)), '不得再用 app.focus({steal:true})（Windows 上空操作；注释里提到不算）');
  assert.ok(
    /finally\s*\{\s*pickDialogOpen\s*=\s*false;\s*\}/.test(pf),
    '单例锁必须在 finally 里释放',
  );
  for (const code of ['pick_busy: ', 'invalid_path: ', 'pick_failed: ']) {
    assert.ok(pf.includes(code), `错误文本必须以稳定机器码 ${code} 开头`);
  }
});
