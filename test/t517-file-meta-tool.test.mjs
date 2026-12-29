// [T-517 · 单 C] 端侧 `pc_file_meta`（服务端通道「刷新元信息」）单测 —— 纯 Node、完全离线
//
// ## 覆盖断言（对照 brief §2 单 C）
//
//   F1  合法文件 ⇒ status:'ok'、stdout 单行 JSON 信封 { __pc_meta:1, sha256, size, mtime }（不含正文键）
//   F2  大小写不同的同一路径放行（win32 realpath 小写比较一致）
//   F3  符号链接拒（symlink_rejected）：文件软链 / junction 本身 / 经 junction 进入的路径
//   F4  目录 ⇒ not_a_file
//   F5  不存在 ⇒ file_not_found
//   F6  21MB 稀疏文件 ⇒ ok + tooLarge:true + sha256:null + 真实 size（不哈希）
//   F7  非法 path ⇒ invalid_path（相对路径 / `..` 段 / 控制字符 / 超长 / 空串 / 非字符串 / UNC / Unicode 空白）
//   F8  clientToolArgs：nodeId 被拒（forbidden）+ 缺 path / 超长 path 被拒；未知普通键不误伤
//   F9  源码接线：executor 分发表 case 'pc_file_meta' + 超时表 15000 + clientToolArgs 规则；
//       fileMetaTool 走异步流式 sha256FileAsync（不得调用同步 sha256File）
//
// ⚠️ 路径契约是 Windows 盘符绝对路径 ⇒ 需要真实造文件的用例只在 win32 跑（其它平台 t.skip）；
//    invalid_path 校验在 fileMetaTool 里先于任何 fs 调用，跨平台可跑。
//
// 运行: node --test test/t517-file-meta-tool.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { fileMetaTool, PC_META_VERSION, MAX_LOCAL_REF_BYTES, sha256HandleAsync } = await import('../electron/client-tools/fileMeta.ts');
const { validateClientToolArgs } = await import('../electron/client-tools/clientToolArgs.ts');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isWin = process.platform === 'win32';

function makeTmp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't517-filemeta-'));
  t.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ } });
  return tmp;
}

