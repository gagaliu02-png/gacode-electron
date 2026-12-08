/**
 * electron/client-tools/cdpPort.ts —— 解析内置浏览器的 CDP 端口
 *
 * T-341：点点（xhs-dots MCP）通过 `XHS_CDP_PORT` 连我们的内置浏览器，不再自己拉 Chrome。
 * `app.commandLine.appendSwitch('remote-debugging-port', '0')` 让 Chromium 自己挑空闲端口，
 * 避免「先探测端口，再被别的进程抢走」的竞态。真实端口由 Chromium 写到
 * `<userData>/DevToolsActivePort` 第一行。
 *
 * ⚠️ 陈旧文件：上次进程留下的 DevToolsActivePort 指向死端口 ⇒ 必须先删再轮询等新文件出现。
 */

import * as fs from 'fs';
import * as path from 'path';

export interface CdpPortFile {
  /** DevToolsActivePort 的完整路径（便于日志/测试）。 */
  file: string;
  /** 解析出的端口；拿不到是 null —— 调用方只 warn，不阻断启动。 */
  port: number | null;
}

/**
 * 清掉陈旧 DevToolsActivePort 后，异步轮询等待新文件写出端口。
 * ready 之后 await 它，不阻塞 event loop。
 *
 * @param userDataDir Electron 的 userData 目录（ready 前已 setPath 好）
 * @param waitMs      最长等待（默认 5s）
 * @param intervalMs  轮询间隔（默认 100ms）
 */
export async function resolveCdpPortAsync(
  userDataDir: string,
  waitMs = 5000,
  intervalMs = 100,
): Promise<CdpPortFile> {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  try { fs.rmSync(file, { force: true }); } catch (_) { /* 没有就没事 */ }

  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      const txt = fs.readFileSync(file, 'utf8');
      const first = txt.split('\n')[0]?.trim() || '';
      if (/^\d+$/.test(first)) {
        const port = Number(first);
        if (port >= 1 && port <= 65535) return { file, port };
      }
    } catch (_) { /* 文件还没出现 */ }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.max(1, intervalMs)));
  }
  return { file, port: null };
}
