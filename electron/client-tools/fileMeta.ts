/**
 * electron/client-tools/fileMeta.ts — [T-506-S2] `pc_read_file` / `pc_write_file` / `pc_list_dir` 的
 * 文件元信息（sha256 / size / mtime）与 base64 读取
 *
 * ## 为什么单独一个模块
 *
 *   `executor.ts` 顶层 import 了 `node-pty`（原生模块）⇒ 单测环境 `node --test` 不能直接 import 它。
 *   本模块只依赖 Node 内置模块（fs / path / crypto）⇒ 纯函数可以直接被类型剥离 + 单测。
 *   `executor.ts` 的 `pcReadFile` / `pcWriteFile` / `pcListDir` 只是薄薄一层委托（见那边注释）。
 *
 * ## 和服务端的契约（T-506-S2 · gaclaw `src/llm/local-node-file.js` 同口径）
 *
 *   · 服务端按画布节点（`source='local_pc'`）解析出本机路径后，派单 args 带 `with_meta: true`；
 *   · 带 `with_meta` ⇒ `stdout` **只放一行 JSON 信封**（不带 with_meta 时输出格式**逐字不变**）：
 *
 *       { "__pc_meta": 1, "sha256": "<64 hex>", "size": 123, "mtime": "<ISO 8601>",
 *         "content": "<正文或 base64>", "encoding": "utf8" | "base64", "truncated": false }
 *
 *     `__pc_meta: 1` 是信封版本号（gaclaw 侧 `parsePcMetaStdout` 只认这个值）——
 *     服务端据此把 sha256/size/mtime 写回节点元信息（**正文绝不回写 DB**，只回给模型看）。
 *   · `encoding: 'base64'` ⇒ 二进制文件按 base64 返回（原先是 utf8 解码 ⇒ 二进制必乱码）。
 *   · `pc_list_dir`：每项补 `mtime`（ISO 8601）；`with_sha256: true` 时再补 `sha256`
 *     （大目录全量哈希很慢 ⇒ 默认不算，显式要求才算；>20MB 的文件标 skipped）。
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { ClientToolArtifact, ClientToolResult } from './types.ts';

/** 元信息信封版本号（与 gaclaw `local-node-file.js` 的 `PC_META_VERSION` 同值）。 */
export const PC_META_VERSION = 1;

/** 与 T-506-S1 content 契约同口径：本地引用文件 size 上限 20MB（哈希也按这个上限保护）。 */
export const MAX_LOCAL_REF_BYTES = 20 * 1024 * 1024;

/** ★ [T-506-S2 ocr Medium] `pc_list_dir(with_sha256)` 单次调用哈希总量预算（100MB）：
 *  超出后剩余条目 sha256 标 skipped，避免大目录在主进程同步哈希阻塞事件循环。 */
export const MAX_LOCAL_REF_SHA_BUDGET_BYTES = 100 * 1024 * 1024;

/** 读工具默认字节上限（与 executor.ts 原值 200000 一致）。 */
export const DEFAULT_MAX_BYTES = 200000;

export interface FileMeta {
  sha256: string;
  size: number;
  mtime: string;
}

