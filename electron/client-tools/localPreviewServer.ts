/**
 * electron/client-tools/localPreviewServer.ts —— 本机**只读** loopback 静态预览服务
 * （T-506-S3 · Q2=A「PC 端起只读 loopback 静态预览服务」）
 *
 * ## 它干什么
 *
 *   画布（`https://www.gaga.sale/gacode/`）里的 `PreviewModal` 要实时预览
 *   `source='local_pc'` 节点的**本机文件** ⇒ PC 端在 `127.0.0.1:<固定端口>` 起一个
 *   只读静态服务，画布用 `<iframe sandbox="allow-scripts">` 直读。
 *
 * ## 安全红线（逐条对应 brief；不得让步）
 *
 *   1. **只绑 `127.0.0.1`**（`server.listen(port, '127.0.0.1')`，⛔ 绝不 `0.0.0.0` / `::`）。
 *   2. **只读**：只放 `GET` / `HEAD`；其余方法一律 `405`（含 `OPTIONS`，我们不下发需要预检的
 *      CORS 头，画布用简单 GET，无需 preflight）。不写任何文件、**不列目录**（目录请求 403）。
 *   3. **CORS 精确**：所有响应固定 `Access-Control-Allow-Origin: https://www.gaga.sale`
 *      （不反射请求 Origin、不用 `*`）。**不放** `X-Frame-Options` / `CSP frame-ancestors`
 *      ⇒ 画布能把本服务嵌进 iframe（调研实测：混合内容豁免回环地址，仅本机服务自己设的
 *      XFO/CSP 能拦）。
 *   4. **随机令牌**：每次启动 `randomBytes(24)` 生成（进程内、不落盘）。文件请求必须带
 *      正确令牌（token 放在**路径前缀**里 ⇒ HTML 里的相对资源会继承同一个前缀、自动带 token）；
 *      无 token / 错 token 一律 `403`。
 *   5. **路径白名单**：只服务画布节点登记过的 `path`（`/register` 登记，或主进程
 *      `registerLocalPreviewPath()`）**及其所在目录下的资源**；按 URL 段做过 `..`/分隔符
 *      拦截后，再 `realpath` 解析软链，**越出登记目录一律 `403`**。
 *   6. **Host 校验**：只认 `Host: 127.0.0.1:<port>`（防 DNS rebinding 借别的域名访问回环）。
 *   7. **生命周期跟随 Electron 主进程**：`main.ts` 在 `whenReady` 起、`will-quit` 关
 *      （不做开机自启）。
 *
 * ## 画布怎么拿到「地址 + 令牌 + 白名单」
 *
 *   · `GET /pair` —— **只放行精确 `Origin: https://www.gaga.sale`**（缺 / 其它源 403），
 *     返回 `{ ok:true, port, origin, token, paths }`（**不含任何文件内容**）。
 *     为什么是这个形态：
 *       - 画布在浏览器里跑，唯一能安全证明「我是画布」的浏览器强制信息就是 `Origin` 头
 *         （页面脚本改不了它；别的站点发 fetch 会自动带自己的 Origin ⇒ 被拒）；
 *       - 经服务端中转（`/devices/me` 之类）要动 unified-api，不在本任务范围；
 *         `/pair` 是**两个仓库（electron + web）内可闭环**的最小握手；
 *       - `/pair` 只发元信息、不发文件；**文件一律要 token**。
 *   · `GET /register?token=…&path=<URL 编码的 Windows 绝对路径>` —— 登记白名单条目，
 *     返回 `{ ok:true, index, path }`（`index` 是条目序号，用于拼文件 URL）。
 *   · 文件 URL：`/t/<token>/f/<index>/<相对路径>`（`index` 后为空 = 登记的那个文件；
 *     非空 = 相对登记文件所在目录的资源，如 `style.css` / `sub/a.js`）。
 *   · ★ [T-516] `GET /meta?token=…&path=<URL 编码的 Windows 绝对路径>[&light=1]` —— 只读元信息
 *     （`{ ok:true, path, size, mtime, sha256, tooLarge? }`），给画布「刷新元信息」与面板打开时的
 *     「本地已变更」轻量探测用。红线同样适用：必须精确 Origin + 正确 token + 合法 Windows 路径；
 *     路径不在白名单 ⇒ 先按 `/register` 同权限级登记；`realpath` 越界 403；不存在 404；非文件 400。
 *     只读：不写盘、不读回正文到响应里；`light=1` 不算哈希（sha256:null）；
 *     默认**异步流式**算 sha256（不阻塞主进程），但文件 > `MAX_LOCAL_REF_BYTES`（20MB）不哈希、返回 `{ sha256:null, tooLarge:true }`。
 *   · 另外主进程 / 渲染层也有直接接口：`getLocalPreviewInfo()` + IPC
 *     `gacode:local-preview-info`（给 Electron 侧将来复用；设备能力串另声明
 *     `local-preview=1`）。
 *
 * ## 不做什么
 *
 *   · 不把 token 上报服务端（服务端不需要；token 是「本机 ↔ 画布」之间的凭证）。
 *   · 不服务未登记的路径、不跟随越界软链、不列目录、不写文件。
 */

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
// ★ [T-516] 20MB 上限复用 fileMeta.ts（单一真源）；sha256 在 /meta 里走**异步流式**（见 sha256FileAsync）
import { MAX_LOCAL_REF_BYTES } from './fileMeta.ts';

