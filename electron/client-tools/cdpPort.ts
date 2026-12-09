/**
 * electron/client-tools/cdpPort.ts —— 解析内置浏览器的 CDP 端口
 *
 * T-341：点点（xhs-dots MCP）通过 `XHS_CDP_PORT` 连我们的内置浏览器，不再自己拉 Chrome。
 *
 * ## 为什么不能只靠 DevToolsActivePort
 *
 * 原实现假设 `--remote-debugging-port=0` 会让 Chromium 把真实端口写到
 * `<userData>/DevToolsActivePort`。2026-12-09 真机实测（Electron 32.3.3 + electron-vite dev）：
 *
 *   · 主进程确实监听 127.0.0.1:56403；
 *   · `curl http://127.0.0.1:56403/json/version` 返回正常 Chrome/Electron 版本 JSON；
 *   · 但 `%APPDATA%\Gacode\DevToolsActivePort` **根本不生成**。
 *
 * 所以这里做两层解析：
 *   1. 仍优先读 `DevToolsActivePort`（其它 Electron 版本/打包态可能仍会写）；
 *   2. 读不到时，枚举**当前进程自己**在 127.0.0.1 上 LISTENING 的端口，逐个探测
 *      `/json/version`，只有返回真正 Chrome DevTools `Browser` + `webSocketDebuggerUrl`
 *      的才算 CDP 端口。
 *
 * 安全边界：
 *   · 只枚举 `process.pid` 自己的监听端口，不碰别的进程；
 *   · 只探测 127.0.0.1，不扫外网、不扫局域网；
 *   · 必须有 DevTools 版本响应才算命中，避免把业务 HTTP 端口误当 CDP。
 */

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { execFile } from 'child_process';

export interface CdpPortFile {
  /** DevToolsActivePort 的完整路径（便于日志/测试）。 */
  file: string;
  /** 解析出的端口；拿不到是 null —— 调用方只 warn，不阻断启动。 */
  port: number | null;
  /** 端口来源：`file` = DevToolsActivePort；`process` = 当前进程 loopback 监听反查。 */
  source?: 'file' | 'process';
}

/** 供测试注入的纯函数依赖；默认实现只查当前进程 + 127.0.0.1。 */
export interface CdpResolveDeps {
  listListeningPorts?: (pid: number) => Promise<number[]>;
  isCdpPort?: (port: number) => Promise<boolean>;
}

const PROBE_TIMEOUT_MS = 800;
const PROBE_PATH = '/json/version';

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Windows: `netstat -ano -p tcp` 里只取 `LISTENING` 且 PID == 当前进程的 127.0.0.1 端口。
 * POSIX: 用 `lsof -nP -iTCP -sTCP:LISTEN -a -p <pid>`（本仓主端是 Windows，留个兜底）。
 */
function defaultListListeningPorts(pid: number): Promise<number[]> {
  return new Promise((resolve) => {
    const done = (ports: number[]) => resolve([...new Set(ports)].filter(isValidPort));
    if (process.platform === 'win32') {
      execFile(
        'netstat',
        ['-ano', '-p', 'tcp'],
        { timeout: 4000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err && !stdout) return done([]);
          const ports: number[] = [];
          for (const line of String(stdout || '').split(/\r?\n/)) {
            const cols = line.trim().split(/\s+/);
            if (cols.length < 5 || cols[0] !== 'TCP') continue;
            if (cols[3] !== 'LISTENING') continue;
            if (Number(cols[4]) !== pid) continue;
            const local = cols[1] || '';
            // 只认 IPv4 loopback；`remote-debugging-address=127.0.0.1` 不会绑别的地址。
            if (!local.startsWith('127.0.0.1:')) continue;
            const port = Number(local.slice(local.lastIndexOf(':') + 1));
            if (isValidPort(port)) ports.push(port);
          }
          done(ports);
        },
      );
      return;
    }

    execFile(
      'lsof',
      ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)],
      { timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) return done([]);
        const ports: number[] = [];
        for (const line of String(stdout || '').split(/\r?\n/).slice(1)) {
          const cols = line.trim().split(/\s+/);
          const name = cols[cols.length - 2] || '';
          const m = name.match(/(?:127\.0\.0\.1|\[?::1\]?):(\d+)$/);
          if (m && isValidPort(Number(m[1]))) ports.push(Number(m[1]));
        }
        done(ports);
      },
    );
  });
}

/**
 * 探测一个 127.0.0.1 端口是不是真正的 Chrome DevTools HTTP endpoint。
 * 只认 `/json/version` 200 + `Browser` + 回环 `webSocketDebuggerUrl`。
 */
function defaultIsCdpPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const req = http.get(
      { host: '127.0.0.1', port, path: PROBE_PATH, timeout: PROBE_TIMEOUT_MS },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(false);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) {
            res.destroy();
            finish(false);
          }
        });
        res.on('end', () => {
          try {
            const j = JSON.parse(body) as { Browser?: unknown; webSocketDebuggerUrl?: unknown };
            if (typeof j.Browser !== 'string' || typeof j.webSocketDebuggerUrl !== 'string') {
              finish(false);
              return;
            }
            const u = new URL(j.webSocketDebuggerUrl);
            const wsPort = u.port ? Number(u.port) : (u.protocol === 'wss:' ? 443 : 80);
            finish(
              (u.protocol === 'ws:' || u.protocol === 'wss:')
              && (u.hostname === '127.0.0.1' || u.hostname === '::1')
              && wsPort === port,
            );
          } catch (_) {
            finish(false);
          }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

/**
 * 清掉陈旧 DevToolsActivePort 后，依次尝试文件与「当前进程 loopback 监听反查」。
 * ready 之后 await 它，不阻塞 event loop。
 *
 * @param userDataDir Electron 的 userData 目录（ready 前已 setPath 好）
 * @param waitMs      最长等待（默认 5s）
 * @param intervalMs  轮询间隔（默认 100ms）
 * @param deps        测试注入点；生产走默认实现
 */
export async function resolveCdpPortAsync(
  userDataDir: string,
  waitMs = 5000,
  intervalMs = 100,
  deps: CdpResolveDeps = {},
): Promise<CdpPortFile> {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  try { fs.rmSync(file, { force: true }); } catch (_) { /* 没有就没事 */ }

  const listPorts = deps.listListeningPorts || defaultListListeningPorts;
  const isCdp = deps.isCdpPort || defaultIsCdpPort;
  const scanEveryMs = Math.max(250, intervalMs * 10);
  const deadline = Date.now() + Math.max(0, waitMs);
  let lastScanAt = 0;

  for (;;) {
    try {
      const txt = fs.readFileSync(file, 'utf8');
      const first = txt.split('\n')[0]?.trim() || '';
      if (/^\d+$/.test(first)) {
        const port = Number(first);
        if (isValidPort(port)) return { file, port, source: 'file' };
      }
    } catch (_) { /* 文件还没出现（Electron 32 dev 下永远不出现） */ }

    if (Date.now() - lastScanAt >= scanEveryMs) {
      lastScanAt = Date.now();
      let candidates: number[] = [];
      try { candidates = await listPorts(process.pid); } catch (_) { candidates = []; }
      for (const port of candidates) {
        let ok = false;
        try { ok = await isCdp(port); } catch (_) { ok = false; }
        if (ok) return { file, port, source: 'process' };
      }
    }

    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.max(1, intervalMs)));
  }
  return { file, port: null };
}