/** 去掉注释再查代码（避免头注释里的同名文字蒙混过关）。 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

// ===========================================================================
// F1 合法文件信封形状
// ===========================================================================
test('F1 合法文件 ⇒ ok + 单行 JSON 信封（__pc_meta:1 / sha256 / size / mtime，不含正文）', async (t) => {
  if (!isWin) { t.skip('Windows 盘符绝对路径契约，仅 win32 跑真实文件'); return; }
  const tmp = makeTmp(t);
  const body = 'T-517 pc_file_meta 正文不该出现在信封里 ' + 'x'.repeat(64);
  const f = path.join(tmp, 'doc.txt');
  fs.writeFileSync(f, body, 'utf8');
  const st = fs.statSync(f);

  const r = await fileMetaTool({ path: f });
  assert.equal(r.status, 'ok', `应成功: ${JSON.stringify(r)}`);
  assert.equal(typeof r.stdout, 'string');
  assert.ok(!r.stdout.includes('\n'), 'stdout 必须是单行 JSON');
  const env = JSON.parse(r.stdout);
  assert.equal(env.__pc_meta, PC_META_VERSION);
  assert.equal(env.__pc_meta, 1);
  assert.equal(env.sha256, sha(Buffer.from(body, 'utf8')));
  assert.match(env.sha256, /^[0-9a-f]{64}$/, 'sha256 必须是 64 位小写 hex');
  assert.equal(env.size, st.size);
  assert.equal(env.mtime, new Date(st.mtimeMs).toISOString());
  assert.ok(!Number.isNaN(Date.parse(env.mtime)), 'mtime 必须可 Date.parse');
  // 信封键精确集合（绝不带 content/正文键）
  assert.deepEqual(Object.keys(env).sort(), ['__pc_meta', 'mtime', 'sha256', 'size']);
  assert.equal(env.content, undefined, '信封不得带正文');
  assert.equal(env.tooLarge, undefined, '未超限不应带 tooLarge');
});

// ===========================================================================
// F2 大小写不同的同一路径放行
// ===========================================================================
test('F2 大小写不同的同一路径放行（win32 realpath 小写比较一致）', async (t) => {
  if (!isWin) { t.skip('仅 win32 有大小写不敏感路径'); return; }
  const tmp = makeTmp(t);
  const body = 'case-insensitive path';
  const f = path.join(tmp, 'MiXeD-Doc.TXT');
  fs.writeFileSync(f, body, 'utf8');
  const lower = f.toLowerCase();
  assert.notEqual(lower, f, '前置：小写后应与原串不同（含临时目录名里的随机大小写）');
  const r = await fileMetaTool({ path: lower });
  assert.equal(r.status, 'ok', `大小写不同的同一路径应放行: ${JSON.stringify(r)}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.sha256, sha(Buffer.from(body)));
  assert.equal(env.size, Buffer.byteLength(body));
  // 正斜杠写法（win32 normalize 归一回 \）同样放行
  const r2 = await fileMetaTool({ path: f.replace(/\\/g, '/') });
  assert.equal(r2.status, 'ok', `正斜杠路径应放行: ${JSON.stringify(r2)}`);
  assert.equal(JSON.parse(r2.stdout).sha256, env.sha256);
});

// ===========================================================================
// F3 符号链接拒
// ===========================================================================
test('F3 符号链接 / junction 拒（symlink_rejected）', async (t) => {
  if (!isWin) { t.skip('仅 win32 验证 symlink/junction'); return; }
  const tmp = makeTmp(t);
  const body = 'secret-ish content';
  const target = path.join(tmp, 'target.txt');
  fs.writeFileSync(target, body, 'utf8');
  const sub = path.join(tmp, 'real-dir');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'inside.txt'), body, 'utf8');

  let checked = 0;
  // ① 文件软链（Windows 下非管理员可能 EPERM ⇒ 建不成才跳过；断言失败不得被吞）
  const fileLink = path.join(tmp, 'link.txt');
  let fileLinkMade = false;
  try {
    fs.symlinkSync(target, fileLink, 'file');
    fileLinkMade = true;
  } catch (e) {
    if (!(e && typeof e === 'object' && (e.code === 'EPERM' || e.code === 'EACCES'))) throw e;
  }
  if (fileLinkMade) {
    const r = await fileMetaTool({ path: fileLink });
    assert.equal(r.status, 'error');
    assert.ok(r.error.startsWith('symlink_rejected:'), `文件软链应 symlink_rejected: ${r.error}`);
    checked += 1;
  }

  // ② junction（目录）本身：lstat 是软链 ⇒ 拒
  const junc = path.join(tmp, 'junc-dir');
  try {
    fs.symlinkSync(sub, junc, 'junction');
    const r = await fileMetaTool({ path: junc });
    assert.equal(r.status, 'error');
    assert.ok(r.error.startsWith('symlink_rejected:'), `junction 本身应 symlink_rejected: ${r.error}`);
    // ③ 经 junction 进入的「普通文件」：lstat 看似普通文件，但 realpath 与 abs 不一致 ⇒ 拒
    const viaJunc = path.join(junc, 'inside.txt');
    assert.equal(fs.lstatSync(viaJunc).isFile(), true, '前置：经 junction 的文件 lstat 看似普通文件');
    const r2 = await fileMetaTool({ path: viaJunc });
    assert.equal(r2.status, 'error');
    assert.ok(r2.error.startsWith('symlink_rejected:'), `经 junction 的路径应 symlink_rejected: ${r2.error}`);
    checked += 2;
  } catch (e) {
    if (e && typeof e === 'object' && e.code === 'EPERM') { /* 无权限建 junction ⇒ 跳过 */ } else { throw e; }
  }
  assert.ok(checked > 0, '至少应能验证一种软链形态（文件软链或 junction）');
});

// ===========================================================================
// F4 目录 ⇒ not_a_file
// ===========================================================================
test('F4 目录 ⇒ not_a_file', async (t) => {
  if (!isWin) { t.skip('Windows 盘符绝对路径契约，仅 win32 跑真实文件'); return; }
  const tmp = makeTmp(t);
  const dir = path.join(tmp, 'a-dir');
  fs.mkdirSync(dir, { recursive: true });
  const r = await fileMetaTool({ path: dir });
  assert.equal(r.status, 'error');
  assert.ok(r.error.startsWith('not_a_file:'), `目录应 not_a_file: ${r.error}`);
  assert.equal(r.stdout, undefined);
});

