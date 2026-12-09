/**
 * electron/client-tools/mcpProviders.ts —— PC 本地 MCP provider runner
 *
 * ## 为什么需要这个文件
 *
 * 有些第三方 MCP server **必须在用户自己的机器上跑**：
 *   · 依赖本机浏览器 / 本机登录态（小红书点点、公众号后台…）；
 *   · 依赖用户所在网络区域（服务器在海外 ⇒ 国内站点反代/校验过不去）；
 *   · 依赖本机文件、本机串口、本机内网服务。
 *
 * 服务端 `gaclaw.mcp_user_servers` 的 `transport: 'client'` 绑定只负责
 * **注册 / 可见性 / toolHint / toolFilter**；真正的 `tools/call` 由本模块在 PC 上执行。
 *
 * ## 安全边界（务必先读）
 *
 * ⛔ **服务端不下发可执行命令** —— 派单里只有 `providerId + toolName + input`。
 *    command / args / env 一律来自本机 `mcp-providers.json`（用户自己配置/批准）。
 *    ⇒ 服务端即使被拿下，也拿不到「在用户机器上执行任意命令」的能力。
 * ⛔ **provider 必须显式配置且 enabled**；未配置的 providerId 一律拒绝（fail-closed）。
 * ⛔ `toolName` 必须在该 provider 的 `tools/list` 结果里（白名单二次校验）。
 * ⛔ 端侧闸门（`gate.ts` 的 killSwitch / masterEnabled）在调用方 `runRequest` 已判；
 *    本模块只负责「怎么跑」。
 *
 * ## 为什么手写 MCP stdio client
 *
 * PC 仓没有 `@modelcontextprotocol/sdk` 依赖（见 package.json）。
 * MCP stdio 就是「stdin/stdout 每行一条 JSON-RPC」的最小协议
 * ⇒ 跟 `gaclawMcpSetup.ts` 手写最小 server 是同一个取舍：**不为一行协议加一个依赖**。
 *
 * ## 生命周期
 *
 * 子进程按 providerId 常驻复用（扫码登录态、浏览器 context 都在进程内，
 * 每次调用重开会导致登录态丢失）。空闲 `IDLE_MS` 后回收；进程崩了下次调用自动重启。
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { randomUUID } from 'crypto';

/** provider 配置（本机文件，**不经服务端**）。 */
export interface McpProviderConfig {
  /** 可执行文件（绝对路径）。 */
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** 子进程工作目录；缺省用用户 home。 */
  cwd?: string;
  /** 显式关闭后即使服务端派单也拒绝（默认 true）。 */
  enabled?: boolean;
  /** 允许暴露给服务端的工具名白名单；缺省 = 全部允许（但快插安装默认写 []，fail-closed）。 */
  toolAllowlist?: string[];
}

interface ProvidersFile {
  providers?: Record<string, McpProviderConfig>;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** 一个在跑的 MCP provider 子进程的运行时句柄（仅供本模块内部管理）。 */
interface RunningProvider {
  child: ChildProcessWithoutNullStreams;
  /** 请求 id → resolver */
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
  tools: McpToolInfo[];
  ready: Promise<void>;
  lastUsedAt: number;
  buffer: string;
  nextId: number;
}

/** 配置目录（`%APPDATA%/Gacode`），与 gate.ts / deviceClient.ts 同口径。 */
export function mcpConfigDir(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') return app.getPath('userData');
  } catch (_) { /* 单测环境没有 electron */ }
  return process.env.GACODE_USER_DATA_DIR || path.join(os.tmpdir(), 'gacode-client-tools');
}

export function mcpProvidersFile(): string {
  return path.join(mcpConfigDir(), 'mcp-providers.json');
}

/**
 * providerId 合法性（防路径穿越 / JSON 注入 / shell 拼接）。
 * 只允许 `[a-z0-9_-]{1,64}` —— 与本机文件名/日志/白名单键都无关但必须可预测。
 */
export function isValidProviderId(id: string): boolean {
  return typeof id === 'string' && /^[a-z0-9_-]{1,64}$/.test(id);
}

/**
 * 原子写 provider 配置文件（tmp + rename，保持权限）。
 * ⚠️ 只在**确认文件存在且是合法 JSON** 时才写 —— 写坏的文件绝不能覆盖成"成功"。
 */
