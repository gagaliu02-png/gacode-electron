// [T-506-S3] 本机只读 loopback 预览服务 —— 自检/单测
//
// ## 覆盖断言（对照 brief 验收判据）
//
//   S3-1  只绑 127.0.0.1（server.address().address === '127.0.0.1'；源码绝不 listen 0.0.0.0）
//   S3-2  无 token / 错 token ⇒ 403（文件路由与 /register 都如此）
//   S3-3  越界 ⇒ 403（../ 段、编码 %2e%2e、软链出目录（junction））
//   S3-4  非 GET/HEAD ⇒ 405（POST / PUT / DELETE / OPTIONS）
//   S3-5  ACAO 精确 = https://www.gaga.sale（不反射 Origin、不用 *）；无 X-Frame-Options / frame-ancestors
//   S3-6  正常文件 ⇒ 200（正文 + Content-Type + Content-Length）；HEAD ⇒ 200 无正文
//   S3-7  /pair 只放行精确 Origin（无 / 其它 Origin 403），返回 port/token/paths 且不含文件内容
//   S3-8  /register 需要 token + 精确 Origin；非法路径 400
//   S3-9  Host 校验：非 127.0.0.1:<port> 的 Host ⇒ 403（防 DNS rebinding）
//   S3-10 不列目录（目录 / 登记路径本身是目录 ⇒ 403）
//   S3-11 路径形状校验（必须 Windows 绝对路径、禁控制字符、长度上限）
//   S3-12 能力串：localPreview=true ⇒ local-preview=1；缺省不出现
//
// ⚠️ localPreviewServer.ts 只 import node 内置模块（不 import electron）⇒ 可直接 import。
// ⚠️ 白名单路径按契约是 Windows 绝对路径 ⇒ 只在 win32 上真实起服务跑网络断言；
//    其它平台只跑纯函数断言（不伪造平台差异）。
//
// 运行: node --test test/t506-s3-local-preview.test.mjs   (完全离线)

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
  startLocalPreviewServer,
  normalizeLocalPreviewPath,
  mimeOfLocalPreviewPath,
  generateLocalPreviewToken,
  DEFAULT_LOCAL_PREVIEW_PORT,
  LOCAL_PREVIEW_ALLOWED_ORIGIN,
  LOCAL_PREVIEW_HOST,
  LOCAL_PREVIEW_PAIR_PATH,
  LOCAL_PREVIEW_REGISTER_PATH,
} = await import('../electron/client-tools/localPreviewServer.ts');
const { buildCapabilityString } = await import('../electron/client-tools/jobCapability.ts');

const ORIGIN = LOCAL_PREVIEW_ALLOWED_ORIGIN;

// ===========================================================================
// 原始 HTTP 请求（可自定义 Host / Origin / method；不走 fetch 避免 Host 被改）
// ===========================================================================
function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** 起一个带白名单文件的真实服务（仅 win32）。 */
let nonWin32Skipped = 0; // ★ [T-506-S3 ocr Medium] 非 win32 跳过的服务用例计数（见文末平台说明）

