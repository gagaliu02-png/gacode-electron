/**
 * electron/browser-views.ts —— BrowserView 生命周期**唯一出口**（T-027-d0ck）
 *
 * [2026-11-17 · T-027-d0ck] PC 浏览器统一：agent 的 BrowserView **停靠**到
 * `/browser` 页的 tab 内容区（而不是铺满整个窗口、盖住 React UI）。
 *
 * ## 为什么要有这个文件
 *
 * 订正 31 之前，BrowserView 的每个动作（new / addBrowserView / setTopBrowserView /
 * setBounds / removeBrowserView / destroy）都散写在 `main.ts` 里 ⇒ 将来要迁到
 * `WebContentsView`（Electron 32 起的正式 API）时，语义要改一大片。
 * 本文件把这些动作收成**一个出口** ⇒ 迁移面缩到一个文件。
 *
 * ## 三条铁律
 *
 * 1. ⛔ **隐藏 tab 不能缩尺寸** ——
 *    `BrowserView` 的 bounds 就是 guest 的**视口尺寸** ⇒ 缩到 0×0 会让页面重排
 *    （响应式站变形）且 `innerWidth/innerHeight` 变 0 ⇒ 我们自己的「视口边界校验」
 *    （`browser.ts` 的 `@x,y` 屏幕外拒绝）会把所有点击都判成屏幕外。
 *    ⇒ 隐藏 = **移出可视区但保持尺寸**（`parkBounds`）。
 * 2. ⛔ **停靠矩形只由渲染层上报** ——
 *    主进程对 React 侧栏（256px）、tab 条、地址栏**完全无感知** ⇒ 只拿得到裸窗口矩形
 *    ⇒ 一开就盖满。⇒ `/browser` 页的内容区用 `gacode:report-browser-rect` 上报
 *    自己的 `getBoundingClientRect()` ⇒ 主进程**重放**最后一次上报的矩形。
 * 3. ⛔ 本文件**只 `import type` electron**（没有运行时 import）⇒
 *    `node --test` 能直接加载 ⇒ 几何 / 生命周期逻辑可单测（不装 electron 也能跑）。
 *
 * ## scope（作用域）隔离（T-339）
 *
 * 订正 T-339 之前：整个池是**一张全局表 + 一个全局停靠矩形** ⇒
 *   ① A 会话开的浏览器在 B 会话也能看到（串台）；
 *   ② 侧边栏面板和 `/browser` 抽屉共用同一批 tab；
 *   ③ 任何一个 scope 上报矩形都会把所有 tab 挪到同一处（互相抢位置）；
 *   ④ 关面板不会销毁 tab。
 *
 * ⇒ 每条 tab 带 `scope`（`session:<chatId>` / `drawer`），停靠矩形**按 scope 分表**
 *   （`contentRects: Map<scope, DockRect>`）⇒ 各 scope 的 tab 只受自己那份矩形影响。
 *   ⚠️ `contentRect = null` 只**停泊该 scope** 的 tab，不再 `parkAll()`（那会误伤别的 scope）。
 *   ⚠️ 没有该 scope 的矩形 ⇒ **停泊不 dock**（绝不兜底成整个窗口 —— 铁律 2）。
 */

import type { BrowserView } from 'electron';

// ===========================================================================
// 停靠矩形（dock rect）
// ===========================================================================

/** BrowserView 的落位矩形（与 Electron 的 `Rectangle` 结构兼容）。 */
export interface DockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 停泊（park）时往左移出的距离。
 *
 * ⛔ 不是 0 —— 移出可视区但**保持尺寸**（铁律 1）。留 200px 余量避免刚好卡在边界上
 * 被系统当成"还在屏幕内"。
 */
export const PARK_MARGIN = 200;

/** 矩形是不是一个合法的停靠矩形（尺寸必须为正）。 */
export function isDockRect(value: unknown): value is DockRect {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.x === 'number' && Number.isFinite(r.x) &&
    typeof r.y === 'number' && Number.isFinite(r.y) &&
    typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0 &&
    typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0
  );
}

/**
 * 归一化渲染层上报的矩形。
 *
 * ⛔ 不合法 ⇒ 返回 `null`（调用方**如实说**"矩形不合法"，不许猜一个默认值糊弄）。
 */