function writeProvidersFile(parsed: ProvidersFileStrict): void {
  const file = mcpProvidersFile();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

interface ProvidersFileStrict {
  providers: Record<string, McpProviderConfig>;
}

/** 读原始配置（供增删改用）—— 文件坏了**如实抛**，不降级为空表假装成功。 */
function readProvidersStrict(): ProvidersFileStrict {
  const raw = fs.readFileSync(mcpProvidersFile(), 'utf8');
  const parsed = JSON.parse(raw) as ProvidersFile;
  if (!parsed || typeof parsed !== 'object') throw new Error('配置文件不是 JSON 对象');
  if (!parsed.providers || typeof parsed.providers !== 'object') {
    throw new Error('配置文件缺少 providers 对象（拒绝覆盖，避免误删用户配置）');
  }
  return { providers: parsed.providers as Record<string, McpProviderConfig> };
}

/**
 * 安装 / 更新一个 provider（写本机配置，**不启动子进程**）。
 *
 * ⚠️ command/args/env 只来自调用方（用户在本机表单里填的），
 *    ⛔ 绝不接受服务端下发的可执行字段 —— 那是调用方的责任，本函数只写盘。
 * ⚠️ `toolAllowlist` 缺省 = `[]`（fail-closed：不勾选任何工具 ⇒ 服务端一个都调不到）。
 */
export function upsertProvider(providerId: string, config: McpProviderConfig): void {
  if (!isValidProviderId(providerId)) throw new Error(`非法 providerId: ${providerId}`);
  if (!config || typeof config.command !== 'string' || !config.command.trim()) {
    throw new Error('command 不能为空');
  }
  const parsed = readProvidersStrict();
  const clean: McpProviderConfig = {
    command: config.command,
    ...(Array.isArray(config.args) ? { args: config.args.filter((a) => typeof a === 'string') } : {}),
    ...(config.env && typeof config.env === 'object' ? { env: { ...config.env } } : {}),
    ...(typeof config.cwd === 'string' && config.cwd ? { cwd: config.cwd } : {}),
    enabled: config.enabled !== false,
    // ★ fail-closed：缺省 = 不放行任何工具；必须由用户显式勾选。
    toolAllowlist: Array.isArray(config.toolAllowlist)
      ? config.toolAllowlist.filter((t) => typeof t === 'string')
      : [],
  };
  parsed.providers = { ...(parsed.providers || {}), [providerId]: clean };
  writeProvidersFile(parsed);
}

/**
 * 删除一个 provider（写本机配置）。
 * ⚠️ 同时 kill 掉它的常驻子进程 —— 否则用户删了配置，进程还在后台活着。
 * 子进程先停，再写盘（即便写盘失败也不会留下孤儿进程）。
 */
export function removeProvider(providerId: string): void {
  if (!isValidProviderId(providerId)) throw new Error(`非法 providerId: ${providerId}`);
  const parsed = readProvidersStrict();
  if (!Object.prototype.hasOwnProperty.call(parsed.providers, providerId)) {
    throw new Error(`本机未配置 provider: ${providerId}`);
  }
  // —— 先停子进程 ——
  const rp = _running.get(providerId);
  if (rp) {
    _running.delete(providerId);
    for (const p of rp.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`provider ${providerId} 已被卸载`));
    }
    rp.pending.clear();
    try { rp.child.kill(); } catch (_) { /* ignore */ }
  }
  // —— 再写盘 ——
  delete parsed.providers[providerId];
  writeProvidersFile(parsed);
}

/**
 * 把 CDP 端口写进指定 provider 的 env（幂等）。
 *
 * 什么都不做的情况：文件不存在 / 文件损坏 / 该 provider 不存在（用户可能没装这个 MCP）。
 * 只在值真的变了时才写文件：每次启动端口都会变（port=0 由 Chromium 分配），
 * 但没变时不能白白改 mtime。
 *
 * 写文件保持原有权限（tmp + rename，不新建/覆盖式 change mode）。
 */
export function syncProviderCdpPort(providerId: string, port: number): void {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  const file = mcpProvidersFile();
  let parsed: ProvidersFile;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as ProvidersFile;
  } catch (_) {
    return; // 文件不存在 / 坏 ⇒ 静默跳过，不创建
  }
  const cfg = parsed?.providers?.[providerId];
  if (!cfg || typeof cfg !== 'object') return;
  const env = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
  if (env.XHS_CDP_PORT === String(port)) return;
  cfg.env = { ...env, XHS_CDP_PORT: String(port) };

  // 保持其它字段原样，只是整文件重写（JSON 美化格式与现有 gaclawMcpSetup 一致）。
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);

  // 重启正在跑的 provider 子进程，让它读到新 env。
  // 权衡：登录态在进程内（点点扫码后的 cookie / 浏览器 context）。
  //   首次配置时本来就没登录；点点会把 cookie 落盘（~/.claude/tmp/xhs/cookies.json 等），
  //   重启后下次调用从浏览器登录态 / 落盘文件恢复。不重启 ⇒ 端口永远是旧的死端口 ⇒ 功能全废。
  const rp = _running.get(providerId);
  if (rp) {
    _running.delete(providerId);
    for (const p of rp.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`provider ${providerId} 配置变更（CDP 端口），请重试`));
    }
    rp.pending.clear();
    try { rp.child.kill(); } catch (_) { /* ignore */ }
  }
}

