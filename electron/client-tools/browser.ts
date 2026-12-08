/**
 * electron/client-tools/browser.ts —— `pc_browser_*` 的端侧实现
 *
 * [2026-11-15] 设计依据: 根目录 docs/design/pc-browser-agent-2026-11.md。
 * M0: `pc_browser_open`（开/复用 tab）
 * M1: `pc_browser_snapshot`（DOM 文本 + 元素编号表 + 硬限长）
 *
 * ## 它是什么 / 不是什么
 *
 * PC 端**本来就有浏览器**（`electron/main.ts` 的 BrowserView tab 池 +
 * `src/routes/Browser.tsx` 的渲染层 `<webview>`）。本文件**不是新浏览器**，
 * 只是把已有的 tab 池接成 `pc_*` 端侧工具能调的一层薄控制。
 *
 * ## 共用 tab 池（PM 2026-11-15 拍板）
 *
 * - 用户和 agent **共用同一个 BrowserView 池**（`main.ts` 的 `browserTabs` Map）。
 * - tab 被用户关掉 ⇒ `main.ts` 的 `destroyed` 监听会把它从 Map 里删掉
 *   ⇒ 本文件按 url 找不到活 tab ⇒ **自己再开一个**（不报错、不要求用户手动恢复）。
 * - ⛔ 不另起独立窗口、不另建 tab 池 —— 用户看得见 agent 开了什么，也能随时接管/关掉。
 *
 * ## M0 / M1 范围
 *
 * M0 只实现 `pc_browser_open`（返回 `url` / `title` / `tabId`）。
 * M1 加 `pc_browser_snapshot`（**只读**：可读文本 + 元素编号表，硬限长）。
 * `act` / `shot` 在 M2；危险动作闸门在 M4。
 *
 * ## 端侧职责边界（L-24n / L-25q）
 *
 * ⛔ 端侧**只负责跑 + 如实回报**，不拼模型上下文。
 *    `open` 回一行紧凑 JSON（≤ 1 KB）；`snapshot` **回传前**就完成硬限长
 *    （正文 8 KB / 元素 200 项 / 总量 12 KB）⇒ 不许把整页 HTML 塞进上下文
 *    （2026-11-13「工具返回无上限 ⇒ 32 万 token ⇒ 整轮挂掉」的血泪）。
 *    折叠由 gaclaw 的 `foldClientResult` 做。
 * ⛔ 不返回 cookie / token / `<script>` 内容。
 */

import type { BrowserView } from 'electron';
import type { ClientToolArtifact, ClientToolResult } from './types.ts';
// ★ [T-338 Step1] 诊断的对外形状住在池层（`browser-views.ts`）—— 这里只 `import type`
//   ⇒ node --test 照样能直接加载本文件（类型在剥离时被删掉）。
import type { BrowserDiagnosticsReport } from '../browser-views.ts';

// ===========================================================================
// 依赖注入：主进程的 tab 池
// ===========================================================================

/**
 * `main.ts` 持有的 BrowserView 池（跟渲染层 `openBrowserTab` **同一个 Map**）。
 *
 * ⚠️ 用注入而不是 `import { browserTabs } from '../main'`：
 *    ① 避免 `main.ts` ↔ `client-tools/executor.ts` 循环依赖；
 *    ② 本文件能被 node --test 直接加载（单测里不注入 ⇒ 走"未接线"分支）。
 */
export interface BrowserTabEntry {
  view: BrowserView;
  url: string;
  createdAt: number;
  /** ★ [2026-11-17 · T-027-d0ck] 这个 tab 是谁开的（agent / 用户）。 */
  origin?: 'agent' | 'renderer';
  /** ★ [2026-11-17 · T-027-d0ck] 发起这个 tab 的会话 ⇒ 解决跨会话串台。 */
  sessionId?: string | null;
  /**
   * ★ [T-339] 所属作用域（`session:<chatId>` / `drawer`）。
   *
   * ⚠️ 缺省（`undefined`）⇒ 视为**通配**（老假池 / 单测注入的条目没有这个字段）
   *    ⇒ 保持 T-339 之前的复用行为；主进程真实条目一定会带上 scope。
   */
  scope?: string;
  /** 最近一次使用时间（兜底选 tab 时的次级依据）。 */
  lastUsedAt?: number;
}

/** ★ [T-339] 默认 scope —— `/browser` 抽屉（不传 scope 时的落点）。 */
export const DEFAULT_BROWSER_SCOPE = 'drawer';

/**
 * ★ [T-339] 从端侧上下文算出该用哪个 scope。
 *
 * - 有 `sessionId` ⇒ `session:<id>`（侧边栏面板，每个会话独立）；
 * - 没有 ⇒ `'drawer'`（`/browser` 抽屉，行为跟 T-339 之前一致）。
 */
export function browserScopeFor(ctx?: BrowserToolContext | null): string {
  const sid = ctx?.sessionId;
  return sid ? `session:${sid}` : DEFAULT_BROWSER_SCOPE;
}

export interface BrowserTabPool {
  /**
   * 复用/新建一个 tab 并加载 url。返回值跟 `gacode:open-browser-tab` 一致。
   *
   * ★ [2026-11-17 · T-027-d0ck] `opts.origin` / `opts.sessionId` 用来把
   *   **agent 开的 tab** 标上归属 ⇒ 别的会话不会误读。
   * ★ [T-339] `opts.scope` 决定这个 tab 落在哪个作用域（默认 `'drawer'`）。
   */
  open(
    url: string,
    opts?: { origin?: 'agent' | 'renderer'; sessionId?: string | null; scope?: string },
  ): Promise<{ tabId: string; title: string }>;
  /** 列出当前活着的 tab（按 url 找复用目标）。 */
  entries(): Iterable<[string, BrowserTabEntry]>;
  /** 读一个活 tab 的标题（复用分支也要如实回报，不回空串）。 */
  titleOf?(tabId: string): string;
  /**
   * ★ [T-338 Step1] 读一条 tab 的**加载诊断**（HTTP 状态码 / 加载失败 / console / 结论）。
   *
   * 主进程那边是 `browserPool.buildDiagnosticsReport(tabId, opts)`。
   * ⚠️ 没接线（老版本主进程）⇒ 端侧如实说「这个 PC 版本不提供加载诊断」，不假装正常。
   * ⚠️ tab 不存在 ⇒ `null`。
   */
  diagnostics?(
    tabId: string,
    opts?: { consoleLimit?: number; failedLoadsLimit?: number },
  ): BrowserDiagnosticsReport | null;
  /**
   * ★ [2026-11-17 · T-027-d0ck] 聚焦一个 tab（停靠 + 置顶 + focus）。
   *   复用分支调它 ⇒ 用户**看得见** agent 复用了他正在看的那个 tab。
   */
  focus?(tabId: string): boolean;
  /**
   * ★ [2026-11-17 · T-027-d0ck] agent **写操作**前调用（停靠 + 置顶 + 聚焦）。
   *
   * ⛔ [T-340-pc 已实测] **端侧工具不再调用它**：停泊（负坐标 = 用户看不见）状态下
   *    `sendInputEvent` / `capturePage()` 都正常工作 ⇒ 写前抢焦点唯一效果是
   *    把用户的窗口顶到前台。保留成员只为兼容老实现。
   */
  activate?(tabId: string): boolean;
  /**
   * ★ [2026-11-17 · T-027-d0ck] 关掉一个 tab（agent 收尾用）。
   *   ⛔ 只关**端侧池**里的 tab（用户自己的 `<webview>` tab 不受影响）。
   */
  close?(tabId: string): boolean;
  /**
   * ★ [T-028] 截**视口**（`webContents.capturePage()`）⇒ PNG。
   *
   * ⚠️ 返回的 `width/height` 是**物理像素**（= CSS px × devicePixelRatio）
   *    ⇒ 换算 viewport 坐标要除以 `scale`。
   * ⚠️ [T-340-pc 已实测] **被停泊（负坐标）不影响截图** —— `capturePage()` 照样出图。
   *    只有矩形还没上报 / 尺寸为 0 时才会返回空图 ⇒ 端侧据此如实报错，不假装截到了。
   */
  capture?(tabId: string): Promise<{ png: Buffer; width: number; height: number }>;
  /**
   * ★ [2026-11-17 · T-027-d0ck] 当前 active 的 tab（渲染层切 tab 时更新）。
   *
   * ★ [T-340-pc] 可选 `scope`（不传 ⇒ `'drawer'`）—— active 按 scope 分表
   *   ⇒ 端侧选 tab 时必须读**自己会话那个 scope**，否则跨会话串台。
   */
  activeTabId?(scope?: string): string | null;
  /** ★ [T-060] 把 Gacode 主窗口从最小化拉到前台（截图/操作前）。 */
  bringToFront?(): boolean;
  /** ★ [T-060] 把 Gacode 主窗口最小化（工具用完后的收尾）。 */
  minimize?(): boolean;
  /**
   * ★ M1：在活 tab 的**页面主世界**跑一段只读 JS，拿回原始快照。
   *
   * ⚠️ 传进来的脚本由本模块生成（不是模型给的）⇒ 模型**不能**借这条口子执行任意 JS。
   * 落在 `main.ts` 里就是 `view.webContents.executeJavaScript(src)`。
   */
  evalInTab?(tabId: string, script: string): Promise<unknown>;
  /**
   * ★ M2：给活 tab 注入**真实输入事件**（`webContents.sendInputEvent`）。
   *
   * ⚠️ 必须走这条口子而不是 `executeJavaScript(el.click())` ——
   *    JS 派发的事件 `isTrusted=false`，反爬 SDK 直接采这个字段；
   *    `sendInputEvent` 的事件是 **trusted**（跟真人操作同级）。
   * ⚠️ 参数只认白名单里的形状（见 `BrowserInputEvent`），模型传不了任意字段。
   */
  input?(tabId: string, event: BrowserInputEvent): void;
}