/**
 * ★ [T-516 ocr Medium] 异步流式 sha256（fs.createReadStream → crypto.createHash）：
 *   Electron 主进程里不能同步读整个 ≤20MB 文件（会阻塞 IPC/UI）；fileMeta.sha256File 是同步版
 *   （pc_read_file 的调用点可以接受），这里 /meta 改用本函数。
 */
function sha256FileAsync(abs: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(abs);
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 固定默认端口（画布侧 `studio-preview.ts` 的 `LOCAL_PREVIEW_PORT` 必须与它一致）。 */
export const DEFAULT_LOCAL_PREVIEW_PORT = 47611;

/** 唯一允许跨源读取的 Origin（精确匹配，绝不反射请求 Origin、不用 `*`）。 */
export const LOCAL_PREVIEW_ALLOWED_ORIGIN = 'https://www.gaga.sale';

/** 握手路径（Origin 精确校验，返回地址 + 令牌 + 白名单，不发文件）。 */
export const LOCAL_PREVIEW_PAIR_PATH = '/pair';

/** 白名单登记路径（需要 token）。 */
export const LOCAL_PREVIEW_REGISTER_PATH = '/register';

/** 文件 URL 前缀：`/t/<token>/f/<index>/<rel...>`。 */
export const LOCAL_PREVIEW_FILE_PREFIX = '/t/';

/** ★ [T-516] 只读元信息路径（token + 精确 Origin + 合法路径；见头部说明）。 */
export const LOCAL_PREVIEW_META_PATH = '/meta';

/** 白名单条目上限（防无限增长）。 */
export const MAX_LOCAL_PREVIEW_PATHS = 500;

/** 登记路径长度上限（与后端 content 契约的 path ≤ 4096 对齐）。 */
export const MAX_LOCAL_PREVIEW_PATH_LEN = 4096;

/** 只绑 IPv4 回环（硬红线：⛔ 绝不 0.0.0.0 / ::）。 */
export const LOCAL_PREVIEW_HOST = '127.0.0.1';

/** 暴露给画布 / 渲染层的预览服务信息（token 只在本机与画布之间使用）。 */
export interface LocalPreviewInfo {
  /** 形如 `http://127.0.0.1:<port>`。 */
  origin: string;
  port: number;
  token: string;
  paths: string[];
}

export interface LocalPreviewServerOptions {
  /** 端口；缺省 = `DEFAULT_LOCAL_PREVIEW_PORT`（固定）。0 = 随机空闲端口（仅测试用）。 */
  port?: number;
  /** 允许的 Origin（缺省 = `LOCAL_PREVIEW_ALLOWED_ORIGIN`；测试注入用）。 */
  allowedOrigin?: string;
  /** 固定 token（仅测试用；缺省每次随机）。 */
  token?: string;
  /** 初始白名单（仅测试 / 预登记用）。 */
  paths?: string[];
}

export interface LocalPreviewServerHandle {
  port: number;
  origin: string;
  token: string;
  /** 登记一个白名单路径；返回条目 index（已登记过 ⇒ 返回原 index）。非法路径抛 Error（带 code）。 */
  registerPath(candidate: string): number;
  /** 当前白名单快照。 */
  paths(): string[];
  /** 地址 + 令牌 + 白名单。 */
  info(): LocalPreviewInfo;
  /** 关闭服务（停监听 + 断开 keep-alive 连接）。 */
  close(): Promise<void>;
}

// ===========================================================================
// 小工具
// ===========================================================================

/** 常量时间比较（token 校验用；长度不同直接 false）。 */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ab, bb);
  } catch (_) {
    return false;
  }
}