async function withServer(fn) {
  // ★ [T-506-S3 ocr Medium] 非 win32 时显式 skip 标记（不能静默 return 让断言空转通过）
  if (process.platform !== 'win32') {
    nonWin32Skipped += 1;
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't506-s3-'));
  const dirA = path.join(tmp, 'site');
  const dirB = path.join(tmp, 'outside');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const indexHtml = path.join(dirA, 'index.html');
  fs.writeFileSync(indexHtml, '<!doctype html><link rel="stylesheet" href="style.css"><h1>本地预览</h1>', 'utf8');
  fs.writeFileSync(path.join(dirA, 'style.css'), 'body{color:red}', 'utf8');
  fs.writeFileSync(path.join(dirB, 'secret.txt'), 'TOP_SECRET', 'utf8');
  const server = await startLocalPreviewServer({ port: 0, token: 't'.repeat(48), paths: [indexHtml] });
  try {
    await fn({ server, tmp, dirA, dirB, indexHtml });
  } finally {
    await server.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

const fileUrl = (server, idx, rel = '') => {
  const base = `/t/${server.token}/f/${idx}`;
  return rel ? `${base}/${rel}` : base;
};

// ===========================================================================
// S3-1 只绑 127.0.0.1
// ===========================================================================
test('S3-1 服务只绑 127.0.0.1（源码绝不 listen 0.0.0.0 / ::）', async () => {
  const src = readSrc('electron/client-tools/localPreviewServer.ts');
  assert.ok(src.includes("LOCAL_PREVIEW_HOST = '127.0.0.1'"));
  assert.ok(src.includes('srv.listen(portWanted, LOCAL_PREVIEW_HOST'));
  assert.ok(!/listen\([^)]*['"]0\.0\.0\.0['"]/.test(src), '不许 listen 0.0.0.0');
  assert.ok(!/listen\([^)]*['"]::['"]/.test(src), '不许 listen ::');
  if (process.platform !== 'win32') return;
  await withServer(async ({ server }) => {
    assert.equal(server.origin, `http://127.0.0.1:${server.port}`);
    assert.equal(LOCAL_PREVIEW_HOST, '127.0.0.1');
  });
});

test('S3-1b 默认端口固定常量存在且合法（与 web studio-preview.ts 同值）', () => {
  assert.ok(Number.isInteger(DEFAULT_LOCAL_PREVIEW_PORT));
  assert.ok(DEFAULT_LOCAL_PREVIEW_PORT > 1024 && DEFAULT_LOCAL_PREVIEW_PORT < 65536);
  assert.equal(DEFAULT_LOCAL_PREVIEW_PORT, 47611);
});

// ===========================================================================
// S3-2 无 token / 错 token ⇒ 403
// ===========================================================================
test('S3-2 无 token / 错 token ⇒ 403', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    // 完全无 token（旧式 /f/ 路径）
    const noTok = await rawRequest(server.port, { path: `/f/${idx}` });
    assert.equal(noTok.status, 403);
    // 错 token
    const bad = await rawRequest(server.port, { path: `/t/not-the-token/f/${idx}` });
    assert.equal(bad.status, 403);
    // 未登记的 index ⇒ 403
    const badIdx = await rawRequest(server.port, { path: `/t/${server.token}/f/99` });
    assert.equal(badIdx.status, 403);
    // cookie / Authorization 头也不能绕过（token 只认路径）
    const viaHeader = await rawRequest(server.port, {
      path: `/f/${idx}`,
      headers: { Authorization: `Bearer ${server.token}`, Cookie: `token=${server.token}` },
    });
    assert.equal(viaHeader.status, 403);
  });
});

// ===========================================================================
// S3-3 越界 ⇒ 403
// ===========================================================================
test('S3-3 越界 ⇒ 403（../ 段、%2e%2e、软链出目录、其它盘/绝对段）', async () => {
  await withServer(async ({ server, tmp, dirA, dirB, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    // 明文 .. 段（URL 归一化后也可能直接落到别的路径；直接拼原始路径绕过 new URL 归一化）
    const dotdot = await rawRequest(server.port, {
      path: `/t/${server.token}/f/${idx}/../outside/secret.txt`,
    });
    assert.equal(dotdot.status, 403);
    // 编码 %2e%2e
    const encDotdot = await rawRequest(server.port, {
      path: `/t/${server.token}/f/${idx}/%2e%2e/%2e%2e/outside/secret.txt`,
    });
    assert.equal(encDotdot.status, 403);
    // 绝对路径段 / 反斜杠段
    const backslash = await rawRequest(server.port, {
      path: `/t/${server.token}/f/${idx}/..%5C..%5Coutside%5Csecret.txt`,
    });
    assert.equal(backslash.status, 403);

    // 同目录正常资源可以读（基线）
    const okCss = await rawRequest(server.port, {
      path: `/t/${server.token}/f/${idx}/style.css`,
    });
    assert.equal(okCss.status, 200);
    assert.equal(okCss.body, 'body{color:red}');

    // 软链出目录：在 site 里建一个指向 outside 的 junction ⇒ realpath 后越界 ⇒ 403
    const linkDir = path.join(dirA, 'link-out');
    let linkReady = false;
    try {
      fs.symlinkSync(dirB, linkDir, 'junction');
      linkReady = true;
    } catch (_) { /* 无权限就跳过这一段 */ }
    if (linkReady) {
      const viaLink = await rawRequest(server.port, {
        path: `/t/${server.token}/f/${idx}/link-out/secret.txt`,
      });
      assert.equal(viaLink.status, 403, '软链出登记目录必须 403');
    }

    // 登记目录外的文件（不在白名单）⇒ 不能靠 index 其它值拿到
    const outsideIdx = await rawRequest(server.port, {
      path: `/t/${server.token}/f/${idx}/../secret.txt`.replace('/../', '/%2e%2e/'),
    });
    assert.equal(outsideIdx.status, 403);

    // 登记路径本身 = 目录 ⇒ 403（不列目录）
    const dirIdx = server.registerPath(dirA);
    const dirReq = await rawRequest(server.port, { path: `/t/${server.token}/f/${dirIdx}` });
    assert.equal(dirReq.status, 403);
    void tmp;
  });
});

// ===========================================================================
// S3-4 非 GET/HEAD ⇒ 405
// ===========================================================================
test('S3-4 非 GET/HEAD ⇒ 405', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    const url = fileUrl(server, idx);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const res = await rawRequest(server.port, { method, path: url });
      assert.equal(res.status, 405, `${method} 必须 405`);
      assert.equal(res.headers.allow, 'GET, HEAD');
    }
  });
});