export function normalizeDockRect(raw: unknown): DockRect | null {
  if (!isDockRect(raw)) return null;
  const r = raw as DockRect;
  return {
    x: Math.round(r.x),
    y: Math.round(r.y),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

/**
 * 停泊矩形：**移出可视区，尺寸保持不变**（铁律 1）。
 *
 * 移左边（x 为负）而不是缩到 0 ⇒ guest 的 `innerWidth/innerHeight` 不变
 * ⇒ 页面不重排、我们的视口校验也不误判。
 */
export function parkBounds(rect: DockRect): DockRect {
  return {
    x: -(rect.width + PARK_MARGIN),
    y: rect.y,
    width: rect.width,
    height: rect.height,
  };
}

/** 两个矩形是否等价（用于「变了才 setBounds」，少一次重排）。 */
export function rectsEqual(a: DockRect | null, b: DockRect | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// ===========================================================================
// scope（作用域）
// ===========================================================================

/**
 * 默认 scope —— `/browser` 抽屉。
 *
 * ⛔ **老调用方 / `/browser` 路由不传 scope ⇒ 落在 `'drawer'`**（向后兼容）。
 */
export const DEFAULT_SCOPE = 'drawer';

/**
 * ★ [T-338 Step6 · 2026-12-08 用户拍板] 浏览器 tab 的**持久化分区名**。
 *
 * `persist:` 前缀 = 落盘到 `userData/Partitions/gacode-browser/` ⇒ 跨进程重启保留。
 * 用户在内置浏览器登录一次，登录态就一直在，不用重复登录。
 *
 * ⚠️ **全局一个，不按 scope 分**：登录态是「用户级」的，不是「会话级」的。
 *    scope 管的是 tab 归属（哪个 session 开的、切 session 销毁谁），与 cookie 无关。
 *    ⇒ 各 session 的 tab 互相隔离，但共享同一份登录态。
 *
 * ⚠️ 不传 partition（旧行为）= `defaultSession` ⇒ 浏览器与主窗口共用 session，
 *    登录态会污染主窗口。这是本次修掉的既有隐患。
 */
export const BROWSER_PARTITION = 'persist:gacode-browser';

/** 侧边栏面板的 scope：每个会话独立（`session:<chatId>`）。 */
export function sessionScope(sessionId: string): string {
  return `session:${sessionId}`;
}

/**
 * 归一化 scope 字符串。
 *
 * 空 / 非字符串 / 全空白 ⇒ 回落 `DEFAULT_SCOPE`（**不抛** —— scope 不该把开 tab 弄失败）。
 */
export function normalizeScope(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_SCOPE;
  const s = raw.trim();
  return s || DEFAULT_SCOPE;
}

// ===========================================================================
// 依赖注入：窗口宿主 + view 形状
// ===========================================================================

/** 本模块只碰 view 的这几个成员（⇒ 单测可以用假对象）。 */
export interface DockableView {
  setBounds(rect: DockRect): void;
  webContents: {
    isDestroyed(): boolean;
    focus?(): void;
    getTitle?(): string;
    destroy?(): void;
  };
}

/** 窗口宿主（`BrowserWindow` 的那几样）。 */
export interface BrowserViewHost {
  isDestroyed(): boolean;
  addBrowserView(view: BrowserView): void;
  removeBrowserView(view: BrowserView): void;
  setTopBrowserView(view: BrowserView): void;
  getContentBounds(): { width: number; height: number };
}

/** tab 的来源。 */
export type TabOrigin = 'agent' | 'renderer';

// ===========================================================================
// 加载诊断（T-338 Step1）—— 「这个页面为什么打不开 / 白屏」
// ===========================================================================
//
// ## 为什么要有这一层
//
// 之前：`did-fail-load` 全仓一个都没监听；`console-message` 只挂在**主窗口**上
// ⇒ BrowserView 里页面 404 / 被墙 / JS 崩了，端侧工具什么都读不到
// ⇒ `pc_browser_snapshot` 返回 `{text:"", elements:[]}`，模型只能看到一片空白。
//
// 现在：每条 tab 带一份诊断，导航开始时清空、事件到了往里追加，
// 端侧工具按这份数据回一句话结论（`summary`）。
//
// ⚠️ 上限**硬性生效**（console ≤ 50 / failedLoads ≤ 20，超出丢最旧）
//   —— 大页面 / 死循环报错的站点能刷出几万条 console，不限就是内存 + 上下文双爆。

/** 诊断的上限（超出丢最旧）。 */
export const DIAGNOSTICS_LIMITS = {
  /** 页面 console 最多留多少条。 */
  CONSOLE: 50,
  /** 子资源加载失败最多留多少条。 */
  FAILED_LOADS: 20,
  /** 单条 console message 最多多少字符。 */
  MESSAGE_CHARS: 500,
  /** console 的来源文件最多多少字符。 */
  SOURCE_CHARS: 200,
  /** URL 最多多少字符（防止 data: / 超长 query 撑爆）。 */
  URL_CHARS: 500,
} as const;

/** 主框架加载失败（`did-fail-load` 且 `isMainFrame = true`）。 */
export interface BrowserLoadError {
  /** Chromium 的 net error（负数，如 -105 ERR_NAME_NOT_RESOLVED）。 */
  code: number;
  /** 描述（如 `ERR_NAME_NOT_RESOLVED`）。 */
  desc: string;
  url: string;
}

/** 子资源（图片 / 脚本 / XHR）加载失败。 */
export interface BrowserFailedLoad {
  url: string;
  code: number;
  desc: string;
}

/** 页面 console 的 warning / error。 */
export interface BrowserConsoleMessage {
  /** `'warning'` | `'error'`。 */
  level: string;
  message: string;
  /** 行号（0 = 浏览器不知道）。 */
  line: number;
  /** 来源文件 URL（可能为空串）。 */
  source: string;
}

/** 一条 tab 的加载诊断。 */
export interface BrowserDiagnostics {
  /** `did-navigate` 拿到的 HTTP 状态码（`null` = 未知 / 非 HTTP）。 */
  httpStatus: number | null;
  /** 主框架加载失败。 */
  loadError: BrowserLoadError | null;
  /** 子资源加载失败（上限 `DIAGNOSTICS_LIMITS.FAILED_LOADS`）。 */
  failedLoads: BrowserFailedLoad[];
  /** 页面 console 的 warning / error（上限 `DIAGNOSTICS_LIMITS.CONSOLE`）。 */
  console: BrowserConsoleMessage[];
  /** 最近一次（主框架）导航开始的时间 —— 判断「是不是还在加载」。 */
  navStartedAt: number | null;
  /** 是否已加载完成（`did-finish-load`）。 */
  didFinishLoad: boolean;
  /** ★ 当前已提交的 URL（`did-navigate` 更新；`null` = 还没有一次提交成功的导航）。 */
  currentUrl: string | null;
}

/** 空诊断（新 tab / 导航开始时）。 */
export function emptyDiagnostics(): BrowserDiagnostics {
  return {
    httpStatus: null,
    loadError: null,
    failedLoads: [],
    console: [],
    navStartedAt: null,
    didFinishLoad: false,
    currentUrl: null,
  };
}

/**
 * ★ [T-338 Step1] 这个 `did-fail-load` 的 errorCode 是不是「正常中断」。
 *
 * `-3` = `ERR_ABORTED`：用户点了别的链接 / 被重定向 / 页面自己 `stop()`。
 * ⇒ ⛔ **不能**当成加载失败上报，否则每次正常导航都会误报一条「页面加载失败」。
 *
 * ⚠️ [T-338 实测] 除了 `-3`，`-27` (`ERR_BLOCKED_BY_RESPONSE`) 也常见于
 *    被 X-Frame-Options / CSP 拦下的资源 —— 那**是**真问题，照常记。
 */
export function isBenignLoadErrorCode(code: number): boolean {
  return code === -3;
}

/**
 * ★ [T-338 Step1] 把一次 `did-fail-load` 归类成诊断增量（纯函数 ⇒ 单测直接打）。
 *
 * ⚠️ 逻辑放在**池层**（不是 `main.ts` 的事件回调里）⇒ 「-3 不算失败」这条
 *    能被单测直接覆盖，而不是只能靠源码静态断言。
 *
 * @returns 要追加的增量；`null` = **忽略**（正常中断：`-3 ERR_ABORTED`）。
 */
export function loadFailurePatch(args: {
  errorCode: number;
  errorDescription: string;
  validatedURL: string;
  isMainFrame: boolean;
}): DiagnosticsPatch | null {
  const code = Number(args.errorCode);
  if (!Number.isFinite(code) || isBenignLoadErrorCode(code)) return null;
  const url = clampText(args.validatedURL, DIAGNOSTICS_LIMITS.URL_CHARS);
  const desc = clampText(args.errorDescription, DIAGNOSTICS_LIMITS.MESSAGE_CHARS);
  return args.isMainFrame
    ? { loadError: { code, desc, url } }
    : { failedLoads: { url, code, desc } };
}

/**
 * ★ [T-338 Step1] 把一次 `console-message` 归类成诊断增量（纯函数）。
 *
 * ⚠️ 只记 warning（`level = 2`）/ error（`level = 3`）—— verbose/info 是噪音，
 *    记下来只会把 50 条预算占满，反而把真正的错误挤掉。
 *
 * @returns 要追加的增量；`null` = 忽略。
 */
export function consoleMessagePatch(args: {
  level: number;
  message: unknown;
  line: number;
  sourceId: unknown;
}): DiagnosticsPatch | null {
  const level = Number(args.level);
  if (!Number.isFinite(level) || level < 2) return null;
  return {
    console: {
      level: level >= 3 ? 'error' : 'warning',
      message: clampText(args.message, DIAGNOSTICS_LIMITS.MESSAGE_CHARS),
      line: Number.isFinite(args.line) ? Math.trunc(args.line) : 0,
      source: clampText(args.sourceId, DIAGNOSTICS_LIMITS.SOURCE_CHARS),
    },
  };
}

/**
 * 诊断的**增量**（`appendDiagnostics` 的入参）。
 *
 * ⚠️ 数组字段收的是**单条**（不是整个数组）—— 追加语义，上限由池强制。
 */
export interface DiagnosticsPatch {
  httpStatus?: number | null;
  /** 传 `null` = 显式清掉（不是「没改」）。 */
  loadError?: BrowserLoadError | null;
  failedLoads?: BrowserFailedLoad;
  console?: BrowserConsoleMessage;
  navStartedAt?: number | null;
  didFinishLoad?: boolean;
  currentUrl?: string | null;
}

/** 按字符上限截断（不切坏内容也不会无限长）。 */
function clampText(value: unknown, max: number): string {
  return String(value == null ? '' : value).slice(0, max);
}

/**
 * ★ [T-338 Step1] 三态：`loading` / `ok` / `failed`。
 *
 * - `failed`：主框架加载报错，**或** HTTP 状态码 ≥ 400；
 * - `loading`：还没 `did-finish-load`（且没失败）；
 * - `ok`：加载完成且没报错。
 */
export function diagnosticsState(diag: BrowserDiagnostics): 'loading' | 'ok' | 'failed' {
  if (diag.loadError) return 'failed';
  if (typeof diag.httpStatus === 'number' && diag.httpStatus >= 400) return 'failed';
  if (!diag.didFinishLoad) return 'loading';
  return 'ok';
}

/**
 * ★ [T-338 Step1] `summary` —— **给人 / 模型看的一句话结论**。
 *
 * 这是这套诊断最有价值的产出：模型不必自己读 console 数组推理，
 * 一眼就知道「404 / 被墙 / 要登录 / JS 崩了 / 还在加载」。
 *
 * ## 生成规则（顺序即优先级）
 *
 * 1. 主框架 `loadError` ⇒ `页面加载失败：<人话原因>（net error <code> <desc>）`；
 * 2. `httpStatus >= 400` ⇒ `页面加载失败：HTTP <code> <短语>（<人话原因>）`；
 * 3. 还没加载完 ⇒ `页面仍在加载（已等待约 N 秒）…`；
 * 4. 加载完了但有 console error ⇒ `页面已加载，但控制台有 N 条错误…（可能内容空白）`；
 * 5. 加载完了、有子资源失败 ⇒ `页面已加载，但 N 个子资源加载失败…`；
 * 6. 其余 ⇒ `页面正常加载${httpStatus ? `（HTTP xxx）` : ''}`；
 *
 * ⚠️ 一律**先给结论**，再给可操作线索 —— 不是罗列数据（那是数组字段的活）。
 */
export function summarizeDiagnostics(
  diag: BrowserDiagnostics,
  opts?: { now?: number; url?: string | null },
): string {
  const url = opts?.url ?? diag.currentUrl;

  // ── 1. 主框架加载失败 ──
  if (diag.loadError) {
    const e = diag.loadError;
    // ⚠️ errorCode -3 (ERR_ABORTED) 是正常中断 ⇒ 池层就不会存成 loadError。
    return `页面加载失败：${humanizeNetError(e.code, e.desc)}（net error ${e.code} ${e.desc}）`;
  }

  // ── 2. HTTP 状态码异常 ──
  if (typeof diag.httpStatus === 'number' && diag.httpStatus >= 400) {
    return `页面加载失败：HTTP ${diag.httpStatus} ${httpStatusPhrase(diag.httpStatus)}`;
  }

  // ── 3. 还在加载 ──
  if (!diag.didFinishLoad) {
    const started = diag.navStartedAt;
    const now = opts?.now ?? Date.now();
    const waited = typeof started === 'number' && now > started ? now - started : null;
    const secs = waited === null ? null : Math.round(waited / 100) / 10;
    return secs === null
      ? '页面仍在加载中（还没有完成回调）—— 稍后再 snapshot 一次；若一直这样，可能服务端不响应。'
      : `页面仍在加载中（已等待约 ${secs} 秒）—— 稍后再 snapshot 一次；若一直这样，可能是服务端不响应或连接被挂住。`;
  }

  // ── 4. 加载完了但有 console 错误（白屏最常见的原因）──
  const consoleErrors = diag.console.filter((c) => c.level === 'error');
  if (consoleErrors.length > 0) {
    const first = consoleErrors[0]!.message.slice(0, 120);
    return `页面已加载，但控制台有 ${consoleErrors.length} 条错误（可能导致内容空白）：${first}`;
  }

  // ── 5. 加载完了但子资源挂了 ──
  if (diag.failedLoads.length > 0) {
    const first = diag.failedLoads[0]!;
    return `页面已加载，但 ${diag.failedLoads.length} 个子资源加载失败（可能缺图/样式/接口数据）：${first.desc || first.code} ${first.url}`.slice(0, 300);
  }

  // ── 6. 正常 ──
  const code = typeof diag.httpStatus === 'number' && diag.httpStatus > 0 ? `（HTTP ${diag.httpStatus}）` : '';
  return `页面正常加载${code}${url ? `：${url}` : ''}`;
}

/** Chromium net error ⇒ 一句话人话原因（认不出来就回描述本身）。 */
export function humanizeNetError(code: number, desc: string): string {
  switch (code) {
    case -3: return '加载被中断（通常是用户/页面自己取消了这次导航）';
    case -6: return '文件找不到（FILE_NOT_FOUND）';
    case -7: return '连接超时 —— 服务端没响应，或者被网络/防火墙挡了';
    case -21: return '网络配置被改了（NETWORK_CHANGED）—— 通常是切换 Wi-Fi / 代理导致';
    case -100: return '连接被关闭（CONNECTION_CLOSED）';
    case -101: return '连接被重置 —— 常见于被墙 / 被中间设备拦截';
    case -102: return '服务器拒绝连接 —— 端口没开或服务没起';
    case -104: return '连接失败 —— 网络不通';
    case -105: return '域名解析失败 —— 域名写错、DNS 有问题，或该域名被墙';
    case -106: return '本机没有网络（网卡/DNS 断了）';
    case -109: return '主机不可达';
    case -118: return '连接超时 —— 服务端没响应，或者被墙';
    case -130: return '代理连接失败 —— 检查本机代理设置';
    case -137: return '域名解析失败（NAME_RESOLUTION_FAILED）';
    case -200: return '证书无效（CERT_COMMON_NAME_INVALID）';
    case -201: return '证书已过期或尚未生效（CERT_DATE_INVALID）';
    case -202: return '证书签发机构不受信任（CERT_AUTHORITY_INVALID）—— 可能是自签/中间人代理';
    case -207: return '证书与站点不匹配（CERT_INVALID）';
    case -300: return '无效的 URL 或协议';
    case -324: return '服务器返回空响应（EMPTY_RESPONSE）—— 连接建立了但什么都没有';
    case -501: return '不支持的协议';
    default: return desc ? `加载出错（${desc}）` : '加载出错';
  }
}

/** HTTP 状态码 ⇒ 短语 + 人话可能原因。 */
export function httpStatusPhrase(status: number): string {
  const phrases: Record<number, string> = {
    400: '请求不合法（Bad Request）',
    401: '需要登录（Unauthorized）',
    403: 'Forbidden（可能是防盗链 / 需要登录 / IP 被封）',
    404: 'Not Found（页面不存在）',
    405: '方法不被允许（Method Not Allowed）',
    406: '内容协商失败（Not Acceptable）',
    408: '请求超时（Request Timeout）',
    409: '冲突（Conflict）',
    410: '页面已删除（Gone）',
    412: '前置条件失败（Precondition Failed）',
    418: "I'm a teapot",
    429: '请求太频繁被限流（Too Many Requests）',
    451: '因法律原因不可用（Unavailable For Legal Reasons）',
    500: '服务器内部错误（Internal Server Error）',
    501: '服务器不支持该功能（Not Implemented）',
    502: '网关错误（Bad Gateway）—— 上游服务挂了',
    503: '服务不可用（Service Unavailable）—— 服务器过载或维护',
    504: '网关超时（Gateway Timeout）—— 上游服务没响应',
    520: 'Cloudflare 未知错误',
    521: 'Cloudflare：源站拒绝连接',
    522: 'Cloudflare：连接源站超时',
    523: 'Cloudflare：源站不可达',
    524: 'Cloudflare：源站响应超时',
  };
  const base = phrases[status];
  if (base) return base;
  if (status >= 500) return '服务器错误（Server Error）';
  if (status >= 400) return '请求被拒绝（Client Error）';
  return '非正常状态码';
}

/** 池里的一条 tab。 */
export interface PoolEntry {
  view: BrowserView;
  url: string;
  createdAt: number;
  origin: TabOrigin;
  /**
   * 发起这个 tab 的会话（agent 侧才有）。
   *
   * [T-339] 保留不动 —— 仍供端侧「兜底选 tab / 复用」按会话精确匹配；
   *   真正的隔离维度是下面的 `scope`（侧边栏面板 `session:<id>` vs 抽屉 `drawer`）。
   */
  sessionId: string | null;
  /** ★ [T-339] 这条 tab 属于哪个作用域（`session:<chatId>` / `drawer`）。 */
  scope: string;
  /** 渲染层上报的停靠矩形（`null` = 还没上报过）。 */
  rect: DockRect | null;
  /** 当前是不是"停靠可见"状态。 */
  docked: boolean;
  lastUsedAt: number;
  /**
   * ★ [T-338 Step1] 加载诊断 —— 让 agent 能回答「这个页面为什么打不开 / 白屏」。
   *
   * ⚠️ 只由 `BrowserViewPool` 的 `resetDiagnostics` / `appendDiagnostics` 写，
   *    外部只读（`getDiagnostics` 返回的是**副本**，改了也不影响池）。
   */
  diagnostics: BrowserDiagnostics;
}

/** 对外暴露的 tab 摘要（给渲染层画 tab 条用）。 */
export interface PoolTabSummary {
  tabId: string;
  url: string;
  title: string;
  origin: TabOrigin;
  active: boolean;
  sessionId: string | null;
  /** ★ [T-339] 所属作用域 —— 渲染层要按它分账。 */
  scope: string;
}

// ===========================================================================
// 池
// ===========================================================================

/**
 * BrowserView tab 池 —— 所有 view 动作的唯一出口。
 *
 * ⛔ 池**不负责**创建 view（`new BrowserView` 留在 `main.ts` —— 那里要配
 * `webPreferences`）⇒ 本模块可以脱离 electron 单测。
 */
export class BrowserViewPool {
  private readonly host: BrowserViewHost;
  private readonly tabs = new Map<string, PoolEntry>();
  /**
   * 各 scope 渲染层上报的**内容区**矩形（该 scope 的 tab 共用同一个落位）。
   *
   * ★ [T-339] 原来是一个全局 `contentRect` ⇒ 侧边栏面板跟抽屉互相抢位置。
   *   现在按 scope 分表；**没有该 scope 的矩形 ⇒ 该 scope 的 tab 不 dock**。
   */
  private readonly contentRects = new Map<string, DockRect>();
  /**
   * ★ [T-340-pc] **按 scope 各记一个 active tab**（`scope -> tabId`）。
   *
   * 原来是一个池级单值（`activeTabId`）⇒ A 会话的池一动（dock / park / focus）
   *   就把 B 会话的 active 挤掉，「当前标签」会指到别的 scope 去。
   * ⚠️ 不传 scope 的读写一律落在 `DEFAULT_SCOPE`（`'drawer'`）—— 老调用方行为不变。
   */
  private readonly activeScopeTab = new Map<string, string>();

  constructor(host: BrowserViewHost) {
    this.host = host;
  }

  // ── 读 ──────────────────────────────────────────────────────────────

  get(tabId: string): PoolEntry | undefined {
    return this.tabs.get(tabId);
  }

  has(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  /** 活着的条目（webContents 没被销毁的）。 */
  entries(): Iterable<[string, PoolEntry]> {
    return this.tabs.entries();
  }

  get size(): number {
    return this.tabs.size;
  }

  /**
   * 某个 scope 当前 active 的 tab（渲染层 / agent 焦点一致）。
   *
   * ★ [T-340-pc] 按 scope 分表 ⇒ A 会话的 dock/park 不会挤掉 B 会话的 active。
   * ⚠️ 不传 scope ⇒ 取 `DEFAULT_SCOPE`（`'drawer'`）那份（向后兼容）。
   */
  getActiveTabId(scope: string = DEFAULT_SCOPE): string | null {
    return this.activeScopeTab.get(normalizeScope(scope)) ?? null;
  }

  /**
   * 某个 scope 渲染层上报的内容区矩形（`undefined` = 没上报过）。
   *
   * ⚠️ 不传 scope ⇒ 取 `DEFAULT_SCOPE`（`'drawer'`）那份（向后兼容）。
   */
  getContentRect(scope?: string): DockRect | null {
    return this.contentRects.get(normalizeScope(scope)) ?? null;
  }

  /** 该 scope 下有几个 tab。 */
  countInScope(scope: string): number {
    const s = normalizeScope(scope);
    let n = 0;
    for (const entry of this.tabs.values()) if (entry.scope === s) n += 1;
    return n;
  }

  /**
   * 画 tab 条用的摘要列表。
   *
   * @param scope 传了就只返回该 scope 的 tab；不传 ⇒ 返回全部（向后兼容）。
   */
  list(scope?: string): PoolTabSummary[] {
    const want = scope === undefined || scope === null ? null : normalizeScope(scope);
    const out: PoolTabSummary[] = [];
    for (const [tabId, entry] of this.tabs) {
      if (want !== null && entry.scope !== want) continue;
      let title = '';
      try {
        if (!entry.view.webContents.isDestroyed()) {
          title = entry.view.webContents.getTitle?.() || '';
        }
      } catch {
        /* view 刚好销毁 ⇒ 空标题 */
      }
      out.push({
        tabId,
        url: entry.url,
        title,
        origin: entry.origin,
        // ★ [T-340-pc] active 按**条目自己的 scope** 比 —— 池级单值会串台。
        active: tabId === this.activeScopeTab.get(entry.scope),
        sessionId: entry.sessionId,
        scope: entry.scope,
      });
    }
    return out;
  }

  // ── 写 ──────────────────────────────────────────────────────────────

  /** 登记一个新建的 view。 */
  add(
    tabId: string,
    view: BrowserView,
    opts: { url: string; origin: TabOrigin; sessionId?: string | null; scope?: string },
  ): PoolEntry {
    const entry: PoolEntry = {
      view,
      url: opts.url,
      createdAt: Date.now(),
      origin: opts.origin,
      sessionId: opts.sessionId ?? null,
      scope: normalizeScope(opts.scope),
      rect: null,
      docked: false,
      lastUsedAt: Date.now(),
      // ★ [T-338 Step1] 每条 tab 自带一份诊断（空 = 还没开始导航）
      diagnostics: emptyDiagnostics(),
    };
    this.tabs.set(tabId, entry);
    return entry;
  }

  /**
   * 渲染层上报内容区矩形（**只影响该 scope 的 tab**）。
   *
   * ⇒ 立即**重放**给该 scope 里已停靠的 tab（窗口 resize / 侧栏折叠 ⇒ 位置要跟着变）。
   * ⇒ 变了才 `setBounds`（少一次重排 ⇒ 少一次页面 reflow）。
   * ⇒ `rect = null` ⇒ **只停泊该 scope 的 tab**（⛔ 不是 `parkAll()` —— 那会把别的
   *    scope 的浏览器也停掉：T-339 修的就是这个）。
   */
  setContentRect(rect: DockRect | null, scope?: string): void {
    const s = normalizeScope(scope);
    if (!rect) {
      // ⛔ 渲染层说「这个 scope 现在没有浏览器区」（用户离开了该面板 / `/browser` 页）
      //   ⇒ 把**这个 scope** 的 view 停泊（移出可视区但**不缩尺寸**）
      //   ⇒ 绝不能让它盖住整个客户端。
      // ⚠️ 不用 `rectsEqual` 提前返回 —— 该 scope 可能没有矩形却有停靠中的 tab
      //   （显式 rect 停靠的），那也必须停泊。`park()` 本身幂等。
      this.contentRects.delete(s);
      for (const [tabId, entry] of this.tabs) {
        if (entry.scope === s) this.park(tabId);
      }
      return;
    }
    if (rectsEqual(this.contentRects.get(s) ?? null, rect)) return;
    this.contentRects.set(s, rect);
    for (const [tabId, entry] of this.tabs) {
      if (entry.scope !== s) continue;
      if (!entry.docked) continue;
      entry.rect = rect;
      this.applyRect(tabId, entry, rect);
    }
  }

  /**
   * 窗口 resize / move ⇒ 重放当前矩形（每个 scope 用自己的那份）。
   *
   * ⚠️ **停泊的 tab 也要重放** —— 它的停泊位（`-(w+200)`）依赖基础矩形。
   */
  relayout(): void {
    for (const [tabId, entry] of this.tabs) {
      if (entry.view.webContents.isDestroyed()) continue;
      // ★ [T-339] 每个 scope 用**自己那份**矩形；没报过 ⇒ 没有落位可重放
      //   （⛔ 绝不兜底成整个窗口 —— 那会盖住客户端）。
      const base = this.contentRects.get(entry.scope) ?? null;
      if (entry.docked) {
        if (!base) continue;
        entry.rect = base;
        this.applyRect(tabId, entry, base);
      } else {
        const anchor = entry.rect ?? base;
        if (!anchor) continue; // 从没落过位 ⇒ 没得重放
        this.applyRect(tabId, entry, parkBounds(anchor));
      }
    }
  }

  /**
   * 没有上报矩形时的兜底（整个内容区）—— **只用来决定停泊位的大小**。
   *
   * ⛔ 绝不用于 `dock`：停靠必须用渲染层为该 scope 上报的矩形，
   *    否则 BrowserView 会盖住整个客户端（铁律 2）。
   */
  private fallbackRect(): DockRect {
    const b = this.host.isDestroyed() ? { width: 0, height: 0 } : this.host.getContentBounds();
    return { x: 0, y: 0, width: Math.max(0, b.width), height: Math.max(0, b.height) };
  }

  /** 真正 `setBounds`（带护栏：尺寸非法就跳过，别把 view 弄成 0×0）。 */
  private applyRect(tabId: string, entry: PoolEntry, rect: DockRect): void {
    if (!isDockRect(rect)) return;
    if (entry.view.webContents.isDestroyed()) return;
    try {
      entry.view.setBounds(rect);
    } catch (e) {
      console.warn(`[browser-views] setBounds failed (${tabId}):`, (e as Error).message);
    }
  }

  /**
   * 停靠（显示）一个 tab 到**它所属 scope** 的内容区矩形。
   *
   * ⚠️ **没有该 scope 上报的矩形 ⇒ 不停靠**（改成停泊）——
   *    主进程对 React 侧栏/tab 条/地址栏无感知 ⇒ 兜底成「整个窗口」就会
   *    **盖住整个客户端**（这正是本任务要消灭的现象）。
   *    ⇒ 正确姿势：渲染层报了矩形才停靠；没报就先停泊着（view 还活着）。
   *
   * @param rect 显式矩形；不给 ⇒ 用**该 tab 的 scope** 上报的那份。
   */
  dock(tabId: string, rect?: DockRect | null): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (entry.view.webContents.isDestroyed()) return false;
    const target = rect ?? this.contentRects.get(entry.scope) ?? null;
    if (!isDockRect(target)) {
      // 该 scope 没有落位矩形 ⇒ 先停泊（不盖住客户端），等渲染层上报。
      this.park(tabId);
      return false;
    }
    entry.rect = target;
    this.applyRect(tabId, entry, target);
    entry.docked = true;
    // ★ [T-340-pc] 只记**该 tab 所属 scope** 的 active（不污染别的 scope）
    this.activeScopeTab.set(entry.scope, tabId);
    try {
      this.host.addBrowserView(entry.view);
      this.host.setTopBrowserView(entry.view);
    } catch (e) {
      console.warn(`[browser-views] dock failed (${tabId}):`, (e as Error).message);
      return false;
    }
    return true;
  }

  /**
   * 停泊（隐藏）一个 tab —— **移出可视区但保持尺寸**（铁律 1）。
   */
  park(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (entry.view.webContents.isDestroyed()) return false;
    // ★ [T-339] 停泊位以**该 scope** 的矩形为基准；没有就用上一次落位 / 窗口内容区
    //   （停泊本来就移出可视区 ⇒ 这里兜底成窗口尺寸是安全的，不会盖住任何东西）。
    const scopeRect = this.contentRects.get(entry.scope) ?? null;
    const base = entry.rect ?? scopeRect ?? this.fallbackRect();
    if (!isDockRect(base)) return false;
    this.applyRect(tabId, entry, parkBounds(base));
    entry.docked = false;
    // ★ [T-340-pc] 只清**该 tab 所属 scope** 的 active
    if (this.activeScopeTab.get(entry.scope) === tabId) this.activeScopeTab.delete(entry.scope);
    return true;
  }

  /**
   * 聚焦一个 tab（停靠 + 置顶 + 让 webContents 拿到焦点）。
   *
   * ⚠️ [T-340-pc 已实测] 只给**用户显式要求**"回到我的页面"（`pc_browser_focus`）用。
   *    ⛔ trusted 输入**不需要**它：停泊（负坐标 = 用户看不见）状态下
   *    `sendInputEvent` 照样能打中页面（探针 keys=["b"]），CDP 键盘同样可用（["a"]）。
   *    旧注释「必须先置顶 + focus 否则点不中」是**错的** —— 那套 activate 唯一效果是抢用户焦点。
   * ⚠️ 没有渲染层上报的矩形 ⇒ 停靠不了（会盖住客户端）⇒ 只置顶 + focus，
   *    等渲染层那边把矩形报上来 / 把这个 tab 选上。
   */
  focus(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    if (entry.view.webContents.isDestroyed()) return false;
    const docked = this.dock(tabId);
    entry.lastUsedAt = Date.now();
    try {
      this.host.setTopBrowserView(entry.view);
    } catch {
      /* ignore */
    }
    try {
      entry.view.webContents.focus?.();
    } catch {
      /* ignore */
    }
    return docked || true;
  }

  /**
   * 激活（把 tab 停靠 + 置顶 + 聚焦）＝ `focus()`。
   *
   * ⚠️ [T-340-pc] **端侧工具不再调它**（写前抢焦点是把用户窗口顶到前台的元凶）；
   *    保留只为老调用方兼容。真实输入注入不需要它（见 `focus()` 的实测结论）。
   */
  activate(tabId: string): boolean {
    return this.focus(tabId);
  }

  /**
   * 记 active（不改变可见性）—— 渲染层切 tab 时用。
   *
   * ★ [T-340-pc] 可选 `scope`（不传 ⇒ `DEFAULT_SCOPE`，向后兼容）；
   *   传了 tabId 时以**该 tab 自己的 scope** 为准（渲染层少传/传错也不会串台）。
   */
  setActiveTab(tabId: string | null, scope?: string): void {
    const entry = tabId ? this.tabs.get(tabId) : undefined;
    if (tabId && !entry) return;
    const s = entry ? entry.scope : normalizeScope(scope);
    if (tabId) this.activeScopeTab.set(s, tabId);
    else this.activeScopeTab.delete(s);
    if (entry) entry.lastUsedAt = Date.now();
  }

  /** 隐藏所有 tab（用户切回自己的 `<webview>` tab 时）。 */
  parkAll(): void {
    for (const tabId of this.tabs.keys()) this.park(tabId);
  }

  /**
   * ★ [T-339] 只隐藏**某个 scope** 的 tab（关侧边栏面板 / 离开 `/browser` 时用）。
   *
   * ⛔ 不用 `parkAll()` —— 那会把别的会话/抽屉的浏览器也停掉。
   *
   * @returns 实际被停泊的条数。
   */
  parkScope(scope: string): number {
    const s = normalizeScope(scope);
    let n = 0;
    for (const tabId of [...this.tabs.keys()]) {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.scope !== s) continue;
      if (this.park(tabId)) n += 1;
    }
    return n;
  }

  /**
   * 只把条目从池里摘掉（**不销毁** view）。
   *
   * ⚠️ 给「webContents 自己销毁了」这条回调用 —— 那时 view 已经死了，
   *    再调 `destroy()` 会二次销毁（Electron 会抛）。
   */
  forget(tabId: string): boolean {
    if (!this.tabs.has(tabId)) return false;
    this.clearActiveFor(tabId);
    this.tabs.delete(tabId);
    return true;
  }

  /** 销毁一个 tab（视图 + 池条目）。 */
  destroy(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    try {
      if (!this.host.isDestroyed()) this.host.removeBrowserView(entry.view);
    } catch {
      /* ignore */
    }
    try {
      // ⚠️ `WebContents.destroy` 不在 Electron 的公开类型里（运行时存在）⇒ 断言
      (entry.view.webContents as unknown as { destroy?: () => void }).destroy?.();
    } catch {
      /* ignore */
    }
    this.clearActiveFor(tabId);
    this.tabs.delete(tabId);
    return true;
  }

  /**
   * 把某个 tabId 从 active 表里清掉（**只清它自己那个 scope** 的那一格）。
   *
   * ★ [T-340-pc] 抽出成一处：`park` / `forget` / `destroy` 原来各写一遍单值判断。
   */
  private clearActiveFor(tabId: string): void {
    const entry = this.tabs.get(tabId);
    const scope = entry?.scope;
    if (scope !== undefined) {
      if (this.activeScopeTab.get(scope) === tabId) this.activeScopeTab.delete(scope);
      return;
    }
    // 条目已不在（理论上不会）⇒ 兜底扫一遍（Map 很小）
    for (const [s, id] of this.activeScopeTab) if (id === tabId) this.activeScopeTab.delete(s);
  }

  /**
   * ★ [T-339] 销毁**某个 scope 下全部** tab，并清掉该 scope 的停靠矩形。
   *
   * 场景：用户在 A 会话侧边栏关掉浏览器面板 ⇒ 该面板的 tab 全没，
   *   别的会话 / 抽屉**一点不受影响**。
   *
   * ⚠️ **幂等**：scope 不存在 / 该 scope 没 tab ⇒ 静默返回 0（不抛）。
   * ⚠️ 只按池里的**快照**遍历（`destroy` 会改 Map ⇒ 先取 keys）。
   *
   * @returns 实际销毁的条数。
   */
  destroyScope(scope: string): number {
    const s = normalizeScope(scope);
    let n = 0;
    for (const tabId of [...this.tabs.keys()]) {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.scope !== s) continue;
      if (this.destroy(tabId)) n += 1;
    }
    this.contentRects.delete(s);
    return n;
  }

  /** 全清（窗口关闭时）。 */
  destroyAll(): void {
    for (const tabId of [...this.tabs.keys()]) this.destroy(tabId);
    this.contentRects.clear();
    this.activeScopeTab.clear();
  }

  // ── 加载诊断（T-338 Step1）────────────────────────────────────────────

  /**
   * ★ [T-338 Step1] 读一条 tab 的诊断（**副本** —— 外部改不动池里的状态）。
   *
   * ⚠️ tab 不存在 ⇒ `null`（⛔ 不造一份空诊断糊弄 —— 那会让端侧把
   *    「tab 已被关掉」误报成「页面还在加载」）。
   */
  getDiagnostics(tabId: string): BrowserDiagnostics | null {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const d = entry.diagnostics;
    return {
      httpStatus: d.httpStatus,
      loadError: d.loadError ? { ...d.loadError } : null,
      failedLoads: d.failedLoads.map((x) => ({ ...x })),
      console: d.console.map((x) => ({ ...x })),
      navStartedAt: d.navStartedAt,
      didFinishLoad: d.didFinishLoad,
      currentUrl: d.currentUrl,
    };
  }

  /**
   * ★ [T-338 Step1] **导航开始时清空**（`did-start-loading` / `did-navigate` 调）。
   *
   * ⛔ **必须做** —— 不清的话新页面会带着上一个页面的错误
   *    ⇒ 模型看到「404」但页面其实是好的（或者反之）。
   *
   * @param url 新页面的 URL（给了就顺手记下；不给 ⇒ `null`，等 `did-navigate` 补）。
   */
  resetDiagnostics(tabId: string, url?: string | null): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    entry.diagnostics = emptyDiagnostics();
    entry.diagnostics.currentUrl = typeof url === 'string' && url ? clampText(url, DIAGNOSTICS_LIMITS.URL_CHARS) : null;
    return true;
  }

  /**
   * ★ [T-338 Step1] 往诊断里追加一条（**内部用** —— 只有 `main.ts` 的事件回调该调它）。
   *
   * ## 语义
   *
   * - 标量字段（`httpStatus` / `loadError` / `navStartedAt` / `didFinishLoad`）：
   *   **给了才改**（`undefined` = 不动；`loadError: null` = 显式清掉）。
   * - 数组字段（`console` / `failedLoads`）：**单条追加**，超出上限**丢最旧**。
   * - 文本一律截断（URL 500 / message 500 / source 200）⇒ 防大页面撑爆。
   *
   * @returns 条目存在并写成功 ⇒ `true`（tab 已不在池里 ⇒ `false`，静默，不抛）。
   */
  appendDiagnostics(tabId: string, patch: DiagnosticsPatch): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry || !patch || typeof patch !== 'object') return false;
    const d = entry.diagnostics;

    if (patch.httpStatus !== undefined) {
      // ⚠️ 非 HTTP 导航给的是 -1 / 0 ⇒ 归一成 null（「未知」），不装成真实状态码。
      const n = typeof patch.httpStatus === 'number' && Number.isFinite(patch.httpStatus) ? patch.httpStatus : null;
      d.httpStatus = n !== null && n > 0 ? n : null;
    }

    if (patch.loadError !== undefined) {
      if (patch.loadError === null) {
        d.loadError = null;
      } else {
        d.loadError = {
          code: Number(patch.loadError.code) || 0,
          desc: clampText(patch.loadError.desc, DIAGNOSTICS_LIMITS.MESSAGE_CHARS),
          url: clampText(patch.loadError.url, DIAGNOSTICS_LIMITS.URL_CHARS),
        };
      }
    }

    if (patch.failedLoads !== undefined) {
      const item = patch.failedLoads;
      d.failedLoads.push({
        url: clampText(item?.url, DIAGNOSTICS_LIMITS.URL_CHARS),
        code: Number(item?.code) || 0,
        desc: clampText(item?.desc, DIAGNOSTICS_LIMITS.MESSAGE_CHARS),
      });
      // ⛔ 上限硬性生效：超出丢**最旧**
      if (d.failedLoads.length > DIAGNOSTICS_LIMITS.FAILED_LOADS) {
        d.failedLoads.splice(0, d.failedLoads.length - DIAGNOSTICS_LIMITS.FAILED_LOADS);
      }
    }

    if (patch.console !== undefined) {
      const item = patch.console;
      d.console.push({
        level: clampText(item?.level, 16) || 'warning',
        message: clampText(item?.message, DIAGNOSTICS_LIMITS.MESSAGE_CHARS),
        line: Number.isFinite(item?.line) ? Math.trunc(item?.line as number) : 0,
        source: clampText(item?.source, DIAGNOSTICS_LIMITS.SOURCE_CHARS),
      });
      // ⛔ 上限硬性生效：超出丢**最旧**
      if (d.console.length > DIAGNOSTICS_LIMITS.CONSOLE) {
        d.console.splice(0, d.console.length - DIAGNOSTICS_LIMITS.CONSOLE);
      }
    }

    if (patch.navStartedAt !== undefined) d.navStartedAt = patch.navStartedAt;
    if (patch.didFinishLoad !== undefined) d.didFinishLoad = !!patch.didFinishLoad;
    if (patch.currentUrl !== undefined) {
      d.currentUrl = patch.currentUrl ? clampText(patch.currentUrl, DIAGNOSTICS_LIMITS.URL_CHARS) : null;
    }
    return true;
  }

  /**
   * ★ [T-338 Step1] 一条 tab 的**对外诊断视图**（端侧工具直接用）。
   *
   * 把内部诊断 + 当前 URL 合成业务口径：`ok` / `url` / `httpStatus` / `load` /
   * `console` / `failedLoads` / `summary`。
   *
   * @param opts.consoleLimit / opts.failedLoadsLimit 输出截断（默认不截 —— 内部已封顶）。
   * @param opts.now 判定「还在加载多久」用的时间（单测注入固定值）。
   */
  buildDiagnosticsReport(
    tabId: string,
    opts?: {
      url?: string | null;
      consoleLimit?: number;
      failedLoadsLimit?: number;
      now?: number;
    },
  ): BrowserDiagnosticsReport | null {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    return toDiagnosticsReport(entry.diagnostics, {
      url: opts?.url ?? entry.url,
      consoleLimit: opts?.consoleLimit,
      failedLoadsLimit: opts?.failedLoadsLimit,
      now: opts?.now,
    });
  }
}