/**
 * ★ [2026-11-17 · T-027-d0ck] 端侧工具的**会话上下文**。
 *
 * 主进程是单实例单窗口 ⇒ **多个 gaclaw 会话共用同一个 tab 池**
 * ⇒ 兜底选 tab 时必须知道"是谁在问"，否则会话 B 会读到会话 A 刚开的页面（串台）。
 */
export interface BrowserToolContext {
  /** 发起这次调用的会话 id（`ClientToolRequest.session_id`）。 */
  sessionId?: string | null;
}

/** 主进程 `sendInputEvent` 的白名单形状（⛔ 只出这几种，模型不能自造事件）。 */
export interface BrowserInputEvent {
  type: 'mouseDown' | 'mouseUp' | 'mouseMove' | 'mouseWheel' | 'keyDown' | 'char' | 'keyUp';
  /** 鼠标事件的窗口坐标（相对 webContents 客户区）。 */
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right';
  clickCount?: number;
  /** 键盘事件的字符 / 扫码。 */
  keyCode?: string;
  key?: string;
  code?: string;
  /** 滚轮增量。 */
  deltaY?: number;
}

let pool: BrowserTabPool | null = null;

/** `main.ts` 在 `registerBrowserTabIpc()` 里调一次。 */
export function setBrowserTabPool(next: BrowserTabPool | null): void {
  pool = next;
}

/** 有没有接线（单测 / 主进程没起时用）。 */
export function hasBrowserTabPool(): boolean {
  return pool !== null;
}

/**
 * ★ [T-340-pc] 读**本次调用所属 scope** 的 active tab。
 *
 * 池里的 active 已按 scope 分表 ⇒ 必须传自己那个 scope 去读；
 * 不传会落到 `'drawer'` ⇒ A 会话把抽屉里的 tab 当成"当前页"去操作（串台）。
 *
 * ⚠️ 读失败一律当没有（不抛 —— 选 tab 的兜底链还有本会话 / 最近创建两级）。
 */
function activeTabIdInScope(ctx?: BrowserToolContext): string | null {
  try {
    return pool?.activeTabId?.(browserScopeFor(ctx)) ?? null;
  } catch {
    return null;
  }
}

// ===========================================================================
// 纯逻辑：URL 校验（可单测，不依赖 electron）
// ===========================================================================

/** 允许的协议 —— ⛔ 不许 `file:` / `javascript:` / `data:`（本地文件 / XSS 面）。 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 校验并归一化 URL。
 * @returns 归一化后的 url；不合法 ⇒ 抛 Error（错误信息直接回给模型，要说人话）。
 */
