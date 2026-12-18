/**
 * electron/client-tools/mcpRiskGuard.ts —— 小红书点点（xhs-dots）端侧 P0 风控护栏
 *
 * ## 为什么只有 xhs-dots 走这个 guard
 *
 * 其它本地 MCP provider 保持原行为，不受影响。风控策略是**按 provider 绑定的**，
 * 不是通用限流器 —— 用错对象会把用户的其它工具一起卡死。
 *
 * ## 设计原则（务必先读）
 *
 * ⛔ 不做「偷偷自动化绕过风控」：不伪装真人、不改 UA/fingerprint、不做代理轮换、
 *    不做多账号/cookie 池。这里只是**保守地少发请求**，并且遇到风险信号立刻停手。
 * ✅ 用户显式触发 → 本地串行 → 低频 → 遇验证码/风控立即交还真人处理。
 *
 * ## 护栏清单（P0）
 *
 *   1. 全局串行：同一台 PC 上同时只允许一个 xhs-dots 调用；排队有上限，超时拒绝。
 *   2. 冷却分组（同组任意两次**发起**都要隔够时间，不能换工具名绕）：
 *      `xhs_ask` 10s；`xhs_login` + `xhs_login_status` 共用 30s；
 *      `xhs_history` / `xhs_sessions` / `xhs_cookie` / `xhs_logout` 共用 5s；未知工具 5s。
 *   3. 全局最小间隔：任意两次 xhs-dots 调用之间至少 1s。
 *   4. 限额：`xhs_ask` 每小时 20 / 每天 60；其它工具每小时 60 / 每天 200。
 *   5. 风险熔断：返回内容**或 provider 抛出的异常**里出现风险信号
 *      ⇒ 进入冷却（5min → 10min → 最高 30min），期间**所有** xhs-dots 调用直接拒绝。
 *
 * ## 风险信号怎么匹配（防误熔断）
 *
 * 状态码 **必须有 HTTP/状态上下文**才算信号：`HTTP 429` / `status: 461` / `status=429` /
 * `"code":429` / `状态码 471` / `响应 471` …；**裸数字一律不命中** —— 否则点点回答正文里
 * 一句「429 人点赞」「耗时 471s」就会白熔断 5 分钟。
 * `blocked` 同样只在 `blocked by security|verification|risk` 这类上下文命中。
 *
 * ## 状态持久化（重启不能洗白）
 *
 * 熔断 / 限额 / 冷却状态落本机 `<userData>/xhs-risk-guard-state.json`：
 * 只存时间戳与计数，**绝对不存** cookie / token / 工具入参 / 返回正文。
 * 状态文件读不出来或损坏 ⇒ **拒绝** xhs-dots 调用（fail closed），不放行。
 *
 * ## fail-closed
 *
 * guard 自身（读时钟 / 排队 / 计数 / 读写状态 / 写日志）一旦抛错 ⇒ **拒绝**这次 xhs-dots
 * 调用，绝不因为「护栏坏了」而放行。provider 自身的报错原样上抛，不被本模块吞掉或改写
 * （但会先扫一遍风险信号，命中照样熔断）。
 *
 * ## 日志边界
 *
 * 风险事件只落**本机**日志（`<userData>/xhs-risk-events.log`），不上传服务端；
 * 只记 providerId / toolName / 命中类型 / 状态码 / 时间，不记 cookie / token / 工具入参 /
 * 返回正文。
 */

import * as fs from 'fs';
import * as path from 'path';
import { mcpConfigDir } from './mcpProviders.ts';

/** 唯一受保护的 provider。其它 provider 一律原样放行。 */
export const XHS_PROVIDER_ID = 'xhs-dots';

/** MCP `tools/call` 的最小结果形状（与 `callMcpTool` 一致）。 */
export interface GuardedMcpResult {
  content: unknown[];
  isError: boolean;
  raw?: unknown;
}

/** guard 可注入的依赖（单测用纯替身，不起 Electron / 不 sleep 真实时间）。 */
export interface XhsRiskGuardDeps {
  /** 当前毫秒时间戳。 */
  now?: () => number;
  /** 等待实现（排队轮询用）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 风险事件落盘（只收脱敏字段）。 */
  logRisk?: (entry: XhsRiskLogEntry) => void;
  /** 状态文件路径；缺省 `<userData>/xhs-risk-guard-state.json`。 */
  stateFile?: string;
}

