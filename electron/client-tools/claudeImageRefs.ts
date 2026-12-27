/**
 * electron/client-tools/claudeImageRefs.ts —— 把 CC 任务里的「参考图片：<url>」**落成本机文件**
 *
 * ## 为什么需要这个文件
 *
 * Studio 画布（unified-api `studio.runs.service.js` 的 `buildCcTaskText`）在派给 PC 的
 * 任务文本末尾会追加一行行 `参考图片：<云端 URL>`（上游是 `image` 类型节点）。
 * ⚠️ 但 `claude -p` **不会自己去下载 URL** ⇒ Claude Code 看不到图片 ⇒ 改图/看图任务直接废。
 *
 * ⇒ 本模块把那些 URL **下载到本机**，再把任务文本里的那一行换成
 *   `参考图片： @<本地路径>`（Claude Code CLI 原生支持 `@file` 引用）。
 *   ⚠️ `@` 前面**必须留一个空格** —— 实测 2.1.330 的 at-mention 解析要求
 *   `(?:^|[\s。、？！])@`，全角冒号直接跟 `@` **不展开**（详见 `referenceFor`）。
 *
 * ## 三条硬规矩
 *
 *   1. **只认这一个精确形态**：`参考图片：<url>` 整行。其余文本、其它 URL 一律不碰。
 *   2. **fail-soft**：下载失败**绝不**阻断派单 —— 原 URL 行原样留着，失败 URL 记进
 *      `failures`，并在任务文本末尾补一句说明（让模型知道图没看到）。
 *   3. **SSRF 防护**：只接受 `http:`/`https:`；内网 / 回环 / 云元数据地址一律拒收
 *      （记 failures，不下载）。
 *
 * ## 路径为什么用**相对路径**
 *
 * `claude -p` **没有 `--cwd`** ⇒ 它只看得到 spawn 时的进程 cwd。
 * ⇒ 我们把文件放在 `<作业 cwd>/.studio-cc-refs/` 下，文本里写**相对路径**
 *   `.studio-cc-refs/<文件名>`：
 *   · 作业 cwd **含空格也不坏**（相对路径本身不含空格）；
 *   · 文件名是 `sha256(url)` 前 16 位 + 扩展名 ⇒ 也不含空格；
 *   · CLI 解析 `@` 引用时以进程 cwd 为基准 ⇒ 正好指向我们落盘的位置。
 *
 * ⚠️ **cwd 为空（null）时的例外**：此时作业的进程 cwd 是继承来的（端侧主进程 cwd），
 *   不可控 ⇒ 相对路径会指错地方 ⇒ 改用**绝对路径**引用（路径含空格时加双引号）。
 *
 * ## 模块边界（刻意不 import electron）
 *
 * 只用 `fs`/`path`/`os`/`crypto` ⇒ 单测能直接 import 本文件跑离线用例。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';

/** 参考图目录名（放在作业 cwd 下）。 */
export const REF_DIR_NAME = '.studio-cc-refs';

/** 单张图最大字节数（默认 12MB）。 */
export const DEFAULT_MAX_BYTES = 12 * 1024 * 1024;

/** 单次下载超时（默认 15s）。 */
export const DEFAULT_TIMEOUT_MS = 15000;

/** ★ [T-505c OCR High] 最多跟随多少次重定向（每一跳都重新过 SSRF 校验）。 */
export const MAX_REDIRECT_HOPS = 3;

/** content-type → 扩展名（只认这几种图片类型）。 */
const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/** URL 路径里认得的图片扩展名。 */
const KNOWN_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** 扩展名推断不出来时用的占位扩展名（下载器可用 content-type 纠正它）。 */
export const FALLBACK_EXT = '.img';

/**
 * 参考图行：`参考图片：<token>`（整行）。
 *
 * ⚠️ 空白用 `[^\S\n]`（**不含换行**的空白）而不是 `\s`：`\s` 会吃掉换行，
 *    导致匹配跨行、把下一行的 URL 也吞进来。
 * ⚠️ 标签后面**只**留一个 token，且必须是「scheme（≥2 字符）+ `://`」形态：
 *    · `参考图片：见附件`（不是 URL）⇒ 原样放过、不算失败；
 *    · `参考图片：C:\Users\a.png`（Windows 盘符，scheme 只 1 个字符且无 `://`）⇒ 原样放过；
 *    · `参考图片：foo 后面还有话`（行内不止一个 token）⇒ 不匹配，避免误改；
 *    · 非 http(s) 但带 `://` 的（`file://` / `ftp://`）⇒ 命中，由 `classifyRefUrl` 记进 failures。
 */
