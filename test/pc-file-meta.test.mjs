// [T-506-S2] pc_read_file / pc_write_file / pc_list_dir 元信息 + base64 读取 —— 单测
//
// 覆盖断言：
//   ① readFileTool 缺省（无 with_meta / encoding 缺省）⇒ 输出与改前逐字一致；
//   ② encoding:'base64' ⇒ 二进制按 base64 返回（截断按原始字节切）；
//   ③ with_meta ⇒ stdout 是单行 JSON 信封（__pc_meta:1 + sha256/size/mtime + content/encoding/truncated），
//      sha256 是**整文件**的、size 是整文件字节数；
//   ④ writeFileTool with_meta ⇒ 写后信封（content 为空、sha256/size/mtime 是写后真实值）；
//      缺省 ⇒ 「已写入 …」原文 + artifacts 不变；
//   ⑤ listDirTool ⇒ 每项补 mtime；with_sha256:true 再补 sha256；缺省行为（目录行 `rel/`、` (n B)`）保留；
//   ⑥ clientToolArgs：with_meta / encoding / with_sha256 通过；未知内部字段仍被拒。
//
// 运行: node --test test/pc-file-meta.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gacode-pc-filemeta-'));

const {
  readFileTool, writeFileTool, listDirTool,
  sha256File, buildPcMetaStdout, PC_META_VERSION, MAX_LOCAL_REF_BYTES,
} = await import('../electron/client-tools/fileMeta.ts');
const { validateClientToolArgs } = await import('../electron/client-tools/clientToolArgs.ts');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function writeTmp(name, content) {
  const p = path.join(TMP, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

test('S2e-1 缺省 readFileTool 行为与改前逐字一致（text + 截断说明）', () => {
  const p = writeTmp('plain.txt', 'hello world');
  const r = readFileTool({ path: p }, null);
  assert.equal(r.status, 'ok');
  assert.equal(r.stdout, 'hello world');

  const r2 = readFileTool({ path: p, max_bytes: 5 }, null);
  assert.equal(r2.stdout, 'hello\n\n[truncated] 文件共 11 字节，只返回前 5 字节。');
  // 目录 ⇒ 失败
  const dir = readFileTool({ path: TMP }, null);
  assert.equal(dir.status, 'error');
  assert.ok(dir.error.includes('目录'));
});

test('S2e-2 encoding=base64 ⇒ 二进制按 base64 返回（截断按原始字节切）', () => {
  const buf = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  const p = writeTmp('bin.dat', buf);
  const r = readFileTool({ path: p, encoding: 'base64' }, null);
  assert.equal(r.status, 'ok');
  assert.equal(r.stdout, buf.toString('base64'));

  const cut = readFileTool({ path: p, encoding: 'base64', max_bytes: 4 }, null);
  // ★ [T-506-S2 ocr Medium] base64 截断说明走 stderr，stdout 仍是纯 base64（可解码）
  assert.equal(cut.stdout, buf.subarray(0, 4).toString('base64'));
  assert.ok(String(cut.stderr || '').includes('[truncated]'), '截断说明在 stderr，不污染 base64 stdout');
});

test('S2e-3 with_meta ⇒ 单行 JSON 信封（整文件 sha256/size/mtime + 正文）', () => {
  const body = 'META BODY ' + 'x'.repeat(50);
  const p = writeTmp('meta.txt', body);
  const r = readFileTool({ path: p, with_meta: true }, null);
  assert.equal(r.status, 'ok');
  assert.ok(!r.stdout.includes('\n'), '信封必须是单行 JSON');
  const env = JSON.parse(r.stdout);
  assert.equal(env.__pc_meta, PC_META_VERSION);
  assert.equal(env.__pc_meta, 1);
  assert.equal(env.sha256, sha(Buffer.from(body)));
  assert.equal(env.size, Buffer.byteLength(body));
  assert.equal(typeof env.mtime, 'string');
  assert.ok(!Number.isNaN(Date.parse(env.mtime)), 'mtime 必须是 ISO 时间串');
  assert.equal(env.content, body);
  assert.equal(env.encoding, 'utf8');
  assert.equal(env.truncated, false);
  // 契约：size ≤ 20MB 常量存在
  assert.equal(MAX_LOCAL_REF_BYTES, 20 * 1024 * 1024);
});

test('S2e-4 with_meta + 截断：sha256/size 仍是整文件，content 只到 max_bytes', () => {
  const body = 'A'.repeat(100);
  const p = writeTmp('trunc.txt', body);
  const r = readFileTool({ path: p, with_meta: true, max_bytes: 10 }, null);
  const env = JSON.parse(r.stdout);
  assert.equal(env.truncated, true);
  assert.equal(env.content, 'A'.repeat(10));
  assert.equal(env.size, 100);
  assert.equal(env.sha256, sha(Buffer.from(body)));
});

test('S2e-5 with_meta + encoding=base64 组合', () => {
  const buf = Buffer.from([9, 8, 7, 0, 255]);
  const p = writeTmp('mb.bin', buf);
  const env = JSON.parse(readFileTool({ path: p, with_meta: true, encoding: 'base64' }, null).stdout);
  assert.equal(env.encoding, 'base64');
  assert.equal(env.content, buf.toString('base64'));
  assert.equal(env.sha256, sha(buf));
});

test('S2e-6 writeFileTool 缺省行为不变；with_meta ⇒ 写后信封（content 空 + 真实元信息）', () => {
  const p = path.join(TMP, 'w', 'out.txt');
  const plain = writeFileTool({ path: p, content: 'v1' }, null);
  assert.equal(plain.status, 'ok');
  assert.ok(plain.stdout.startsWith(`已写入 ${p}`));
  assert.equal(plain.artifacts[0].name, 'out.txt');
  assert.equal(plain.artifacts[0].size, 2);
  // overwrite=false 已存在 ⇒ 失败
  assert.equal(writeFileTool({ path: p, content: 'v2' }, null).status, 'error');

  const withMeta = writeFileTool({ path: p, content: 'version two', overwrite: true, with_meta: true }, null);
  assert.equal(withMeta.status, 'ok');
  assert.ok(!withMeta.stdout.includes('\n'));
  const env = JSON.parse(withMeta.stdout);
  assert.equal(env.content, '', '写文件信封不带正文');
  assert.equal(env.sha256, sha(Buffer.from('version two')));
  assert.equal(env.size, Buffer.byteLength('version two'));
  assert.ok(!Number.isNaN(Date.parse(env.mtime)));
  assert.equal(withMeta.artifacts, undefined, '按节点写入不产 artifact（uploadArtifacts 会把本地正文传上交付中心）');
});

test('S2e-7 listDirTool：每项补 mtime；with_sha256 再补 sha256；缺省仍保留 (n B)', () => {
  const dir = path.join(TMP, 'lsdir');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'aaa');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'bbbb');

  const plain = listDirTool({ path: dir }, null);
  assert.equal(plain.status, 'ok');
  assert.ok(plain.stdout.includes('sub/'));
  assert.ok(/a\.txt \(3 B\) mtime=/.test(plain.stdout), plain.stdout);
  assert.ok(!plain.stdout.includes('sha256='), '缺省不算 sha256');

  const withSha = listDirTool({ path: dir, with_sha256: true }, null);
  assert.ok(withSha.stdout.includes(`a.txt (3 B) mtime=`));
  assert.ok(withSha.stdout.includes(`sha256=${sha(Buffer.from('aaa'))}`), withSha.stdout);

  const rec = listDirTool({ path: dir, recursive: true, with_sha256: true }, null);
  assert.ok(rec.stdout.includes(path.join('sub', 'b.txt')), rec.stdout);
  assert.ok(rec.stdout.includes(sha(Buffer.from('bbbb'))));
});

