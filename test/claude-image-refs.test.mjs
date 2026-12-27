// [T-505c] Studio 参考图片 URL → 本机 @file 引用（离线单测）
//
// 覆盖：
//   · replaceImageUrlRefs：1 张 / 多张 / 同 URL 去重 / 下载失败 fail-soft /
//     非 http(s) + SSRF 拒收 / 无「参考图片：」逐字不变 / cwd 含空格输出相对路径
//   · downloadImageTo：本地 http stub 的成功（含 content-type 纠扩展名）/ 403 /
//     超时 / 超限（content-length 与流式超限）/ 半成品清理
//   · 接线点断言：executor.ts 在 pc_claude 分支 await replaceImageUrlRefs，
//     buildClaudeInvocation 契约仍同步
//
// 运行: node --test test/claude-image-refs.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  replaceImageUrlRefs,
  downloadImageTo,
  classifyRefUrl,
  isPrivateHost,
  refFileBaseName,
  extFromUrl,
  REF_DIR_NAME,
  FALLBACK_EXT,
} = await import('../electron/client-tools/claudeImageRefs.ts');

const URL1 = 'https://www.gaga.sale/llm/uploads/deliverables/1/images/alpha.png';
const URL2 = 'https://www.gaga.sale/llm/uploads/deliverables/1/images/beta.jpg?sig=abc';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gacode-imgrefs-'));
}

/** mock download：写个标记文件，并记录每次调用。 */
function mockDownload(calls) {
  return async (url, dest) => {
    calls.push({ url, dest });
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, 'png-bytes');
  };
}

// ===========================================================================
// 1. replaceImageUrlRefs（注入 mock download）
// ===========================================================================

test('1 张参考图：替换成相对 @ 路径，文件落在 .studio-cc-refs 下', async () => {
  const cwd = tmpdir();
  const calls = [];
  const task = `按文案改图\n\n参考图片：${URL1}\n`;
  const r = await replaceImageUrlRefs(task, { cwd, download: mockDownload(calls) });

  const expectedFile = path.join(cwd, REF_DIR_NAME, refFileBaseName(URL1) + '.png');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL1);
  assert.equal(calls[0].dest, expectedFile);
  assert.equal(r.text, `按文案改图\n\n参考图片： @.studio-cc-refs/${refFileBaseName(URL1)}.png\n`);
  assert.deepEqual(r.files, [expectedFile]);
  assert.deepEqual(r.failures, []);
  assert.equal(fs.readFileSync(expectedFile, 'utf8'), 'png-bytes');
});

test('多张参考图：各自下载、各自替换，顺序保持', async () => {
  const cwd = tmpdir();
  const calls = [];
  const task = `改图\n参考图片：${URL1}\n参考图片：${URL2}\n做完告诉我`;
  const r = await replaceImageUrlRefs(task, { cwd, download: mockDownload(calls) });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.url), [URL1, URL2]);
  assert.deepEqual(r.files, [
    path.join(cwd, REF_DIR_NAME, refFileBaseName(URL1) + '.png'),
    path.join(cwd, REF_DIR_NAME, refFileBaseName(URL2) + '.jpg'),
  ]);
  assert.equal(
    r.text,
    `改图\n参考图片： @.studio-cc-refs/${refFileBaseName(URL1)}.png`
    + `\n参考图片： @.studio-cc-refs/${refFileBaseName(URL2)}.jpg\n做完告诉我`,
  );
  assert.deepEqual(r.failures, []);
});

test('同 URL 多次出现：只下载一次、复用同一路径', async () => {
  const cwd = tmpdir();
  const calls = [];
  const task = `参考图片：${URL1}\n再来一次\n参考图片：${URL1}\n`;
  const r = await replaceImageUrlRefs(task, { cwd, download: mockDownload(calls) });

  assert.equal(calls.length, 1);
  assert.equal(r.files.length, 1);
  assert.equal(r.text.split('@.studio-cc-refs/').length - 1, 2);
  assert.deepEqual(r.failures, []);
});