function refLineRe(): RegExp {
  return /^参考图片：([^\S\n]*)([a-zA-Z][a-zA-Z0-9+.\-]+:\/\/\S+)[^\S\n]*$/gm;
}

/** 下载器签名。
 *
 * ⚠️ 返回 `string` = **实际落盘的最终路径**（下载器可能按 content-type 改了扩展名）。
 *    返回 `void` = 落在 `dest` 上（测试里的 mock 走这条）。
 */
export type ImageDownloader = (url: string, dest: string) => Promise<void | string>;

/** `replaceImageUrlRefs` 的入参。 */
export interface ReplaceImageUrlRefsOptions {
  /** 作业 cwd（= `claude -p` 的进程 cwd）—— 决定参考图落在哪、引用怎么写。 */
  cwd: string | null;
  /** 下载器（默认内置；单测可注入 mock）。 */
  download?: ImageDownloader;
  /** 单张图上限（默认 12MB）。 */
  maxBytes?: number;
  /** 单次下载超时（默认 15s）。 */
  timeoutMs?: number;
}

/** `replaceImageUrlRefs` 的结果。 */
export interface ReplaceImageUrlRefsResult {
  /** 改写后的任务文本（没图时**逐字不变**）。 */
  text: string;
  /** 成功落盘的**绝对路径**（去重）。 */
  files: string[];
  /** 下载失败 / 被安全策略拒收的 URL（去重，保持出现顺序）。 */
  failures: string[];
}

/** IPv4 私有/特殊网段判定。 */
function isPrivateIpv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;              // 回环
  if (a === 10) return true;               // 私网
  if (a === 192 && b === 168) return true; // 私网
  if (a === 172 && b >= 16 && b <= 31) return true; // 私网
  // ★ [T-505c OCR Medium] CGNAT 100.64.0.0/10（含阿里云元数据 100.100.100.200）
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true; // 链路本地（含云元数据 169.254.169.254）
  if (a === 0) return true;                // 0.0.0.0
  return false;
}