test('S2e-8 clientToolArgs：with_meta / encoding / with_sha256 通过校验；非法 encoding 被拒', () => {
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', with_meta: true }).ok, true);
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', encoding: 'base64' }).ok, true);
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', encoding: 'hex' }).ok, false);
  assert.equal(validateClientToolArgs('pc_write_file', { path: 'C:\\a.txt', content: 'x', with_meta: true }).ok, true);
  assert.equal(validateClientToolArgs('pc_list_dir', { path: 'C:\\d', with_sha256: true }).ok, true);
  // 内部字段仍被拒
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', receipt: {} }).ok, false);
});

test('S2e-9 buildPcMetaStdout / sha256File 基本形状（跨模块契约）', () => {
  const p = writeTmp('x.bin', Buffer.from('abc'));
  assert.equal(sha256File(p), sha(Buffer.from('abc')));
  const s = buildPcMetaStdout({ meta: { sha256: 'a'.repeat(64), size: 3, mtime: '2026-01-01T00:00:00.000Z' }, content: 'abc', encoding: 'utf8', truncated: false });
  const o = JSON.parse(s);
  assert.deepEqual(Object.keys(o).sort(), ['__pc_meta', 'content', 'encoding', 'mtime', 'sha256', 'size', 'truncated']);
  assert.equal(o.__pc_meta, 1);
});