/** 脱敏后的风险事件 —— 字段是白名单，不含正文/入参/凭据。 */
export interface XhsRiskLogEntry {
  providerId: string;
  toolName: string;
  /** 命中的类型（人类可读，不含原始返回文本）。 */
  kind: string;
  /** 命中的 HTTP 状态码（429 / 461 / 471），没命中为 null。 */
  status: number | null;
  /** 连续第几次命中风控（决定冷却时长）。 */
  strike: number;
  /** 本次冷却秒数。 */
  cooldownSec: number;
  /** 事件时间（ISO）。 */
  at: string;
}

/** guard 主动拒绝时抛这个错（区别于 provider 自身的报错）。 */
export class XhsRiskGuardError extends Error {
  readonly code = 'XHS_RISK_GUARD_REJECTED';
  constructor(message: string) {
    super(message);
    this.name = 'XhsRiskGuardError';
  }
}

// ── 策略常量（保守初值；需要放松时改这里，不在调用点散落魔数）──────────────

export const XHS_GLOBAL_MIN_INTERVAL_MS = 1_000;
export const XHS_QUEUE_POLL_MS = 25;
export const XHS_QUEUE_TIMEOUT_MS = 10_000;

/** 冷却分组 —— 同组内任意两次**发起**都要隔够时间（防止换着工具名轮询）。 */
export const XHS_COOLDOWN_GROUP_MS: Record<string, number> = {
  ask: 10_000,
  login: 30_000,
  misc: 5_000,
};
/** 工具 → 冷却分组。未知工具按 misc（5s）兜底。 */
export const XHS_TOOL_COOLDOWN_GROUP: Record<string, string> = {
  xhs_ask: 'ask',
  // 登录 + 查登录态是同一个「探测风暴」面 ⇒ 共用 30s，不能互相绕。
  xhs_login: 'login',
  xhs_login_status: 'login',
  xhs_history: 'misc',
  xhs_sessions: 'misc',
  xhs_cookie: 'misc',
  xhs_logout: 'misc',
};
/** 未知工具的兜底冷却分组。 */
export const XHS_DEFAULT_COOLDOWN_GROUP = 'misc';

/** 限额：`xhs_ask` 单独一档，其余共用一档。 */
export const XHS_ASK_HOURLY_LIMIT = 20;
export const XHS_ASK_DAILY_LIMIT = 60;
export const XHS_OTHER_HOURLY_LIMIT = 60;
export const XHS_OTHER_DAILY_LIMIT = 200;

export const XHS_HOUR_MS = 60 * 60 * 1000;
export const XHS_DAY_MS = 24 * XHS_HOUR_MS;

/** 熔断冷却：首次 5min，再次 10min，封顶 30min。 */
export const XHS_FUSE_FIRST_MS = 5 * 60 * 1000;
export const XHS_FUSE_MAX_MS = 30 * 60 * 1000;

/** 熔断期间给用户/模型看的话。 */
export const XHS_FUSE_MESSAGE =
  '检测到小红书安全验证/风控，已暂停，请在内置浏览器里由本人处理。'
  + '冷却结束后再由本人确认重试。';

// ── 风险信号 ───────────────────────────────────────────────────────────────

/**
 * 状态码前面的**上下文**词。状态码必须紧跟这类词（中间只允许空格 / 引号 / `:` / `=`），
 * 否则「429 人点赞」这种正文里的裸数字会被误判成风控。
 */
const STATUS_CONTEXT =
  '(?:http(?:\\s*\\/\\s*\\d(?:\\.\\d)?)?|status(?:\\s+code)?|code|状态码|响应码|返回码|错误码|响应)';

function statusCodePattern(code: number): RegExp {
  return new RegExp(`${STATUS_CONTEXT}\\s*["']?\\s*[:=]?\\s*["']?\\s*${code}\\b`, 'i');
}

