// [T-516] 本机只读 loopback 预览服务 —— `GET /meta`（刷新元信息 / 面板轻量探测「本地已变更」）
//
// ## 覆盖断言（对照 T-516 brief A2）
//
//   M1  已登记文件（非 light）⇒ 200：sha256 等于实际文件哈希、size / mtime（ISO）正确；
//       ACAO 精确 / no-store / nosniff
//   M2  light=1 ⇒ 200，sha256 === null，仍有 size / mtime（不算哈希）
//   M3  未登记的路径 ⇒ 自动登记（与 /register 同权限级）后返回 200，server.paths() 包含它
//   M4  无 token / 错 token ⇒ 403 token_invalid；错 Origin / 无 Origin ⇒ 403 origin_not_allowed；
//       非 127.0.0.1:<port> Host ⇒ 403
//   M5  非法路径（相对路径 / 含 `..` 段 / 控制字符）⇒ 400 invalid_path；
//       目录 ⇒ 400 not_a_file；不存在 ⇒ 404 not_found
//   M6  > 20MB（稀疏文件）⇒ 200 + tooLarge:true + sha256:null（不报错、不整块读）
//   M7  非 GET/HEAD（POST / PUT / DELETE / OPTIONS）⇒ 405（Allow: GET, HEAD）
//
// ⚠️ localPreviewServer.ts 只 import node 内置模块 + ./fileMeta.ts（纯 Node）⇒ 可直接 import。
// ⚠️ 白名单路径按契约是 Windows 绝对路径 ⇒ 只在 win32 上真实起服务跑网络断言；其它平台 t.skip。
//
// 运行: node --test test/t516-local-ref-meta.test.mjs   (完全离线)

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const {
  startLocalPreviewServer,
  LOCAL_PREVIEW_ALLOWED_ORIGIN,
  LOCAL_PREVIEW_META_PATH,
} = await import('../electron/client-tools/localPreviewServer.ts');

const ORIGIN = LOCAL_PREVIEW_ALLOWED_ORIGIN;

// ===========================================================================
// 原始 HTTP 请求（可自定义 Host / Origin / method）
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

function withServer(t, fn, { paths = null } = {}) {
  if (process.platform !== 'win32') {
    t.skip('Windows-only local preview server test');
    return Promise.resolve();
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't516-meta-'));
  const dir = path.join(tmp, 'site');
  fs.mkdirSync(dir, { recursive: true });
  const indexHtml = path.join(dir, 'index.html');
  fs.writeFileSync(indexHtml, '<h1>T-516 meta</h1>', 'utf8');
  const otherTxt = path.join(dir, 'other.txt');
  fs.writeFileSync(otherTxt, 'other file content', 'utf8');
  const initPaths = paths === null ? [indexHtml] : paths;
  return startLocalPreviewServer({ port: 0, token: 'm'.repeat(48), paths: initPaths }).then(
    async (server) => {
      try {
        await fn({ server, tmp, dir, indexHtml, otherTxt });
      } finally {
        await server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      }
    },
  );
}

const metaUrl = (server, p, extra = '') =>
  `${LOCAL_PREVIEW_META_PATH}?token=${encodeURIComponent(server.token)}&path=${encodeURIComponent(p)}${extra}`;

const jsonOf = (res) => JSON.parse(res.body);

// ===========================================================================
// M0 常量导出
// ===========================================================================
test('M0 LOCAL_PREVIEW_META_PATH = /meta（导出常量）', () => {
  assert.equal(LOCAL_PREVIEW_META_PATH, '/meta');
});