/** IPv6 文本（含 IPv4-mapped `::ffff:7f00:1`）→ 展开成 8 组 16 位整数；解析失败返回 null。 */
function parseIpv6Groups(ip: string): number[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parsePart = (s: string): number[] | null => {
    if (!s) return [];
    const out: number[] = [];
    for (const piece of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
      out.push(parseInt(piece, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

/** 主机名是否属于「内网 / 回环 / 元数据」这类不能去下载的地址。 */
export function isPrivateHost(hostname: string): boolean {
  // ★ [T-505c OCR Low] 去掉尾点（`localhost.` / `metadata.google.internal.` 是合法 DNS 名，
  //   指向回环/元数据服务）
  const h = String(hostname || '').toLowerCase()
    .replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata.goog') return true;

  // IPv4-mapped IPv6（URL 会把 `::ffff:127.0.0.1` 归一成 `::ffff:7f00:1`）
  // ⇒ 展开成 IPv6 组再按后 32 位还原成 IPv4 判定。
  const g = parseIpv6Groups(h);
  if (g) {
    if (g.every((x) => x === 0)) return true;                  // :: / 0:0:...:0
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    // ★ [T-505c OCR Medium] fc00::/7 掩码 0xfe00；fe80::/10 掩码 **0xffc0**（原 ===0xfe80
    //   只挡 fe80:: 本身，fe90::–febf:: 全漏）；另挡组播 ff00::/8 与 NAT64/6to4/Teredo 过渡前缀。
    if ((g[0] & 0xffc0) === 0xfe80) return true;                          // fe80::/10 链路本地
    if ((g[0] & 0xfe00) === 0xfc00) return true;                          // fc00::/7 ULA
    if ((g[0] & 0xff00) === 0xff00) return true;                          // ff00::/8 组播
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true;                  // 64:ff9b::/96 NAT64
    if (g[0] === 0x2002) return true;                                     // 2002::/16 6to4
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;                  // 2001::/32 Teredo
    // IPv4-compatible IPv6（`[::127.0.0.1]` 归一成 `[::7f00:1]`）⇒ 前 6 组全 0 视为内网/特殊
    if (g.slice(0, 6).every((x) => x === 0)) return true;
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      const ipv4 = [
        (g[6] >> 8) & 0xff, g[6] & 0xff,
        (g[7] >> 8) & 0xff, g[7] & 0xff,
      ].join('.');
      return isPrivateIpv4(ipv4);
    }
    return false;
  }
  return isPrivateIpv4(h);
}

/** 一个参考图 token 的判定结果。 */
type RefVerdict =
  | { kind: 'skip' }                       // 不是 URL（原样放过，不算失败）
  | { kind: 'reject'; reason: string }     // 拒收（协议不对 / 内网地址 / 非法 URL）
  | { kind: 'ok'; url: URL };

/** 判定一个 `参考图片：` 行里的 token 能不能下载。 */
export function classifyRefUrl(token: string): RefVerdict {
  const t = String(token || '').trim();
  if (!t) return { kind: 'reject', reason: 'empty' };
  // 没有 scheme ⇒ 不是 URL（例：`参考图片：见附件`）⇒ 不碰。
  if (!/^[a-zA-Z][a-zA-Z0-9+.\-]*:/.test(t)) return { kind: 'skip' };
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return { kind: 'reject', reason: 'invalid-url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { kind: 'reject', reason: 'protocol-not-allowed' };
  }
  if (isPrivateHost(u.hostname)) {
    return { kind: 'reject', reason: 'private-host' };
  }
  return { kind: 'ok', url: u };
}

/** URL 路径里能不能推断出图片扩展名。 */
export function extFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const ext = path.extname(u.pathname).toLowerCase();
    if (KNOWN_EXTS.has(ext)) return ext;
  } catch {
    /* 交给调用方处理 */
  }
  return FALLBACK_EXT;
}

/** 文件名：url 的 sha256 前 16 位（去重 + 不含空格 + 不泄露 url）。 */
export function refFileBaseName(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

/**
 * 下载一张图到 `dest`（**低层下载器**）。
 *
 * ⚠️ **本函数不做地址安全检查**（SSRF 判定在 `replaceImageUrlRefs` 那一层，
 *    只有它会决定「这个 URL 该不该下载」）⇒ 这里可以直接对本地 stub server 做单测。
 *
 * 行为：
 * · `fetch` + `AbortSignal.timeout(timeoutMs)`（默认 15s）；
 * · `res.ok` 不为真 ⇒ 抛错；
 * · `content-length` 超 `maxBytes`（默认 12MB）⇒ 抛错（不落盘）；
 * · 流式写盘（`res.body` 逐块写）⇒ 不把整张图吃进内存；写超上限 ⇒ 中断并清理；
 * · 先写 `<dest>.part` 再 `rename` ⇒ 半成品不会留在正式路径上。
 *
 * @returns 实际落盘的最终路径（当 dest 的扩展名是占位 `.img` 而 content-type
 *          能给出真扩展名时，会用真扩展名落盘并返回新路径）。
 */
export async function downloadImageTo(
  url: string,
  dest: string,
  opts: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // ★ [T-505c OCR High] SSRF：不能 `redirect:'follow'` —— 公网 URL 302 到 127.0.0.1 /
  //   169.254.169.254 会绕过 classifyRefUrl 的初检并把响应写盘（CC 随后 @file 读它）。
  //   ⇒ manual 逐跳校验 Location，最多 MAX_REDIRECT_HOPS 跳。
  let current = url;
  let res: Response | undefined;
  // 整个下载（含重定向）共用一个 deadline，而不是每跳重新计时
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    // ⚠️ 初始 URL 的 SSRF 判定在 classifyRefUrl / replaceImageUrlRefs 那一层（本函数不做初检，
    //    便于单测直接打本地 stub）；**重定向目标**必须逐跳校验（否则 302 绕过）。
    if (hop > 0) {
      const verdict = classifyRefUrl(current);
      if (verdict.kind !== 'ok') {
        throw new Error(`下载失败: 重定向目标不被允许（${verdict.kind === 'reject' ? verdict.reason : 'not-url'}）`);
      }
    }
    res = await fetch(current, {
      signal,
      redirect: 'manual',
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      // 3xx 的 body 不消费 ⇒ 取消它，避免连接一直挂着直到超时
      try { await res.body?.cancel(); } catch { /* 已取消 */ }
      if (!loc) throw new Error(`下载失败: HTTP ${res.status} 无 Location`);
      let next: string;
      try {
        next = new URL(loc, current).toString();
      } catch {
        throw new Error('下载失败: 重定向 Location 非法');
      }
      current = next;
      continue;
    }
    break;
  }
  if (!res) throw new Error('下载失败: 未发起请求');
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`下载失败: 重定向次数过多（>${MAX_REDIRECT_HOPS}）`);
  }
  if (!res.ok) {
    // ★ [T-505c OCR Low] 抛错前释放响应 body（不释放会让连接占着直到共用的 deadline 到期）
    try { await res.body?.cancel(); } catch { /* 已取消 */ }
    throw new Error(`下载失败: HTTP ${res.status}`);
  }
  const lenRaw = res.headers.get('content-length');
  if (lenRaw != null && Number(lenRaw) > maxBytes) {
    try { await res.body?.cancel(); } catch { /* 已取消 */ }
    throw new Error(`下载失败: content-length ${lenRaw} 超过上限 ${maxBytes}`);
  }

  // content-type 能纠正扩展名时（只在 dest 是占位 `.img` 时改）⇒ 落盘名更准。
  let finalDest = dest;
  const mime = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const mimeExt = MIME_EXT[mime];
  if (mimeExt && path.extname(dest).toLowerCase() === FALLBACK_EXT) {
    finalDest = dest.slice(0, dest.length - FALLBACK_EXT.length) + mimeExt;
  }

  await fs.promises.mkdir(path.dirname(finalDest), { recursive: true });
  const tmp = `${finalDest}.part`;
  try {
    const handle = await fs.promises.open(tmp, 'w');
    try {
      if (!res.body) throw new Error('下载失败: 响应没有 body');
      const reader = res.body.getReader();
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            throw new Error(`下载失败: 响应体超过上限 ${maxBytes}`);
          }
          await handle.write(value);
        }
      } catch (e) {
        // ★ [T-505c OCR Medium] 读循环中途抛错（超限 / 写盘失败）也必须取消 reader，
        //   否则响应流不排空、连接占着直到共用 deadline 到期。
        try { await reader.cancel(); } catch { /* 已取消 */ }
        throw e;
      }
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, finalDest);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => { /* 已清理 */ });
    throw e;
  }
  return finalDest;
}