/** 工具入参/返回正文/异常文本里一旦出现就熔断的信号。 */
export interface XhsRiskPattern {
  kind: string;
  re: RegExp;
  /** 命中后要记的状态码（可空）。 */
  status?: number;
}
const XHS_RISK_PATTERNS: XhsRiskPattern[] = [
  { kind: 'http_429', re: statusCodePattern(429), status: 429 },
  { kind: 'http_461', re: statusCodePattern(461), status: 461 },
  { kind: 'http_471', re: statusCodePattern(471), status: 471 },
  // 具体的放前面：website-login/captcha 同时含 captcha，要按更具体的记。
  { kind: 'website_login_captcha', re: /website-login\/captcha/i },
  { kind: 'captcha', re: /captcha/i },
  { kind: 'verifyuuid', re: /verifyuuid/i },
  { kind: 'verifytype', re: /verifytype/i },
  { kind: '验证码', re: /验证码/ },
  { kind: '风控', re: /风控/ },
  { kind: '安全验证', re: /安全验证/ },
  { kind: 'risk_control', re: /risk[\s_-]?control/i },
  // 裸 blocked 不算（正文里「被 blocked 的词」之类不该熔断）——只认安全/验证/风控上下文。
  { kind: 'blocked', re: /\bblocked\s+by\s+(?:security|verification|risk)\b/i },
];

/** 扫文本找风险信号；返回第一个命中项或 null。 */
export function detectXhsRisk(text: string): XhsRiskPattern | null {
  if (!text) return null;
  for (const p of XHS_RISK_PATTERNS) {
    if (p.re.test(text)) return p;
  }
  return null;
}

/**
 * 把任意形状（content 数组 / raw / 嵌套对象）压成可扫描的文本。
 * 只用于**内存里匹配**，不落日志、不落状态文件。
 */
function flattenForScan(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 6 || value === null || value === undefined) return out;
  if (typeof value === 'string') { out.push(value); return out; }
  if (typeof value === 'number' || typeof value === 'boolean') { out.push(String(value)); return out; }
  if (Array.isArray(value)) {
    for (const v of value) flattenForScan(v, depth + 1, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) flattenForScan(v, depth + 1, out);
    return out;
  }
  return out;
}

/** 在一次 MCP 结果里找风险信号。 */
export function scanXhsResultForRisk(result: GuardedMcpResult): XhsRiskPattern | null {
  return detectXhsRisk(flattenForScan([result.content, result.raw]).join('\n'));
}

/** provider 抛错时能拿来扫的文本：message + stack 片段（不落日志）。 */
export function scanXhsErrorForRisk(err: unknown): XhsRiskPattern | null {
  if (err instanceof Error) return detectXhsRisk([err.message, err.stack || ''].join('\n'));
  return detectXhsRisk(String(err));
}

// ── 状态文件 ───────────────────────────────────────────────────────────────

export const XHS_GUARD_STATE_VERSION = 1;
export const XHS_GUARD_STATE_FILE = 'xhs-risk-guard-state.json';
export const XHS_RISK_LOG_FILE = 'xhs-risk-events.log';

export interface XhsGuardCounters {
  hourStart: number;
  hourCount: number;
  dayStart: number;
  dayCount: number;
}

/** 落盘的状态：只有时间戳与计数，没有任何正文 / 入参 / 凭据。 */
export interface XhsGuardState {
  version: number;
  /** 熔断截止时间（ms）。 */
  fuseUntil: number;
  /** 连续命中风控次数。 */
  riskStrikes: number;
  /** 上一次发起调用的时间（全局最小间隔）。 */
  lastCallAt: number;
  /** 各冷却分组上一次发起时间。 */
  lastGroupAt: Record<string, number>;
  /** 限额桶：`xhs_ask` 一档，其余一档。 */
  counters: Record<string, XhsGuardCounters>;
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isCounters(v: unknown): v is XhsGuardCounters {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const c = v as Record<string, unknown>;
  return isCount(c.hourStart) && isCount(c.hourCount) && Number.isInteger(c.hourCount)
    && isCount(c.dayStart) && isCount(c.dayCount) && Number.isInteger(c.dayCount);
}

/**
 * 解析状态文件内容；形状不对就抛 —— 调用方按 fail-closed 拒绝调用。
 * 返回的是**按白名单重建**的对象：文件里混进来的任何额外字段都不会被写回去。
 */
export function parseXhsGuardState(raw: string): XhsGuardState {
  const obj = JSON.parse(raw) as unknown;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('不是对象');
  const o = obj as Record<string, unknown>;
  if (o.version !== XHS_GUARD_STATE_VERSION) throw new Error(`版本不认识（${String(o.version)}）`);
  if (!isCount(o.fuseUntil)) throw new Error('fuseUntil 非法');
  if (!isCount(o.riskStrikes) || !Number.isInteger(o.riskStrikes)) throw new Error('riskStrikes 非法');
  if (!isCount(o.lastCallAt)) throw new Error('lastCallAt 非法');
  if (!o.lastGroupAt || typeof o.lastGroupAt !== 'object' || Array.isArray(o.lastGroupAt)) {
    throw new Error('lastGroupAt 非法');
  }
  if (!o.counters || typeof o.counters !== 'object' || Array.isArray(o.counters)) {
    throw new Error('counters 非法');
  }

  const lastGroupAt: Record<string, number> = {};
  for (const [k, v] of Object.entries(o.lastGroupAt as Record<string, unknown>)) {
    if (!isCount(v)) throw new Error(`lastGroupAt.${k} 非法`);
    lastGroupAt[k] = v;
  }
  const counters: Record<string, XhsGuardCounters> = {};
  for (const [k, v] of Object.entries(o.counters as Record<string, unknown>)) {
    if (!isCounters(v)) throw new Error(`counters.${k} 非法`);
    counters[k] = { hourStart: v.hourStart, hourCount: v.hourCount, dayStart: v.dayStart, dayCount: v.dayCount };
  }
  return {
    version: XHS_GUARD_STATE_VERSION,
    fuseUntil: o.fuseUntil,
    riskStrikes: o.riskStrikes,
    lastCallAt: o.lastCallAt,
    lastGroupAt,
    counters,
  };
}

function defaultNow(): number {
  return Date.now();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, Math.max(1, ms)); });
}