test('下载失败：fail-soft，保留原 URL 行 + 末尾追加说明（去重）', async () => {
  const cwd = tmpdir();
  const calls = [];
  const failUrl = 'https://www.gaga.sale/missing.png';
  const download = async (url, dest) => {
    calls.push({ url, dest });
    if (url === failUrl) throw new Error('HTTP 404');
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, 'ok');
  };
  const task = `改图\n参考图片：${URL1}\n参考图片：${failUrl}\n参考图片：${failUrl}`;
  const r = await replaceImageUrlRefs(task, { cwd, download });

  assert.equal(calls.length, 2, '同失败 URL 也不重复下载');
  assert.deepEqual(r.failures, [failUrl]);
  assert.equal(r.files.length, 1);
  assert.ok(
    r.text.includes(`参考图片：${failUrl}\n参考图片：${failUrl}`),
    '失败行必须原样保留',
  );
  assert.ok(r.text.includes(`参考图片： @.studio-cc-refs/${refFileBaseName(URL1)}.png`));
  const note = `注意：以下参考图片下载失败，Claude Code 可能无法直接查看：${failUrl}`;
  assert.equal(r.text.split(note).length - 1, 1, '失败说明只追加一次');
  assert.ok(r.text.trimEnd().endsWith(note));
});

test('非 http(s) / SSRF 地址：记 failures、绝不调用 download', async () => {
  const cwd = tmpdir();
  const calls = [];
  const badUrls = [
    'file:///C:/Windows/win.ini',
    'ftp://example.com/a.png',
    'http://127.0.0.1:8080/a.png',
    'http://localhost/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/a.png',
    'http://192.168.1.10/a.png',
    'http://172.16.0.1/a.png',
    'http://172.31.255.254/a.png',
    'http://[::1]/a.png',
    'http://0.0.0.0/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://metadata.google.internal/a.png',
  ];
  const task = ['改图', ...badUrls.map((u) => `参考图片：${u}`), `参考图片：${URL1}`].join('\n');
  const r = await replaceImageUrlRefs(task, { cwd, download: mockDownload(calls) });

  assert.deepEqual(calls.map((c) => c.url), [URL1], '只下载合法公网 URL');
  assert.deepEqual(r.failures, badUrls);
  for (const u of badUrls) {
    assert.ok(r.text.includes(`参考图片：${u}`), `失败行应原样保留: ${u}`);
  }
  assert.equal(r.text.split('注意：以下参考图片下载失败').length - 1, badUrls.length);
});

test('无「参考图片：」行 / 非 URL 的参考图片行：逐字不变、零下载', async () => {
  const cwd = tmpdir();
  const calls = [];
  for (const task of [
    '把这段代码重构一下，参考 https://www.gaga.sale/docs 里的说明',
    '参考图片：见附件',
    '参考图片：见附件',
    '参考图片：C:\\Users\\gaga\\a.png', // Windows 盘符不是 scheme ⇒ skip
    '普通文本 参考图片： https://www.gaga.sale/a.png 后面还有话',
  ]) {
    const r = await replaceImageUrlRefs(task, { cwd, download: mockDownload(calls) });
    assert.equal(r.text, task);
    assert.deepEqual(r.files, []);
    assert.deepEqual(r.failures, []);
  }
  assert.equal(calls.length, 0);
});

test('cwd 含空格：输出相对路径（不含空格），绝对路径落在含空格目录里', async () => {
  const base = tmpdir();
  const cwd = path.join(base, 'My Project with Spaces');
  const calls = [];
  const r = await replaceImageUrlRefs(`改图\n参考图片：${URL1}`, {
    cwd,
    download: mockDownload(calls),
  });

  assert.equal(r.files.length, 1);
  assert.ok(r.files[0].endsWith(path.join(REF_DIR_NAME, refFileBaseName(URL1) + '.png')));
  assert.ok(r.files[0].includes('My Project with Spaces'));
  assert.ok(r.text.includes(`参考图片： @.studio-cc-refs/${refFileBaseName(URL1)}.png`));
  assert.ok(!r.text.includes('My Project with Spaces'), '任务文本里不出现含空格的绝对路径');
});