/**
 * 参考图在任务文本里该怎么写（`@` 引用）。
 *
 * ⚠️ **`@` 前面必须有一个空格**（输出成 `参考图片： @<路径>`，而不是 `参考图片：@<路径>`）。
 *    实测 Claude Code 2.1.330 的 at-mention 解析（`Pdr` / `xHo` / `AHo`）要求
 *    `(?:^|[\s。、？！])@` 或 `(?:^|[\s。、？！])@"..."` ⇒ **`：` 后面直接跟 `@` 不会展开**
 *    （实测 `参考图片：@a.png` 不展开、`参考图片： @a.png` 展开）。
 */
function referenceFor(absPath: string, cwd: string | null): string {
  const prefix = '参考图片： ';
  if (cwd) {
    // 相对路径 ⇒ 作业 cwd 含空格也不坏。
    const rel = path.relative(cwd, absPath).split(path.sep).join('/');
    return `${prefix}@${rel}`;
  }
  // cwd 未知 ⇒ 只能用绝对路径（含空格时加双引号）。
  return absPath.includes(' ') ? `${prefix}@"${absPath}"` : `${prefix}@${absPath}`;
}

/**
 * 把任务文本里的 `参考图片：<url>` 换成 `参考图片： @<本地路径>`（`@` 前留一个空格）。
 *
 * ⚠️ **永不抛错**：下载失败 / 被安全策略拒收都只是记进 `failures`，
 *    原 URL 行原样保留 + 文本末尾追加一句说明 ⇒ 绝不阻断派单。
 *
 * @param taskText 原始任务文本
 * @param opts      cwd / 下载器 / 大小与超时上限
 * @returns 改写后的文本 + 落盘文件 + 失败 URL
 */