// ===========================================================================
// 对外诊断视图（T-338 Step1）
// ===========================================================================

/** 端侧工具 / 模型看到的诊断形状。 */
export interface BrowserDiagnosticsReport {
  /** 结论：`false` 表示「页面没正常打开」（失败或还在加载）。 */
  ok: boolean;
  /** 当前 tab 的 URL（池里登记的）。 */
  url: string;
  /** HTTP 状态码（`null` = 未知）。 */
  httpStatus: number | null;
  load: {
    state: 'loading' | 'ok' | 'failed';
    /** 主框架的错误（没失败 ⇒ 不出现）。 */
    error?: { code: number; desc: string; url: string };
  };
  /** 页面 console 的 warning/error（已截断）。 */
  console: BrowserConsoleMessage[];
  /** 子资源加载失败（已截断）。 */
  failedLoads: BrowserFailedLoad[];
  /** ★ 一句话结论（给人 / 模型看）。 */
  summary: string;
}

/**
 * ★ [T-338 Step1] 把内部诊断压成**对外视图**（纯函数 ⇒ 可单测）。
 *
 * ⚠️ `ok` 的口径：`state === 'ok'` 才是 `true`。
 *    还在加载（`loading`）算 `false` —— 「没打开」和「打开了」是模型要区分的第一件事。
 */