const IDLE_MS = 10 * 60 * 1000;
const CALL_TIMEOUT_MS = 180000;

const _running = new Map<string, RunningProvider>();

/** 读本机 provider 配置；文件坏了 ⇒ 空表（不猜，不阻断启动）。 */
export function readProviders(): Record<string, McpProviderConfig> {
  try {
    const raw = fs.readFileSync(mcpProvidersFile(), 'utf8');
    const parsed = JSON.parse(raw) as ProvidersFile;
    const providers = parsed && typeof parsed === 'object' ? parsed.providers : null;
    if (!providers || typeof providers !== 'object') return {};
    return providers as Record<string, McpProviderConfig>;
  } catch (_) {
    return {};
  }
}

/**
 * [T-341 · MCP-3] 给状态面板用的**脱敏**运行状态。
 * ⛔ 刻意不含 `command` / `args` / `env` / `cwd` —— 配置里可能带 API key，
 *    状态面板经 IPC 送渲染层，只能是这些白名单字段。
 */
export interface ProviderRuntimeStatus {
  providerId: string;
  /** 本机配置里有这条 provider。 */
  configured: boolean;
  /** 子进程是否正在跑（跑过一次但已退出 ⇒ false）。 */
  running: boolean;
  /** 进程 PID（跑着时才有）。 */
  pid: number | null;
  /** 上次成功调用时间（epoch ms；没调用过 ⇒ null）。 */
  lastUsedAt: number | null;
  /** 工具白名单条数；没设白名单 ⇒ null。 */
  toolCount: number | null;
}

/**
 * 聚合「配置 + 运行时」快照（只读；⛔ 不改子进程管理逻辑）。
 *
 * ⚠️ 这里**不调用** `listProviderTools()` —— 那个函数会 `ensureProvider()` 起进程
 *    （状态查询必须是纯读，不能在面板刷新时偷偷 spawn 子进程）。
 *    工具数来自已握手完的 `rp.tools.length`：没启动过 ⇒ null。
 * 配置读失败（文件坏/不存在）⇒ readProviders() 返回 {} ⇒ 仍把**在跑的**进程列出来。
 */
export function listProviderStatus(): ProviderRuntimeStatus[] {
  const providers = readProviders();
  const ids = new Set<string>([...Object.keys(providers), ..._running.keys()]);
  const rows: ProviderRuntimeStatus[] = [];
  for (const providerId of ids) {
    const cfg = providers[providerId];
    const rp = _running.get(providerId);
    const running = !!rp && rp.child.exitCode === null && !rp.child.killed;
    rows.push({
      providerId,
      configured: !!cfg,
      running,
      // 进程没了就不报 PID（它已经不属于这个 provider 的运行态）。
      pid: running ? (rp!.child.pid ?? null) : null,
      lastUsedAt: running ? rp!.lastUsedAt : null,
      toolCount: running && rp!.tools.length ? rp!.tools.length : null,
    });
  }
  rows.sort((a, b) => a.providerId.localeCompare(b.providerId));
  return rows;
}

/** 本机是否配了至少一个可用 provider（用于能力声明 `mcp=1`）。 */
export function mcpAvailable(): boolean {
  const providers = readProviders();
  return Object.values(providers).some((p) => p && p.enabled !== false && typeof p.command === 'string' && !!p.command);
}

function writeJsonLine(child: ChildProcessWithoutNullStreams, obj: unknown): void {
  child.stdin.write(JSON.stringify(obj) + '\n');
}