/** 生成随机令牌（48 hex 字符，进程内有效、不落盘）。 */
export function generateLocalPreviewToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * 校验 + 归一化一个白名单路径（Windows 绝对路径）。
 * @returns 归一化后的绝对路径
 * @throws Error（`code: 'INVALID_PATH'`）
 */
export function normalizeLocalPreviewPath(raw: unknown): string {
  const invalid = (why: string): never => {
    const err = new Error(why) as Error & { code?: string };
    err.code = 'INVALID_PATH';
    throw err;
  };
  if (typeof raw !== 'string') invalid('path must be string');
  const p = raw as string;
  if (!p || p.length > MAX_LOCAL_PREVIEW_PATH_LEN) invalid('path length invalid');
  // 禁止控制字符（含 NUL）
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) invalid('path contains control chars');
  // Windows 绝对路径（盘符 + 分隔符）；不认 UNC / 相对路径
  if (!/^[A-Za-z]:[\\/]/.test(p)) invalid('path must be Windows absolute path');
  const normalized = path.win32.normalize(p);
  if (!/^[A-Za-z]:[\\/]/.test(normalized)) invalid('path must be Windows absolute path');
  return normalized;
}

/** 文件扩展名 → MIME（只读预览够用；未知扩展一律 octet-stream）。 */
const MIME_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  xhtml: 'application/xhtml+xml; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
};

/** 按扩展名取 MIME（未知 → application/octet-stream）。 */
export function mimeOfLocalPreviewPath(filePath: string): string {
  const ext = path.win32.extname(filePath).replace(/^\./, '').toLowerCase();
  return (ext && MIME_BY_EXT[ext]) || 'application/octet-stream';
}