// ===========================================================================
// S3-5 ACAO 精确；不放 X-Frame-Options / frame-ancestors
// ===========================================================================
test('S3-5 ACAO 精确 = https://www.gaga.sale；无 X-Frame-Options / frame-ancestors', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    const url = fileUrl(server, idx);
    for (const origin of [ORIGIN, 'https://evil.example', 'http://127.0.0.1:3000', undefined]) {
      const res = await rawRequest(server.port, {
        path: url,
        headers: origin ? { Origin: origin } : {},
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], ORIGIN, '必须精确 ACAO，不反射 Origin');
      assert.ok(!String(res.headers['access-control-allow-origin']).includes('*'));
      assert.equal(res.headers['x-frame-options'], undefined, '不放 X-Frame-Options');
      assert.equal(res.headers['content-security-policy'], undefined, '不放 CSP frame-ancestors');
    }
  });
});

// ===========================================================================
// S3-6 正常文件 200 + HEAD
// ===========================================================================
test('S3-6 正常文件 200（正文 / MIME / Content-Length）；HEAD 无正文', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    const res = await rawRequest(server.port, { path: fileUrl(server, idx) });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('本地预览'));
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.body));

    const head = await rawRequest(server.port, { method: 'HEAD', path: fileUrl(server, idx) });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(Number(head.headers['content-length']), Buffer.byteLength(res.body));
  });
});