// ===========================================================================
// M1 已登记文件（非 light）
// ===========================================================================
test('M1 /meta 命中已登记文件：sha256 等于实际哈希，size / mtime 正确，头部精确', async (t) => {
  await withServer(t, async ({ server, indexHtml }) => {
    const expectedSha = crypto.createHash('sha256').update(fs.readFileSync(indexHtml)).digest('hex');
    const st = fs.statSync(indexHtml);
    const res = await rawRequest(server.port, {
      path: metaUrl(server, indexHtml),
      headers: { Origin: ORIGIN },
    });
    assert.equal(res.status, 200);
    const body = jsonOf(res);
    assert.equal(body.ok, true);
    assert.equal(body.path, path.win32.normalize(indexHtml));
    assert.equal(body.size, st.size);
    assert.equal(body.sha256, expectedSha);
    assert.equal(typeof body.mtime, 'string');
    assert.ok(!Number.isNaN(Date.parse(body.mtime)), 'mtime 应可被 Date.parse');
    assert.equal(body.mtime, new Date(st.mtimeMs).toISOString());
    assert.equal(body.tooLarge, undefined, '未超限不应带 tooLarge');
    // 头部：精确 ACAO / no-store / nosniff
    assert.equal(res.headers['access-control-allow-origin'], ORIGIN);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  });
});

// ===========================================================================
// M2 light=1 不算哈希
// ===========================================================================
test('M2 /meta?light=1：sha256 === null，仍有 size / mtime', async (t) => {
  await withServer(t, async ({ server, indexHtml }) => {
    const st = fs.statSync(indexHtml);
    const res = await rawRequest(server.port, {
      path: metaUrl(server, indexHtml, '&light=1'),
      headers: { Origin: ORIGIN },
    });
    assert.equal(res.status, 200);
    const body = jsonOf(res);
    assert.equal(body.ok, true);
    assert.equal(body.sha256, null, 'light=1 不计算哈希');
    assert.equal(body.size, st.size);
    assert.equal(Date.parse(body.mtime), Date.parse(new Date(st.mtimeMs).toISOString()));
    assert.equal(body.tooLarge, undefined);
  });
});

// ===========================================================================
// M3 未登记路径自动登记
// ===========================================================================
test('M3 /meta 未登记路径：自动登记后返回 200，server.paths() 包含它', async (t) => {
  await withServer(t, async ({ server, otherTxt }) => {
    assert.ok(!server.paths().some((p) => p.toLowerCase() === path.win32.normalize(otherTxt).toLowerCase()));
    const res = await rawRequest(server.port, {
      path: metaUrl(server, otherTxt, '&light=1'),
      headers: { Origin: ORIGIN },
    });
    assert.equal(res.status, 200);
    assert.equal(jsonOf(res).ok, true);
    assert.ok(
      server.paths().some((p) => p.toLowerCase() === path.win32.normalize(otherTxt).toLowerCase()),
      '自动登记后白名单应包含该路径',
    );
  });
});

// ===========================================================================
// M4 Origin / token / Host 校验
// ===========================================================================
test('M4 /meta：无 token / 错 token ⇒ 403 token_invalid；错/无 Origin ⇒ 403 origin_not_allowed；坏 Host ⇒ 403', async (t) => {
  await withServer(t, async ({ server, indexHtml }) => {
    const noToken = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_META_PATH}?path=${encodeURIComponent(indexHtml)}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(noToken.status, 403);
    assert.equal(jsonOf(noToken).error, 'token_invalid');

    const badToken = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_META_PATH}?token=nope&path=${encodeURIComponent(indexHtml)}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(badToken.status, 403);
    assert.equal(jsonOf(badToken).error, 'token_invalid');

    const noOrigin = await rawRequest(server.port, { path: metaUrl(server, indexHtml) });
    assert.equal(noOrigin.status, 403);
    assert.equal(jsonOf(noOrigin).error, 'origin_not_allowed');

    const evilOrigin = await rawRequest(server.port, {
      path: metaUrl(server, indexHtml),
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(jsonOf(evilOrigin).error, 'origin_not_allowed');

    const badHost = await rawRequest(server.port, {
      path: metaUrl(server, indexHtml),
      headers: { Origin: ORIGIN, Host: `evil.example:${server.port}` },
    });
    assert.equal(badHost.status, 403);
  });
});