/** 默认状态文件路径：`<userData>/xhs-risk-guard-state.json`（懒解析，别在模块加载时碰 electron）。 */
export function defaultXhsGuardStateFile(): string {
  return path.join(mcpConfigDir(), XHS_GUARD_STATE_FILE);
}

/** 风险事件默认落盘：`<userData>/xhs-risk-events.log`，一行一条 JSON。 */
export function defaultXhsRiskLog(entry: XhsRiskLogEntry): void {
  try {
    const dir = mcpConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, XHS_RISK_LOG_FILE), JSON.stringify(entry) + '\n', 'utf8');
  } catch (_) {
    /* 写不了日志不能放行 —— 调用方把 logRisk 异常当 fail-closed 处理 */
    throw new Error('写入 xhs 风险事件日志失败');
  }
}

/**
 * `pcMcpCall` 的失败文案。
 *
 * 护栏拒绝（等 30 秒 / 熔断中）和 provider 故障（工具坏了）必须能一眼分开 ——
 * 否则模型分不清「等一下再来」还是「这条路坏了要换」。
 */
export function mcpCallErrorText(e: unknown): string {
  if (e instanceof XhsRiskGuardError) return `风控护栏拒绝：${e.message}`;
  return `端侧 MCP 调用失败：${(e as Error)?.message || String(e)}`;
}

// ── guard 实例 ─────────────────────────────────────────────────────────────

/**
 * 一个独立的 guard 实例（单测每个用例各建一个，互不串状态）。
 * 生产环境用模块级单例 `withXhsRiskGuard`。
 */