/** 起一个 provider 子进程并完成 initialize 握手。 */
function startProvider(providerId: string, cfg: McpProviderConfig): RunningProvider {
  if (!cfg || typeof cfg.command !== 'string' || !cfg.command.trim()) {
    throw new Error(`provider ${providerId} 未配置 command`);
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
      cwd: cfg.cwd || os.homedir(),
      env: { ...process.env, ...(cfg.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    throw new Error(`provider ${providerId} 启动失败：${(e as Error).message}`);
  }

  const rp: RunningProvider = {
    child,
    pending: new Map(),
    tools: [],
    ready: Promise.resolve(),
    lastUsedAt: Date.now(),
    buffer: '',
    nextId: 1,
  };

  const failAll = (err: Error) => {
    for (const [, p] of rp.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    rp.pending.clear();
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    rp.buffer += chunk;
    let idx: number;
    while ((idx = rp.buffer.indexOf('\n')) >= 0) {
      const line = rp.buffer.slice(0, idx).trim();
      rp.buffer = rp.buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && typeof msg.id === 'number' && rp.pending.has(msg.id)) {
        const p = rp.pending.get(msg.id)!;
        rp.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => {
    // 只记日志，不当作协议错误：很多 MCP server 会往 stderr 打诊断信息。
    console.warn(`[client-tools/mcp:${providerId}] stderr:`, d.trim().slice(0, 500));
  });
  child.on('exit', (code) => {
    failAll(new Error(`provider ${providerId} 进程退出（code=${code}）`));
    if (_running.get(providerId) === rp) _running.delete(providerId);
  });
  child.on('error', (e) => {
    failAll(e instanceof Error ? e : new Error(String(e)));
    if (_running.get(providerId) === rp) _running.delete(providerId);
  });

  const request = (method: string, params?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<any> =>
    requestOn(rp, providerId, method, params, timeoutMs);

  rp.ready = (async () => {
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gacode-pc', version: '1' },
    }, 30000);
    writeJsonLine(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
    const listed = await request('tools/list', {}, 30000);
    rp.tools = Array.isArray(listed?.tools) ? listed.tools : [];
  })();

  return rp;
}

/** 对 runner 发一条 JSON-RPC 请求（所有调用都走这里）。 */
function requestOn(
  rp: RunningProvider,
  providerId: string,
  method: string,
  params?: unknown,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<any> {
  const id = rp.nextId++;
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      rp.pending.delete(id);
      reject(new Error(`provider ${providerId} ${method} 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    rp.pending.set(id, { resolve, reject, timer });
    writeJsonLine(rp.child, { jsonrpc: '2.0', id, method, params: params ?? {} });
  });
}

/** 取（或启动）provider。 */
async function ensureProvider(providerId: string, cfg: McpProviderConfig): Promise<RunningProvider> {
  let rp = _running.get(providerId);
  if (rp && rp.child.exitCode === null && !rp.child.killed) {
    await rp.ready;
    rp.lastUsedAt = Date.now();
    return rp;
  }
  rp = startProvider(providerId, cfg);
  _running.set(providerId, rp);
  await rp.ready;
  return rp;
}

/** 回收空闲 provider 进程（调用方可定期调；也可不调，进程随 app 退出）。 */
export function reapIdleProviders(now = Date.now()): void {
  for (const [id, rp] of _running) {
    if (now - rp.lastUsedAt > IDLE_MS) {
      try { rp.child.kill(); } catch (_) { /* ignore */ }
      _running.delete(id);
    }
  }
}

/** app 退出时统一收干净（避免孤儿进程）。 */
export function shutdownProviders(): void {
  for (const [id, rp] of _running) {
    try { rp.child.kill(); } catch (_) { /* ignore */ }
    _running.delete(id);
  }
}

/**
 * 执行一次端侧 MCP 工具调用。
 *
 * @param providerId 本机配置里的 provider 名（**不是**服务端 serverName）
 * @param toolName   MCP 工具名（必须在该 provider 的 tools/list 里）
 * @param input      工具入参
 * @returns MCP `tools/call` 的结果（原样返回，由服务端折叠）
 */
export async function callMcpTool(
  providerId: string,
  toolName: string,
  input: Record<string, unknown> | null,
): Promise<{ content: unknown[]; isError: boolean; raw?: unknown }> {
  const providers = readProviders();
  const cfg = providers[providerId];
  if (!cfg) {
    throw new Error(`本机未配置 MCP provider: ${providerId}（${mcpProvidersFile()}）`);
  }
  if (cfg.enabled === false) {
    throw new Error(`本机 MCP provider ${providerId} 已禁用`);
  }
  const allow = Array.isArray(cfg.toolAllowlist) && cfg.toolAllowlist.length ? new Set(cfg.toolAllowlist) : null;
  if (allow && !allow.has(toolName)) {
    throw new Error(`provider ${providerId} 的工具白名单不含 ${toolName}`);
  }

  const rp = await ensureProvider(providerId, cfg);
  if (!rp.tools.some((t) => t && t.name === toolName)) {
    throw new Error(
      `provider ${providerId} 没有工具 ${toolName}（可用：${rp.tools.map((t) => t.name).join(', ') || '无'}）`,
    );
  }

  const result = await requestOn(rp, providerId, 'tools/call', { name: toolName, arguments: input || {} }, CALL_TIMEOUT_MS);
  rp.lastUsedAt = Date.now();
  const content = Array.isArray(result?.content) ? result.content : [];
  return { content, isError: result?.isError === true, raw: result };
}

/** 列出某个 provider 的工具（管理界面 / 调试用）。 */
export async function listProviderTools(providerId: string): Promise<McpToolInfo[]> {
  const providers = readProviders();
  const cfg = providers[providerId];
  if (!cfg) throw new Error(`本机未配置 MCP provider: ${providerId}`);
  const rp = await ensureProvider(providerId, cfg);
  return rp.tools;
}

/** 调试用：生成一个 uuid（避免调用方各自 crypto 导入）。 */
export function newRequestId(): string {
  return randomUUID();
}