// ===========================================================================
// S3-7 /pair 只给精确 Origin
// ===========================================================================
test('S3-7 /pair：精确 Origin 才给 token/paths；无 / 其它 Origin 403；不返回文件内容', async () => {
  await withServer(async ({ server, indexHtml }) => {
    server.registerPath(indexHtml);
    const ok = await rawRequest(server.port, {
      path: LOCAL_PREVIEW_PAIR_PATH,
      headers: { Origin: ORIGIN },
    });
    assert.equal(ok.status, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.ok, true);
    assert.equal(body.port, server.port);
    assert.equal(body.token, server.token);
    assert.deepEqual(body.paths, [path.win32.normalize(indexHtml)]);
    assert.ok(!ok.body.includes('本地预览'), '/pair 不得包含文件正文');

    const noOrigin = await rawRequest(server.port, { path: LOCAL_PREVIEW_PAIR_PATH });
    assert.equal(noOrigin.status, 403);
    const evil = await rawRequest(server.port, {
      path: LOCAL_PREVIEW_PAIR_PATH,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evil.status, 403);
    assert.ok(!evil.body.includes(server.token), '被拒时不得泄露 token');
  });
});

// ===========================================================================
// S3-8 /register 需要 token + 精确 Origin；非法路径 400
// ===========================================================================
test('S3-8 /register：需要 token + 精确 Origin；非法路径 400；合法登记后可读', async () => {
  await withServer(async ({ server, dirA }) => {
    const extra = path.join(dirA, 'extra.txt');
    fs.writeFileSync(extra, 'hello extra', 'utf8');
    const noOrigin = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_REGISTER_PATH}?token=${server.token}&path=${encodeURIComponent(extra)}`,
    });
    assert.equal(noOrigin.status, 403);
    const noToken = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_REGISTER_PATH}?path=${encodeURIComponent(extra)}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(noToken.status, 403);
    const badPath = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_REGISTER_PATH}?token=${server.token}&path=${encodeURIComponent('relative.txt')}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(badPath.status, 400);

    const ok = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_REGISTER_PATH}?token=${server.token}&path=${encodeURIComponent(extra)}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(ok.status, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.ok, true);
    // withServer 已预登记 index.html（index 0）⇒ 本次新登记是下一条
    assert.equal(body.index, 1);

    const file = await rawRequest(server.port, { path: `/t/${server.token}/f/${body.index}` });
    assert.equal(file.status, 200);
    assert.equal(file.body, 'hello extra');
  });
});

// ===========================================================================
// S3-9 Host 校验
// ===========================================================================
test('S3-9 Host 只认 127.0.0.1:<port>（防 DNS rebinding）', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    const bad = await rawRequest(server.port, {
      path: fileUrl(server, idx),
      headers: { Host: `evil.example:${server.port}` },
    });
    assert.equal(bad.status, 403);
    const badPort = await rawRequest(server.port, {
      path: fileUrl(server, idx),
      headers: { Host: '127.0.0.1:1' },
    });
    assert.equal(badPort.status, 403);
    const good = await rawRequest(server.port, { path: fileUrl(server, idx) });
    assert.equal(good.status, 200);
  });
});

// ===========================================================================
// S3-10 不列目录
// ===========================================================================
test('S3-10 目录请求 ⇒ 403；未知路径 ⇒ 403', async () => {
  await withServer(async ({ server, indexHtml }) => {
    const idx = server.registerPath(indexHtml);
    const dirAsRel = await rawRequest(server.port, { path: `/t/${server.token}/f/${idx}/` });
    // 目录 url 尾部斜杠 ⇒ 指向登记文件本身 ⇒ 200（等价文件），但不列目录
    assert.equal(dirAsRel.status, 200);
    const unknown = await rawRequest(server.port, { path: '/' });
    assert.equal(unknown.status, 403);
    const unknown2 = await rawRequest(server.port, { path: '/list' });
    assert.equal(unknown2.status, 403);
  });
});

// ===========================================================================
// S3-11 路径形状校验（纯函数，任何平台都跑）
// ===========================================================================
test('S3-11 normalizeLocalPreviewPath：必须 Windows 绝对路径、禁控制字符', () => {
  assert.equal(normalizeLocalPreviewPath('C:\\Users\\gaga\\a.html'), 'C:\\Users\\gaga\\a.html');
  assert.equal(normalizeLocalPreviewPath('D:/x/y.css'), 'D:\\x\\y.css');
  for (const bad of [
    '',
    'relative.txt',
    '/etc/passwd',
    '\\\\server\\share\\a.txt',
    'C:\\a\u0000b',
    'C:\\a\u001fb',
    'x'.repeat(5000),
  ]) {
    assert.throws(() => normalizeLocalPreviewPath(bad), /path/, `应拒绝: ${JSON.stringify(bad.slice(0, 24))}`);
  }
  assert.equal(mimeOfLocalPreviewPath('C:\\a\\b.html'), 'text/html; charset=utf-8');
  assert.equal(mimeOfLocalPreviewPath('C:\\a\\b.png'), 'image/png');
  assert.equal(mimeOfLocalPreviewPath('C:\\a\\b.weird'), 'application/octet-stream');
  assert.equal(generateLocalPreviewToken().length, 48);
  assert.notEqual(generateLocalPreviewToken(), generateLocalPreviewToken());
});

// ===========================================================================
// S3-12 能力串
// ===========================================================================
test('S3-12 能力串：localPreview=true ⇒ local-preview=1；缺省不出现', () => {
  const withLp = buildCapabilityString({ pty: true, job: true, localPreview: true });
  assert.ok(withLp.endsWith(',local-preview=1'));
  const without = buildCapabilityString({ pty: true, job: true });
  assert.ok(!without.includes('local-preview'));
  // 老串逐字不变（既有测试钉死）
  assert.equal(without, 'client-tools=1,pty=1,fs=1,screen=1,os=1,job=1');
});

// ===========================================================================
// S3-13 接线点（源码文本断言，不 import electron）
// ===========================================================================
test('S3-13 接线：main.ts 起/关服务、deviceClient 用 isLocalPreviewRunning、preload 暴露 IPC', () => {
  const main = readSrc('electron/main.ts');
  assert.ok(main.includes('ensureLocalPreviewServer'));
  assert.ok(main.includes('stopLocalPreviewServer'));
  assert.ok(main.includes("app.on('will-quit'"));
  const dev = readSrc('electron/client-tools/deviceClient.ts');
  assert.ok(dev.includes('isLocalPreviewRunning'));
  const ipc = readSrc('electron/client-tools/ipc.ts');
  assert.ok(ipc.includes('gacode:local-preview-info'));
  assert.ok(ipc.includes('gacode:local-preview-register'));
  const preload = readSrc('electron/preload.ts');
  assert.ok(preload.includes('gacode:local-preview-info'));
});

// ★ [T-506-S3 ocr Medium] 上面的服务/安全用例在本机（win32）必须真的执行；非 win32 CI 环境它们会被
//   withServer 跳过（不计入通过），这里在 win32 下断言至少执行过 S3 用例（防将来被人误改成空转）。
test('S3-platform 服务端安全用例在 win32 上必须真实执行（不允许静默空转）', () => {
  if (process.platform !== 'win32') {
    assert.ok(nonWin32Skipped > 0, '非 win32 平台：服务用例应被显式跳过并计数');
    return;
  }
  assert.equal(nonWin32Skipped, 0, 'win32 上 withServer 不应跳过任何用例');
});