test('cwd 为 null：fallback 到 os.tmpdir()，绝对路径引用（含空格加双引号）', async () => {
  const calls = [];
  const r = await replaceImageUrlRefs(`改图\n参考图片：${URL1}`, {
    cwd: null,
    download: async (url, dest) => {
      calls.push(dest);
      assert.ok(dest.startsWith(os.tmpdir()), '应落在 os.tmpdir()/.studio-cc-refs');
    },
  });
  assert.equal(r.files.length, 1);
  assert.ok(r.text.includes(`参考图片： @${r.files[0]}`) || r.text.includes(`参考图片： @"${r.files[0]}"`),
    'cwd 为 null 用绝对路径，且 @ 前必须有空格');
});

test('@ 前必须留空格（CLI 2.1.330 实测决定）：输出 `参考图片： @...` 而不是 `参考图片：@...`', async () => {
  // 实测：Claude Code at-mention 解析 = (?:^|[\s。、？！])@ ⇒ 全角冒号后直接跟 @ 不展开。
  const cwd = tmpdir();
  const r = await replaceImageUrlRefs(`改图\n参考图片：${URL1}`, {
    cwd,
    download: async () => {},
  });
  assert.ok(r.text.includes('参考图片： @'), '必须留一个空格让 CLI 认 @ 引用');
  assert.ok(!r.text.includes('参考图片：@'), '不能写成 冒号紧跟 @');
});

test('下载器可用返回的新路径（content-type 纠正扩展名后）', async () => {
  const cwd = tmpdir();
  const destImg = path.join(cwd, REF_DIR_NAME, refFileBaseName(URL1) + '.webp');
  const r = await replaceImageUrlRefs(`参考图片：${URL1}`, {
    cwd,
    download: async () => destImg,
  });
  assert.deepEqual(r.files, [destImg]);
  assert.ok(r.text.includes(`参考图片： @.studio-cc-refs/${refFileBaseName(URL1)}.webp`));
});

test('URL 扩展名推断与 classifyRefUrl 边界', () => {
  assert.equal(extFromUrl('https://a.com/x/a.PNG?sig=1'), '.png');
  assert.equal(extFromUrl('https://a.com/x/noext?sig=1'), FALLBACK_EXT);
  assert.equal(classifyRefUrl('https://8.8.8.8/a.png').kind, 'ok');
  assert.equal(classifyRefUrl('http://172.32.0.1/a.png').kind, 'ok', '172.32 不是私网');
  // ★ [T-505c OCR Low] 尾点 FQDN 也是 localhost ⇒ true
  assert.equal(isPrivateHost('localhost.'), true);
  assert.equal(isPrivateHost('metadata.google.internal.'), true);
  assert.equal(isPrivateHost('127.0.0.1'), true);
  assert.equal(classifyRefUrl('参考图片').kind, 'skip');
});

// ===========================================================================
// 2. downloadImageTo（真实 fetch 打本地 http stub，不绕过 SSRF 校验）
// ===========================================================================

/** 起一个临时端口的本地 stub server。 */
function startStub(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        base: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('downloadImageTo 成功：流式落盘 + content-type 纠正 .img 扩展名', async () => {
  const payload = Buffer.from('fake-png-bytes-1234567890');
  const stub = await startStub((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png; charset=binary' });
    res.end(payload);
  });
  try {
    const dir = tmpdir();
    const dest = path.join(dir, REF_DIR_NAME, refFileBaseName('https://example.com/pic') + FALLBACK_EXT);
    const finalPath = await downloadImageTo(`${stub.base}/pic`, dest);
    assert.ok(finalPath.endsWith('.png'));
    assert.equal(fs.readFileSync(finalPath).toString(), payload.toString());
    assert.equal(fs.existsSync(dest), false, '占位 .img 不应留下');
  } finally {
    await stub.close();
  }
});

test('downloadImageTo 403：抛错且不落盘', async () => {
  const stub = await startStub((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
  });
  try {
    const dest = path.join(tmpdir(), REF_DIR_NAME, 'a.png');
    await assert.rejects(() => downloadImageTo(`${stub.base}/a.png`, dest), /HTTP 403/);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(`${dest}.part`), false);
  } finally {
    await stub.close();
  }
});

test('downloadImageTo 超时：AbortSignal.timeout 生效，清理半成品', async () => {
  const stub = await startStub((_req, _res) => {
    // 故意永不响应
  });
  try {
    const dest = path.join(tmpdir(), REF_DIR_NAME, 'a.png');
    await assert.rejects(
      () => downloadImageTo(`${stub.base}/slow`, dest, { timeoutMs: 120 }),
    );
    assert.equal(fs.existsSync(`${dest}.part`), false);
  } finally {
    await stub.close();
  }
});