/** 目标是否在 baseDir（已 realpath 的目录）里；是 ⇒ true。 */
function isInsideDir(realBaseDir: string, realTarget: string): boolean {
  const rel = path.relative(realBaseDir, realTarget);
  if (!rel) return false; // 就是目录本身 ⇒ 不当文件服务
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

// ===========================================================================
// 启动
// ===========================================================================

function resolvePort(opts: LocalPreviewServerOptions): number {
  // ★ 生产**固定端口**（`DEFAULT_LOCAL_PREVIEW_PORT`）—— 画布侧 `studio-preview.ts`
  //   硬编码同一个端口（两个仓库各一份常量，单测钉死相等）。`opts.port` 只给测试用
  //   （`0` = 随机空闲端口），读 env 会引入「画布不知道端口」的漂移 ⇒ 不读 env。
  if (typeof opts.port === 'number' && Number.isFinite(opts.port)) return opts.port;
  return DEFAULT_LOCAL_PREVIEW_PORT;
}

/**
 * 起一个本机只读预览服务。
 * ⚠️ 只绑 `127.0.0.1`；端口固定（缺省 `47611`，可用 env / `opts.port` 覆盖）。
 */
export function startLocalPreviewServer(
  opts: LocalPreviewServerOptions = {},
): Promise<LocalPreviewServerHandle> {
  const allowedOrigin = opts.allowedOrigin || LOCAL_PREVIEW_ALLOWED_ORIGIN;
  const token = opts.token || generateLocalPreviewToken();
  const portWanted = resolvePort(opts);

  /** 白名单（归一化绝对路径；index = 数组下标）。 */
  const entries: string[] = [];
  /** Windows 下路径大小写不敏感 ⇒ 去重键用小写。 */
  const entryKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const entryIndex = new Map<string, number>();

  const registerPath = (candidate: string): number => {
    const normalized = normalizeLocalPreviewPath(candidate);
    const key = entryKey(normalized);
    const existing = entryIndex.get(key);
    if (existing !== undefined) return existing;
    if (entries.length >= MAX_LOCAL_PREVIEW_PATHS) {
      const err = new Error('too many paths') as Error & { code?: string };
      err.code = 'TOO_MANY_PATHS';
      throw err;
    }
    const idx = entries.length;
    entries.push(normalized);
    entryIndex.set(key, idx);
    return idx;
  };
  for (const p of opts.paths || []) {
    try {
      registerPath(p);
    } catch (_) { /* 初始白名单里的非法项静默跳过（不让服务起不来） */ }
  }

  let actualPort = portWanted;

  /** 公共响应头：精确 ACAO + 不缓存 + nosniff；⛔ 不放 X-Frame-Options / CSP frame-ancestors。 */
  const commonHeaders = (): Record<string, string> => ({
    'Access-Control-Allow-Origin': allowedOrigin,
    Vary: 'Origin',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  const sendJson = (res: http.ServerResponse, status: number, body: Record<string, unknown>, extra?: Record<string, string>) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...commonHeaders(),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...(extra || {}),
    });
    res.end(payload);
  };

  const sendText = (res: http.ServerResponse, status: number, text: string, extra?: Record<string, string>) => {
    res.writeHead(status, {
      ...commonHeaders(),
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      ...(extra || {}),
    });
    res.end(text);
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = String(req.method || '').toUpperCase();
    // ① 只读：非 GET/HEAD 一律 405（含 OPTIONS —— 画布用简单 GET，不需要预检）
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
      return;
    }
    // ② Host 只认 127.0.0.1:<port>（防 DNS rebinding）
    const expectedHost = `${LOCAL_PREVIEW_HOST}:${actualPort}`;
    const host = String(req.headers.host || '').trim();
    if (host !== expectedHost) {
      sendText(res, 403, 'forbidden');
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${LOCAL_PREVIEW_HOST}:${actualPort}`);
    } catch (_) {
      sendText(res, 400, 'bad request');
      return;
    }
    const pathname = url.pathname || '/';

    // ③ /pair —— 只给精确 Origin 的画布发「地址 + 令牌 + 白名单」（不含文件内容）
    if (pathname === LOCAL_PREVIEW_PAIR_PATH) {
      const origin = String(req.headers.origin || '').trim();
      if (!origin || origin !== allowedOrigin) {
        sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        port: actualPort,
        origin: `http://${LOCAL_PREVIEW_HOST}:${actualPort}`,
        token,
        paths: entries.slice(),
      });
      return;
    }

    // ④ /register —— 登记白名单（必须 token + 精确 Origin；路径合法 + 上限）
    if (pathname === LOCAL_PREVIEW_REGISTER_PATH) {
      const origin = String(req.headers.origin || '').trim();
      if (!origin || origin !== allowedOrigin) {
        sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
        return;
      }
      const presented = url.searchParams.get('token') || '';
      if (!presented || !safeEqual(presented, token)) {
        sendJson(res, 403, { ok: false, error: 'token_invalid' });
        return;
      }
      const rawPath = url.searchParams.get('path') || '';
      try {
        const index = registerPath(rawPath);
        sendJson(res, 200, { ok: true, index, path: entries[index], count: entries.length });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: 'invalid_path', message: (e as Error).message });
      }
      return;
    }

    // ④b ★ [T-516] /meta —— 只读元信息（精确 Origin + token + 合法路径；不在白名单 ⇒ 先登记）
    //   响应：{ ok:true, path, size, mtime, sha256, tooLarge? }；只读、不写盘、不回正文。
    //   · light=1 ⇒ 不算哈希（sha256:null），给面板打开时的「本地已变更」轻量探测；
    //   · 默认算 sha256；> MAX_LOCAL_REF_BYTES（20MB）不哈希 ⇒ { sha256:null, tooLarge:true }（不报错）。
    if (pathname === LOCAL_PREVIEW_META_PATH) {
      const origin = String(req.headers.origin || '').trim();
      if (!origin || origin !== allowedOrigin) {
        sendJson(res, 403, { ok: false, error: 'origin_not_allowed' });
        return;
      }
      const presented = url.searchParams.get('token') || '';
      if (!presented || !safeEqual(presented, token)) {
        sendJson(res, 403, { ok: false, error: 'token_invalid' });
        return;
      }
      const rawPath = url.searchParams.get('path') || '';
      // ★ [T-516] 含 `..` 段一律拒（normalize 会把 `C:\a\..\b` 折叠成 `C:\b`；/meta 不接受这种
      //   含糊路径，直接 400 invalid_path —— 比 /register 更严，不影响既有端点）
      let normalized: string;
      try {
        if (rawPath.trim().split(/[\\/]+/).includes('..')) {
          throw new Error('path contains .. segment');
        }
        normalized = normalizeLocalPreviewPath(rawPath);
      } catch (e) {
        sendJson(res, 400, { ok: false, error: 'invalid_path', message: (e as Error).message });
        return;
      }
      // ★ [T-516 ocr Medium] 先把 realpath / 越界 / isFile 校验做完，**通过后才登记白名单**：
      //   否则 404 / 403 / 400 的失败请求也会占掉 MAX_LOCAL_PREVIEW_PATHS 名额、并泄漏进 /pair 的 paths。
      // realpath 解析（软链）：登记路径所在目录 + 目标都要解析后再判越界
      // （登记项本身是软链、解析后跑到登记目录之外 ⇒ 403，与文件路由同口径）
      let realBaseDir: string;
      let realTarget: string;
      try {
        realBaseDir = fs.realpathSync(path.win32.dirname(normalized));
      } catch (_) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      try {
        realTarget = fs.realpathSync(normalized);
      } catch (_) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      if (!isInsideDir(realBaseDir, realTarget)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(realTarget);
      } catch (_) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      if (!st.isFile()) {
        // 目录 / 设备文件 / 管道：不当文件处理（不列目录）
        sendJson(res, 400, { ok: false, error: 'not_a_file' });
        return;
      }
      // 校验全过 ⇒ 登记进白名单（与 /register 同权限级，幂等；超 MAX_LOCAL_PREVIEW_PATHS ⇒ 400）
      try {
        registerPath(normalized);
      } catch (e) {
        sendJson(res, 400, {
          ok: false,
          error: (e as { code?: string }).code === 'TOO_MANY_PATHS' ? 'too_many_paths' : 'invalid_path',
          message: (e as Error).message,
        });
        return;
      }
      const mtime = new Date(st.mtimeMs).toISOString();
      const base = { ok: true, path: normalized, size: st.size, mtime };
      if (url.searchParams.get('light') === '1') {
        sendJson(res, 200, { ...base, sha256: null });
        return;
      }
      if (st.size > MAX_LOCAL_REF_BYTES) {
        sendJson(res, 200, { ...base, sha256: null, tooLarge: true });
        return;
      }
      let sha256: string;
      try {
        // ★ [T-516 ocr Medium] 异步流式 sha256（不阻塞主进程事件循环、不把整文件读进内存）
        sha256 = await sha256FileAsync(realTarget);
      } catch (_) {
        // stat 与读之间文件被删 / 权限变化
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      sendJson(res, 200, { ...base, sha256 });
      return;
    }

    // ⑤ 文件路由：/t/<token>/f/<index>/<rel...>
    if (pathname.startsWith(LOCAL_PREVIEW_FILE_PREFIX)) {
      const segsRaw = pathname.split('/'); // ['', 't', token, 'f', index, ...rel]
      if (segsRaw.length < 5 || segsRaw[1] !== 't' || segsRaw[3] !== 'f') {
        sendText(res, 403, 'forbidden');
        return;
      }
      let presented = '';
      let idxSeg = '';
      const relSegs: string[] = [];
      try {
        presented = decodeURIComponent(segsRaw[2] || '');
        idxSeg = decodeURIComponent(segsRaw[4] || '');
        for (const s of segsRaw.slice(5)) {
          if (s === '') continue;
          const dec = decodeURIComponent(s);
          // 解码后再挡一次：`..` / `.` / 内嵌分隔符 / NUL 一律 403
          if (!dec || dec === '.' || dec === '..') { sendText(res, 403, 'forbidden'); return; }
          if (dec.includes('/') || dec.includes('\\') || dec.includes('\u0000')) {
            sendText(res, 403, 'forbidden');
            return;
          }
          relSegs.push(dec);
        }
      } catch (_) {
        sendText(res, 403, 'forbidden');
        return;
      }
      if (!presented || !safeEqual(presented, token)) {
        sendText(res, 403, 'forbidden');
        return;
      }
      if (!/^\d+$/.test(idxSeg)) {
        sendText(res, 403, 'forbidden');
        return;
      }
      const idx = Number(idxSeg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= entries.length) {
        sendText(res, 403, 'forbidden');
        return;
      }
      const registered = entries[idx];
      const baseDir = path.win32.dirname(registered);
      const candidate = relSegs.length
        ? path.win32.resolve(baseDir, ...relSegs)
        : registered;

      // realpath 解析（软链）：登记目录本身 + 目标都要解析后再判越界
      let realBaseDir: string;
      let realTarget: string;
      try {
        realBaseDir = fs.realpathSync(baseDir);
      } catch (_) {
        sendText(res, 404, 'not found');
        return;
      }
      try {
        realTarget = fs.realpathSync(candidate);
      } catch (_) {
        // 目标不存在（或断链）⇒ 404（不泄露更多）
        sendText(res, 404, 'not found');
        return;
      }
      // Windows 大小写不敏感：用真实路径两侧再比较一次（path.relative 在 win32 下不忽略大小写? 其实会按当前平台规则处理）
      if (!isInsideDir(realBaseDir, realTarget)) {
        sendText(res, 403, 'forbidden');
        return;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(realTarget);
      } catch (_) {
        sendText(res, 404, 'not found');
        return;
      }
      if (!st.isFile()) {
        // 不列目录：目录 / 设备文件 / 管道一律 403
        sendText(res, 403, 'forbidden');
        return;
      }
      const contentType = mimeOfLocalPreviewPath(realTarget);
      res.writeHead(200, {
        ...commonHeaders(),
        'Content-Type': contentType,
        'Content-Length': st.size,
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      await new Promise<void>((done) => {
        const stream = fs.createReadStream(realTarget);
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          done();
        };
        stream.on('error', () => {
          // 读流中出错（文件被删/权限变化）⇒ 尽量收尾（已发头则断开）
          try { res.destroy(); } catch (_) { /* ignore */ }
          finish();
        });
        res.on('close', () => {
          try { stream.destroy(); } catch (_) { /* ignore */ }
          finish();
        });
        res.on('finish', finish);
        stream.pipe(res);
      });
      return;
    }

    // 其余路径：一律 403（不暴露目录/端点清单）
    sendText(res, 403, 'forbidden');
  };

  return new Promise<LocalPreviewServerHandle>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      void handle(req, res).catch(() => {
        try {
          if (!res.headersSent) sendText(res, 500, 'internal error');
          else res.destroy();
        } catch (_) { /* ignore */ }
      });
      req.on('error', () => { /* 客户端断开 */ });
    });
    srv.on('error', reject);
    // ★ 只绑 127.0.0.1 —— 硬红线
    srv.listen(portWanted, LOCAL_PREVIEW_HOST, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('local preview server: unexpected address'));
        return;
      }
      actualPort = addr.port;
      resolve({
        port: actualPort,
        origin: `http://${LOCAL_PREVIEW_HOST}:${actualPort}`,
        token,
        registerPath,
        paths: () => entries.slice(),
        info: () => ({
          origin: `http://${LOCAL_PREVIEW_HOST}:${actualPort}`,
          port: actualPort,
          token,
          paths: entries.slice(),
        }),
        close: () =>
          new Promise<void>((done) => {
            try {
              // Node 18.2+：断开 keep-alive 空闲连接，避免 close 挂住
              (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
            } catch (_) { /* ignore */ }
            srv.close(() => done());
          }),
      });
    });
  });
}

// ===========================================================================
// 模块级单例（main.ts / ipc.ts / deviceClient.ts 用）
// ===========================================================================

let current: LocalPreviewServerHandle | null = null;

/** 启动模块级单例服务（重复调用返回已有实例）。 */
export async function ensureLocalPreviewServer(
  opts: LocalPreviewServerOptions = {},
): Promise<LocalPreviewServerHandle> {
  if (current) return current;
  current = await startLocalPreviewServer(opts);
  return current;
}

/** 关闭模块级单例服务。 */
export async function stopLocalPreviewServer(): Promise<void> {
  const h = current;
  current = null;
  if (!h) return;
  try {
    await h.close();
  } catch (_) { /* ignore */ }
}

/** 当前预览服务信息（未启动 ⇒ null）。 */
export function getLocalPreviewInfo(): LocalPreviewInfo | null {
  return current ? current.info() : null;
}

/** 当前预览服务是否在跑（能力串 `local-preview=1` 的判据）。 */
export function isLocalPreviewRunning(): boolean {
  return current !== null;
}

/** 往模块级单例白名单里登记一个路径（未启动 ⇒ null）。 */
export function registerLocalPreviewPath(candidate: string): number | null {
  if (!current) return null;
  return current.registerPath(candidate);
}