export function toDiagnosticsReport(
  diag: BrowserDiagnostics,
  opts?: {
    url?: string | null;
    consoleLimit?: number;
    failedLoadsLimit?: number;
    now?: number;
  },
): BrowserDiagnosticsReport {
  const url = opts?.url ?? diag.currentUrl ?? '';
  const state = diagnosticsState(diag);
  const consoleLimit = normalizeLimit(opts?.consoleLimit);
  const failedLimit = normalizeLimit(opts?.failedLoadsLimit);
  return {
    ok: state === 'ok',
    url,
    httpStatus: diag.httpStatus,
    load: {
      state,
      ...(diag.loadError
        ? { error: { code: diag.loadError.code, desc: diag.loadError.desc, url: diag.loadError.url } }
        : {}),
    },
    // ⚠️ 截断取**最后 N 条**（最新的更能解释当前的空白）
    console: consoleLimit === null ? diag.console.map((x) => ({ ...x })) : diag.console.slice(-consoleLimit).map((x) => ({ ...x })),
    failedLoads: failedLimit === null ? diag.failedLoads.map((x) => ({ ...x })) : diag.failedLoads.slice(-failedLimit).map((x) => ({ ...x })),
    summary: summarizeDiagnostics(diag, { now: opts?.now, url }),
  };
}

/** 输出条数上限归一：`undefined` / 非法 / ≤0 ⇒ `null`（不截）。 */
function normalizeLimit(n: unknown): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return Math.trunc(n);
}