// ===========================================================================
// F5 不存在 ⇒ file_not_found
// ===========================================================================
test('F5 不存在 ⇒ file_not_found', async (t) => {
  if (!isWin) { t.skip('Windows 盘符绝对路径契约，仅 win32 跑真实文件'); return; }
  const tmp = makeTmp(t);
  const missing = path.join(tmp, 'no-such-file.txt');
  const r = await fileMetaTool({ path: missing });
  assert.equal(r.status, 'error');
  assert.ok(r.error.startsWith('file_not_found:'), `不存在应 file_not_found: ${r.error}`);
  // 目录段不是目录（ENOTDIR 一类）同样应落在稳定机器码 file_not_found 或 read_failed，不得臆造成 ok
  const bogus = path.join(tmp, 'no-such-file.txt', 'child.txt');
  const r2 = await fileMetaTool({ path: bogus });
  assert.equal(r2.status, 'error');
  assert.ok(
    r2.error.startsWith('file_not_found:') || r2.error.startsWith('read_failed:'),
    `不存在父段的路径应失败: ${r2.error}`,
  );
});

// ===========================================================================
// F6 21MB 稀疏文件 ⇒ tooLarge 且不算哈希
// ===========================================================================
test('F6 >20MB（21MB 稀疏文件）⇒ ok + tooLarge:true + sha256:null + 真实 size（不哈希）', async (t) => {
  if (!isWin) { t.skip('Windows 盘符绝对路径契约，仅 win32 跑真实文件'); return; }
  const tmp = makeTmp(t);
  const big = path.join(tmp, 'big.bin');
  const BIG = 21 * 1024 * 1024;
  const fd = fs.openSync(big, 'w');
  try { fs.ftruncateSync(fd, BIG); } finally { fs.closeSync(fd); }
  const st = fs.statSync(big);
  assert.equal(st.size, BIG);

  const t0 = Date.now();
  const r = await fileMetaTool({ path: big });
  const elapsed = Date.now() - t0;
  assert.equal(r.status, 'ok', `超限不应报错: ${JSON.stringify(r)}`);
  assert.ok(!r.stdout.includes('\n'), 'stdout 必须是单行 JSON');
  const env = JSON.parse(r.stdout);
  assert.equal(env.__pc_meta, 1);
  assert.equal(env.tooLarge, true);
  assert.equal(env.sha256, null, '超限不得给 sha256');
  assert.equal(env.size, BIG, 'size 是真实字节数（可 >20MB）');
  assert.equal(env.mtime, new Date(st.mtimeMs).toISOString());
  assert.deepEqual(Object.keys(env).sort(), ['__pc_meta', 'mtime', 'sha256', 'size', 'tooLarge']);
  // 不哈希的旁证：21MB 哈希即便 SSD 也会明显耗时；这里只做宽松上界（避免慢机 flaky）
  assert.ok(elapsed < 5000, `超限不应真去哈希 21MB（耗时 ${elapsed}ms）`);
  assert.equal(MAX_LOCAL_REF_BYTES, 20 * 1024 * 1024, '上限常量 20MB 口径不变');
});