export function createXhsRiskGuard(rawDeps: XhsRiskGuardDeps = {}) {
  const now = rawDeps.now ?? defaultNow;
  const sleep = rawDeps.sleep ?? defaultSleep;
  const logRisk = rawDeps.logRisk ?? defaultXhsRiskLog;
  let stateFile = rawDeps.stateFile ?? null;

  /** 当前是否有人占着执行槽。 */
  let busy = false;
  /** 状态：首次 guarded 调用时从磁盘读回，之后内存为准、每次变更立即落盘。 */
  let state: XhsGuardState | null = null;

  function resolveStateFile(): string {
    if (!stateFile) stateFile = defaultXhsGuardStateFile();
    return stateFile;
  }

  function freshState(): XhsGuardState {
    return {
      version: XHS_GUARD_STATE_VERSION,
      fuseUntil: 0,
      riskStrikes: 0,
      lastCallAt: 0,
      lastGroupAt: {},
      counters: {},
    };
  }

  /** 读状态文件。读不出来 / 损坏 ⇒ 抛 guard 错（调用方拒绝，不放行）。 */
  function loadState(): XhsGuardState {
    if (state) return state;
    const file = resolveStateFile();
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        state = freshState();
        return state;
      }
      throw new XhsRiskGuardError(
        `xhs-dots 风控护栏状态文件读不出来，已拒绝调用：${file}（${(e as Error)?.message || String(e)}）`,
      );
    }
    try {
      state = parseXhsGuardState(raw);
    } catch (e) {
      // 不覆盖坏文件（那会洗白熔断）—— 留给用户本人看过再删。
      throw new XhsRiskGuardError(
        `xhs-dots 风控护栏状态文件损坏，已拒绝调用：${file}（${(e as Error)?.message || String(e)}）。`
        + '请本人确认后删除该文件再重试。',
      );
    }
    return state;
  }

  /** 原子写状态文件（tmp + rename）。写不进去 ⇒ 抛 guard 错（fail closed）。 */
  function saveState(): void {
    if (!state) return;
    const file = resolveStateFile();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) {
      throw new XhsRiskGuardError(
        `xhs-dots 风控护栏状态写不进去，已拒绝调用：${file}（${(e as Error)?.message || String(e)}）`,
      );
    }
  }

  function bucket(toolName: string): string {
    return toolName === 'xhs_ask' ? 'xhs_ask' : 'other';
  }

  function limits(toolName: string): { hourly: number; daily: number } {
    return toolName === 'xhs_ask'
      ? { hourly: XHS_ASK_HOURLY_LIMIT, daily: XHS_ASK_DAILY_LIMIT }
      : { hourly: XHS_OTHER_HOURLY_LIMIT, daily: XHS_OTHER_DAILY_LIMIT };
  }

  function cooldownGroup(toolName: string): string {
    return XHS_TOOL_COOLDOWN_GROUP[toolName] ?? XHS_DEFAULT_COOLDOWN_GROUP;
  }

  function countersFor(s: XhsGuardState, key: string, t: number): XhsGuardCounters {
    let c = s.counters[key];
    if (!c) {
      c = { hourStart: t, hourCount: 0, dayStart: t, dayCount: 0 };
      s.counters[key] = c;
      return c;
    }
    if (t - c.hourStart >= XHS_HOUR_MS) { c.hourStart = t; c.hourCount = 0; }
    if (t - c.dayStart >= XHS_DAY_MS) { c.dayStart = t; c.dayCount = 0; }
    return c;
  }

  function assertFuseClear(s: XhsGuardState, t: number): void {
    if (t < s.fuseUntil) {
      const left = Math.ceil((s.fuseUntil - t) / 1000);
      throw new XhsRiskGuardError(`${XHS_FUSE_MESSAGE}（剩余约 ${left}s）`);
    }
  }

  function assertCooldown(s: XhsGuardState, toolName: string, t: number): void {
    const sinceGlobal = t - s.lastCallAt;
    if (s.lastCallAt > 0 && sinceGlobal < XHS_GLOBAL_MIN_INTERVAL_MS) {
      const wait = Math.ceil((XHS_GLOBAL_MIN_INTERVAL_MS - sinceGlobal) / 1000);
      throw new XhsRiskGuardError(
        `xhs-dots 调用太频繁：任意两次调用至少间隔 ${XHS_GLOBAL_MIN_INTERVAL_MS / 1000}s，请 ${wait}s 后由本人确认重试。`,
      );
    }
    const group = cooldownGroup(toolName);
    const last = s.lastGroupAt[group];
    const need = XHS_COOLDOWN_GROUP_MS[group];
    if (last !== undefined && t - last < need) {
      const wait = Math.ceil((need - (t - last)) / 1000);
      throw new XhsRiskGuardError(
        `xhs-dots 的 ${toolName} 冷却中：同一类调用（${group}）两次发起至少间隔 ${need / 1000}s，`
        + `请 ${wait}s 后由本人确认重试。`,
      );
    }
  }

  function assertQuota(s: XhsGuardState, toolName: string, t: number): void {
    const c = countersFor(s, bucket(toolName), t);
    const lim = limits(toolName);
    if (c.hourCount >= lim.hourly) {
      throw new XhsRiskGuardError(
        `xhs-dots 调用已达本小时上限（${lim.hourly} 次/小时），请稍后由本人确认重试。`,
      );
    }
    if (c.dayCount >= lim.daily) {
      throw new XhsRiskGuardError(
        `xhs-dots 调用已达今日上限（${lim.daily} 次/天），请明日由本人确认重试。`,
      );
    }
  }

  /** 记账并**立刻落盘**：先落盘再发请求，重启也洗不掉这次消耗。 */
  function commitAdmission(s: XhsGuardState, toolName: string, t: number): void {
    s.lastCallAt = t;
    s.lastGroupAt[cooldownGroup(toolName)] = t;
    const c = countersFor(s, bucket(toolName), t);
    c.hourCount += 1;
    c.dayCount += 1;
    saveState();
  }

  async function acquireSlot(): Promise<void> {
    const deadline = now() + XHS_QUEUE_TIMEOUT_MS;
    while (busy) {
      if (now() >= deadline) {
        throw new XhsRiskGuardError(
          `xhs-dots 正在执行上一次调用，排队超过 ${XHS_QUEUE_TIMEOUT_MS / 1000}s 仍未轮到，已拒绝本次调用。`,
        );
      }
      await sleep(XHS_QUEUE_POLL_MS);
    }
    busy = true;
  }

  /** 命中风控：strike+1 → 冷却 5/10/…/30min → 先落状态再落日志（状态是安全关键）。 */
  function tripFuse(s: XhsGuardState, toolName: string, hit: XhsRiskPattern, t: number): void {
    s.riskStrikes += 1;
    const cooldownMs = Math.min(XHS_FUSE_FIRST_MS * 2 ** (s.riskStrikes - 1), XHS_FUSE_MAX_MS);
    s.fuseUntil = Math.max(s.fuseUntil, t + cooldownMs);
    saveState();
    logRisk({
      providerId: XHS_PROVIDER_ID,
      toolName,
      kind: hit.kind,
      status: hit.status ?? null,
      strike: s.riskStrikes,
      cooldownSec: Math.round(cooldownMs / 1000),
      at: new Date(t).toISOString(),
    });
  }

  /**
   * 包住一次 MCP 调用。
   *
   * @param providerId 本机 provider 名；不是 xhs-dots ⇒ 原样 `invoke()`。
   * @param toolName   MCP 工具名。
   * @param invoke     真正发请求的函数。
   */
  async function guard(
    providerId: string,
    toolName: string,
    invoke: () => Promise<GuardedMcpResult>,
  ): Promise<GuardedMcpResult> {
    if (providerId !== XHS_PROVIDER_ID) return invoke();

    let phase: 'guard' | 'invoke' = 'guard';
    let holdsSlot = false;
    try {
      await acquireSlot();
      holdsSlot = true;

      const s = loadState();
      const t = now();
      assertFuseClear(s, t);
      assertCooldown(s, toolName, t);
      assertQuota(s, toolName, t);
      commitAdmission(s, toolName, t);

      phase = 'invoke';
      let result: GuardedMcpResult;
      try {
        result = await invoke();
      } catch (err) {
        // provider 抛错也可能是风控信号（传输层 / 子进程崩溃带出 captcha、HTTP 429）。
        // 命中就熔断 + 落日志；熔断本身写不进去也不改写 provider 的原错误。
        const hit = scanXhsErrorForRisk(err);
        if (hit) {
          try { tripFuse(s, toolName, hit, now()); } catch (_) { /* 内存里已熔断；原错误优先 */ }
        }
        throw err;
      }
      phase = 'guard';

      const hit = scanXhsResultForRisk(result);
      if (hit) {
        tripFuse(s, toolName, hit, now());
        return {
          ...result,
          isError: true,
          content: [{ type: 'text', text: XHS_FUSE_MESSAGE }, ...result.content],
        };
      }
      // 一次干净的调用 ⇒ 连续风控计数归零（下次再命中重新从 5min 起算）。
      if (s.riskStrikes !== 0) {
        s.riskStrikes = 0;
        saveState();
      }
      return result;
    } catch (e) {
      // provider 自己的报错原样上抛，不改写、不吞。
      if (phase === 'invoke') throw e;
      if (e instanceof XhsRiskGuardError) throw e;
      // guard 自身坏了 ⇒ fail closed，绝不放行。
      throw new XhsRiskGuardError(
        `xhs-dots 风控护栏内部异常，已拒绝本次调用：${(e as Error)?.message || String(e)}`,
      );
    } finally {
      if (holdsSlot) busy = false;
    }
  }

  return { guard };
}

/** 生产用单例（同一台 PC 全局共享一份状态）。 */
const defaultGuard = createXhsRiskGuard();

/**
 * 生产入口：把 `callMcpTool` 包一层。
 * 非 xhs-dots provider 完全不受影响。
 */
export function withXhsRiskGuard(
  providerId: string,
  toolName: string,
  invoke: () => Promise<GuardedMcpResult>,
): Promise<GuardedMcpResult> {
  return defaultGuard.guard(providerId, toolName, invoke);
}