export function normalizeBrowserUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('pc_browser_open 缺 url');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`pc_browser_open 的 url 不是合法 URL: ${String(raw).slice(0, 120)}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `pc_browser_open 只支持 http/https，收到 ${parsed.protocol}（file:/javascript:/data: 一律拒绝）`,
    );
  }
  return parsed.toString();
}

/** 池里有没有一个还活着、且正开着这个 url 的 tab。 */
export function findLiveTabId(
  entries: Iterable<[string, BrowserTabEntry]> | null,
  url: string,
): string | null {
  if (!entries) return null;
  for (const [tabId, entry] of entries) {
    if (entry.url !== url) continue;
    // tab 被关掉 ⇒ webContents 已销毁 ⇒ 不算活 tab（让 open 自己重建）。
    if (!entry.view || entry.view.webContents.isDestroyed()) continue;
    return tabId;
  }
  return null;
}

/**
 * ★ [2026-11-17 · T-027-d0ck] 挑一个**可以复用**的同 url tab。
 *
 * ★ [T-339] **先按 scope 过滤，再按归属排优先级**：
 *   - 条目没带 `scope`（老池 / 单测假条目）⇒ 视为通配（保持旧行为）；
 *   - 条目带了 `scope` 但跟本次的不同 ⇒ **一律不复用**（`session:S1` 不复用抽屉的，
 *     抽屉也不复用任何 session 的 —— 这正是 T-339 要消灭的串台）。
 *
 * 同 scope 内的优先级：
 * 1. **本会话**开的 tab（`origin:'agent'` 且 `sessionId` 相同）—— 最贴切；
 * 2. **用户自己**的 tab（`origin:'renderer'`）—— 共用池的本意：用户开着的那页，
 *    agent 直接用（PM 拍板"共用、可接管"）；
 * 3. 同 scope 里别的会话开的 tab —— 兜底（同一页没必要开第二个）。
 */
export function findReusableTabId(
  entries: Iterable<[string, BrowserTabEntry]> | null,
  url: string,
  ctx?: BrowserToolContext,
): string | null {
  if (!entries) return null;
  const wantScope = browserScopeFor(ctx);
  const sameSession: string[] = [];
  const userOwned: string[] = [];
  const others: string[] = [];
  for (const [tabId, entry] of entries) {
    if (entry.url !== url) continue;
    // tab 被关掉 ⇒ webContents 已销毁 ⇒ 不算活 tab（让 open 自己重建）。
    if (!entry.view || entry.view.webContents.isDestroyed()) continue;
    // ★ [T-339] 跨 scope 一律不复用（`scope === undefined` ⇒ 老池，当通配）。
    if (entry.scope !== undefined && entry.scope !== wantScope) continue;
    if (entry.origin === 'renderer') {
      userOwned.push(tabId);
    } else if (ctx?.sessionId && entry.sessionId === ctx.sessionId) {
      sameSession.push(tabId);
    } else {
      others.push(tabId);
    }
  }
  return sameSession[0] ?? userOwned[0] ?? others[0] ?? null;
}

// ===========================================================================
// pc_browser_open
// ===========================================================================

/** `pc_browser_open` 的入参形状（M0）。 */
export interface BrowserOpenArgs {
  url: unknown;
  /** M3 才用的 profile（partition 名）。M0 只做校验，不改池行为。 */
  profile?: unknown;
}

/**
 * 打开（或复用）一个浏览器 tab，返回 url / title / tabId。
 *
 * 结果**只走 stdout**，不产 artifacts（M0 不截图）。
 */
export async function pcBrowserOpen(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  let url: string;
  try {
    url = normalizeBrowserUrl(rawArgs && rawArgs.url);
  } catch (e) {
    return { status: 'error', error: (e as Error).message };
  }

  if (!pool) {
    return {
      status: 'error',
      error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试',
    };
  }

  try {
    // ① 先找活着的同 url tab ⇒ 共用（用户手动开的那个也能被 agent 复用）。
    const reused = findReusableTabId(pool.entries(), url, ctx);
    if (reused) {
      let title = '';
      try { title = pool.titleOf?.(reused) || ''; } catch { /* tab 刚好销毁 ⇒ 空标题 */ }
      // ⛔ [T-340-pc · 2026-12-08] 删除 `pool.focus(reused)`。
      //   旧注释（T-027）说「复用也要让用户看得见，否则用户毫无感知」—— 现在这个目的
      //   由**另一条路**达成了：主进程发 `gacode:browser-tab-opened` ⇒ AppShell 收到后
      //   就地打开该 session 的侧边栏 browser 面板。**不需要再抢焦点**。
      //   而 `focus()` 会 `setTopBrowserView + webContents.focus()` ⇒ 当 agent 在
      //   **用户没盯着**的那个 session 里复用一个 tab 时，会把用户的窗口硬生生顶到前台
      //   （正是 T-340 要消灭的现象）。实测已证明：抢焦点对后续输入/截图**毫无帮助**。
      return {
        status: 'ok',
        exitCode: 0,
        stdout: JSON.stringify({ tool: 'pc_browser_open', url, tabId: reused, reused: true, title }),
      };
    }

    // ② 没有 ⇒ 自己再起一个（用户关掉了 / 从来没开过）。
    const opened = await pool.open(url, {
      origin: 'agent',
      sessionId: ctx?.sessionId ?? null,
      // ★ [T-339] 落在**本会话**的 scope 里（侧边栏面板）；没有会话 ⇒ 抽屉。
      scope: browserScopeFor(ctx),
    });
    return {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_open',
        url,
        tabId: opened.tabId,
        title: opened.title || '',
        reused: false,
      }),
    };
  } catch (e) {
    return {
      status: 'error',
      error: `打开浏览器失败: ${(e as Error).message}`,
    };
  }
}

// ===========================================================================
// M1 · pc_browser_snapshot —— 只读 DOM 快照 + 元素编号表 + 硬限长
// ===========================================================================

/** 硬限长（回传前生效；防上下文顶爆）。 */
export const SNAPSHOT_LIMITS = {
  /** 正文文本字节上限（按 UTF-8 算，中文按 3 字节）。 */
  TEXT_BYTES: 8 * 1024,
  /** 元素表最多多少项。 */
  MAX_ELEMENTS: 200,
  /** 单个元素 text 最多多少字符（不是字节）。 */
  ELEMENT_TEXT_CHARS: 80,
  /** 整个 stdout JSON 字节上限（兜底，前面两项都过了也可能超）。 */
  TOTAL_BYTES: 12 * 1024,
} as const;

/**
 * snapshot 与 act 共用的「可交互元素」抽取器源码（在页面主世界里执行）。
 *
 * ★ 两份脚本必须同源：旧版 snapshot 先过滤不可见元素再编号，act 却对未过滤的
 *   querySelectorAll 取第 N 个 ⇒ 编号错位（实测 e132 点中屏幕外笔记 1120,2545）。
 *   现在编号、坐标、可见性都由这一段产出，严格一致。
 *
 * 覆盖：标准控件 / role / onclick / contenteditable / cursor:pointer 的 div、
 * 伪元素文字（::before/::after）、shadow DOM、同源 iframe（坐标换算到主 frame 视口）。
 */
export const INTERACTIVE_COLLECTOR_JS = `
  function __normText(v) { return String(v == null ? '' : v).replace(/\\s+/g, ' ').trim(); }
  function __ownText(el) {
    let t = el.innerText || el.value || el.getAttribute('aria-label') ||
            el.getAttribute('placeholder') || el.getAttribute('title') || '';
    try {
      for (const pe of ['::before', '::after']) {
        const c = getComputedStyle(el, pe).content;
        if (c && c !== 'none' && c !== 'normal') t = t + ' ' + c.replace(/^["']|["']$/g, '');
      }
    } catch (_) {}
    return __normText(t);
  }
  function __isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'a' || tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    const role = el.getAttribute('role') || '';
    if (/^(button|link|checkbox|radio|tab|menuitem|switch|option)$/.test(role)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('onpointerdown')) return true;
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') return true;
    try { if (getComputedStyle(el).cursor === 'pointer') return true; } catch (_) {}
    return false;
  }
  function __walk(root, ox, oy, out, depth, limit) {
    if (depth > 4 || out.length >= limit) return;
    let all;
    try { all = root.querySelectorAll('*'); } catch (_) { return; }
    for (const el of all) {
      if (out.length >= limit) break;
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      let cs;
      try { cs = getComputedStyle(el); } catch (_) { continue; }
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
      const left = ox + r.left, top = oy + r.top;
      const x = left + r.width / 2, y = top + r.height / 2;
      out.push({
        tag, text: __ownText(el).slice(0, 200),
        role: el.getAttribute('role') || '', placeholder: el.getAttribute('placeholder') || '',
        x: Math.round(x), y: Math.round(y),
        left: Math.round(left), top: Math.round(top),
        width: Math.round(r.width), height: Math.round(r.height),
        interactive: __isInteractive(el),
        inView: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
      });
      // shadow DOM 与主 frame 共用坐标系 ⇒ 偏移不变；iframe 是独立坐标系 ⇒ 叠加 host 左上角。
      if (el.shadowRoot) __walk(el.shadowRoot, ox, oy, out, depth + 1, limit);
      if (tag === 'iframe') {
        try {
          const d = el.contentDocument;
          if (d && d.body) __walk(d.body, left, top, out, depth + 1, limit);
        } catch (_) { /* 跨域 iframe 读不到 ⇒ 跳过 */ }
      }
    }
  }
  function __collectAll(limit) {
    const out = [];
    const b = document.body || document.documentElement;
    if (b) __walk(b, 0, 0, out, 0, limit || 3000);
    return out;
  }
  function __collectInteractive(limit) {
    return __collectAll(4000).filter(function (e) { return e.interactive && e.inView; }).slice(0, limit || 400);
  }
`;

/** 页面里注入的那段**只读**脚本（固定常量，⛔ 模型不能改）。 */
export const SNAPSHOT_SCRIPT = `(() => {
  ${INTERACTIVE_COLLECTOR_JS}
  // ⛔ 只读：不改 DOM、不发请求、不取凭据或本地存储
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','IFRAME']);
  const body = document.body || document.documentElement;
  if (!body) return { title: document.title || '', url: location.href, text: '', elements: [] };

  // ① 可读文本：TreeWalker 只收文本节点，跳过 script/style/隐藏元素
  const chunks = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (!p || SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
      const s = (n.nodeValue || '').trim();
      if (!s) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n;
  while ((n = walker.nextNode())) {
    const s = (n.nodeValue || '').replace(/\\s+/g, ' ').trim();
    if (s) chunks.push(s);
    if (chunks.length > 4000) break;   // 页面再大也不让注入层爆
  }

  // ② 可交互元素 → 编号表素材（与 act 的 ELEM_IDX 解析共用同一段抽取器）
  const elements = __collectInteractive(${SNAPSHOT_LIMITS.MAX_ELEMENTS}).map(function (e) {
    return { tag: e.tag, text: e.text, role: e.role, placeholder: e.placeholder, x: e.x, y: e.y };
  });
  return {
    title: document.title || '', url: location.href, text: chunks.join('\\n'), elements,
    viewport: { w: innerWidth, h: innerHeight },
    // ★ [T-028] 坐标系契约：滚动位置 + 缩放比（截图物理像素 / CSS px）
    scroll: {
      x: Math.round(typeof scrollX === 'number' ? scrollX : 0),
      y: Math.round(typeof scrollY === 'number' ? scrollY : 0),
    },
    // ⛔ 用裸全局 + typeof 守卫（写成 window.devicePixelRatio 在精简 stub 里会炸）
    scale: (typeof devicePixelRatio === 'number' ? devicePixelRatio : 1),
  };
})()`;

/**
 * ★ [T-028] 只读**视口信息**脚本（固定常量，⛔ 模型不能改）。
 *
 * 用来拿「坐标系契约」里的三个数：视口尺寸 / 滚动位置 / 缩放比。
 */
export const VIEWPORT_INFO_SCRIPT = `(() => ({
  vw: innerWidth, vh: innerHeight,
  sx: Math.round(scrollX), sy: Math.round(scrollY),
  dpr: window.devicePixelRatio || 1,
}))()`;

/**
 * [T-060] 只读地找「真正能滚的元素」+ 当前滚动位置。
 * 小红书这类站点常见：window.scrollY 恒为 0，真正的内容在某个 overflow:auto 容器里。
 * ⛔ 固定常量，模型参数不进 JS。
 */
export const SCROLL_DIAGNOSE_SCRIPT = `(() => {
  const winY = Math.round(scrollY || 0);
  const candidates = [];
  const all = document.querySelectorAll('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const st = el.scrollTop || 0;
    const sh = el.scrollHeight || 0;
    const ch = el.clientHeight || 0;
    if (sh > ch + 2) {
      const r = el.getBoundingClientRect();
      candidates.push({
        tag: (el.tagName || '').toLowerCase(),
        id: el.id || '', cls: String(el.className || '').slice(0, 60),
        top: Math.round(st), max: Math.round(sh - ch),
        x: Math.round(Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2))),
        y: Math.round(Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2))),
      });
    }
  }
  // prefer large scrollable containers with real content, not tiny inner widgets
  candidates.sort((a,b) => (b.max - a.max) || (b.top - a.top));
  return { winY, count: candidates.length, top: candidates.slice(0, 8) };
})()`;

/** 注入脚本返回的原始形状。 */
export interface RawSnapshot {
  title?: unknown;
  url?: unknown;
  text?: unknown;
  elements?: unknown;
  viewport?: unknown;
  /** ★ [T-028] 页面滚动位置（viewport 坐标 vs 文档坐标 的换算基准）。 */
  scroll?: unknown;
  /** ★ [T-028] devicePixelRatio（截图物理像素 / CSS px 的比）。 */
  scale?: unknown;
}

/** 带编号的元素（模型引用 `e12` 用）。 */
export interface SnapshotElement {
  id: string;
  tag: string;
  text: string;
  role?: string;
  placeholder?: string;
  /** 中心点的 viewport 坐标（与 act 点击坐标同源）。 */
  x?: number;
  y?: number;
}

/** 编号表内存态（按 tabId 存；⛔ 不落盘、不进日志）。 */
const elementIndex = new Map<string, { ids: string[]; at: number }>();

/** 本次快照的编号集是否有效（M2 `act` 用：引用过期编号 ⇒ stale_element_ref）。 */
export function isFreshElementRef(tabId: string, ref: string): boolean {
  const rec = elementIndex.get(tabId);
  return !!rec && rec.ids.includes(ref);
}

/** 清空某个 tab 的编号表（tab 销毁时调）。 */
export function clearElementIndex(tabId: string): void {
  elementIndex.delete(tabId);
}

/** 按 UTF-8 字节截断字符串（不切坏 surrogate pair）。 */
function truncateUtf8(s: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  // 用 Buffer 的 decoder 保证不吐出半个汉字 / 半个 emoji
  const cut = buf.subarray(0, maxBytes).toString('utf8');
  return { text: cut, truncated: true };
}

/** 从原始注入结果造出「编号元素表」（纯函数，可单测）。 */
export function buildElementIndex(tabId: string, raw: unknown): SnapshotElement[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: SnapshotElement[] = [];
  for (let i = 0; i < list.length && out.length < SNAPSHOT_LIMITS.MAX_ELEMENTS; i += 1) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const text = String(o.text ?? '').slice(0, SNAPSHOT_LIMITS.ELEMENT_TEXT_CHARS);
    const item: SnapshotElement = {
      id: `e${i + 1}`,
      tag: String(o.tag ?? '').slice(0, 30),
      text,
    };
    if (o.role) item.role = String(o.role).slice(0, 30);
    if (o.placeholder) item.placeholder = String(o.placeholder).slice(0, 80);
    if (Number.isFinite(o.x)) item.x = Math.round(o.x as number);
    if (Number.isFinite(o.y)) item.y = Math.round(o.y as number);
    out.push(item);
  }
  elementIndex.set(tabId, { ids: out.map((x) => x.id), at: Date.now() });
  return out;
}

/**
 * ★ [T-338 Step1] `snapshot` 输出里的诊断**瘦身版**（控制体积）。
 *
 * ⛔ 完整诊断走 `pc_browser_diagnose`（console 50 / failedLoads 20 / message 500 字）。
 *    这里是**每次读页面都顺带带**的 ⇒ 必须小：console ≤ 10、failedLoads ≤ 10，
 *    单条 message 再砍到 200 字（source 100）。
 *
 * @param level `0` = 完整瘦身（10+10 条）；`1` = 只留 3 条 console；`2` = 只留结论。
 *   总量兜底时逐级降，保证 stdout 不超 12KB。
 */
export function compactDiagnosticsForSnapshot(
  diag: BrowserDiagnosticsReport | null,
  level: 0 | 1 | 2 = 0,
): Record<string, unknown> | null {
  if (!diag) return null;
  const base: Record<string, unknown> = {
    ok: diag.ok,
    state: diag.load?.state ?? 'loading',
    httpStatus: diag.httpStatus,
    summary: String(diag.summary ?? '').slice(0, 400),
    ...(diag.load?.error
      ? { error: { code: diag.load.error.code, desc: String(diag.load.error.desc ?? '').slice(0, 120) } }
      : {}),
  };
  if (level >= 2) return base;

  const n = level === 1 ? 3 : 10;
  const consoleRows = (diag.console ?? []).slice(-n).map((c) => ({
    level: String(c.level ?? '').slice(0, 16),
    message: String(c.message ?? '').slice(0, 200),
    line: c.line ?? 0,
    ...(c.source ? { source: String(c.source).slice(0, 100) } : {}),
  }));
  const failedRows = level === 1
    ? []
    : (diag.failedLoads ?? []).slice(-n).map((f) => ({
      url: String(f.url ?? '').slice(0, 200),
      code: f.code ?? 0,
      desc: String(f.desc ?? '').slice(0, 120),
    }));
  return {
    ...base,
    ...(consoleRows.length ? { console: consoleRows } : {}),
    ...(failedRows.length ? { failedLoads: failedRows } : {}),
    // ★ 告诉模型「还有更多」+ 去哪个工具拿全量
    ...(diag.console?.length > n || diag.failedLoads?.length > n
      ? { more: '诊断已截断；要完整清单请调 pc_browser_diagnose' }
      : {}),
  };
}

/**
 * 把原始快照**压成**回传给模型的紧凑 JSON 字符串（纯函数，可单测）。
 *
 * ⚠️ 三层限长全在这里做，⛔ 不许把 raw 直接 JSON.stringify 出去。
 *
 * ★ [T-338 Step1] `diagnostics` 是**顺带**带回的加载诊断（瘦身版，≤ 10 条 console）
 *   —— 白屏时 `text`/`elements` 都是空的，模型靠这一段才知道「为什么空」。
 */
export function buildSnapshotOutput(args: {
  tabId: string;
  raw: RawSnapshot;
  cursor?: number;
  limit?: number;
  diagnostics?: BrowserDiagnosticsReport | null;
}): string {
  const { tabId, raw } = args;
  const fullText = typeof raw.text === 'string' ? raw.text : '';
  const cursor = Number.isInteger(args.cursor) && (args.cursor as number) > 0 ? (args.cursor as number) : 0;
  const limit = Number.isInteger(args.limit) && (args.limit as number) > 0
    ? Math.min(args.limit as number, SNAPSHOT_LIMITS.TEXT_BYTES)
    : SNAPSHOT_LIMITS.TEXT_BYTES;

  // ① 正文按 cursor 分页 + 字节截断
  const page = Buffer.from(fullText, 'utf8').subarray(cursor, cursor + limit).toString('utf8');
  const nextCursor = cursor + Buffer.from(page, 'utf8').length;
  const textTruncated = nextCursor < Buffer.from(fullText, 'utf8').length;

  // ② 元素表（只在第一页带；后续页不重复塞 200 项进上下文）
  const elements = cursor === 0 ? buildElementIndex(tabId, raw.elements) : [];

  const base = {
    tool: 'pc_browser_snapshot',
    tabId,
    url: typeof raw.url === 'string' ? raw.url.slice(0, 500) : '',
    title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
    viewport: raw.viewport && typeof raw.viewport === 'object' ? raw.viewport : undefined,
    // ★ [T-028] 坐标系契约：滚动位置 + 缩放比
    scroll: raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : undefined,
    scale: typeof raw.scale === 'number' ? raw.scale : undefined,
    text: page,
    elements,
    truncated: textTruncated || (cursor === 0 && Array.isArray(raw.elements) && raw.elements.length > SNAPSHOT_LIMITS.MAX_ELEMENTS),
    ...(textTruncated ? { next_cursor: nextCursor } : {}),
  };

  // ③ 总量兜底：还超就**依次**砍 text、再砍元素表，直到 ≤ 12KB。
  //    ⚠️ 光砍 text 不够 —— 200 项元素表本身就可能 > 12KB（实测 24KB）⇒
  //       上一版只砍 text 时 stdout 照样 24635 字节（单测 GC-P31-12 抓到）。
  //    ⚠️ 用循环算真实 JSON 字节，不靠估算（JSON 转义会放大字节数）。
  const render = (
    text: string,
    elems: SnapshotElement[],
    forceTruncated: boolean,
    diagLevel: 0 | 1 | 2 = 0,
  ): string => {
    // ★ 游标语义：只看**正文实际给了多少字节** ⇒ 严格前进（at > cursor）
    //   且原文还没读完（at < fullBytes）才给 next_cursor。
    //   ⛔ text 被兜底砍到 0 时 at === cursor ⇒ **不给**（给了 0 就是假游标，
    //      模型拿 cursor=0 无限重读 ⇒ 测出来过 next_cursor>0 的坑）。
    const at = cursor + Buffer.byteLength(text, 'utf8');
    const hasMore = at > cursor && at < Buffer.byteLength(fullText, 'utf8');
    const diag = compactDiagnosticsForSnapshot(args.diagnostics ?? null, diagLevel);
    return JSON.stringify({
      ...base, text, elements: elems, truncated: base.truncated || forceTruncated,
      // ★ [T-338 Step1] 诊断跟着走（`null` = 老主进程 / 读不到 ⇒ 不塞这个键）
      ...(diag ? { diagnostics: diag } : {}),
      ...(hasMore ? { next_cursor: at } : {}),
    });
  };
  let out = render(page, elements, false);
  if (Buffer.byteLength(out, 'utf8') > SNAPSHOT_LIMITS.TOTAL_BYTES) {
    // ① 先砍 text（按 UTF-8 字节，decoder 保证不切坏汉字）
    let cut = page;
    let candidate = out;
    let guard = 0;
    while (Buffer.byteLength(candidate, 'utf8') > SNAPSHOT_LIMITS.TOTAL_BYTES && cut.length > 0 && guard < 64) {
      const nextBytes = Math.max(0, Math.floor(Buffer.byteLength(cut, 'utf8') / 2));
      const next = cut.slice(0, Math.floor(cut.length / 2));   // ⛔ 用字符二分，必然递减到空串
      cut = truncateUtf8(next, nextBytes).text;
      candidate = render(cut, elements, true);
      guard += 1;
      if (cut === '' ) break;
    }
    // ② text 砍到 0 还超 ⇒ 砍元素表（同样带保护）
    let elems = elements;
    let guard2 = 0;
    while (Buffer.byteLength(candidate, 'utf8') > SNAPSHOT_LIMITS.TOTAL_BYTES && elems.length > 0 && guard2 < 32) {
      elems = elems.slice(0, Math.floor(elems.length / 2));
      candidate = render(cut, elems, true);
      guard2 += 1;
    }
    // ③ ★ [T-338 Step1] 最后砍诊断明细（**只留结论**）—— 结论是白屏时最有价值的那一行，
    //    ⛔ 不能先砍它；只有 text/元素都砍空了还超才动它。
    if (Buffer.byteLength(candidate, 'utf8') > SNAPSHOT_LIMITS.TOTAL_BYTES) {
      candidate = render(cut, elems, true, 1);
    }
    if (Buffer.byteLength(candidate, 'utf8') > SNAPSHOT_LIMITS.TOTAL_BYTES) {
      candidate = render(cut, elems, true, 2);
    }
    out = candidate;
  }
  return out;
}

/**
 * 选一个活 tab：`tabId` ⇒ `url` ⇒ **兜底**。
 *
 * ★ [2026-11-17 · T-027-d0ck] 兜底顺序改了（原来 = "最近创建的"）：
 *
 * 1. **当前 active 的 tab** —— 用户此刻正看着的那页（agent 缺省读它，最合直觉）；
 * 2. **本会话开的 tab** —— 主进程单实例单窗口 ⇒ 多个 gaclaw 会话**共用**一个池
 *    ⇒ 不加会话约束就会串台（会话 B 读到会话 A 刚开的页面）；
 * 3. 最近创建的活 tab —— 最后兜底。
 *
 * ⚠️ 明确指定了 `tabId` / `url` 却找不到 ⇒ **不猜，报错**（老行为不变）。
 */
export function resolveLiveTab(
  entries: Iterable<[string, BrowserTabEntry]> | null,
  wanted: { tabId?: string | null; url?: string | null },
  ctx?: BrowserToolContext & { activeTabId?: string | null },
): string | null {
  if (!entries) return null;
  const live: Array<[string, BrowserTabEntry]> = [];
  for (const [id, e] of entries) {
    if (!e?.view || e.view.webContents.isDestroyed()) continue;
    live.push([id, e]);
  }
  if (!live.length) return null;
  if (wanted.tabId) {
    const hit = live.find(([id]) => id === wanted.tabId);
    if (hit) return hit[0];
  }
  if (wanted.url) {
    const hit = live.find(([, e]) => e.url === wanted.url);
    if (hit) return hit[0];
  }
  if (wanted.tabId || wanted.url) return null;   // 明确指定了却找不到 ⇒ 不猜

  // ── 兜底：active → 本会话 → 最近创建 ──
  if (ctx?.activeTabId) {
    const hit = live.find(([id]) => id === ctx.activeTabId);
    if (hit) return hit[0];
  }
  if (ctx?.sessionId) {
    const own = live.filter(([, e]) => e.origin === 'agent' && e.sessionId === ctx.sessionId);
    if (own.length) {
      own.sort((a, b) => (b[1].lastUsedAt ?? b[1].createdAt) - (a[1].lastUsedAt ?? a[1].createdAt));
      return own[0][0];
    }
  }
  live.sort((a, b) => b[1].createdAt - a[1].createdAt);
  return live[0][0];
}

/** `pc_browser_snapshot` 的端侧实现。 */
export async function pcBrowserSnapshot(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  if (!pool.evalInTab) {
    return { status: 'error', error: '这个 PC 版本的浏览器不支持读页面（evalInTab 未接线）' };
  }

  const args = rawArgs || {};
  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可读取的浏览器页面（tab 可能已被关掉）—— 请先 pc_browser_open 打开一个页面',
    };
  }

  try {
    // ⚠️ 脚本是本模块的固定常量 ⇒ 模型给的任何参数都**不会**拼进 JS 里。
    const raw = (await pool.evalInTab(tabId, SNAPSHOT_SCRIPT)) as RawSnapshot;
    if (!raw || typeof raw !== 'object') {
      return { status: 'error', error: '页面读取失败：注入脚本没有返回快照对象' };
    }
    const stdout = buildSnapshotOutput({
      tabId,
      raw,
      cursor: typeof args.cursor === 'number' ? args.cursor : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      // ★ [T-338 Step1] 顺带带回加载诊断（瘦身版）—— 白屏时只有这一段能解释原因
      diagnostics: readDiagnostics(tabId),
    });
    return { status: 'ok', exitCode: 0, stdout };
  } catch (e) {
    return { status: 'error', error: `读取页面失败: ${(e as Error).message}` };
  }
}

// ===========================================================================
// ★ [T-338 Step1] 加载诊断 —— 「这个页面为什么打不开 / 白屏」
//
// ## 病根
//
//   之前 `did-fail-load` 全仓一个都没监听，`console-message` 只挂在主窗口上
//   ⇒ 页面 404 / 被墙 / JS 崩了，端侧什么都读不到
//   ⇒ `snapshot` 回 `{text:"", elements:[]}`，模型只能看到一片空白。
//
// ## 两条出口
//
//   ① `pc_browser_snapshot` 顺带带一段**瘦身版**（console ≤10 条）—— 每次看页面都有；
//   ② `pc_browser_diagnose` 回**完整版**（console ≤50 / failedLoads ≤20）—— 专门排查。
// ===========================================================================

/**
 * 读一条 tab 的诊断（没接线 / 读失败 ⇒ `null`，不抛）。
 *
 * ⚠️ 老版本主进程没有 `diagnostics` 这个成员 ⇒ 返回 `null`
 *    ⇒ snapshot 输出里就不出现 `diagnostics` 键（⛔ 不编一份「正常」骗模型）。
 */
function readDiagnostics(
  tabId: string,
  opts?: { consoleLimit?: number; failedLoadsLimit?: number },
): BrowserDiagnosticsReport | null {
  if (!pool?.diagnostics) return null;
  try {
    return pool.diagnostics(tabId, opts) ?? null;
  } catch {
    return null;
  }
}

/**
 * ★ [T-338 Step1] `pc_browser_diagnose` —— 完整加载诊断。
 *
 * 回答「这个页面为什么打不开 / 为什么白屏」：HTTP 状态码、主框架错误、
 * console 的 warning/error、失败的子资源，外加一句**自动生成的结论**（`summary`）。
 *
 * ## 与 `pc_browser_snapshot` 的分工
 *
 * - `snapshot`：页面**内容**（文本 + 元素表）+ 一小段诊断（≤10 条 console）；
 * - `diagnose`：**只**看诊断，但给全（console 50 / failedLoads 20）+ 每条报错细节。
 *
 * ⇒ 白屏时先 `snapshot`（顺带就知道结论）；结论指向「控制台报错」再来这里要全量。
 */
export async function pcBrowserDiagnose(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  const args = rawArgs || {};
  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可诊断的浏览器页面（tab 可能已被关掉）—— 请先 pc_browser_open 打开一个页面',
    };
  }

  // ⚠️ 没接线 = 老主进程 ⇒ 如实说，不假装「页面正常」（那会把白屏误报成 ok）
  if (!pool.diagnostics) {
    return {
      status: 'error',
      error: '这个 PC 版本的浏览器不提供加载诊断（diagnostics 未接线）—— 升级客户端后再试',
    };
  }

  let report: BrowserDiagnosticsReport | null = null;
  try {
    report = pool.diagnostics(tabId) ?? null;
  } catch (e) {
    return { status: 'error', error: `读取加载诊断失败: ${(e as Error).message}` };
  }
  if (!report) {
    return { status: 'error', error: '这个标签的加载诊断已丢失（tab 可能刚被关掉）—— 请重新 pc_browser_open' };
  }

  let title = '';
  try { title = pool.titleOf?.(tabId) || ''; } catch { /* ignore */ }

  return {
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({
      tool: 'pc_browser_diagnose',
      tabId,
      title,
      // ★ 顶层就把结论摊开 —— 模型不用挖嵌套
      ...report,
      /**
       * ⚠️ `ok` 的口径（跟池层一致）：`load.state === 'ok'`。
       *    ⇒ 还在加载（loading）算 `ok:false` —— 「没打开」和「打开了」是模型要分清的第一件事。
       */
      hint: report.ok
        ? '页面加载正常。若内容仍不符合预期（如列表为空），那是页面自身的数据问题，可 pc_browser_snapshot 读页面文字确认。'
        : '页面没有正常打开。先看 summary 一句话结论；console/failedLoads 里有具体报错。必要时 pc_browser_open 重新打开一次。',
    }),
  };
}

// ===========================================================================
// M2 · pc_browser_act —— 信任输入注入（click / type） + 危险动作闸门
// ===========================================================================

/** 危险动作元素文本（L3 硬拒）。命中 ⇒ 端侧直接拒，绝不注入。 */
// ⛔ 中文不用 \b（中文不在 \w，\b 失效）；⛔ 不加「确定/确认/搜索/发送/提交」
//   （模态框到处都是 + 搜索/发送是核心功能）—— 只留**不可逆 / 影响账号**的动词。
//   与服务端 `gaclaw/src/llm/browser-guard.js` 的 DANGEROUS_WORDS **同口径**。
export const DANGEROUS_ACTION_RE =
  /(下单|支付|付款|删除|移除|注销|退出登录|绑定|解绑|举报|投诉|拉黑)/;

/**
 * 判定一次点击/输入是否算「危险动作」（L3）。
 *
 * ⛔ 这是**端侧最后一道兜底**（真闸门在端侧 `gate.ts` + 服务端 `browser-guard`）。
 * 端侧判不出来的（元素文本拿不到的），由服务端按动作名/域名判。
 *
 * @returns 命中原因；没命中返回 null。
 */
export function isDangerousAction(targetText: string | null, action: string): string | null {
  if (action === 'type' || action === 'press' || action === 'scroll') return null;  // 非点击动作无「元素文本」语义
  if (!targetText) return null;                       // 拿不到元素文本 ⇒ 端侧判不了，交给服务端按动作/域名判
  if (DANGEROUS_ACTION_RE.test(targetText)) {
    return '元素文本命中危险词（下单/支付/删除/注销…）';
  }
  return null;
}

/**
 * M2 主函数：在活 tab 上做一次点击（trusted）或输入（trusted）。
 *
 * `target` 支持四种写法：
 *   · `e12`        → snapshot 生成的元素编号（与 snapshot 共用抽取器 ⇒ 编号/坐标同源）
 *   · `text:我知道了` → 按**可见文字**精确定位（div / 伪元素 / shadow DOM / 同源 iframe 都支持）
 *   · `@1120,2545`  → 按 viewport 坐标点击（兜底手段；屏幕外直接拒）
 *   · CSS           → `[data-x]` / `button.login` 等简单选择器（class/id/attr）
 *
 * ⚠️ 点击**绝对**走 `pool.input`（`webContents.sendInputEvent`）⇒ trusted 事件。
 * ⚠️ 危险动作（命中 `isDangerousAction`）⇒ 端侧直接拒（L3 兜底）。
 * ⚠️ 任何定位方式拿到的坐标，注入前都统一过**视口边界校验**，屏幕外的绝不点。
 */
/**
 * [T-060] 浏览器**回退**：固定脚本 history.back()（模型参数不进 JS）。
 * 不开放 Alt+Left 组合键（会误触系统/地址栏快捷键），只在当前活 tab 内回退一步。
 */
const BACK_SCRIPT = `(() => {
  history.back();
  return { url: location.href, title: document.title || '' };
})()`;

/**
 * [T-060] 浏览器窗口前后台工具：截图/操作前把实例拉到前台，用完后再最小化回去。
 * `action`: 'front' | 'minimize'
 */
export async function pcBrowserWindow(
  rawArgs: Record<string, unknown> | null,
): Promise<ClientToolResult> {
  if (!pool) return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  const args = rawArgs || {};
  const action = typeof args.action === 'string' ? args.action : '';
  if (action !== 'front' && action !== 'minimize') {
    return { status: 'error', error: 'pc_browser_window 只支持 action=front / minimize' };
  }
  const fn = action === 'front' ? pool.bringToFront : pool.minimize;
  if (!fn) {
    return { status: 'error', error: `这个 PC 版本不支持窗口 ${action} 控制（主进程未接线）` };
  }
  let ok = false;
  try { ok = fn() !== false; } catch { ok = false; }
  if (!ok) return { status: 'error', error: `窗口 ${action} 控制失败` };
  return {
    status: 'ok', exitCode: 0,
    stdout: JSON.stringify({ tool: 'pc_browser_window', action, message: action === 'front' ? '已把 Gacode 窗口拉到前台' : '已把 Gacode 窗口最小化' }),
  };
}

export async function pcBrowserBack(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  if (!pool.evalInTab) return { status: 'error', error: '这个 PC 版本的浏览器不支持回退（evalInTab 未接线）' };
  const args = rawArgs || {};
  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return { status: 'error', error: '没有可回退的浏览器页面（tab 可能已被关掉）—— 请先 pc_browser_open 打开一个页面' };
  }
  // ⛔ [T-340-pc 已实测] 删除写前 activate：停泊（负坐标 = 用户看不见）状态下
  //    `sendInputEvent` 照样能打中页面（探针验证 keys=["b"]），CDP 键盘同样可用（["a"]）。
  //    旧注释「必须顶层可见才点得中」是**错的** —— 那套 activate 唯一效果是抢用户焦点。
  try {
    const info = await pool.evalInTab(tabId, BACK_SCRIPT) as { url?: string; title?: string };
    return {
      status: 'ok', exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_back', tabId,
        url: info?.url || '', title: info?.title || '',
        message: '已发起历史回退（history.back）；页面可能异步导航，请随后 pc_browser_snapshot 确认当前页面。',
      }),
    };
  } catch (e) {
    return { status: 'error', error: `回退失败: ${(e as Error).message}` };
  }
}

export async function pcBrowserAct(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  if (!pool.evalInTab || !pool.input) {
    return { status: 'error', error: '这个 PC 版本的浏览器不支持操作页面（input 未接线）' };
  }

  const args = rawArgs || {};
  const action = typeof args.action === 'string' ? args.action : '';
  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可操作的浏览器页面（tab 可能已被关掉）—— 请先 pc_browser_open 打开一个页面',
    };
  }

  // ⛔ [T-340-pc 已实测] 删除写前 activate：停泊（负坐标 = 用户看不见）状态下
  //    `sendInputEvent` 照样能打中页面（探针验证 keys=["b"]），CDP 键盘同样可用（["a"]）。
  //    旧注释「必须顶层可见才点得中」是**错的** —— 那套 activate 唯一效果是抢用户焦点。

  // M2 + [2026-11-17] press：click / type 之外再加**白名单按键**（Escape 关弹窗 / PageDown 翻页）。
  //   ⚠️ 只放行下表的键 —— 模型不能借 press 发任意组合键（地址栏 / 系统热键 / 刷新都不给）。
  if (action !== 'click' && action !== 'type' && action !== 'press' && action !== 'scroll') {
    return {
      status: 'error',
      error: `pc_browser_act 目前只支持 action=click / type / press / scroll，收到 "${action}"`,
    };
  }

  // ★ [T-060] scroll —— trusted mouseWheel（浏览器页面内滚动）。
  //   小红书/抖音这类无限流页面里，键盘 PageDown 经常不生效（焦点在视频/卡片里）；
  //   真正像人一样滚动的是 mouseWheel（BrowserInputEvent 白名单已支持 deltaY）。
  //   ⛔ 参数只认固定方向 + 有界 step（最大 2400 CSS px），模型不能自造任意事件。
  if (action === 'scroll') {
    const direction = typeof args.direction === 'string' ? args.direction : 'down';
    if (direction !== 'down' && direction !== 'up') {
      return { status: 'error', error: 'scroll 只支持 direction=down / up（收到 "' + direction + '"）' };
    }
    const rawAmount = typeof args.amount === 'number' ? args.amount : 800;
    if (!Number.isFinite(rawAmount) || rawAmount < 1) {
      return { status: 'error', error: 'scroll 的 amount 必须是正数（默认 800 CSS px）' };
    }
    const amount = Math.min(Math.round(rawAmount), 2400);
    const deltaY = direction === 'down' ? amount : -amount;

    type ScrollDiag = { winY: number; count: number; top: Array<{ tag: string; id: string; cls: string; top: number; max: number; x: number; y: number }> };
    let before: ScrollDiag | null = null;
    try { before = await pool.evalInTab(tabId, SCROLL_DIAGNOSE_SCRIPT) as ScrollDiag; } catch { /* 页面可能正在导航 */ }

    const totalTop = (d: ScrollDiag | null) =>
      d ? d.winY + (d.top || []).reduce((n, e) => n + (e.top || 0), 0) : 0;
    const beforeTotal = totalTop(before);

    // ① 先在视口中心发一次 trusted wheel（正常页面这样就能滚）
    pool.input(tabId, { type: 'mouseMove', x: 640, y: 360 });
    pool.input(tabId, { type: 'mouseWheel', x: 640, y: 360, deltaY });
    await new Promise((r) => setTimeout(r, 180));

    let after: ScrollDiag | null = null;
    try { after = await pool.evalInTab(tabId, SCROLL_DIAGNOSE_SCRIPT) as ScrollDiag; } catch { /* ignore */ }
    let method = 'viewport-wheel';

    // ② 关键修复：小红书等站点 window.scrollY 恒为 0，真正内容在内部 overflow 容器。
    //    wheel 没动任何容器 ⇒ 把 wheel 打到最大可滚动容器的中心再试一次。
    let scrolled = totalTop(after) > beforeTotal;
    if (!scrolled && after && after.top && after.top.length) {
      const target = after.top[0];
      pool.input(tabId, { type: 'mouseMove', x: target.x, y: target.y });
      pool.input(tabId, { type: 'mouseWheel', x: target.x, y: target.y, deltaY });
      await new Promise((r) => setTimeout(r, 180));
      try { after = await pool.evalInTab(tabId, SCROLL_DIAGNOSE_SCRIPT) as ScrollDiag; } catch { /* ignore */ }
      scrolled = totalTop(after) > beforeTotal;
      method = 'container-wheel';
    }

    if (!scrolled) {
      return {
        status: 'error',
        error: 'scroll 没有让页面或任何可滚动容器移动（window.scrollY 与所有 scrollTop 均未变化）—— 页面可能被登录遮罩/固定层挡住，或用自定义手势滚动。请 pc_browser_snapshot 看是否有遮罩按钮需先关闭。',
      };
    }

    return {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_act', action: 'scroll', tabId,
        direction, amount, deltaY, method,
        before: before ? { window: before.winY, containers: (before.top || []).map(e => e.top) } : null,
        after: after ? { window: after.winY, containers: (after.top || []).map(e => e.top) } : null,
        scrolled: true,
        next: 'call pc_browser_snapshot to read newly visible content',
      }),
    };
  }

  // ★ [2026-11-17] press —— trusted keyDown/keyUp（浏览器页面内），用于：
  //   · Escape     关闭遮罩 / 弹窗（够不着按钮时优先，不用盲点坐标）
  //   · Enter/Tab  表单与焦点推进
  //   · PageDown/PageUp/ArrowUp/ArrowDown/Home/End  页面滚动（兜底；无限流优先 scroll）
  //   ⛔ 不含 Ctrl/Alt/Meta/F5/Cmd+R 之类 —— 不许刷新、开地址栏、切标签、触发系统热键。
  if (action === 'press') {
    const key = typeof args.key === 'string' ? args.key : typeof args.target === 'string' ? args.target : '';
    const ALLOWED_PRESS_KEYS = new Set([
      'Escape', 'Enter', 'Tab', 'Backspace', 'Delete',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      'PageUp', 'PageDown', 'Home', 'End', 'Space',
    ]);
    if (!ALLOWED_PRESS_KEYS.has(key)) {
      return {
        status: 'error',
        error: `press 只支持白名单按键: ${[...ALLOWED_PRESS_KEYS].join(' / ')}（收到 "${key}"）`,
      };
    }
    const keyCode = key === 'Space' ? ' ' : key;
    // Electron 的 trusted 键盘事件必须先让 view 顶层 + focus（main.ts 现在只对 mouse 做，
    //   key 事件前先发一个 harmless mouseMove 到 (0,0) 触发 focus —— 不改页面内容）。
    pool.input(tabId, { type: 'mouseMove', x: 0, y: 0 });
    pool.input(tabId, { type: 'keyDown', keyCode, key });
    pool.input(tabId, { type: 'keyUp', keyCode, key });
    return {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_act',
        action: 'press',
        tabId,
        key,
        message: `已按键 ${key}（trusted）`,
      }),
    };
  }

  // ── 危险动作：L3 端侧兜底 ──────────────────────────────────────────────
  if (action === 'click') {
    // text: 目标本身就是要点的可见文字 ⇒ 也要过闸门（否则「删除」这类按钮会被 text 定位绕过）
    const targetStr = typeof args.target === 'string' ? args.target : '';
    const fromTarget = targetStr.startsWith('text:') ? targetStr.slice('text:'.length) : null;
    const targetText = typeof args.text === 'string' ? args.text : fromTarget;
    const danger = isDangerousAction(targetText, action);
    if (danger) {
      return {
        status: 'error',
        error: `危险动作被端侧闸门拦截：${danger}。这类操作（发布/提交/删除等）需要你在电脑上手动确认后操作，agent 不能代点。`,
      };
    }
  }

  try {
    // ── 定位元素坐标 ────────────────────────────────────────────────────
    const target = args.target;
    const targetStr = typeof target === 'string' ? target : '';
    let pos: {
      found: boolean; x?: number; y?: number; vw?: number; vh?: number;
      reason?: string; tag?: string; text?: string; via?: string;
    } = { found: false, reason: '缺 target' };

    if (targetStr.startsWith('text:')) {
      // ── A：按可见文字精确定位 ──────────────────────────────────────────
      const needle = targetStr.slice('text:'.length).replace(/\\s+/g, ' ').trim();
      if (!needle) {
        return { status: 'error', error: 'text: 后面要跟可见文字（例：text:我知道了）' };
      }
      const script = `(() => {
        ${INTERACTIVE_COLLECTOR_JS}
        const q = ${JSON.stringify(needle)}.replace(/\\s+/g, ' ').trim();
        const all = __collectAll(6000);
        let m = all.filter(function (e) { return e.text === q; });       // 精确匹配优先
        if (!m.length) m = all.filter(function (e) { return e.text.indexOf(q) !== -1; });
        if (!m.length) return { found: false, reason: '页面上找不到这段文字: ' + q, vw: innerWidth, vh: innerHeight };
        m = m.filter(function (e) { return e.inView; });                  // ⛔ 屏幕外的一律不点
        if (!m.length) return { found: false, reason: '文字在页面里但不在可视区（可能要滚动到它）: ' + q, vw: innerWidth, vh: innerHeight };
        // 同名多个：优先可交互的，再取面积最小的叶子节点（更深的 div/按钮，而不是包住它的容器）
        const interactive = m.filter(function (e) { return e.interactive; });
        if (interactive.length) m = interactive;
        m.sort(function (a, b) { return (a.width * a.height) - (b.width * b.height); });
        const best = m[0];
        // 歧义判定：面积最小的候选若有多个不同坐标且互不包含 ⇒ 不知道点哪个，报错而不是瞎点
        const top = m.filter(function (e) { return e.x === best.x && e.y === best.y; });
        const contains = function (a, b) {
          return a.left <= b.left && a.top <= b.top &&
                 a.left + a.width >= b.left + b.width && a.top + a.height >= b.top + b.height;
        };
        const distinct = m.filter(function (e) { return !contains(best, e) && !contains(e, best); });
        if (distinct.length > 0) {
          return { found: false, reason: '文字「' + q + '」匹配到多个不同的可见元素，请换更精确的文字或用坐标 @x,y', vw: innerWidth, vh: innerHeight, ambiguous: distinct.length + 1 };
        }
        return {
          found: true, x: best.x, y: best.y, vw: innerWidth, vh: innerHeight,
          tag: best.tag, text: best.text.slice(0, 40), via: 'text', matches: top.length,
        };
      })()`;
      pos = (await pool.evalInTab(tabId, script)) as typeof pos;
    } else if (/^@shot:-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/i.test(targetStr)) {
      // ── B2：★ [T-028] **截图里的像素坐标** ⇒ 按 scale 换算成 viewport 坐标 ──
      //   模型「看着截图报坐标」直接可用（截图是视口的像素图，天然 1:1 映射）。
      //   ⚠️ 视觉模型给的坐标**不可靠** ⇒ 权威坐标永远是 DOM；
      //      这条只是**提示性**通道，换算后照样过**视口边界校验**（屏幕外直接拒）。
      const [spx, spy] = targetStr.slice('@shot:'.length).split(',').map((s) => Number(s.trim()));
      const meta = getShotMeta(tabId);
      const conv = convertShotCoords(meta, spx, spy);
      if (!conv) {
        return {
          status: 'error',
          error: '这个标签页还没有截图记录，无法把截图坐标换算成页面坐标 —— 先调 pc_browser_shot 截一张',
        };
      }
      const vp = (await pool.evalInTab(tabId,
        `(() => ({ found: true, vw: innerWidth, h: innerHeight }))()`)) as { vw?: number; vh?: number };
      pos = {
        found: true, x: conv.x, y: conv.y, vw: vp?.vw, vh: vp?.vh,
        tag: 'shot-coordinate', via: 'shot-coordinate',
      };
    } else if (/^@-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(targetStr)) {
      // ── B：viewport 坐标兜底 ────────────────────────────────────────────
      const [px, py] = targetStr.slice(1).split(',').map((s) => Number(s.trim()));
      const vp = (await pool.evalInTab(tabId,
        `(() => ({ found: true, vw: innerWidth, vh: innerHeight }))()`)) as { vw?: number; vh?: number };
      pos = { found: true, x: px, y: py, vw: vp?.vw, vh: vp?.vh, tag: 'coordinate', via: 'coordinate' };
    } else if (/^e\d+$/.test(targetStr)) {
      // ── C：snapshot 编号（与 snapshot 共用抽取器 ⇒ 编号/坐标严格同源） ──
      const idx = Number(targetStr.slice(1)) - 1;
      const script = `(() => {
        ${INTERACTIVE_COLLECTOR_JS}
        const els = __collectInteractive(${SNAPSHOT_LIMITS.MAX_ELEMENTS});
        const el = els[${idx}];
        if (!el) return { found: false, reason: '编号越界（请重新 pc_browser_snapshot）', vw: innerWidth, vh: innerHeight };
        return {
          found: true, x: el.x, y: el.y, vw: innerWidth, vh: innerHeight,
          tag: el.tag, text: el.text.slice(0, 40), via: 'element',
        };
      })()`;
      pos = (await pool.evalInTab(tabId, script)) as typeof pos;
    } else {
      // ── CSS selector —— 只放行简单 class/id/attr，拦复杂表达式防止注入 ──
      // ★ 修 bug：旧版把 JSON.stringify(sel) 的结果又包一层 JSON.stringify 传给
      //   querySelector ⇒ 传进去的是带引号的 JSON 字符串（如 `".login"`）⇒ 永远匹配不到。
      if (!/^[#.\[\]a-zA-Z0-9_\-=: "']+$/.test(targetStr)) {
        return { status: 'error', error: `target 写法不认识（支持 e12 / text:文字 / @x,y / @shot:px,py / 简单 CSS）: ${targetStr}` };
      }
      const script = `(() => {
        ${INTERACTIVE_COLLECTOR_JS}
        try {
          const el = document.querySelector(${JSON.stringify(targetStr)});
          if (!el) return { found: false, reason: '找不到选择器: ' + ${JSON.stringify(targetStr)}, vw: innerWidth, vh: innerHeight };
          const r = el.getBoundingClientRect();
          const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
          return {
            found: true, x, y, vw: innerWidth, vh: innerHeight,
            tag: el.tagName.toLowerCase(), text: (el.innerText || '').slice(0, 40), via: 'css',
            inView: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
          };
        } catch (e) { return { found: false, reason: 'querySelector 异常', vw: innerWidth, vh: innerHeight }; }
      })()`;
      const cssPos = (await pool.evalInTab(tabId, script)) as typeof pos & { inView?: boolean };
      if (cssPos.inView === false) {
        return { status: 'error', error: `目标元素中心点 (${cssPos.x},${cssPos.y}) 在可视区外，拒绝点击（请滚动到它或改用文本/坐标定位）` };
      }
      pos = cssPos;
    }

    if (!pos || !pos.found) {
      return {
        status: 'error',
        error: `找不到可操作的元素：${pos && pos.reason ? pos.reason : '目标不存在'}。页面可能已变化，请重新 pc_browser_snapshot`,
      };
    }
    const x = Math.round(pos.x ?? 0);
    const y = Math.round(pos.y ?? 0);

    // ★ 统一视口校验：任何定位方式拿到的坐标，注入前都要过这一关，屏幕外直接拒。
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { status: 'error', error: `目标坐标无效（${x},${y}），拒绝点击` };
    }
    const vw = pos.vw, vh = pos.vh;
    if (typeof vw === 'number' && typeof vh === 'number' && (x < 0 || y < 0 || x > vw || y > vh)) {
      return {
        status: 'error',
        error: `目标坐标 (${x},${y}) 在可视区外（viewport ${vw}×${vh}），拒绝点击 —— 避免误点屏幕外的内容`,
      };
    }

    // ── 注入 trusted 事件 ────────────────────────────────────────────────
    if (action === 'click') {
      pool.input(tabId, { type: 'mouseMove', x, y });
      pool.input(tabId, { type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      pool.input(tabId, { type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      return {
        status: 'ok',
        exitCode: 0,
        stdout: JSON.stringify({
          tool: 'pc_browser_act',
          action: 'click',
          tabId,
          target: { type: pos.via || 'element', x, y, tag: pos.tag, text: pos.text, ...(pos.via === 'text' ? { matches: (pos as { matches?: number }).matches } : {}) },
          message: `已点击 ${pos.tag}（${x},${y}）`,
        }),
      };
    }

    // type：聚焦后按键。先点击聚焦，再发 keyDown/keyUp。
    const text = typeof args.text === 'string' ? args.text : '';
    pool.input(tabId, { type: 'mouseMove', x, y });
    pool.input(tabId, { type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    pool.input(tabId, { type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    // 逐个字符注入（trusted 字符事件）—— 中文/符号按 char 事件
    for (const ch of text) {
      pool.input(tabId, { type: 'char', keyCode: ch, key: ch });
    }
    return {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_act',
        action: 'type',
        tabId,
        chars: text.length,
        target: { type: 'element', x, y, tag: pos.tag },
        message: `已输入 ${text.length} 个字符`,
      }),
    };
  } catch (e) {
    return { status: 'error', error: `操作页面失败: ${(e as Error).message}` };
  }
}

// ===========================================================================
// T-027 · pc_browser_close —— 关掉一个浏览器 tab
//
// ⛔ 只关**端侧池**里的 tab（用户自己的 `<webview>` tab 关不了 —— 那是渲染层的东西）。
// ⚠️ 关谁由模型说了算，但**默认**只关「本会话自己开的」⇒ 免得误关用户正在看的页面。
// ===========================================================================

export async function pcBrowserClose(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  if (!pool.close) {
    return { status: 'error', error: '这个 PC 版本的浏览器不支持关标签（close 未接线）' };
  }
  const args = rawArgs || {};
  const wantedTabId = typeof args.tabId === 'string' ? args.tabId : null;
  const wantedUrl = typeof args.url === 'string' ? args.url : null;

  const tabId = resolveLiveTab(pool.entries(), {
    tabId: wantedTabId,
    url: wantedUrl,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可关闭的浏览器标签（可能已经关了）',
    };
  }
  const entry = pool.entries && [...pool.entries()].find(([id]) => id === tabId)?.[1];
  const url = entry?.url || '';
  try {
    pool.close(tabId);
  } catch (e) {
    return { status: 'error', error: `关闭标签失败: ${(e as Error).message}` };
  }
  return {
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({
      tool: 'pc_browser_close',
      tabId,
      url,
      message: url ? `已关闭标签（${url}）` : '已关闭标签',
    }),
  };
}

// ===========================================================================
// T-027 · pc_browser_focus —— 切回某个 tab（"回到我的页面"）
//
// 场景：agent 开了页面 ⇒ 用户切到自己的 tab 去看别的 ⇒ agent 下一轮要继续操作
//      那个页面 ⇒ 得能**切回去**（停靠 + 置顶 + 聚焦），否则 trusted 输入打不中。
// ===========================================================================

export async function pcBrowserFocus(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  if (!pool.focus) {
    return { status: 'error', error: '这个 PC 版本的浏览器不支持切换标签（focus 未接线）' };
  }
  const args = rawArgs || {};
  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可切换的浏览器标签（可能已经关了）—— 需要的话先 pc_browser_open',
    };
  }
  let title = '';
  try { title = pool.titleOf?.(tabId) || ''; } catch { /* ignore */ }
  try {
    pool.focus(tabId);
  } catch (e) {
    return { status: 'error', error: `切换标签失败: ${(e as Error).message}` };
  }
  return {
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({
      tool: 'pc_browser_focus',
      tabId,
      title,
      message: title ? `已切回标签「${title}」` : '已切回标签',
    }),
  };
}

// ===========================================================================
// T-028 · pc_browser_shot —— 截**视口**（模型看得见的图）
//
// ⛔ **端侧绝不把图片 base64 塞进 stdout**（2026-11-13 上下文顶爆血泪）——
//    只回**公网 URL**（走 artifact 上传那条现成通路）+ 一块**坐标块**。
// ⛔ **端侧不拼模型上下文**（L-24n / L-25q）——「要『看图』就先调 image_understand」
//    那句指令由**服务端**写（gaclaw 的 `foldClientResult`），端侧只给数据。
//
// ## 坐标系契约（浏览器 = viewport 坐标，单位 CSS px）
//
//   - 原点 = 页面**可视区**左上角；x → 右，y → 下。
//   - `scale` = 截图物理像素 / CSS px（= devicePixelRatio）。
//   - `@shot:px,py` = **上一次截图里的像素坐标** ⇒ 端侧按 `scale` 换算成
//     viewport 坐标再点 ⇒ 模型「看着截图报坐标」能直接用。
// ===========================================================================

/** 每个 tab 最近一次截图的元信息（供 `@shot:` 换算）。⛔ 只在内存里。 */
export interface BrowserShotMeta {
  /** 截图的物理像素宽高。 */
  imageW: number;
  imageH: number;
  /** 物理像素 / CSS px。 */
  scale: number;
  /** 当时的视口尺寸（CSS px）。 */
  viewportW: number;
  viewportH: number;
}

const shotMeta = new Map<string, BrowserShotMeta>();

/** 读某个 tab 最近一次截图的元信息（没有 ⇒ null）。 */
export function getShotMeta(tabId: string): BrowserShotMeta | null {
  return shotMeta.get(tabId) ?? null;
}

/** 清掉某个 tab 的截图元信息（tab 销毁时调）。 */
export function clearShotMeta(tabId: string): void {
  shotMeta.delete(tabId);
}

/**
 * ★ [T-028] 把「截图里的像素坐标」换算成 viewport 坐标。
 *
 * @returns 换算结果；没有截图记录 ⇒ `null`（调用方如实报错，不瞎猜比例）。
 */
export function convertShotCoords(
  meta: BrowserShotMeta | null,
  px: number,
  py: number,
): { x: number; y: number } | null {
  if (!meta) return null;
  const scale = meta.scale > 0 ? meta.scale : 1;
  return { x: Math.round(px / scale), y: Math.round(py / scale) };
}

/** `pc_browser_shot` 的入参形状。 */
export interface BrowserShotArgs {
  tabId?: unknown;
  url?: unknown;
  /** 可选：把截图也存到本机某个路径（默认存临时目录）。 */
  save_path?: unknown;
}

export async function pcBrowserShot(
  rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  if (!pool.capture || !pool.evalInTab) {
    return { status: 'error', error: '这个 PC 版本的浏览器不支持截图（capture 未接线）' };
  }
  const args = (rawArgs || {}) as BrowserShotArgs;

  const tabId = resolveLiveTab(pool.entries(), {
    tabId: typeof args.tabId === 'string' ? args.tabId : null,
    url: typeof args.url === 'string' ? args.url : null,
  }, { sessionId: ctx?.sessionId ?? null, activeTabId: activeTabIdInScope(ctx) });
  if (!tabId) {
    return {
      status: 'error',
      error: '没有可截图的浏览器页面（tab 可能已被关掉）—— 请先 pc_browser_open 打开一个页面',
    };
  }

  try {
    // ① 视口信息（坐标系的三个数）
    const info = (await pool.evalInTab(tabId, VIEWPORT_INFO_SCRIPT)) as {
      vw?: number; vh?: number; sx?: number; sy?: number; dpr?: number;
    } | null;
    const vw = Number(info?.vw) || 0;
    const vh = Number(info?.vh) || 0;
    const sx = Number(info?.sx) || 0;
    const sy = Number(info?.sy) || 0;

    // ⛔ [T-340-pc 已实测] 删掉截图前的 activate / focus：
    //    停泊（负坐标 = 用户看不见）状态下 `capturePage()` 照样出图
    //    （真机探针：900×600 矩形 ⇒ 1800×1200 物理像素）。
    //    旧注释「capturePage() 对未真正绘制的 BrowserView 返回空图」是**错的** ——
    //    真正返回 0×0 的原因是矩形还没上报/尺寸为 0，主进程 capture 内部会等一帧重试。
    //    ⇒ 那套 activate + focus 唯一效果是把用户的窗口顶到前台。

    // ② 截**视口**（capturePage 抓的就是 webContents 的可视区）
    let shot = await pool.capture(tabId);
    if (!shot?.png?.length || !shot?.width || !shot?.height) {
      // ★ [T-054] 第一次可能还没画完首帧 ⇒ 等一帧再试一次（⛔ 不再 focus —— 抢焦点无用）
      await new Promise((r) => setTimeout(r, 120));
      shot = await pool.capture(tabId);
    }
    const imageW = Number(shot?.width) || 0;
    const imageH = Number(shot?.height) || 0;
    if (!shot?.png?.length || !imageW || !imageH) {
      // ⛔ 两次都空 ⇒ 真的截不到（如实报错，不假装截到了）
      // ⚠️ [T-340-pc] 措辞不再说「不可见」—— 实测停泊（用户看不见）也能截到；
      //    真正常见原因是渲染层还没上报矩形 / 矩形尺寸为 0 ⇒ 重试一次通常就好。
      return {
        status: 'error',
        error: '截不到图：这个标签页的渲染区尺寸为 0（矩形还没上报 / 页面还没落位）。稍后重试；仍失败的话用 pc_browser_focus 让渲染层重新报一次矩形再试。',
      };
    }

    // ③ 落盘 ⇒ 交给现成的产物上传通路（→ 公网 URL）
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { randomUUID } = await import('node:crypto');
    const shotId = randomUUID();
    const target = typeof args.save_path === 'string' && args.save_path.trim()
      ? path.resolve(args.save_path.trim())
      : path.join(os.tmpdir(), `gacode-browser-shot-${Date.now()}-${shotId}.png`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, shot.png);

    // ④ 缩放比 = 物理像素 / CSS px（截图与视口天然 1:1 映射，只是可能带 dpr）
    const scale = vw > 0 ? imageW / vw : (Number(info?.dpr) || 1);
    shotMeta.set(tabId, { imageW, imageH, scale, viewportW: vw, viewportH: vh });

    const artifact: ClientToolArtifact = {
      kind: 'file',
      name: path.basename(target),
      path: target,
      size: shot.png.length,
      mimeType: 'image/png',
    };

    // ⑤ stdout = **坐标块**（不含 base64、不含"请调用 image_understand"那句
    //    —— 那句由服务端折叠时写，端侧不拼模型上下文）。
    return {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_shot',
        tabId,
        shotId,
        // T-062: `url` used to be the PAGE url (often '') and was mistaken for the screenshot URL.
        // The real screenshot URL is filled by deviceClient.uploadArtifacts into `upload.url`.
        page_url: typeof args.url === 'string' ? args.url : '',
        upload: {
          shotId, status: 'pending', url: '', saved: target,
          timings: { t_capture: Date.now() },
        },
        coordinate_system: 'viewport',
        viewport: { w: vw, h: vh },
        scroll: { x: sx, y: sy },
        scale: Number(scale.toFixed(4)),
        image: { w: imageW, h: imageH },
        image_file: artifact.name,
      }),
      artifacts: [artifact],
    };
  } catch (e) {
    return { status: 'error', error: `截图失败: ${(e as Error).message}` };
  }
}