function str(args: Record<string, unknown> | null, key: string): string | null {
  if (!args) return null;
  const v = args[key];
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

function num(args: Record<string, unknown> | null, key: string): number | null {
  if (!args) return null;
  const v = args[key];
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function bool(args: Record<string, unknown> | null, key: string): boolean {
  if (!args) return false;
  return args[key] === true || args[key] === 'true' || args[key] === 1;
}

function ok(extra: Partial<ClientToolResult> = {}): ClientToolResult {
  return { status: 'ok', ...extra };
}

function fail(error: string, extra: Partial<ClientToolResult> = {}): ClientToolResult {
  return { status: 'error', error, ...extra };
}

/** 整文件 sha256（流式分块，避免把大文件整块读进内存）。 */
export function sha256File(abs: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * ★ [T-516] 异步流式 sha256（`fs.createReadStream` → `crypto.createHash`）：给本机预览服务
 *   `GET /meta` 用（Electron 主进程里不能同步读整个 ≤20MB 文件，会阻塞 IPC/UI）。
 *   与同步版 `sha256File` 同一实现口径（同一哈希流），只是不阻塞事件循环。
 */
export function sha256FileAsync(abs: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(abs);
    stream.on('data', (chunk: string | Buffer) => hash.update(chunk));
    stream.on('error', (err) => reject(err));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 内存字节的 sha256（已经读进内存的 buffer 用这个，避免二次读盘）。 */
export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** stat + sha256 ⇒ 元信息（mtime 用 ISO 8601 字符串，与 S1 契约「时间戳串 ≤64 字符」一致）。 */
export function statMeta(abs: string, buf?: Buffer): FileMeta {
  const st = fs.statSync(abs);
  return {
    sha256: buf ? sha256Buffer(buf) : sha256File(abs),
    size: st.size,
    mtime: new Date(st.mtimeMs).toISOString(),
  };
}

/** `with_meta` 信封（单行 JSON；gaclaw `parsePcMetaStdout` 只认这个形状）。 */
export function buildPcMetaStdout(p: {
  meta: FileMeta;
  content: string;
  encoding: 'utf8' | 'base64';
  truncated: boolean;
}): string {
  return JSON.stringify({
    __pc_meta: PC_META_VERSION,
    sha256: p.meta.sha256,
    size: p.meta.size,
    mtime: p.meta.mtime,
    content: p.content,
    encoding: p.encoding,
    truncated: p.truncated,
  });
}

/**
 * pc_read_file 的实现（executor.ts 委托到这里）。
 *
 * 行为分叉只在「显式参数」上：
 *   · 无 with_meta、encoding 缺省 ⇒ 与改前**逐字一致**（text + 截断说明）；
 *   · encoding='base64' ⇒ 正文换成 base64（截断同样按 max_bytes 切原始字节）；
 *   · with_meta ⇒ stdout 换成单行 JSON 信封（正文/编码/截断都在信封里，由服务端折叠）。
 */
export function readFileTool(args: Record<string, unknown> | null, cwd: string | null): ClientToolResult {
  const p = str(args, 'path');
  if (!p) return fail('pc_read_file 缺 path');
  const abs = path.resolve(cwd || '', p);
  const maxBytes = Math.max(1, Math.floor(num(args, 'max_bytes') || DEFAULT_MAX_BYTES));
  const encoding = str(args, 'encoding') === 'base64' ? 'base64' : 'utf8';
  const withMeta = bool(args, 'with_meta');
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) return fail(`path 是目录，不是文件: ${abs}`);
    const buf = fs.readFileSync(abs);
    const truncated = buf.length > maxBytes;
    const slice = truncated ? buf.subarray(0, maxBytes) : buf;
    const content = encoding === 'base64' ? slice.toString('base64') : slice.toString('utf8');
    if (withMeta) {
      // 哈希算的是**整文件**（不是截断后的片段）—— 指纹要代表本地文件本身。
      // ★ [T-506-S2 ocr Medium] buf 已在内存 ⇒ 直接对 buf 哈希，不再二次读盘（sha256File 会重读整文件）。
      const meta: FileMeta = statMeta(abs, buf);
      return ok({ stdout: buildPcMetaStdout({ meta, content, encoding, truncated }), exitCode: 0 });
    }
    if (encoding === 'base64') {
      // ★ [T-506-S2 ocr Medium] base64 输出不能把文本说明拼进 stdout（会破坏可解码性）；
      //   截断信息走 stderr（stdout 仍是纯 base64）。
      return ok({
        stdout: content,
        ...(truncated ? { stderr: `[truncated] 文件共 ${buf.length} 字节，只返回前 ${maxBytes} 字节。` } : {}),
        exitCode: 0,
      });
    }
    const note = truncated
      ? `\n\n[truncated] 文件共 ${buf.length} 字节，只返回前 ${maxBytes} 字节。`
      : '';
    return ok({ stdout: content + note, exitCode: 0 });
  } catch (e) {
    return fail(`读取失败: ${(e as Error).message}`);
  }
}

/**
 * pc_write_file 的实现。
 *
 *   · 写成功且 `with_meta` ⇒ stdout 是一行 JSON 信封（content 为空串：写文件不回正文），
 *     sha256/size/mtime 是**写后**文件的真实元信息；
 *   · 否则 stdout / artifacts 与改前**逐字一致**。
 */
export function writeFileTool(args: Record<string, unknown> | null, cwd: string | null): ClientToolResult {
  const p = str(args, 'path');
  const content = typeof (args || {}).content === 'string' ? (args as Record<string, unknown>).content as string : null;
  if (!p) return fail('pc_write_file 缺 path');
  if (content === null) return fail('pc_write_file 缺 content');
  const abs = path.resolve(cwd || '', p);
  const overwrite = bool(args, 'overwrite');
  const withMeta = bool(args, 'with_meta');
  try {
    if (fs.existsSync(abs) && !overwrite) {
      return fail(`文件已存在（overwrite=false）: ${abs}`);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const st = fs.statSync(abs);
    const artifact: ClientToolArtifact = {
      kind: 'file',
      name: path.basename(abs),
      path: abs,
      size: st.size,
    };
    if (withMeta) {
      // ★ [T-506-S2 ocr Medium] 刚写入的内容就在内存 ⇒ 直接对 content 的字节哈希，不再二次读盘
      const meta: FileMeta = statMeta(abs, Buffer.from(content, 'utf8'));
      // ★ [T-506-S2] 按节点写入（with_meta 是服务端按 local_pc 节点解析后注入的）⇒ **不带 artifacts**：
      //   artifact(kind:'file') 会被 deviceClient 上传进交付中心（= 把本地正文副本传上云），
      //   而 Q4=A 红线是「本地引用节点只存元信息、正文不进云端」；上传到云端是 S4 用户显式动作。
      return ok({
        stdout: buildPcMetaStdout({ meta, content: '', encoding: 'utf8', truncated: false }),
        exitCode: 0,
      });
    }
    return ok({
      stdout: `已写入 ${abs}（${st.size} 字节）`,
      exitCode: 0,
      artifacts: [artifact],
    });
  } catch (e) {
    return fail(`写入失败: ${(e as Error).message}`);
  }
}

/**
 * pc_list_dir 的实现（每个文件补 mtime；`with_sha256:true` 时再补 sha256）。
 *
 * 目录行仍是 `rel/`；文件行形如 `rel (12 B) mtime=2026-01-02T03:04:05.000Z [sha256=<hex>]`。
 */
export function listDirTool(args: Record<string, unknown> | null, cwd: string | null): ClientToolResult {
  const p = str(args, 'path');
  if (!p) return fail('pc_list_dir 缺 path');
  const abs = path.resolve(cwd || '', p);
  const recursive = bool(args, 'recursive');
  const maxEntries = num(args, 'max_entries') || 500;
  const withSha = bool(args, 'with_sha256');
  // ★ [T-506-S2 ocr Medium] 给 with_sha256 设总字节预算：目录大时不在主进程同步哈希几百个 20MB 文件
  //   （避免阻塞事件循环数分钟）；超预算的条目标 skipped。
  let shaBudget = MAX_LOCAL_REF_SHA_BUDGET_BYTES;
  const lines: string[] = [];
  try {
    const walk = (dir: string, depth: number): void => {
      if (lines.length >= maxEntries) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        lines.push(`[无法读取] ${dir}: ${(e as Error).message}`);
        return;
      }
      for (const ent of entries) {
        if (lines.length >= maxEntries) return;
        const full = path.join(dir, ent.name);
        const rel = path.relative(abs, full) || ent.name;
        if (ent.isDirectory()) {
          lines.push(`${rel}/`);
          if (recursive) walk(full, depth + 1);
        } else {
          let info = '';
          try {
            const st = fs.statSync(full);
            const mtime = new Date(st.mtimeMs).toISOString();
            info = ` (${st.size} B) mtime=${mtime}`;
            if (withSha) {
              if (st.size > MAX_LOCAL_REF_BYTES) {
                info += ' sha256=(skipped: >20MB)';
              } else if (st.size > shaBudget) {
                info += ' sha256=(skipped: hash budget exceeded)';
              } else {
                shaBudget -= st.size;
                info += ` sha256=${sha256File(full)}`;
              }
            }
          } catch (_) { /* 拿不到就空着 */ }
          lines.push(`${rel}${info}`);
        }
      }
    };
    walk(abs, 0);
    const head = lines.length >= maxEntries ? `（只列前 ${maxEntries} 项）\n` : '';
    return ok({ stdout: head + (lines.join('\n') || '(空目录)'), exitCode: 0 });
  } catch (e) {
    return fail(`列目录失败: ${(e as Error).message}`);
  }
}
