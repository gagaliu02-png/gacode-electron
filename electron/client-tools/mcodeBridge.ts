/**
 * electron/client-tools/mcodeBridge.ts —— 本机 MiniMax Code（MCode）bridge 客户端
 *
 * [T-306-mcode · B 块] 服务端只产 `pc_mcode_*` 派单、不接触桥地址/token/事件轮询；
 * 本文件就是**端侧与本机桥之间的唯一一层**，纯 Node（可被单测直接 import）。
 *
 * ## 硬纪律
 *
 * 1. 只连 loopback（默认 `127.0.0.1:7358`，端口可用 `MCODE_BRIDGE_PORT` 覆盖）。
 * 2. admin token 只读进内存：`MCODE_BRIDGE_ADMIN_TOKEN` 环境变量 ⇒ `~/.gaclaw/mcode-env.txt`；
 *    **绝不**打印、落日志、拼进 URL、写进 ClientToolResult/error/D3 回传体。
 * 3. `/worker/*` 要 admin token；`/health` / `/workers` 用 reader token 也行，这里统一用 admin。
 * 4. 桥错误码 → 端侧稳定 code（见 `MCODE_BRIDGE_ERRORS`），调用方据此给模型可读失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MCODE_BRIDGE_BASE = 'http://127.0.0.1:7358';
export const MCODE_BRIDGE_SOURCE = 'local-mcode-code';

/** 桥返回的错误 code（稳定，给端侧/测试/失败回传用；**不含任何 token**）。 */
export const MCODE_BRIDGE_ERRORS = {
  bridge_not_configured: 'bridge_not_configured',
  bridge_auth_failed: 'bridge_auth_failed',
  worker_not_found: 'worker_not_found',
  concurrency_limit: 'concurrency_limit',
  mcode_unavailable: 'mcode_unavailable',
  prompt_rejected: 'prompt_rejected',
  bridge_request_failed: 'bridge_request_failed',
  bridge_timeout: 'bridge_timeout',
  // ★ [T-306-mcode] 桌面根会话投递的前置校验失败码（桥 404/400/503）。
  session_not_found: 'session_not_found',
  subagent_session: 'subagent_session',
  workspace_mismatch: 'workspace_mismatch',
  sessions_unavailable: 'sessions_unavailable',
} as const;

export type McodeBridgeErrorCode =
  (typeof MCODE_BRIDGE_ERRORS)[keyof typeof MCODE_BRIDGE_ERRORS];

export interface McodeBridgeFailure {
  code: McodeBridgeErrorCode;
  message: string;
}

export interface McodeHealth {
  ok: boolean;
  version?: string;
  cli?: { bin: string; version: string } | null;
  workers?: number;
}

export interface McodeSpawnInput {
  text: string;
  workerId?: string | null;
  resume?: string | boolean | null;
  cwd?: string | null;
  model?: string | null;
  effort?: string | null;
  timeoutMs?: number | null;
  maxSteps?: number | null;
  files?: string[] | null;
  taskId?: string | null;
}

export interface McodeSpawnResult {
  workerId: string;
  sessionId: string | null;
}

export interface McodeEvent {
  seq: number;
  workerId: string;
  type?: string;
  [key: string]: unknown;
}

export interface McodeEventsResult {
  events: McodeEvent[];
  nextSeq: number;
  done: boolean;
  status: string;
  sessionId: string | null;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
}

/** GET /workers 里一个 worker 的只读快照（与桥 worker-manager.view() 同字段）。 */
export interface McodeWorkerView {
  workerId: string;
  sessionId: string | null;
  status: string;
  cwd: string;
  model: string | null;
  startedAt: number;
  lastSeq: number;
  error: Record<string, unknown> | string | null;
  pendingQueue: number;
}

export interface McodeWorkersResult {
  workers: McodeWorkerView[];
  /** 服务端 limit/offset 是「提示」，桥不支持 ⇒ 这里如实标全量。 */
  truncated: boolean;
  total: number;
}

export interface McodeActionResult {
  ok: boolean;
  [key: string]: unknown;
}