// ===========================================================================
// F7 非法 path ⇒ invalid_path（跨平台，先于任何 fs 调用）
// ===========================================================================
test('F7 非法 path ⇒ invalid_path（相对 / .. / 控制字符 / 超长 / 空串 / 非字符串 / UNC / Unicode 空白）', async () => {
  const bads = [
    null,
    undefined,
    {},
    123,
    ['C:\\a.txt'],
    '',
    '   ',
    'relative\\a.txt',
    'a.txt',
    'C:',
    '\\\\server\\share\\a.txt',
    'C:\\a\\..\\b.txt',
    'C:/a/../b.txt',
    'C:\\a\\..',
    'C:\\a\\bad\u0000.txt',
    'C:\\a\\bad\u0007.txt',
    'C:\\a\\line\n.txt',
    'C:\\a\\nbsp\u00a0.txt',
    'C:\\a\\ideo\u3000.txt',
    'C:\\a\\bom\ufeff.txt',
    'C:\\' + 'x'.repeat(4096) + '.txt',
  ];
  for (const bad of bads) {
    const r = await fileMetaTool({ path: bad });
    assert.equal(r.status, 'error', `应拒: ${JSON.stringify(bad)?.slice(0, 80)}`);
    assert.ok(
      typeof r.error === 'string' && r.error.startsWith('invalid_path:'),
      `应以 invalid_path: 开头（实际 ${r.error}）: ${JSON.stringify(bad)?.slice(0, 80)}`,
    );
  }
  // args 为 null / undefined
  for (const a of [null, undefined]) {
    const r = await fileMetaTool(a);
    assert.equal(r.status, 'error');
    assert.ok(r.error.startsWith('invalid_path:'));
  }
  // 长度边界：恰好 4096 应通过 path 校验（随后 fs 因不存在报 file_not_found，而非 invalid_path）
  const maxLen = 'C:\\' + 'x'.repeat(4096 - 3);
  assert.equal(maxLen.length, 4096);
  const edge = await fileMetaTool({ path: maxLen });
  assert.equal(edge.status, 'error');
  assert.ok(
    edge.error.startsWith('file_not_found:') || edge.error.startsWith('read_failed:') || edge.error.startsWith('not_a_file:'),
    `4096 边界应通过 path 校验（实际 ${edge.error}）`,
  );
});

// ===========================================================================
// F8 clientToolArgs：nodeId 被拒；未知普通键不误伤
// ===========================================================================
test('F8 clientToolArgs：pc_file_meta 只认 path；nodeId 被拒；缺 path / 超长 path 被拒；未知普通键不误伤', () => {
  const ok = validateClientToolArgs('pc_file_meta', { path: 'C:\\docs\\a.txt' });
  assert.equal(ok.ok, true, `合法参数应过: ${JSON.stringify(ok)}`);

  // nodeId 出现即判非法（即使 path 也在）
  const withNode = validateClientToolArgs('pc_file_meta', { path: 'C:\\docs\\a.txt', nodeId: 'n-1' });
  assert.equal(withNode.ok, false, 'nodeId 必须被拒（端侧永不收 nodeId）');
  assert.ok(withNode.invalid.includes('nodeId'));

  // 只有 nodeId 没 path ⇒ 缺 path + nodeId 非法
  const onlyNode = validateClientToolArgs('pc_file_meta', { nodeId: 'n-1' });
  assert.equal(onlyNode.ok, false);
  assert.ok(onlyNode.missing.includes('path'));
  assert.ok(onlyNode.invalid.includes('nodeId'));

  // 缺 path / 空串 / 超长 / 非字符串
  assert.equal(validateClientToolArgs('pc_file_meta', {}).ok, false);
  assert.equal(validateClientToolArgs('pc_file_meta', null).ok, false);
  assert.equal(validateClientToolArgs('pc_file_meta', { path: '   ' }).ok, false);
  assert.equal(validateClientToolArgs('pc_file_meta', { path: 123 }).ok, false);
  assert.equal(validateClientToolArgs('pc_file_meta', { path: 'C:\\' + 'x'.repeat(4094) }).ok, false, '>4096 应被拒');
  assert.equal(validateClientToolArgs('pc_file_meta', { path: 'C:\\' + 'x'.repeat(4093) }).ok, true, '4096 边界应过');

  // 服务端内部字段仍被拒
  assert.equal(validateClientToolArgs('pc_file_meta', { path: 'C:\\a.txt', receipt: {} }).ok, false);
  assert.equal(validateClientToolArgs('pc_file_meta', { path: 'C:\\a.txt', delivery_id: 'd-1' }).ok, false);

  // 未知普通键不误伤（现有 DSL 口径：只有内部字段才判 unknown）
  const extra = validateClientToolArgs('pc_file_meta', { path: 'C:\\docs\\a.txt', traceTag: 'x', note: 'hi' });
  assert.equal(extra.ok, true, `未知普通键不应误伤: ${JSON.stringify(extra)}`);
});