export async function replaceImageUrlRefs(
  taskText: string,
  opts: ReplaceImageUrlRefsOptions,
): Promise<ReplaceImageUrlRefsResult> {
  const text0 = typeof taskText === 'string' ? taskText : '';
  const files: string[] = [];
  const failures: string[] = [];
  const failedSeen = new Set<string>();

  const tokens: string[] = [];
  for (const m of text0.matchAll(refLineRe())) {
    const token = m[2];
    if (token) tokens.push(token);
  }
  if (tokens.length === 0) {
    // 没有参考图行 ⇒ 逐字不变。
    return { text: text0, files, failures };
  }

  const cwd = opts.cwd && String(opts.cwd).trim() ? String(opts.cwd) : null;
  const dir = path.join(cwd || os.tmpdir(), REF_DIR_NAME);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const download: ImageDownloader = opts.download
    ?? ((u: string, d: string) => downloadImageTo(u, d, { maxBytes, timeoutMs }));

  /** token → 最终落盘路径（null = 失败/拒收）。 */
  const resolved = new Map<string, string | null>();
  const markFailure = (token: string): void => {
    resolved.set(token, null);
    if (!failedSeen.has(token)) {
      failedSeen.add(token);
      failures.push(token);
    }
  };

  // 同一个 URL 只下载一次。
  const uniqueTokens = Array.from(new Set(tokens));
  // 先判定：拒收的（非法协议 / 内网地址）根本不去下载。
  const toDownload: string[] = [];
  for (const token of uniqueTokens) {
    const verdict = classifyRefUrl(token);
    if (verdict.kind === 'skip') {
      resolved.set(token, null); // 不是 URL ⇒ 原样放过（不算失败）
      continue;
    }
    if (verdict.kind === 'reject') {
      markFailure(token);
      continue;
    }
    toDownload.push(token);
  }

  // 并发下载（每张各自超时）⇒ 多张图的总等待 ≈ 单张上限，而不是逐张累加。
  // ⚠️ `files` / `failures` 的顺序按 `uniqueTokens` 的出现顺序回填（不依赖完成先后）。
  if (toDownload.length > 0) {
    let dirReady = true;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
    } catch {
      dirReady = false; // 目录建不出来 ⇒ 全部记 failures（fail-soft，不阻断派单）
    }
    const outcomes = dirReady
      ? await Promise.allSettled(
        toDownload.map((token) => {
          const dest = path.join(dir, refFileBaseName(token) + extFromUrl(token));
          return Promise.resolve(download(token, dest)).then((r) => (
            typeof r === 'string' && r
              ? (path.isAbsolute(r) ? r : path.resolve(r))
              : dest
          ));
        }),
      )
      : [];
    const byToken = new Map<string, string | null>();
    toDownload.forEach((token, i) => {
      const o = outcomes[i];
      byToken.set(token, o && o.status === 'fulfilled' ? o.value : null);
    });
    for (const token of uniqueTokens) {
      if (!byToken.has(token)) continue;
      const p = byToken.get(token);
      if (p == null) {
        markFailure(token);
      } else {
        resolved.set(token, p);
        if (!files.includes(p)) files.push(p);
      }
    }
  }

  // 改写文本：只替换成功落盘的参考图行；失败的行**原样保留**。
  const rewritten = text0.replace(refLineRe(), (_m: string, _ws: string, token: string) => {
    const p = resolved.get(token);
    if (!p) return _m;
    return referenceFor(p, cwd);
  });

  // 失败说明追加在文本末尾（去重）。
  let outText = rewritten;
  if (failures.length > 0) {
    const notes = failures.map(
      (u) => `注意：以下参考图片下载失败，Claude Code 可能无法直接查看：${u}`,
    );
    outText = rewritten + (rewritten.endsWith('\n') ? '' : '\n') + notes.join('\n');
  }

  return { text: outText, files, failures };
}