/** GET /sessions 里一个桌面会话的公开字段（**不含消息内容**）。 */
export interface McodeSessionView {
  sessionId: string;
  title: string | null;
  agentName: string | null;
  workspaceDir: string | null;
  status: string;
  updatedAt: number | null;
  pinned: boolean;
  /** 根会话才能被 pc_mcode_session_send 推进；子代理推不进去。 */
  root: boolean;
}

export interface McodeSessionsResult {
  source: string;
  sessions: McodeSessionView[];
  total: number;
}

export interface McodeSessionSendInput {
  sessionId: string;
  text: string;
  permission?: 'smart' | 'full' | 'off' | null;
  timeoutMs?: number | null;
}

/** 一次桥请求的可注入依赖（测试用；生产走默认值）。 */
export interface McodeBridgeDeps {
  baseUrl?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface ResolvedBridgeConfig {
  base: string;
  token: string | null;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

function normalizeBase(raw: string | undefined): string {
  const base = String(raw || DEFAULT_MCODE_BRIDGE_BASE).replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw bridgeFailure('bridge_not_configured', 'MCODE_BRIDGE_BASE 不是合法 URL');
  }
  // ⛔ 只许 loopback：绝不发往生产/局域网地址。
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  if (u.protocol !== 'http:' || !loopbackHosts.has(u.hostname)) {
    throw bridgeFailure('bridge_not_configured', 'MCode bridge 只支持本机 loopback HTTP 地址');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw bridgeFailure('bridge_not_configured', 'MCODE_BRIDGE_BASE 不许带凭据/查询串/片段');
  }
  return u.origin + (u.pathname === '/' ? '' : u.pathname);
}

function bridgeFailure(code: McodeBridgeErrorCode, message: string): McodeBridgeFailure & Error {
  const err = new Error(message) as McodeBridgeFailure & Error;
  err.code = code;
  err.message = message;
  return err;
}

/** 只读 admin token：环境变量优先，其次 token 文件；读不到返回 null（不报错、不猜）。 */
export function readMcodeAdminToken(deps: McodeBridgeDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const fromEnv = env.MCODE_BRIDGE_ADMIN_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const home = deps.homeDir || os.homedir();
  try {
    const raw = fs.readFileSync(path.join(home, '.gaclaw', 'mcode-env.txt'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      if (line.slice(0, idx).trim() === 'MCODE_BRIDGE_ADMIN_TOKEN') {
        const v = line.slice(idx + 1).trim();
        return v || null;
      }
    }
  } catch { /* 没有 token 文件 ⇒ 桥未配置 */ }
  return null;
}

function resolveConfig(deps: McodeBridgeDeps): ResolvedBridgeConfig {
  const base = normalizeBase(deps.baseUrl ?? process.env.MCODE_BRIDGE_BASE);
  const token = readMcodeAdminToken(deps);
  if (!token) {
    throw bridgeFailure(
      MCODE_BRIDGE_ERRORS.bridge_not_configured,
      '本机 MCode bridge 未配置 admin token（检查 ~/.gaclaw/mcode-env.txt）',
    );
  }
  return {
    base,
    token,
    fetchImpl: deps.fetchImpl ?? fetch,
    timeoutMs: Math.max(1000, Math.min(300000, deps.timeoutMs ?? 30000)),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

/** 桥 HTTP 状态码 + body.error → 端侧稳定失败。 message 只取桥的短文案，绝不回显请求体/token。 */
function failureFromResponse(status: number, body: unknown, route = ''): McodeBridgeFailure {
  const code = body && typeof body === 'object' && !Array.isArray(body)
    ? String((body as Record<string, unknown>).error || '')
    : '';
  // ★ [T-306-mcode] 桌面会话两条路由：裸 404 / 裸 503 也要归到会话族，
  //   否则老桥（未实现 /sessions）会被通用分支误报成 worker_not_found。
  const isSessionList = route.startsWith('/sessions');
  const isSessionSend = route.startsWith('/session/send');
  if (status === 401 || status === 403) {
    return {
      code: MCODE_BRIDGE_ERRORS.bridge_auth_failed,
      message: 'MCode bridge 拒绝访问（admin token 无效或过期）',
    };
  }
  // ★ [T-306-mcode] 桌面根会话的 code 先于通用 status 判定（否则 404 会被当成 worker_not_found）。
  if (code === 'SESSION_NOT_FOUND') {
    return { code: MCODE_BRIDGE_ERRORS.session_not_found, message: 'MCode 桌面会话不存在（请用 pc_mcode_list 看已确认的 session_id）' };
  }
  if (code === 'SUBAGENT_SESSION') {
    return { code: MCODE_BRIDGE_ERRORS.subagent_session, message: '子代理会话不能直接投递（只接受根会话）' };
  }
  if (code === 'WORKSPACE_MISMATCH') {
    return { code: MCODE_BRIDGE_ERRORS.workspace_mismatch, message: '会话的工作目录与投递 cwd 不一致' };
  }
  if (code === 'MCODE_SESSIONS_UNAVAILABLE') {
    return { code: MCODE_BRIDGE_ERRORS.sessions_unavailable, message: '本机 MCode 桌面会话列表不可用' };
  }
  if (isSessionList && (status === 404 || status === 503)) {
    return {
      code: MCODE_BRIDGE_ERRORS.sessions_unavailable,
      message: '本机 MCode bridge 未提供桌面会话列表（/sessions 不可用，可能是旧版桥）',
    };
  }
  if (isSessionSend && status === 404) {
    return {
      code: MCODE_BRIDGE_ERRORS.session_not_found,
      message: 'MCode bridge 未找到该桌面会话（或当前桥不支持 /session/send）',
    };
  }
  if (status === 404 || code === 'WORKER_NOT_FOUND') {
    return { code: MCODE_BRIDGE_ERRORS.worker_not_found, message: 'MCode worker 不存在或已关闭' };
  }
  if (status === 429 || code === 'CONCURRENCY_LIMIT') {
    return { code: MCODE_BRIDGE_ERRORS.concurrency_limit, message: 'MCode worker 已达并发上限（最多 2 个）' };
  }
  if (status === 503 || code === 'MCODE_UNAVAILABLE') {
    return { code: MCODE_BRIDGE_ERRORS.mcode_unavailable, message: '本机 MiniMax Code 不可用（未安装或未登录）' };
  }
  if (status === 400 && (code === 'PROMPT_REJECTED' || code === 'PROMPT_GUARD_REJECTED')) {
    return { code: MCODE_BRIDGE_ERRORS.prompt_rejected, message: 'MCode 拒绝了这条指令（可能被本地提示词守卫拦截）' };
  }
  const detail = body && typeof body === 'object' && !Array.isArray(body)
    ? String((body as Record<string, unknown>).message || '').slice(0, 200)
    : '';
  return {
    code: MCODE_BRIDGE_ERRORS.bridge_request_failed,
    message: `MCode bridge 请求失败（HTTP ${status}${detail ? `：${detail}` : ''}）`,
  };
}

/** 发一条 JSON 请求到本机桥；token 只走 Authorization 头（不进 URL/body/日志）。 */
async function bridgeJson<T>(
  cfg: ResolvedBridgeConfig,
  method: 'GET' | 'POST',
  route: string,
  body?: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs ?? cfg.timeoutMs);
  try {
    const url = cfg.base + route;
    const res = await cfg.fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${cfg.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: ac.signal,
    });
    let parsed: unknown = null;
    try { parsed = await res.json(); } catch { /* 非 JSON ⇒ 下面按状态码报错 */ }
    if (!res.ok) throw bridgeFailureFrom(failureFromResponse(res.status, parsed, route));
    if (!parsed || typeof parsed !== 'object') {
      throw bridgeFailure(MCODE_BRIDGE_ERRORS.bridge_request_failed, 'MCode bridge 返回了非 JSON 响应');
    }
    return parsed as T;
  } catch (e) {
    if (isBridgeFailure(e)) throw e;
    const err = e as Error;
    if (err && (err.name === 'AbortError' || /aborted/i.test(err.message || ''))) {
      throw bridgeFailure(MCODE_BRIDGE_ERRORS.bridge_timeout, 'MCode bridge 请求超时');
    }
    throw bridgeFailure(
      MCODE_BRIDGE_ERRORS.bridge_request_failed,
      `连不上本机 MCode bridge（${route}）：${err?.message || 'network error'}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function bridgeFailureFrom(f: McodeBridgeFailure): McodeBridgeFailure & Error {
  return bridgeFailure(f.code, f.message);
}

function isBridgeFailure(e: unknown): e is McodeBridgeFailure {
  return !!e && typeof e === 'object' && typeof (e as McodeBridgeFailure).code === 'string';
}

/** GET /health —— 能力键判据（桥在跑 + CLI probe 通过才声明 mcode-code）。 */
export async function mcodeBridgeHealth(deps: McodeBridgeDeps = {}): Promise<McodeHealth> {
  const cfg = resolveConfig(deps);
  return await bridgeJson<McodeHealth>(cfg, 'GET', '/health', undefined, deps.timeoutMs ?? 3000);
}

/**
 * 建 worker（= 派单）。返回 worker_id / session_id（刚 spawn 时 session_id 为 null）。
 *
 * `resume` 口径：
 * · 有 workerId ⇒ 复用同一 worker 的 thread，**不传桥 resume**（不新开 thread/session）；
 * · 无 workerId + resume=true ⇒ 拒绝（不许猜 session）；
 * · 无 workerId + resume=string ⇒ 从该 session 恢复成一个新 worker。
 */
export async function mcodeSpawn(
  input: McodeSpawnInput,
  deps: McodeBridgeDeps = {},
): Promise<McodeSpawnResult> {
  const cfg = resolveConfig(deps);
  const text = String(input.text || '').trim();
  if (!text) throw bridgeFailure(MCODE_BRIDGE_ERRORS.prompt_rejected, 'MCode 派单缺 text');
  const resume = input.resume;
  if (input.workerId && typeof resume === 'string' && resume.trim() && resume.trim() !== input.workerId) {
    throw bridgeFailure(
      MCODE_BRIDGE_ERRORS.prompt_rejected,
      'worker_id 续用时不许另传不同的 resume（会开新 thread）',
    );
  }
  if (!input.workerId && resume === true) {
    throw bridgeFailure(
      MCODE_BRIDGE_ERRORS.prompt_rejected,
      'resume=true 必须配一个已确认的 worker_id',
    );
  }
  const body: Record<string, unknown> = { prompt: text };
  if (input.workerId) body.workerId = input.workerId;
  // 桥的 spawn 只认 resume=string（resumeThread）；worker 多轮复用靠 workerId，不靠这个字段。
  if (!input.workerId && typeof resume === 'string' && resume.trim()) body.resume = resume.trim();
  const assign = (key: string, value: unknown): void => {
    if (value !== undefined && value !== null && value !== '') body[key] = value;
  };
  assign('cwd', input.cwd);
  assign('model', input.model);
  assign('effort', input.effort);
  assign('timeoutMs', input.timeoutMs);
  assign('maxSteps', input.maxSteps);
  if (Array.isArray(input.files) && input.files.length) body.files = input.files;
  assign('taskId', input.taskId);
  const r = await bridgeJson<{ ok: boolean; workerId: string; sessionId?: string | null }>(
    cfg, 'POST', '/worker/spawn', body,
  );
  if (!r.workerId) {
    throw bridgeFailure(MCODE_BRIDGE_ERRORS.bridge_request_failed, 'MCode bridge spawn 没返回 worker_id');
  }
  return { workerId: String(r.workerId), sessionId: r.sessionId ? String(r.sessionId) : null };
}

/** GET /workers —— 本机 worker 只读快照（桥不支持服务端分页参数 ⇒ 本地按提示裁一段）。 */
export async function mcodeListWorkers(
  opts: { limit?: number | null; offset?: number | null } = {},
  deps: McodeBridgeDeps = {},
): Promise<McodeWorkersResult> {
  const cfg = resolveConfig(deps);
  const r = await bridgeJson<{ ok: boolean; workers?: unknown[] }>(cfg, 'GET', '/workers');
  const raw = Array.isArray(r.workers) ? r.workers : [];
  // 桥返回的 worker view 字段固定；只挑公开字段，绝不回显 token / 内部 thread 句柄。
  const workers: McodeWorkerView[] = raw.map((x) => {
    const w = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    return {
      workerId: String(w.workerId || ''),
      sessionId: w.sessionId ? String(w.sessionId) : null,
      status: String(w.status || ''),
      cwd: String(w.cwd || ''),
      model: w.model ? String(w.model) : null,
      startedAt: Number(w.startedAt) || 0,
      lastSeq: Number(w.lastSeq) || 0,
      error: w.error && typeof w.error === 'object'
        ? (w.error as Record<string, unknown>)
        : (typeof w.error === 'string' ? w.error : null),
      pendingQueue: Number(w.pendingQueue) || 0,
    };
  }).filter((w) => !!w.workerId);
  const total = workers.length;
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const limit = opts.limit === undefined || opts.limit === null
    ? undefined
    : Math.max(1, Math.floor(opts.limit));
  const sliced = limit === undefined ? workers.slice(offset) : workers.slice(offset, offset + limit);
  return { workers: sliced, truncated: total > offset + sliced.length, total };
}

/**
 * ★ [T-306-mcode] GET /sessions —— 本机 MCode **桌面根会话**只读快照。
 *
 * 默认只列根会话（子代理推不进去）；`includeSubagents` 才带子代理。
 * 只透传公开字段：不带消息内容、不带 token。
 */
export async function mcodeListSessions(
  opts: { includeSubagents?: boolean } = {},
  deps: McodeBridgeDeps = {},
): Promise<McodeSessionsResult> {
  const cfg = resolveConfig(deps);
  const route = opts.includeSubagents ? '/sessions?includeSubagents=1' : '/sessions';
  const r = await bridgeJson<{ ok: boolean; source?: string; total?: number; sessions?: unknown[] }>(
    cfg, 'GET', route,
  );
  const raw = Array.isArray(r.sessions) ? r.sessions : [];
  const sessions: McodeSessionView[] = raw.map((x) => {
    const s = x && typeof x === 'object' ? (x as Record<string, unknown>) : {};
    return {
      sessionId: String(s.sessionId || ''),
      title: s.title ? String(s.title) : null,
      agentName: s.agentName ? String(s.agentName) : null,
      workspaceDir: s.workspaceDir ? String(s.workspaceDir) : null,
      status: String(s.status || ''),
      updatedAt: s.updatedAt === undefined || s.updatedAt === null ? null : Number(s.updatedAt) || 0,
      pinned: s.pinned === true,
      root: s.root === true,
    };
  }).filter((s) => !!s.sessionId);
  return {
    source: String(r.source || 'mcode-desktop'),
    sessions,
    total: Number(r.total) || sessions.length,
  };
}

/**
 * ★ [T-306-mcode] POST /session/send —— 把一条消息推进**已有的桌面根会话**。
 *
 * 桥投递即返回（不等那一轮跑完）；本函数只回投递回执，不读结果、不碰 reporter。
 * 前置校验失败（404 SESSION_NOT_FOUND / 400 SUBAGENT_SESSION / 400 WORKSPACE_MISMATCH /
 * 503 MCODE_UNAVAILABLE）由 `failureFromResponse` 映射成端侧稳定 code。
 */
export async function mcodeSessionSend(
  input: McodeSessionSendInput,
  deps: McodeBridgeDeps = {},
): Promise<McodeActionResult> {
  const cfg = resolveConfig(deps);
  const sessionId = String(input.sessionId || '').trim();
  const text = String(input.text || '').trim();
  if (!sessionId) throw bridgeFailure(MCODE_BRIDGE_ERRORS.session_not_found, 'pc_mcode_session_send 缺 session_id');
  if (!text) throw bridgeFailure(MCODE_BRIDGE_ERRORS.prompt_rejected, 'pc_mcode_session_send 缺 text');
  const body: Record<string, unknown> = { sessionId, text };
  if (input.permission) body.permission = input.permission;
  if (input.timeoutMs !== undefined && input.timeoutMs !== null) body.timeoutMs = input.timeoutMs;
  return await bridgeJson<McodeActionResult>(cfg, 'POST', '/session/send', body);
}

/** 增量读事件（long-poll wait 由调用方控制；这里不传 wait，避免占住同步工具）。 */
export async function mcodeReadEvents(
  workerId: string,
  opts: { sinceSeq?: number; limit?: number } = {},
  deps: McodeBridgeDeps = {},
): Promise<McodeEventsResult> {
  const cfg = resolveConfig(deps);
  const id = String(workerId || '').trim();
  if (!id) throw bridgeFailure(MCODE_BRIDGE_ERRORS.worker_not_found, 'pc_mcode_read 缺 worker_id');
  const params = new URLSearchParams({
    workerId: id,
    sinceSeq: String(Math.max(0, Math.floor(opts.sinceSeq ?? 0))),
    limit: String(Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 100)))),
  });
  const r = await bridgeJson<McodeEventsResult>(cfg, 'GET', `/worker/events?${params.toString()}`);
  return {
    events: Array.isArray(r.events) ? r.events : [],
    nextSeq: Number(r.nextSeq) || 0,
    done: !!r.done,
    status: String(r.status || ''),
    sessionId: r.sessionId ? String(r.sessionId) : null,
    result: r.result && typeof r.result === 'object' ? r.result : null,
    error: r.error && typeof r.error === 'object' ? r.error : null,
  };
}

/** 往同一 worker 的 thread 追加一条消息（不新开 thread）。 */
export async function mcodeSendToWorker(
  workerId: string,
  text: string,
  deps: McodeBridgeDeps = {},
): Promise<McodeActionResult> {
  const cfg = resolveConfig(deps);
  return await bridgeJson<McodeActionResult>(cfg, 'POST', '/worker/send', {
    workerId: String(workerId || ''),
    text: String(text || '').trim(),
  });
}

/**
 * ★ [T-306-mcode] `pc_mcode_append` 的投递通道：fire-and-forget。
 *
 * 与 `mcodeSendToWorker` 打的是**同一条**桥路由 `POST /worker/send` —— 区别在调用方的语义：
 * · `send`：MCode 自己派单后的续轮，端侧有 background pending + 结果订阅（pc_mcode_send 派工路径）；
 * · `append`：纯补充信息投递，**不派工、不建 work_unit、不订阅回报、不等结果**。
 *
 * 本函数只回投递回执（桥的 `{ok:true,queued:true}`），不读 events、不碰 reporter。
 */
export async function mcodeAppendToWorker(
  workerId: string,
  text: string,
  deps: McodeBridgeDeps = {},
): Promise<McodeActionResult> {
  return await mcodeSendToWorker(workerId, text, deps);
}

/** 控制一个 worker：interrupt / close。 */
export async function mcodeControl(
  workerId: string,
  action: 'interrupt' | 'close',
  graceSec?: number | null,
  deps: McodeBridgeDeps = {},
): Promise<McodeActionResult> {
  const cfg = resolveConfig(deps);
  if (action !== 'interrupt' && action !== 'close') {
    throw bridgeFailure(MCODE_BRIDGE_ERRORS.bridge_request_failed, `不支持的 MCode 控制动作: ${action}`);
  }
  return await bridgeJson<McodeActionResult>(
    cfg,
    'POST',
    action === 'interrupt' ? '/worker/interrupt' : '/worker/close',
    {
      workerId: String(workerId || ''),
      ...(action === 'close' && graceSec !== undefined && graceSec !== null ? { graceSec } : {}),
    },
  );
}

/** 把桥失败归一成调用方直接能用的 ClientToolResult.error 文案（**不带 token**）。 */
export function describeMcodeFailure(e: unknown): string {
  if (isBridgeFailure(e)) {
    return `${e.code}: ${e.message}`;
  }
  return `${MCODE_BRIDGE_ERRORS.bridge_request_failed}: ${(e as Error)?.message || 'unknown'}`;
}

/** 给 D3 回传用的失败 code（不含 token）。 */
export function mcodeFailureCode(e: unknown): McodeBridgeErrorCode {
  if (isBridgeFailure(e)) return e.code;
  return MCODE_BRIDGE_ERRORS.bridge_request_failed;
}