// ===========================================================================
// M5 非法路径 / 目录 / 不存在
// ===========================================================================
test('M5 /meta：非法路径 400 invalid_path；目录 400 not_a_file；不存在 404', async (t) => {
  await withServer(t, async ({ server, dir, indexHtml }) => {
    for (const bad of ['relative/a.html', 'C:\\a\\..\\b.html', 'C:\\a\\bad\u0000.html', '']) {
      const res = await rawRequest(server.port, {
        path: `${LOCAL_PREVIEW_META_PATH}?token=${encodeURIComponent(server.token)}&path=${encodeURIComponent(bad)}`,
        headers: { Origin: ORIGIN },
      });
      assert.equal(res.status, 400, `应 400: ${JSON.stringify(bad)}`);
      assert.equal(jsonOf(res).error, 'invalid_path');
    }
    // 缺 path 参数
    const noPath = await rawRequest(server.port, {
      path: `${LOCAL_PREVIEW_META_PATH}?token=${encodeURIComponent(server.token)}`,
      headers: { Origin: ORIGIN },
    });
    assert.equal(noPath.status, 400);
    assert.equal(jsonOf(noPath).error, 'invalid_path');

    const dirRes = await rawRequest(server.port, {
      path: metaUrl(server, dir),
      headers: { Origin: ORIGIN },
    });
    assert.equal(dirRes.status, 400);
    assert.equal(jsonOf(dirRes).error, 'not_a_file');

    const missing = path.join(dir, 'does-not-exist.txt');
    const missRes = await rawRequest(server.port, {
      path: metaUrl(server, missing),
      headers: { Origin: ORIGIN },
    });
    assert.equal(missRes.status, 404);
    assert.equal(jsonOf(missRes).error, 'not_found');
    void indexHtml;
  });
});

// ===========================================================================
// M6 > 20MB 稀疏文件
// ===========================================================================
test('M6 /meta > 20MB：200 + tooLarge:true + sha256:null（不报错）', async (t) => {
  await withServer(t, async ({ server, dir }) => {
    const big = path.join(dir, 'big.bin');
    const fd = fs.openSync(big, 'w');
    try {
      fs.ftruncateSync(fd, 21 * 1024 * 1024);
    } finally {
      fs.closeSync(fd);
    }
    const res = await rawRequest(server.port, {
      path: metaUrl(server, big),
      headers: { Origin: ORIGIN },
    });
    assert.equal(res.status, 200);
    const body = jsonOf(res);
    assert.equal(body.ok, true);
    assert.equal(body.tooLarge, true);
    assert.equal(body.sha256, null);
    assert.equal(body.size, 21 * 1024 * 1024);
    assert.ok(!Number.isNaN(Date.parse(body.mtime)));
    // light=1 时同样不标 tooLarge（探测只要快）
    const light = await rawRequest(server.port, {
      path: metaUrl(server, big, '&light=1'),
      headers: { Origin: ORIGIN },
    });
    assert.equal(light.status, 200);
    assert.equal(jsonOf(light).sha256, null);
  });
});

// ===========================================================================
// M7 非 GET/HEAD ⇒ 405
// ===========================================================================
test('M7 /meta 非 GET/HEAD（POST / PUT / DELETE / OPTIONS）⇒ 405', async (t) => {
  await withServer(t, async ({ server, indexHtml }) => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await rawRequest(server.port, {
        method,
        path: metaUrl(server, indexHtml),
        headers: { Origin: ORIGIN },
      });
      assert.equal(res.status, 405, `${method} 必须 405`);
      assert.equal(res.headers.allow, 'GET, HEAD');
    }
  });
});

// ===========================================================================
// M8 源码红线：import 单一真源（fileMeta 的 20MB / sha256File），不写盘
// ===========================================================================
test('M8 源码接线：LOCAL_PREVIEW_META_PATH 导出 + 复用 fileMeta 的 MAX_LOCAL_REF_BYTES / sha256File', () => {
  const src = readSrc('electron/client-tools/localPreviewServer.ts');
  assert.ok(src.includes("export const LOCAL_PREVIEW_META_PATH = '/meta'"));
  assert.ok(src.includes("from './fileMeta.ts'"));
  assert.ok(src.includes('MAX_LOCAL_REF_BYTES'));
  assert.ok(src.includes('sha256File(realTarget)'));
  assert.ok(!src.includes('writeFileSync'), '只读服务不得写盘');
  assert.ok(!src.includes('createWriteStream'), '只读服务不得写盘');
});