test('downloadImageTo 超限：content-length 提前拒收 + 流式超限清理半成品', async () => {
  const stub = await startStub((req, res) => {
    if (req.url === '/declared') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': '200' });
      res.end('x'.repeat(200));
    } else {
      res.writeHead(200, { 'content-type': 'image/png' }); // 无 content-length
      res.end('y'.repeat(200));
    }
  });
  try {
    const dir = tmpdir();
    const d1 = path.join(dir, REF_DIR_NAME, 'declared.png');
    await assert.rejects(
      () => downloadImageTo(`${stub.base}/declared`, d1, { maxBytes: 50 }),
      /content-length/,
    );
    assert.equal(fs.existsSync(d1), false);
    assert.equal(fs.existsSync(`${d1}.part`), false);

    const d2 = path.join(dir, REF_DIR_NAME, 'stream.png');
    await assert.rejects(
      () => downloadImageTo(`${stub.base}/stream`, d2, { maxBytes: 50 }),
      /超过上限/,
    );
    assert.equal(fs.existsSync(d2), false);
    assert.equal(fs.existsSync(`${d2}.part`), false);
  } finally {
    await stub.close();
  }
});

// ===========================================================================
// 3. 接线点断言（不改 buildInvocation 同步契约）
// ===========================================================================

test('executor.ts 在 pc_claude 分支 await replaceImageUrlRefs；startBackgroundJob 保持同步', () => {
  const exec = readSrc('electron/client-tools/executor.ts');
  const bg = readSrc('electron/client-tools/backgroundJobs.ts');
  const claude = readSrc('electron/client-tools/claudeService.ts');

  assert.ok(exec.includes("import { replaceImageUrlRefs } from './claudeImageRefs.ts'"));
  assert.ok(exec.includes("if (tool === 'pc_claude')"));
  assert.ok(exec.includes('await replaceImageUrlRefs(task,'));
  assert.ok(exec.includes('imageRefFailures'));
  assert.ok(bg.includes('export function startBackgroundJob('), 'startBackgroundJob 仍同步');
  assert.ok(bg.includes('imageRefFailures'), '回执如实说明失败');
  assert.ok(claude.includes('export function buildClaudeInvocation('), '同步契约未改');
});


// ===========================================================================
// 4. [T-505c OCR] SSRF 加固回归：fc00::/7 掩码 / CGNAT / IPv4-compatible / 重定向逐跳
// ===========================================================================

test('SSRF：fd00::/8（ULA）、100.64/10（CGNAT 含云元数据）、[::127.0.0.1] 都被拒', () => {
  assert.equal(classifyRefUrl('http://[fd00::1]/a.png').kind, 'reject');
  assert.equal(classifyRefUrl('http://[fc40::1]/a.png').kind, 'reject');
  assert.equal(classifyRefUrl('http://100.100.100.200/latest/meta-data/').kind, 'reject');
  assert.equal(classifyRefUrl('http://100.64.0.1/a.png').kind, 'reject');
  assert.equal(classifyRefUrl('http://[::127.0.0.1]/a.png').kind, 'reject');
  // 公网 IPv6 仍放行
  assert.equal(classifyRefUrl('https://[2001:4860:4860::8888]/a.png').kind, 'ok');
});

test('downloadImageTo 重定向：公网 302 到内网 ⇒ 拒绝（不 follow）', async () => {
  const cwd = tmpdir();
  const dest = path.join(cwd, REF_DIR_NAME, 'redir.png');
  let innerHit = 0;
  let innerUrl = '';
  const inner = await startStub((req, res) => {
    innerHit += 1;
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from([0x89, 0x50]));
  });
  innerUrl = `${inner.base}/a.png`;
  const outer = await startStub((req, res) => {
    res.writeHead(302, { location: innerUrl });
    res.end();
  });
  try {
    await assert.rejects(
      () => downloadImageTo(`${outer.base}/x.png`, dest),
      /重定向目标不被允许/,
    );
    assert.equal(innerHit, 0, '绝不跟到内网目标');
  } finally {
    await outer.close();
    await inner.close();
  }
});