// ===========================================================================
// F9 源码接线（剥注释后查代码）
// ===========================================================================
test('F9 源码接线：executor 分发表 case pc_file_meta + 超时 15000 + clientToolArgs 规则 + 异步流式哈希', () => {
  const ex = stripComments(readSrc('electron/client-tools/executor.ts'));
  assert.ok(
    /import\s*\{[^}]*\bfileMetaTool\b[^}]*\}\s*from\s*['"]\.\/fileMeta\.ts['"]/.test(ex),
    'executor 必须从 ./fileMeta.ts import fileMetaTool',
  );
  assert.ok(/case 'pc_file_meta':\s*return fileMetaTool\(args\);/.test(ex), '分发表必须有 case pc_file_meta');
  assert.ok(/pc_file_meta:\s*15000\b/.test(ex), 'DEFAULT_TIMEOUT_MS 必须有 pc_file_meta: 15000');

  const args = stripComments(readSrc('electron/client-tools/clientToolArgs.ts'));
  assert.ok(/pc_file_meta:\s*\{/.test(args), 'clientToolArgs 必须有 pc_file_meta 规则');
  const ruleStart = args.indexOf('pc_file_meta: {');
  assert.ok(ruleStart >= 0, '应找到 pc_file_meta 规则块');
  const ruleEnd = args.indexOf('\n  },', ruleStart);
  assert.ok(ruleEnd > ruleStart, '应找到 pc_file_meta 规则块结束');
  const ruleBody = args.slice(ruleStart, ruleEnd);
  assert.ok(ruleBody.includes("required: ['path']"), '规则 required path');
  assert.ok(ruleBody.includes("forbidden: ['nodeId']"), '规则 forbidden nodeId');
  assert.ok(ruleBody.includes('maxLength: { path: 4096 }'), '规则 maxLength path 4096');

  const fm = stripComments(readSrc('electron/client-tools/fileMeta.ts'));
  assert.ok(fm.includes('export async function fileMetaTool'), 'fileMeta.ts 应导出异步 fileMetaTool');
  const fnBody = fm.slice(fm.indexOf('export async function fileMetaTool'));
  // ★ [T-517 OCR r2 Low] 同一 fd 上 fstat + 异步流式哈希（sha256HandleAsync）；不得同步读 / 不得按路径重开读
  assert.ok(/fh\.stat\(\)/.test(fnBody), 'fileMetaTool 必须对已打开的 fd 做 fstat（size/mtime 与哈希同快照）');
  assert.ok(/sha256HandleAsync\(/.test(fnBody), 'fileMetaTool 必须走异步流式 sha256HandleAsync(fd, 上限)');
  assert.ok(!/sha256FileAsync\(/.test(fnBody), 'fileMetaTool 不得再按路径重开读（TOCTOU）');
  assert.ok(!/sha256File\(/.test(fnBody), 'fileMetaTool 不得调用同步 sha256File（阻塞主进程）');
  // 信封不含正文键
  assert.ok(!/content\s*:/.test(fnBody.replace(/\/\/[^\n]*/g, '')), 'pc_file_meta 信封不得带 content 字段');
  for (const code of ['invalid_path:', 'file_not_found:', 'symlink_rejected:', 'not_a_file:', 'read_failed:']) {
    assert.ok(
      new RegExp(`['"\`]${code}`).test(fm),
      `错误文本必须以稳定机器码 ${code} 开头`,
    );
  }
});

// ===========================================================================
// F10 sha256HandleAsync 行为（OCR r3 Low：不能只有源码正则）
// ===========================================================================
test('F10 sha256HandleAsync：正常哈希与 sha256Buffer 一致；超 maxBytes 返回 tooLarge（不哈希）', async (t) => {
  const tmp = makeTmp(t);
  const f = path.join(tmp, 'payload.bin');
  const buf = crypto.randomBytes(300 * 1024);
  fs.writeFileSync(f, buf);

  const fh1 = await fs.promises.open(f, 'r');
  try {
    const r1 = await sha256HandleAsync(fh1, 1024 * 1024);
    assert.equal(r1.tooLarge, false);
    assert.equal(r1.sha256, sha(buf), 'sha256HandleAsync 应与 sha256Buffer 一致');
    assert.equal(r1.bytesRead, buf.length);
  } finally { await fh1.close(); }

  const fh2 = await fs.promises.open(f, 'r');
  try {
    const r2 = await sha256HandleAsync(fh2, 100 * 1024); // 上限小于文件
    assert.equal(r2.tooLarge, true);
    assert.equal(r2.sha256, null);
    assert.ok(r2.bytesRead > 100 * 1024, '超限时 bytesRead 应已超过上限');
  } finally { await fh2.close(); }
});
