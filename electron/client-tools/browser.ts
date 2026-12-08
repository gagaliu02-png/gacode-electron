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
// ★ [T-338 Step4/5] snapshotId 的哈希口径（SHA-256 前 12 位）。
import { createHash } from 'crypto';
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

// ===========================================================================
// ★ [T-338] 读**实时**页面状态的小工具（复用于 open 复用分支 / tabs / back）
//
// ## 为什么不能只信池里登记的 `entry.url`
//
//   池里的 `entry.url` 只在三个地方被写：`open()`、渲染层地址栏的
//   `gacode:navigate-browser-tab`、以及 scope 内新建。**页面自己点链接跳走的**
//   不会回头改它（`did-navigate` 只写诊断里的 `currentUrl`）⇒ 登记值会过时。
//   ⇒ 凡是「要告诉模型**现在在哪一页**」的地方，都优先读实时值（`location.href`）。
// ===========================================================================

/** 读实时 URL 的固定脚本（⛔ 模型参数不进 JS）。 */
const LOCATION_HREF_SCRIPT = 'location.href';

/** 读一条活 tab 的**实时** URL（没接线 / 读失败 ⇒ 空串，绝不抛）。 */
async function readLiveTabUrl(tabId: string): Promise<string> {
  if (!pool?.evalInTab) return '';
  try {
    const v = await pool.evalInTab(tabId, LOCATION_HREF_SCRIPT);
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** 从池里按 tabId 找条目（池没接线 / 读失败 ⇒ `null`）。 */
function findPoolEntry(tabId: string): BrowserTabEntry | null {
  if (!pool) return null;
  try {
    for (const [id, entry] of pool.entries()) {
      if (id === tabId) return entry;
    }
  } catch {
    /* 池刚销毁 / 遍历失败 ⇒ 当没有 */
  }
  return null;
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
      // ★ [T-338] 拿复用目标**当前实际** URL：优先实时值（页面自己跳走过 ⇒
      //   池里登记的 `entry.url` 会过时），读不到再退回登记值。
      const entryUrl = findPoolEntry(reused)?.url || url;
      const actualUrl = await readLiveTabUrl(reused);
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
        stdout: JSON.stringify({
          tool: 'pc_browser_open', url, tabId: reused, reused: true, title,
          // ★ [T-338] 让模型知道它复用到了**什么东西** —— 只回 `reused:true` +
          //   请求的 url 等于什么都没说：复用的那条 tab 可能已经自己跳走了。
          reusedFrom: { tabId: reused, title, url: actualUrl || entryUrl },
          message: actualUrl
            ? `已复用已打开的标签「${title || reused}」（当前页：${actualUrl}）`
            : `已复用已打开的标签「${title || reused}」`,
        }),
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
  /** 整个 stdout JSON 字节上限（兜底；★ [T-338 Step4/5] 语义树+分页 ⇒ 12KB→32KB/页）。 */
  TOTAL_BYTES: 32 * 1024,
  /** ★ [T-338 Step4] 语义树最大深度（root=0，最深到 6）。 */
  TREE_MAX_DEPTH: 6,
  /** ★ [T-338 Step4] 中间容器（group 节点）最多多少个。 */
  TREE_MAX_GROUPS: 60,
  /** ★ [T-338 Step4] 语义树最多多少个节点（每个 ref 一个）。 */
  TREE_MAX_NODES: 200,
  /** ★ [T-338 Step5] 元素表每页默认条数。 */
  PAGE_LIMIT: 100,
  /** ★ [T-338 Step5] 元素表每页上限条数。 */
  PAGE_LIMIT_MAX: 200,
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
  // ★ [T-338 Step4] 语义树的「中间容器」表（由 __collectInteractive 填）——
  //   非可交互但包住可交互子元素的容器（form / div.card …）⇒ **不占 e 编号**。
  var __GROUPS = [];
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
  // ★ [T-338 Step4] 一次深度优先遍历，产出**扁平可见元素表**（含 parentIndex = 最近的
  //   已入表祖先的下标）。父子关系用 seen 反查而不是 closest()：closest 只能按选择器找，
  //   说不出「本表第几项」，且会把不可见/未入表的祖先也算进去。
  function __walk(root, ox, oy, out, depth, limit, seen) {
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
      let pi = null;
      let anc = el.parentElement || null;
      let guard = 0;
      while (anc && guard < 400) {
        if (seen.has(anc)) { pi = seen.get(anc); break; }
        anc = anc.parentElement || null;
        guard += 1;
      }
      out.push({
        tag, text: __ownText(el).slice(0, 200),
        role: el.getAttribute('role') || '', placeholder: el.getAttribute('placeholder') || '',
        label: el.getAttribute('aria-label') || el.getAttribute('role') || '',
        x: Math.round(x), y: Math.round(y),
        left: Math.round(left), top: Math.round(top),
        width: Math.round(r.width), height: Math.round(r.height),
        interactive: __isInteractive(el),
        parentIndex: pi,
        inView: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
      });
      seen.set(el, out.length - 1);
      // shadow DOM 与主 frame 共用坐标系 ⇒ 偏移不变；iframe 是独立坐标系 ⇒ 叠加 host 左上角。
      if (el.shadowRoot) __walk(el.shadowRoot, ox, oy, out, depth + 1, limit, seen);
      if (tag === 'iframe') {
        try {
          const d = el.contentDocument;
          if (d && d.body) __walk(d.body, left, top, out, depth + 1, limit, seen);
        } catch (_) { /* 跨域 iframe 读不到 ⇒ 跳过 */ }
      }
    }
  }
  function __collectAll(limit) {
    const out = [];
    const b = document.body || document.documentElement;
    if (b) __walk(b, 0, 0, out, 0, limit || 3000, new Map());
    return out;
  }
  /**
   * 可交互元素编号表素材（snapshot 与 act 共用 ⇒ 编号/坐标严格同源）。
   *
   * ★ [T-338 Step4] 每个元素带两条父指针（最多一条非空）：
   *   · parentIndex —— 最近**可交互**祖先在**本表**里的下标（没有 = null）；
   *   · groupIndex  —— 最近**容器**（非可交互的中间层，见 __GROUPS）下标（没有 = null）。
   *   ⚠️ 两个下标都在**过滤后**的编号表里 ⇒ 和 e1..eN 一一对应（act 的 e12 不受影响）。
   *   ⚠️ 容器**不占 e 编号**：它只出现在 __GROUPS 里（tag/name/parentIndex/parentGroup）。
   */
  function __collectInteractive(limit) {
    const all = __collectAll(4000);
    const keepIdx = {};
    const keep = [];
    for (let i = 0; i < all.length; i++) {
      if (all[i].interactive && all[i].inView) { keepIdx[i] = keep.length; keep.push(i); }
    }
    const n = Math.min(keep.length, limit || 400);
    const isKept = function (ai) { return ai != null && keepIdx[ai] != null && keepIdx[ai] < n; };
    const groups = [];
    const groupByAll = {};
    // 给一个**非可交互**祖先建容器节点（memo）；父指针往上继续解析，直到撞到已编号元素。
    const groupFor = function (ai) {
      if (groupByAll[ai] != null) return groupByAll[ai];
      if (groups.length >= ${SNAPSHOT_LIMITS.TREE_MAX_GROUPS}) return null;
      const a = all[ai];
      if (!a) return null;
      const gi = groups.length;
      groupByAll[ai] = gi;
      groups.push({
        tag: a.tag, name: (a.label || a.text.slice(0, 40) || ''), parentIndex: null, parentGroup: null,
      });
      let cur = a.parentIndex;
      let guard = 0;
      while (cur != null && guard < 400) {
        guard += 1;
        if (isKept(cur)) { groups[gi].parentIndex = keepIdx[cur]; break; }
        const p = all[cur];
        if (!p) break;
        if (p.tag === 'body' || p.tag === 'html') break;   // body/html 不当容器（否则满树都是它）
        const made = groupFor(cur);
        if (made != null) groups[gi].parentGroup = made;
        break;
      }
      return gi;
    };
    // 一个元素「最近的容器祖先」= 它祖先链上第一个**非可交互且不是 body/html** 的节点。
    const nearestGroup = function (ai) {
      let cur = all[ai] ? all[ai].parentIndex : null;
      let guard = 0;
      while (cur != null && guard < 400) {
        guard += 1;
        if (isKept(cur)) return null;                     // 先撞到编号元素 ⇒ 容器链被它隔断
        const p = all[cur];
        if (!p) return null;
        if (p.tag === 'body' || p.tag === 'html') return null;
        const made = groupFor(cur);
        if (made != null) return made;
        cur = p.parentIndex;
      }
      return null;
    };
    const out = [];
    for (let j = 0; j < n; j++) {
      const ai = keep[j];
      const e = all[ai];
      let parentIndex = null;
      let cur = e.parentIndex, guard = 0;
      while (cur != null && guard < 400) {
        guard += 1;
        if (isKept(cur)) { parentIndex = keepIdx[cur]; break; }
        const p = all[cur];
        if (!p) break;
        cur = p.parentIndex;
      }
      out.push({
        tag: e.tag, text: e.text, role: e.role, placeholder: e.placeholder,
        x: e.x, y: e.y, left: e.left, top: e.top, width: e.width, height: e.height,
        interactive: e.interactive, inView: e.inView,
        parentIndex, groupIndex: nearestGroup(ai),
      });
    }
    __GROUPS = groups;
    return out;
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
  //   ★ [T-338 Step4] 多带 parentIndex / groupIndex（语义树的父子关系）；
  //     编号仍是**表内顺序** e1..eN ⇒ act 的 e12 契约不变。
  const collected = __collectInteractive(${SNAPSHOT_LIMITS.MAX_ELEMENTS});
  const elements = collected.map(function (e) {
    return {
      tag: e.tag, text: e.text, role: e.role, placeholder: e.placeholder, x: e.x, y: e.y,
      // ★ [T-338 Step5] 矩形只参与 snapshotId 指纹，**不进**回传体（buildSnapshotOutput 会剔）
      left: e.left, top: e.top, width: e.width, height: e.height,
      parentIndex: e.parentIndex, groupIndex: e.groupIndex,
    };
  });
  return {
    // ★ [T-338 Step4] 中间容器（form / div.card …）—— 不占 e 编号，只给语义树当骨架
    groups: __GROUPS,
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

// ===========================================================================
// ★ [T-338] type 落地校验（landing check）
//
// 旧版发完 char 事件就报「已输入 N 个字符」—— 字到底进没进输入框**完全不知道**：
//   · 目标 input 是 disabled / readonly        ⇒ 一个字都没进去，却报成功
//   · 点击没聚焦成功（点在 label / 遮罩上）    ⇒ 字符发给了 body
//   · 自定义输入组件（contenteditable/富文本） ⇒ value 读法不同
//   · 输入法拦截                                ⇒ 字符被吞
//
// 现在：注入**前**在目标元素上打一条唯一标记 `data-gacode-probe` 并记下基线值；
// 注入**后**按标记找回同一个元素（DOM 可能重排 ⇒ 坐标/引用都不可靠）读回值比对；
// **无论成功失败都清掉标记**（读回脚本自己负责清，异常路径也照跑）。
//
// ⛔ 只做「值变了」这类硬判据，不做语义猜测（不猜用户是不是想替换而不是追加）。
// ⛔ 模型参数不进 JS：坐标是已校验过的数字；文本只在端侧比对，绝不拼进脚本。
// ===========================================================================

/** 基线探针脚本里的固定标识（单测靠它分辨「基线」与「读回」）。 */
const TYPE_PROBE_BEFORE_TAG = 'gacode:type-probe:before';
/** 读回探针脚本里的固定标识。 */
const TYPE_PROBE_AFTER_TAG = 'gacode:type-probe:after';

/** 注入后等页面消化输入（React 受控组件 / 输入法上屏）再读回。 */
const TYPE_VERIFY_DELAY_MS = 200;

/** 基线探针（注入前）的返回形状。 */
export interface TypeProbeBefore {
  ok: boolean;
  reason?: string;
  editable?: boolean;
  tag?: string;
  disabled?: boolean;
  readOnly?: boolean;
  /** 注入前的值（contenteditable 读 textContent，input/textarea 读 value）。 */
  before?: string;
  /** 打在目标元素上的唯一标记；`null` = 打不上（极少见）⇒ 读回阶段按「未知标记」兜底清理。 */
  marker?: string | null;
}

/** 读回探针（注入后）的返回形状。 */
export interface TypeProbeAfter {
  found?: boolean;
  after?: string | null;
  activeTag?: string;
}

/**
 * ★ [T-338] 注入**前**的基线探针：目标是不是可输入元素 + 注入前的值 + 打唯一标记。
 *
 * ⚠️ 会往页面元素上写一条 `data-gacode-probe` 属性（必要的：DOM 会重排，
 *    靠坐标/引用都找不回同一个元素）⇒ **注入后必须清掉**（见 `buildTypeProbeAfterScript`）。
 *    清不掉也不影响页面功能（自定义 data 属性是安全的）。
 */
export function buildTypeProbeBeforeScript(x: number, y: number): string {
  const px = Number.isFinite(x) ? Math.round(x) : 0;
  const py = Number.isFinite(y) ? Math.round(y) : 0;
  return `(() => {
  /* ${TYPE_PROBE_BEFORE_TAG} —— T-338 type 落地校验：记录基线 + 打唯一标记 */
  var px = ${px}, py = ${py};
  var SEL = 'input, textarea, [contenteditable=""], [contenteditable="true"]';
  var isEditable = function (n) {
    return !!n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.isContentEditable === true);
  };
  var clearProbes = function (root) {
    try {
      var stale = root.querySelectorAll('[data-gacode-probe]');
      for (var i = 0; i < stale.length; i++) {
        try { stale[i].removeAttribute('data-gacode-probe'); } catch (e) {}
      }
    } catch (e) {}
  };
  // 上一轮万一没清干净（页面在读回之前崩了）⇒ 先把残留标记扫掉
  clearProbes(document);

  var el = null;
  try { el = document.elementFromPoint(px, py); } catch (e) { el = null; }
  if (!el) return { ok: false, reason: 'point-not-found' };
  // shadow DOM：命中的是 host ⇒ 往里再取一层真正被点到的元素
  try {
    var sr = el.shadowRoot;
    if (sr && typeof sr.elementFromPoint === 'function') {
      var innerHit = sr.elementFromPoint(px, py);
      if (innerHit) el = innerHit;
    }
  } catch (e) {}

  var target = el;
  if (!isEditable(target)) {
    try { target = el.closest(SEL) || el; } catch (e) { target = el; }
  }
  if (!isEditable(target)) {
    // 命中的是包在外面的壳（label / 自定义组件容器）⇒ 里面**只有唯一一个**可输入元素才认
    try {
      var inner = el.querySelectorAll(SEL);
      if (inner && inner.length === 1) target = inner[0];
    } catch (e) {}
  }

  var readValue = function (n) {
    if (!n) return '';
    if (n.isContentEditable === true) return n.textContent || '';
    return (typeof n.value === 'string') ? n.value : '';
  };
  return {
    ok: true,
    editable: isEditable(target),
    tag: target.tagName ? String(target.tagName).toLowerCase() : '',
    disabled: !!target.disabled,
    readOnly: !!target.readOnly,
    before: readValue(target),
    marker: (function () {
      var m = '__gacode_type_probe_' + Math.random().toString(36).slice(2, 10);
      try { target.setAttribute('data-gacode-probe', m); } catch (e) { return null; }
      return m;
    })(),
  };
})()`;
}

/**
 * ★ [T-338] 注入**后**的读回探针：按标记找回元素 → 读值 → **清掉标记**。
 *
 * ⚠️ 清理是「无条件」的：命中的那个先清，再把页面上所有残留的 `[data-gacode-probe]` 扫掉；
 *    浅层找不到标记时还会往 shadow DOM 里深扫一遍。marker 传空串 = 只做清理。
 */
export function buildTypeProbeAfterScript(marker: string): string {
  return `(() => {
  /* ${TYPE_PROBE_AFTER_TAG} —— T-338 type 落地校验：读回值 + 清标记 */
  var m = ${JSON.stringify(marker || '')};
  var findMarked = function (root) {
    var hit = null;
    try { hit = root.querySelector('[data-gacode-probe="' + m + '"]'); } catch (e) { hit = null; }
    if (hit || !m) return hit;
    // 标记可能落在 shadow DOM 里 ⇒ 浅层找不到才逐个 shadowRoot 再找（贵路，只在异常时走）
    var all = [];
    try { all = root.querySelectorAll('*'); } catch (e) { all = []; }
    for (var i = 0; i < all.length && !hit; i++) {
      var sr = all[i].shadowRoot;
      if (sr) hit = findMarked(sr);
    }
    return hit;
  };
  var clearProbes = function (root) {
    try {
      var stale = root.querySelectorAll('[data-gacode-probe]');
      for (var i = 0; i < stale.length; i++) {
        try { stale[i].removeAttribute('data-gacode-probe'); } catch (e) {}
      }
    } catch (e) {}
  };
  var clearProbesDeep = function (root) {
    clearProbes(root);
    var all = [];
    try { all = root.querySelectorAll('*'); } catch (e) { all = []; }
    for (var i = 0; i < all.length; i++) {
      var sr = all[i].shadowRoot;
      if (sr) clearProbesDeep(sr);
    }
  };
  var el = m ? findMarked(document) : null;
  var readValue = function (n) {
    if (!n) return null;
    if (n.isContentEditable === true) return n.textContent || '';
    return (typeof n.value === 'string') ? n.value : '';
  };
  var after = readValue(el);
  // ★ 清标记（无论成功失败）：先清命中的这个，再把页面上残留的一起扫掉
  try { if (el) el.removeAttribute('data-gacode-probe'); } catch (e) {}
  clearProbes(document);
  if (!el) clearProbesDeep(document);
  var ae = null;
  try { ae = document.activeElement; } catch (e) { ae = null; }
  return { found: !!el, after: after, activeTag: ae && ae.tagName ? String(ae.tagName).toLowerCase() : '' };
})()`;
}

/** 输入文本是否真的落进了读回的值里（只做硬判据，不做语义猜测）。 */
function typedTextLanded(after: string, text: string): boolean {
  if (!text) return true;
  if (after.includes(text)) return true;
  // 掩码 / 格式化输入框会把 "13800138000" 变成 "138 0013 8000" ⇒ 退一步按「顺序子序列」比：
  // 输入的每个字符按原顺序都能在读回值里找到（仍然只判「字进没进」，不猜语义）。
  let i = 0;
  for (let j = 0; j < after.length && i < text.length; j += 1) {
    if (after[j] === text[i]) i += 1;
  }
  return i === text.length;
}

/**
 * ★ [T-338] type 分支：先点聚焦 → 逐字符注入 → **读回校验真的落地了**。
 *
 * 判定顺序（⛔ 只做「值变了」这类硬判据）：
 *   ① 注入前预检：disabled / readonly / 根本不是可输入元素 ⇒ **一个字都不注入**，如实报错；
 *   ② 注入后读回：`after === before` ⇒ 没落地；`after` 变了但不含输入文本 ⇒ 内容异常；
 *   ③ 读不回目标元素（DOM 重排）或探针不可用 ⇒ 不误报，按「未校验」如实回报。
 */
async function typeWithLandingCheck(
  p: BrowserTabPool,
  tabId: string,
  x: number,
  y: number,
  text: string,
  posTag: string | undefined,
): Promise<ClientToolResult> {
  const target = { type: 'element', x, y, tag: posTag };
  const ok = (extra: Record<string, unknown>): ClientToolResult => ({
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({
      tool: 'pc_browser_act', action: 'type', tabId, chars: text.length, target, ...extra,
    }),
  });
  const fail = (error: string): ClientToolResult => ({ status: 'error', error });

  const inject = () => {
    p.input!(tabId, { type: 'mouseMove', x, y });
    p.input!(tabId, { type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    p.input!(tabId, { type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    // 逐个字符注入（trusted 字符事件）—— 中文/符号按 char 事件
    for (const ch of text) {
      p.input!(tabId, { type: 'char', keyCode: ch, key: ch });
    }
  };

  // 没有字符可注入 ⇒ 没有「落地」可验；保持旧行为（只点击聚焦），如实标注未校验
  if (!text) {
    inject();
    return ok({
      verified: false,
      verifyNote: 'text 为空，未注入任何字符',
      message: '没有可输入的文本（text 为空）—— 只做了点击聚焦',
    });
  }

  // ① 基线探针（注入前）
  let rawBefore: unknown = null;
  try {
    rawBefore = await p.evalInTab!(tabId, buildTypeProbeBeforeScript(x, y));
  } catch { rawBefore = null; /* 页面可能正在导航 */ }
  const probe = rawBefore && typeof rawBefore === 'object' ? (rawBefore as TypeProbeBefore) : null;

  // 探针明确回报「该坐标上没有任何元素」⇒ 一个字都不注入（也没有标记要清）
  if (probe && probe.ok === false) {
    return fail(`目标位置 (${x},${y}) 上没有可输入元素（${probe.reason || 'point-not-found'}）—— 可能点偏了或页面已变化，先 pc_browser_snapshot 确认`);
  }

  const usable = !!probe && probe.ok === true;
  const marker = usable && typeof probe!.marker === 'string' ? probe!.marker : '';

  /** 读回脚本 —— 它同时负责清掉 `data-gacode-probe`；抛错/没结果就再试一次。 */
  const readBack = async (): Promise<TypeProbeAfter | null> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const r = await p.evalInTab!(tabId, buildTypeProbeAfterScript(marker));
        if (r && typeof r === 'object') return r as TypeProbeAfter;
      } catch { /* 页面可能正在导航，再试一次 */ }
    }
    return null;
  };

  // 探针不可用（evalInTab 抛错 / 页面没给回结果）⇒ 退回旧行为，但如实标注「未校验」
  if (!usable) {
    inject();
    await readBack(); // 兜底清残留标记（marker 未知 ⇒ 脚本会清光页面上所有探针属性）
    return ok({
      verified: false,
      verifyNote: '基线探针不可用（页面未返回结果），未做落地校验',
      message: `已输入 ${text.length} 个字符（⚠️ 未能校验是否真的落进输入框 —— 请 pc_browser_snapshot 确认）`,
    });
  }

  // ② 注入前预检：不可输入 ⇒ 一个字都不注入（先清标记再报错）
  if (probe!.disabled === true) {
    await readBack();
    return fail('目标输入框是禁用状态（disabled），无法输入 —— 需要先满足页面的前置条件');
  }
  if (probe!.readOnly === true) {
    await readBack();
    return fail('目标输入框是只读（readonly），无法输入');
  }
  if (probe!.editable !== true) {
    await readBack();
    return fail(`目标位置不是可输入元素（命中的是 <${probe!.tag || posTag || 'unknown'}>）—— 可能点偏了，先 pc_browser_snapshot 确认`);
  }
  const beforeValue = typeof probe!.before === 'string' ? probe!.before : '';

  // ③ 注入 + 读回（finally ⇒ 注入抛错也照样跑读回脚本清标记）
  let after: TypeProbeAfter | null = null;
  try {
    inject();
    await new Promise((r) => setTimeout(r, TYPE_VERIFY_DELAY_MS));
  } finally {
    after = await readBack();
  }

  // ④ 判定（只做「值变了」这类硬判据，不做语义猜测）
  if (!after || after.found !== true || typeof after.after !== 'string') {
    // 元素找不回来了（DOM 重排/重渲染）或读回失败 ⇒ 判不了，不误报，按「未校验」回报
    return ok({
      verified: false,
      verifyNote: '注入后没能按标记找回目标元素（DOM 可能已重排/重渲染），无法校验落地',
      message: `已输入 ${text.length} 个字符（⚠️ 没能读回目标输入框的值校验落地 —— DOM 可能已重排，请 pc_browser_snapshot 确认）`,
    });
  }
  const afterValue = after.after;
  const activeTag = typeof after.activeTag === 'string' ? after.activeTag : '';

  if (afterValue === beforeValue) {
    return fail(`输入没有落地：注入 ${text.length} 个字符后，目标输入框的值没有变化（当前焦点在 <${activeTag}>）—— 可能没聚焦成功或有输入法拦截`);
  }
  if (!typedTextLanded(afterValue, text)) {
    return fail(`输入内容异常：目标框当前值是「${afterValue.slice(0, 40)}」，与期望输入的「${text.slice(0, 20)}」不一致`);
  }

  const label = (s: string) => (s ? `「${s.length > 40 ? `${s.slice(0, 40)}…` : s}」` : '空');
  return ok({
    verified: true,
    valueBefore: beforeValue,
    valueAfter: afterValue,
    activeTag,
    message: `已输入 ${text.length} 个字符（目标框值已从${label(beforeValue)}变为${label(afterValue)}）`,
  });
}

/** 注入脚本返回的原始形状。 */
export interface RawSnapshot {
  title?: unknown;
  url?: unknown;
  text?: unknown;
  elements?: unknown;
  /**
   * ★ [T-338 Step4] 中间容器（`form` / `div.card` …）—— 不占 `e` 编号，
   *   只给语义树当骨架。形状见 `RawGroupRow`。
   */
  groups?: unknown;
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

/**
 * ★ [T-338 Step4] 语义树节点。
 *
 * ⚠️ `ref` 就是**现有的元素编号**（`e1..eN`）—— 不新造编号体系，
 *    否则 `pc_browser_act` 的 `e12` 会对不上。容器节点（`role:'group'`）没有 `ref`。
 */
export interface SnapshotTreeNode {
  ref?: string;
  role: string;
  name: string;
  depth: number;
  children: SnapshotTreeNode[];
}

/** ★ [T-338 Step4] 语义树（`snapshot` 输出里的增量信息；超限时**先砍它**）。 */
export interface SnapshotTree {
  roots: SnapshotTreeNode[];
  /** 本树里的节点数（含容器节点）。 */
  total: number;
  /** 有节点因深度/节点数上限被丢掉。 */
  truncated: boolean;
  /** 本树实际最大深度（0 = 只有根）。 */
  maxDepth: number;
}

/** 归一化后的原始元素行（编号 + 父指针；语义树与编号表共用同一份）。 */
interface NormalizedElementRow {
  id: string;
  tag: string;
  text: string;
  role: string;
  name: string;
  placeholder: string;
  x: number | null;
  y: number | null;
  /** ★ 只参与 `snapshotId` 的指纹（不进回传体）。 */
  rect: { left: number; top: number; width: number; height: number } | null;
  /** 最近的**可交互**祖先在 rows 里的下标。 */
  parentIndex: number | null;
  /** 最近的**容器**祖先在 groups 里的下标。 */
  groupIndex: number | null;
}

/** 注入脚本回的中间容器行。 */
interface RawGroupRow {
  tag: string;
  name: string;
  /** 最近的**可交互**祖先在 rows 里的下标。 */
  parentIndex: number | null;
  /** 外一层的容器下标。 */
  parentGroup: number | null;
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

/**
 * 按 UTF-8 字节截断字符串（不切坏 surrogate pair）。
 *
 * ⚠️ 必须**真的**不超 `maxBytes`：直接 `buf.subarray(0, n).toString('utf8')` 在切到
 *    半个汉字/emoji 时会吐出 U+FFFD（3 字节）⇒ 结果反而比 n **长**
 *    （实测 8192 字节的截断吐出 8193 字节 ⇒ 单测「正文 ≤8KB」抓到）。
 *    这里把尾部的替换字符逐字削掉，保证 `byteLength(out) <= maxBytes`。
 */
function truncateUtf8(s: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  let cut = buf.subarray(0, maxBytes).toString('utf8');
  // 最多削 3 个字符就够（一个 U+FFFD 顶替一个不完整的多字节序列）
  for (let i = 0; i < 4 && Buffer.byteLength(cut, 'utf8') > maxBytes; i += 1) {
    cut = cut.slice(0, -1);
  }
  return { text: cut, truncated: true };
}

/**
 * 从原始注入结果**归一化**成内部行（编号 + 父指针 + 指纹素材）。
 *
 * ★ [T-338 Step4] 编号规则**一字不改**（老契约：第 i 个原始行 ⇒ `e{i+1}`，最多 200 项）
 *   —— `pc_browser_act` 的 `e12` 靠它索引。语义树只是**额外**引用这些编号。
 */
function normalizeElementRows(raw: unknown): NormalizedElementRow[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: NormalizedElementRow[] = [];
  const num = (v: unknown): number | null => (Number.isFinite(v) ? Math.round(v as number) : null);
  const idxOf = (v: unknown, max: number): number | null =>
    (Number.isFinite(v) && (v as number) >= 0 && (v as number) < max ? Math.round(v as number) : null);
  for (let i = 0; i < list.length && out.length < SNAPSHOT_LIMITS.MAX_ELEMENTS; i += 1) {
    const e = list[i];
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    const role = String(o.role ?? '').slice(0, 30);
    const label = String(o.label ?? '').trim().slice(0, SNAPSHOT_LIMITS.ELEMENT_TEXT_CHARS);
    const text = String(o.text ?? '').slice(0, SNAPSHOT_LIMITS.ELEMENT_TEXT_CHARS);
    const rect = (o.rect && typeof o.rect === 'object' ? o.rect : o) as Record<string, unknown>;
    const left = num(rect.left), top = num(rect.top);
    const width = num(rect.width), height = num(rect.height);
    out.push({
      id: `e${i + 1}`,
      tag: String(o.tag ?? '').slice(0, 30),
      text,
      role,
      // 语义树显示名：元素自身文字优先，空则退回 aria-label / placeholder / role
      name: (String(o.text ?? '').trim() || label || String(o.placeholder ?? '').trim() || role)
        .slice(0, SNAPSHOT_LIMITS.ELEMENT_TEXT_CHARS),
      placeholder: String(o.placeholder ?? '').slice(0, 80),
      x: num(o.x),
      y: num(o.y),
      rect: left !== null && top !== null && width !== null && height !== null
        ? { left, top, width, height }
        : null,
      parentIndex: idxOf(o.parentIndex, SNAPSHOT_LIMITS.MAX_ELEMENTS),
      groupIndex: idxOf(o.groupIndex, SNAPSHOT_LIMITS.TREE_MAX_GROUPS),
    });
  }
  return out;
}

/** 归一化原始容器行（`raw.groups`）。 */
function normalizeGroupRows(raw: unknown): RawGroupRow[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: RawGroupRow[] = [];
  const int = (v: unknown): number | null =>
    (Number.isFinite(v) && (v as number) >= 0 ? Math.round(v as number) : null);
  for (let i = 0; i < list.length && out.length < SNAPSHOT_LIMITS.TREE_MAX_GROUPS; i += 1) {
    const g = list[i];
    if (!g || typeof g !== 'object') continue;
    const o = g as Record<string, unknown>;
    out.push({
      tag: String(o.tag ?? 'div').slice(0, 30),
      name: String(o.name ?? '').trim().slice(0, SNAPSHOT_LIMITS.ELEMENT_TEXT_CHARS),
      parentIndex: int(o.parentIndex),
      parentGroup: int(o.parentGroup),
    });
  }
  return out;
}

/**
 * 从原始注入结果造出「编号元素表」（纯函数，可单测）。
 *
 * ⚠️ 顺序 / 编号规则**不变**（`e{i+1}`，最多 `MAX_ELEMENTS` 项）——
 *    `pc_browser_act` 用 `e12` 索引这张表，动它就是破坏契约。
 */
export function buildElementIndex(tabId: string, raw: unknown): SnapshotElement[] {
  const out = toSnapshotElements(normalizeElementRows(raw));
  elementIndex.set(tabId, { ids: out.map((x) => x.id), at: Date.now() });
  return out;
}

/** 归一化行 → 对外的元素表（只保留回传字段）。 */
function toSnapshotElements(rows: NormalizedElementRow[]): SnapshotElement[] {
  return rows.map((r) => {
    const item: SnapshotElement = { id: r.id, tag: r.tag, text: r.text };
    if (r.role) item.role = r.role;
    if (r.placeholder) item.placeholder = r.placeholder;
    if (r.x !== null) item.x = r.x;
    if (r.y !== null) item.y = r.y;
    return item;
  });
}

/**
 * ★ [T-338 Step4] 由归一化行 + 容器行造出**轻量语义树**（纯函数，可单测）。
 *
 * 规则：
 *   · 每个**可交互元素**是一个节点（`ref` = 现有 `e{N}` 编号，⛔ 不新造编号体系）；
 *   · 非可交互但包住可交互子元素的容器 ⇒ `role:'group'` 的中间节点，**无 `ref`**、不占编号；
 *   · 父指针：元素优先挂「最近的可交互祖先」，否则挂「最近的容器」，都没有 ⇒ 根；
 *   · `depth` 超过 `TREE_MAX_DEPTH` 的节点**被丢掉**（`truncated:true`），不无限递归。
 *
 * @param offset 元素表分页偏移：只有落在 `[offset, offset+limit)` 的元素才进树
 *   （容器按需保留 —— 只在它的子树还有节点时才留）。
 */
export function buildSnapshotTree(args: {
  rows: NormalizedElementRow[];
  groups: RawGroupRow[];
  offset?: number;
  limit?: number;
}): SnapshotTree {
  const rows = args.rows;
  const groups = args.groups;
  const n = rows.length;
  const offset = Math.max(0, Math.round(args.offset ?? 0));
  const limit = Math.max(0, Math.round(args.limit ?? n));
  const end = Math.min(n, offset + limit);
  const inPage = (i: number): boolean => i >= offset && i < end;

  type Node = SnapshotTreeNode & { _key: string };
  const roots: Node[] = [];
  const byKey = new Map<string, Node>();
  const mkNode = (key: string, role: string, name: string, ref?: string): Node => {
    const node: Node = { role, name, depth: 0, children: [], _key: key };
    if (ref) node.ref = ref;
    byKey.set(key, node);
    return node;
  };

  const groupParentOf = (gi: number): number | null => {
    const g = groups[gi];
    return g && g.parentGroup !== null && g.parentGroup < groups.length ? g.parentGroup : null;
  };
  /**
   * 本页内的祖先链（由近到远）：0..N 个容器下标 + 最后一个本页内的可交互祖先。
   * ⚠️ 父在别的页 ⇒ 该元素在本页成为**根**（树跟着页走）。
   */
  const ancestryOf = (i: number): { groupsChain: number[]; parentRow: number | null } => {
    const chain: number[] = [];
    let cur = rows[i].parentIndex;
    let guard = 0;
    while (cur !== null && cur < n && guard < 400) {
      guard += 1;
      if (inPage(cur)) return { groupsChain: chain.reverse(), parentRow: cur };
      cur = rows[cur].parentIndex;
    }
    let g = rows[i].groupIndex;
    let gguard = 0;
    while (g !== null && g < groups.length && gguard < 400) {
      gguard += 1;
      chain.push(g);
      g = groupParentOf(g);
    }
    return { groupsChain: chain.reverse(), parentRow: null };
  };

  let dropped = 0;
  let nodeCount = 0;

  for (let i = offset; i < end; i += 1) {
    const r = rows[i];
    const { groupsChain, parentRow } = ancestryOf(i);
    let parent: Node | null = parentRow !== null ? (byKey.get(`e${parentRow}`) ?? null) : null;
    // 容器链：从最外层往里层挂；缺的补建（容器不占 e 编号，只占 _key = g{下标}）
    for (const g of groupsChain) {
      const key = `g${g}`;
      let gn = byKey.get(key) ?? null;
      if (!gn) {
        if (nodeCount >= SNAPSHOT_LIMITS.TREE_MAX_NODES) break;
        gn = mkNode(key, 'group', groups[g]?.name || groups[g]?.tag || 'group');
        nodeCount += 1;
        gn.depth = parent ? parent.depth + 1 : 0;
        (parent ? parent.children : roots).push(gn);
      }
      parent = gn;
    }
    const depth = parent ? parent.depth + 1 : 0;
    // depth 上限：超了就整条链丢（⛔ 不无限递归，也不把祖先链都塞进来）
    if (depth > SNAPSHOT_LIMITS.TREE_MAX_DEPTH || nodeCount >= SNAPSHOT_LIMITS.TREE_MAX_NODES) {
      dropped += 1;
      continue;
    }
    const elemNode = mkNode(`e${i}`, r.role || r.tag || 'element', r.name, r.id);
    elemNode.depth = depth;
    nodeCount += 1;
    (parent ? parent.children : roots).push(elemNode);
  }

  // 去掉空容器（没有子节点 ⇒ 零信息）+ 剥掉内部 `_key`（⛔ 不外泄）
  const prune = (list: Node[]): SnapshotTreeNode[] => list
    .map((x) => {
      const children = prune(x.children as Node[]);
      const out: SnapshotTreeNode = { role: x.role, name: x.name, depth: x.depth, children };
      if (x.ref) out.ref = x.ref;
      return out;
    })
    .filter((x) => !(x.role === 'group' && x.children.length === 0));
  const pruned = prune(roots);

  const countNodes = (list: SnapshotTreeNode[]): number =>
    list.reduce((acc, x) => acc + 1 + countNodes(x.children), 0);
  const maxDepthOf = (list: SnapshotTreeNode[]): number =>
    list.reduce((acc, x) => Math.max(acc, x.depth, maxDepthOf(x.children)), 0);

  return {
    roots: pruned,
    total: countNodes(pruned),
    // 元素表本身还有下一页 ⇒ 树也标截断（模型知道「树没画全」）
    truncated: dropped > 0 || end < n,
    maxDepth: maxDepthOf(pruned),
  };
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

/** ★ [T-338 Step5] 元素表分页信息。 */
export interface SnapshotPageInfo {
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  /** 下一页的 offset；`hasMore:false` 时是 `null`。 */
  nextOffset: number | null;
}

/**
 * ★ [T-338 Step5] 本次快照的内容指纹（`snapshotId`）。
 *
 * 参与字段：`url` / `title` / `scroll` + **全部元素**的 `{编号, role, 显示名, 矩形}`。
 * ⚠️ 用**全部**元素而不是当前页 —— 否则翻页时页面没变、指纹却变了，
 *    调用方带 `snapshotId` 翻第二页会被误判 stale。
 * ⚠️ 不含正文（text）：正文受 cursor 分页影响，且长页面正文截断会误伤翻页。
 */
export function computeSnapshotId(raw: RawSnapshot): string {
  const rows = normalizeElementRows(raw.elements);
  const scroll = raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : null;
  const canon = JSON.stringify({
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    scroll,
    elements: rows.map((r) => [r.id, r.role, r.name, r.rect]),
  });
  return createHash('sha256').update(canon).digest('hex').slice(0, 12);
}

/**
 * 调用方带的 `snapshotId` 是否**已经过期**（页面变了）。
 *
 * 规则：没带（`undefined` / 空串）⇒ 不算过期（第一页调用方通常不传）；
 *       带了且与当前不一致 ⇒ 过期（`stale`）。
 */
export function isSnapshotStale(expected: unknown, current: string): boolean {
  if (typeof expected !== 'string' || !expected.trim()) return false;
  return expected.trim() !== current;
}

/** 把树的深度压到 `maxDepth` 以内（降级用：浅树比没树好，但比 full 小）。 */
function clampTreeDepth(tree: SnapshotTree, maxDepth: number): SnapshotTree {
  const walk = (nodes: SnapshotTreeNode[], depth: number): SnapshotTreeNode[] => nodes
    .filter((x) => x.depth <= maxDepth)
    .map((x) => ({ ...x, children: depth >= maxDepth ? [] : walk(x.children, depth + 1) }));
  const roots = walk(tree.roots, 0);
  const count = (list: SnapshotTreeNode[]): number =>
    list.reduce((a, x) => a + 1 + count(x.children), 0);
  return { roots, total: count(roots), truncated: true, maxDepth: Math.min(tree.maxDepth, maxDepth) };
}

/** 只留根节点（再降一级）。 */
function rootsOnlyTree(tree: SnapshotTree): SnapshotTree {
  const roots = tree.roots.map((x) => ({ ...x, children: [] as SnapshotTreeNode[] }));
  return { roots, total: roots.length, truncated: true, maxDepth: roots.length ? 0 : -1 };
}

/**
 * 把原始快照**压成**回传给模型的紧凑 JSON 字符串（纯函数，可单测）。
 *
 * ⚠️ 三层限长全在这里做，⛔ 不许把 raw 直接 JSON.stringify 出去。
 *
 * ★ [T-338 Step1] `diagnostics` 是**顺带**带回的加载诊断（瘦身版，≤ 10 条 console）
 *   —— 白屏时 `text`/`elements` 都是空的，模型靠这一段才知道「为什么空」。
 * ★ [T-338 Step4] 新增 `tree`（轻量语义树）—— **element 扁平表一字不动**，
 *   `tree` 里的 `ref` 就是同一份 `e{N}` 编号 ⇒ `pc_browser_act` 的 e12 契约不受影响。
 * ★ [T-338 Step5] 新增 `page` / `snapshotId`：元素表按 `offset` + 页大小分页；
 *   正文（text）只在 `offset === 0` 的页带上。
 */
export function buildSnapshotOutput(args: {
  tabId: string;
  raw: RawSnapshot;
  /** 正文分页游标（**字节**偏移，老契约不变）。 */
  cursor?: number;
  /** 正文本次最多回多少**字节**（老契约：`limit` = 正文，不是页大小）。 */
  limit?: number;
  /** ★ [T-338 Step5] 元素表分页偏移（默认 0；负数按 0）。 */
  offset?: number;
  /** ★ [T-338 Step5] 元素表每页条数（默认 100，上限 200）。 */
  pageLimit?: number;
  diagnostics?: BrowserDiagnosticsReport | null;
}): string {
  const { tabId, raw } = args;
  const fullText = typeof raw.text === 'string' ? raw.text : '';
  const cursor = Number.isInteger(args.cursor) && (args.cursor as number) > 0 ? (args.cursor as number) : 0;
  const textLimit = Number.isInteger(args.limit) && (args.limit as number) > 0
    ? Math.min(args.limit as number, SNAPSHOT_LIMITS.TEXT_BYTES)
    : SNAPSHOT_LIMITS.TEXT_BYTES;

  // ① 正文按 cursor 分页 + 字节截断
  //   ⚠️ 不能直接 `buf.subarray(...).toString()` —— 切到半个汉字会多吐一个 U+FFFD，
  //      结果比 TEXT_BYTES 长 1~2 字节（单测「正文 ≤8KB」抓到）。
  const page = truncateUtf8(
    Buffer.from(fullText, 'utf8').subarray(cursor).toString('utf8'),
    textLimit,
  ).text;
  const nextCursor = cursor + Buffer.from(page, 'utf8').length;
  const textTruncated = nextCursor < Buffer.from(fullText, 'utf8').length;

  // ② 元素表（只在正文第一页带；后续页不重复塞 200 项进上下文）
  //   ⚠️ rows 总是归一化（`page.total` 要如实）——只是 `cursor>0` 时**不回**元素本体。
  const rows = normalizeElementRows(raw.elements);
  const groups = normalizeGroupRows(raw.groups);
  const total = rows.length;
  const pageOffset = Number.isInteger(args.offset) && (args.offset as number) > 0 ? (args.offset as number) : 0;
  const pageLimit = Number.isInteger(args.pageLimit) && (args.pageLimit as number) > 0
    ? Math.min(args.pageLimit as number, SNAPSHOT_LIMITS.PAGE_LIMIT_MAX)
    : SNAPSHOT_LIMITS.PAGE_LIMIT;
  const pageEnd = Math.min(total, pageOffset + pageLimit);
  const pageRows = cursor === 0 && pageOffset < total ? rows.slice(pageOffset, pageEnd) : [];
  const snapshotId = computeSnapshotId(raw);

  // ★ 编号表内存态记**全部**编号（act 可能引用别的页的 e12）
  elementIndex.set(tabId, { ids: rows.map((x) => x.id), at: Date.now() });

  const elements = toSnapshotElements(pageRows);
  const pageInfo: SnapshotPageInfo = {
    offset: pageOffset,
    limit: pageLimit,
    total,
    hasMore: pageEnd < total,
    nextOffset: pageEnd < total ? pageEnd : null,
  };
  const fullTree = cursor === 0 && pageRows.length
    ? buildSnapshotTree({ rows, groups, offset: pageOffset, limit: pageLimit })
    : null;
  // ★ 元素表本身超上限 / 还有下一页 ⇒ 标 truncated（老语义保留）
  const baseTruncated = textTruncated
    || (cursor === 0 && Array.isArray(raw.elements) && raw.elements.length > SNAPSHOT_LIMITS.MAX_ELEMENTS);

  // ③ 总量兜底：**tree 精简 → elements 裁剪 → 诊断精简**（结论永不砍）。
  //    ⚠️ 顺序是刻意的：tree 是增量信息，elements 是操作命脉 ⇒ 先砍 tree。
  //    ⚠️ 用循环算真实 JSON 字节，不靠估算（JSON 转义会放大字节数）。
  const render = (opt: {
    text: string;
    elems: SnapshotElement[];
    tree: SnapshotTree | null;
    forceTruncated: boolean;
    diagLevel: 0 | 1 | 2;
  }): string => {
    // 游标语义：只看**正文实际给了多少字节** ⇒ 严格前进且原文没读完才给 next_cursor。
    // ⛔ text 被砍到 0 时 at === cursor ⇒ **不给**（假游标会让模型无限重读）。
    const at = cursor + Buffer.byteLength(opt.text, 'utf8');
    const hasMore = at > cursor && at < Buffer.byteLength(fullText, 'utf8');
    const diag = compactDiagnosticsForSnapshot(args.diagnostics ?? null, opt.diagLevel);
    return JSON.stringify({
      tool: 'pc_browser_snapshot',
      tabId,
      url: typeof raw.url === 'string' ? raw.url.slice(0, 500) : '',
      title: typeof raw.title === 'string' ? raw.title.slice(0, 200) : '',
      viewport: raw.viewport && typeof raw.viewport === 'object' ? raw.viewport : undefined,
      // ★ [T-028] 坐标系契约：滚动位置 + 缩放比
      scroll: raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : undefined,
      scale: typeof raw.scale === 'number' ? raw.scale : undefined,
      // ★ [T-338 Step5] 正文只在第一页带（offset>0 的翻页不重复塞 8KB）
      text: pageOffset === 0 ? opt.text : '',
      elements: opt.elems,
      page: pageInfo,
      snapshotId,
      ...(opt.tree ? { tree: opt.tree } : {}),
      truncated: baseTruncated || opt.forceTruncated,
      // ★ [T-338 Step1] 诊断跟着走（`null` = 老主进程 / 读不到 ⇒ 不塞这个键）
      ...(diag ? { diagnostics: diag } : {}),
      ...(hasMore ? { next_cursor: at } : {}),
    });
  };

  // 逐级降级：候选按「信息量从多到少」排列，取第一个装得下的。
  const treeLevels: Array<SnapshotTree | null> = fullTree
    ? [fullTree, clampTreeDepth(fullTree, 2), rootsOnlyTree(fullTree), null]
    : [null];
  const elemLevels: SnapshotElement[][] = [];
  {
    let e = elements;
    elemLevels.push(e);
    let g = 0;
    while (e.length > 0 && g < 16) {
      e = e.slice(0, Math.floor(e.length / 2));
      elemLevels.push(e);
      g += 1;
    }
  }
  const textLevels: string[] = [page];
  {
    let t = page;
    let g = 0;
    while (t.length > 0 && g < 16) {
      const nextBytes = Math.max(0, Math.floor(Buffer.byteLength(t, 'utf8') / 2));
      t = truncateUtf8(t.slice(0, Math.floor(t.length / 2)), nextBytes).text;
      textLevels.push(t);
      g += 1;
    }
  }

  const budget = SNAPSHOT_LIMITS.TOTAL_BYTES;
  let fallback = '';
  // ① tree 逐级精简（elements / text 保持满的）
  for (const tree of treeLevels) {
    const out = render({ text: page, elems: elements, tree, forceTruncated: tree !== fullTree, diagLevel: 0 });
    fallback = out;
    if (Buffer.byteLength(out, 'utf8') <= budget) return out;
  }
  // ② elements 再裁（降级后不再带树 —— 树引用不到被裁掉的元素会误导）
  for (const elems of elemLevels) {
    const out = render({ text: page, elems, tree: null, forceTruncated: true, diagLevel: 0 });
    fallback = out;
    if (Buffer.byteLength(out, 'utf8') <= budget) return out;
  }
  // ③ text 再裁
  for (const t of textLevels) {
    const out = render({ text: t, elems: [], tree: null, forceTruncated: true, diagLevel: 0 });
    fallback = out;
    if (Buffer.byteLength(out, 'utf8') <= budget) return out;
  }
  // ④ 最后砍诊断明细（**只留结论**）—— 结论是白屏时最有价值的那一行，⛔ 不能先砍它
  for (const level of [1, 2] as const) {
    const out = render({ text: '', elems: [], tree: null, forceTruncated: true, diagLevel: level });
    fallback = out;
    if (Buffer.byteLength(out, 'utf8') <= budget) return out;
  }
  return fallback;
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

/**
 * ★ [T-338 Step5] 把模型入参解释成「正文预算 + 元素分页」。
 *
 * ## 为什么 `limit` 有两种含义
 *
 *   老契约（GC-P31-13 钉住的）里 `limit` = **本次正文最多回多少字节**，模型已经这么用。
 *   而 Step5 要的「每页多少条元素」也是 `limit`。两者都叫 limit 但语义不兼容。
 *
 *   ⇒ 按**调用姿态**区分（不改老行为）：
 *     · 首页（既没 `offset` 也没 `snapshotId`）⇒ `limit` = 正文字节数，页大小走默认 100；
 *     · 翻页（有 `offset` 或 `snapshotId`）⇒ `limit` = 元素页大小（此时正文本来就不带）；
 *     · `pageLimit` 任何时候都表示元素页大小（**推荐的显式写法**）。
 *
 * ⚠️ 这是一处**与 spec 不一致**的取舍：spec 写「`limit` 默认 100 上限 200」，
 *    但直接改老语义会让 `pc_browser_snapshot({limit:3000})`（GC-P31-13、GC-P31-12 在用）
 *    从「回 3000 字节正文」变成「回 200 条元素」⇒ 破坏既有测试与模型行为。
 */
export function resolveSnapshotPaging(args: Record<string, unknown>): {
  textLimit: number | undefined;
  offset: number | undefined;
  pageLimit: number | undefined;
} {
  const numOf = (v: unknown): number | undefined =>
    (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const hasOffset = numOf(args.offset) !== undefined;
  const hasId = typeof args.snapshotId === 'string' && !!args.snapshotId.trim();
  const isPaging = hasOffset || hasId;

  const rawLimit = numOf(args.limit);
  const rawPageLimit = numOf(args.pageLimit);

  return {
    // 翻页时 limit 不再当正文用（那页本来就不带正文）
    textLimit: isPaging ? undefined : rawLimit,
    offset: numOf(args.offset),
    pageLimit: rawPageLimit ?? (isPaging ? rawLimit : undefined),
  };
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
    // ★ [T-338 Step5] 翻页稳定性：调用方带了 `snapshotId` 就要跟当前页面指纹比对。
    //   ⛔ 不一致 ⇒ 直接 stale 错误（继续翻会拿到**另一个页面**的元素表，模型会点错）。
    //   ⚠️ 第一页通常不传 ⇒ 不校验，返回新的 id。
    const currentId = computeSnapshotId(raw);
    if (isSnapshotStale(args.snapshotId, currentId)) {
      return {
        status: 'error',
        error: 'stale: 页面已变化（snapshotId 不匹配），请重新 pc_browser_snapshot',
      };
    }
    const paging = resolveSnapshotPaging(args);
    const stdout = buildSnapshotOutput({
      tabId,
      raw,
      cursor: typeof args.cursor === 'number' ? args.cursor : undefined,
      limit: paging.textLimit,
      // ★ [T-338 Step5] 元素表分页（见 resolveSnapshotPaging 的语义表）
      offset: paging.offset,
      pageLimit: paging.pageLimit,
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
// ★ [T-338] pc_browser_tabs —— 「现在到底开着哪些页面」（只读）
//
// ## 病根（跨会话真实反馈）
//
//   全仓没有「列出已打开 tab」的能力 ⇒ 模型只能靠 `pc_browser_open` 的
//   `reused` 布尔猜、「现在有哪些页面我可以用」。tab 被用户关掉 / 自己跳走 /
//   另一个 scope 里开着同一站点 —— 模型全是瞎的，只能反复 open 试。
//
// ## 为什么只列**本 scope**
//
//   主进程是单实例单窗口，多个 gaclaw 会话**共用一个 tab 池**（T-339 的 scope 隔离）。
//   跨 scope 列出来 ⇒ 会话 A 能看到用户在会话 B 里开的页面（跨会话泄露）。
//
// ## 数据来源
//
//   池已经有 `entries()`（`gacode:list-browser-tabs-by-scope` 背后也是它）
//   ⇒ 端侧自己按 scope 过滤即可，**不需要动主进程接线**。
// ===========================================================================

/** `pc_browser_tabs` 列表里的一项（给模型看的形状）。 */
export interface BrowserTabDescriptor {
  tabId: string;
  title: string;
  /** 实时 URL（读不到 ⇒ 池里登记的 url，可能过时——已在 message 里说明）。 */
  url: string;
  scope: string;
  /** 是不是该 scope 当前 active 的那条。 */
  active: boolean;
}

/**
 * ★ [T-338] `pc_browser_tabs` 的硬限长（防上下文顶爆 —— 本文件的既有纪律：
 * 端侧回传前就截断，⛔ 不许把无上限内容塞进模型上下文）。
 *
 * 对齐 `pc_browser_snapshot` 的同级预算（它总上限 12 KB）：
 * 20 条 ×（300 url + 80 title + tabId/字段）≈ 最坏 9 KB 量级。
 * 20 条 tab 在单窗口里已经是「用户开了几十个页面」的极端情况。
 */
export const TABS_LIMITS = {
  MAX_TABS: 20,
  TITLE_CHARS: 80,
  URL_CHARS: 300,
} as const;

/** 字符串按字符截断（超长补省略号）。 */
function clampChars(v: unknown, max: number): string {
  const s = typeof v === 'string' ? v : '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * ★ [T-338] 从池条目里挑出**某个 scope** 的活 tab，并按「active 优先 → lastUsedAt 倒序」排。
 *
 * ⚠️ 纯函数（不 await、不碰 electron）⇒ 单测直接喂假条目。
 * ⚠️ `entry.scope === undefined`（老池 / 单测假条目）**按通配处理**（跟
 *    `findReusableTabId` 的判定同口径）—— 那种条目没有归属信息，不算别人的页面。
 * ⚠️ 已销毁的 webContents 一律跳过（用户关掉了 ⇒ 不是「开着的 tab」）。
 */
export function collectScopeTabs(
  entries: Iterable<[string, BrowserTabEntry]> | null,
  scope: string,
  activeTabId: string | null,
): BrowserTabDescriptor[] {
  if (!entries) return [];
  // ⚠️ **单趟遍历**：`entries` 可能是 `Map.prototype.entries()` 这种一次性迭代器
  //    （同一对象再迭代一次直接 done）⇒ 先物化成数组再用。
  const collected: Array<{ tab: BrowserTabDescriptor; order: number }> = [];
  for (const [tabId, entry] of entries) {
    if (!entry) continue;
    try {
      if (!entry.view || entry.view.webContents.isDestroyed()) continue;
    } catch {
      continue; // 销毁瞬间读 isDestroyed 抛 ⇒ 当死了
    }
    if (entry.scope !== undefined && entry.scope !== scope) continue;
    collected.push({
      tab: {
        tabId,
        title: '',
        url: entry.url,
        scope: entry.scope ?? scope,
        active: activeTabId !== null && tabId === activeTabId,
      },
      order: entry.lastUsedAt ?? entry.createdAt ?? 0,
    });
  }
  // 排序：active 排最前，其余 lastUsedAt 倒序（再退到 createdAt）。
  collected.sort((a, b) => {
    if (a.tab.active !== b.tab.active) return a.tab.active ? -1 : 1;
    return b.order - a.order;
  });
  return collected.map((c) => c.tab);
}

/**
 * ★ [T-338] `pc_browser_tabs` —— 列出本会话 scope 下**已打开**的浏览器标签（只读）。
 *
 * 空列表是**合法状态**（不是错误）⇒ `status:'ok'` + `tabs: []`。
 * ⛔ 不改页面、不改池（只读 `entries()` + 读实时 URL）。
 */
export async function pcBrowserTabs(
  _rawArgs: Record<string, unknown> | null,
  ctx?: BrowserToolContext,
): Promise<ClientToolResult> {
  if (!pool) {
    return { status: 'error', error: '浏览器池还没接线（主进程未就绪）—— 请稍后重试' };
  }
  const scope = browserScopeFor(ctx);
  const activeTabId = activeTabIdInScope(ctx);

  let entries: Iterable<[string, BrowserTabEntry]> | null = null;
  try {
    entries = pool.entries();
  } catch (e) {
    return { status: 'error', error: `读取浏览器标签失败: ${(e as Error).message}` };
  }

  const tabs = collectScopeTabs(entries, scope, activeTabId);

  // 标题 + **实时** URL：池里登记的 url 会被页面自己跳走而变得过时
  // （`did-navigate` 只写诊断里的 currentUrl，不改 `entry.url`）⇒ 优先读实时值。
  // ⚠️ 只对**将要回传的**那些 tab 读实时值（截断之后再读，不白跑脚本）。
  const shown = tabs.slice(0, TABS_LIMITS.MAX_TABS);
  for (const tab of shown) {
    try { tab.title = pool.titleOf?.(tab.tabId) || ''; } catch { tab.title = ''; }
    const live = await readLiveTabUrl(tab.tabId);
    if (live) tab.url = live;
    // 回传前硬限长（本文件既有纪律：⛔ 不把无上限内容塞进上下文）
    tab.title = clampChars(tab.title, TABS_LIMITS.TITLE_CHARS);
    tab.url = clampChars(tab.url, TABS_LIMITS.URL_CHARS);
  }

  const hidden = Math.max(0, tabs.length - shown.length);
  return {
    status: 'ok',
    exitCode: 0,
    stdout: JSON.stringify({
      tool: 'pc_browser_tabs',
      scope,
      count: tabs.length,
      tabs: shown,
      ...(hidden ? { truncated: hidden, more: `还有 ${hidden} 个标签未列出（只回前 ${TABS_LIMITS.MAX_TABS} 个）` } : {}),
      message: tabs.length
        ? `当前 scope（${scope}）下有 ${tabs.length} 个标签；active 的排在最前面。`
        : `当前 scope（${scope}）下没有打开的标签 —— 需要的话先 pc_browser_open 打开一个页面。`,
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
 * ★ [T-338] click **命中校验**：注入前先跑一遍只读探针，确认「这一下真的点在目标上」。
 *
 * ## 为什么要有
 *
 * 旧实现发完 mouseMove/mouseDown/mouseUp 就 `return ok` —— 中间零 await、零校验。
 * 坐标被遮罩层挡住、或元素已经不在那儿 ⇒ 模型**永远不知道**，以为点成功了继续往下走。
 * （对照：`scroll` 分支早就是「执行 → 验证 → 失败报错」的闭环。）
 *
 * ## 三种失败
 *
 * | code | 判据 |
 * |---|---|
 * | `outside_viewport` | x/y 超出 `innerWidth`/`innerHeight`（**已有**校验，不在本文件新增） |
 * | `covered` | 命中的元素不是期望目标（期望框/文字都不在命中元素的祖先链里） |
 * | `unreachable` | `elementFromPoint` 返回 null，或命中元素 `pointer-events: none` |
 *
 * ## ⛔ 宁可漏报不要误报
 *
 * 判断不准就**放行**（只留 `unreachable`）：
 * - 定位方式只有坐标（`@x,y` / `@shot:px,py`）⇒ 压根不知道"期望是谁" ⇒ 不判 `covered`；
 * - 探针跑不起来 / 回传形状不对 / 命中点在读不到的 iframe 里 ⇒ 不判 `covered`，但如实标 `verified:false`。
 */
export interface ClickHitExpectation {
  tag?: string;
  text?: string;
  /** 定位步骤拿到的目标框（viewport 坐标）；判定 `covered` 的**主要**依据。 */
  rect?: { left: number; top: number; width: number; height: number } | null;
}

/** 探针在页面里跑完回传的形状（端侧只读它，⛔ 不改页面）。 */
export interface ClickHitProbeResult {
  ok?: boolean;
  /** `unreachable` = 点不到；`probe_unavailable` / `probe_error` = 探针自己没跑成（⇒ 放行）。 */
  code?: string;
  detail?: string;
  hit?: { tag?: string; id?: string; cls?: string; text?: string; role?: string; pointerEvents?: string };
  /** true=点在目标里 / false=点的不是目标 / null=判断不了（⇒ 放行）。 */
  matched?: boolean | null;
  matchedBy?: string | null;
  uncertain?: string | null;
  chainDepth?: number;
}

export interface ClickHitVerdict {
  /** null = 没问题，放行。 */
  code: 'unreachable' | 'covered' | null;
  /** 探针到底跑成没有（false = 没验证成 ⇒ 放行，但如实标注）。 */
  verified: boolean;
  reason?: string;
  hit?: ClickHitProbeResult['hit'];
  matchedBy?: string | null;
}

/** 只有这些定位方式带了「期望是谁」（tag + text + 框）⇒ 才判 `covered`。 */
export const COVER_CHECK_VIAS = new Set(['text', 'element', 'css']);

/**
 * 生成 click 命中探针脚本（**只读**：只读 DOM / 样式，⛔ 不改 DOM、不发事件、不写标记）。
 *
 * 判定思路（宽松 ⇒ 尽量别误报）：
 *   ① 几何（**权威**）：命中元素或它的某个祖先的框 ≈ 期望框（±4px）⇒ 这一下确实点在目标里；
 *   ② 文本兜底：**只在整条链都拿不到框**时才用（命中元素或它前 3 层祖先的文字含期望文字；
 *      ⛔ 不认 `body`/`html` —— 整页文字必然含目标文字，拿它当"命中"等于永远不报 covered）；
 *   ③ 都不匹配才回 `matched:false` ⇒ 端侧报 `covered`。
 *
 * ⚠️ 已知漏报（有意的「宁可漏报不要误报」）：
 *   · 遮罩层的框与目标框**完全相同**（罕见）⇒ 框比对分不出来 ⇒ 当命中放行；
 *   · 命中点在**同源 iframe 内部**（读得到 DOM 但本探针不再往下钻）⇒ `uncertain` ⇒ 只判 unreachable。
 */
export function buildClickHitProbeScript(
  x: number,
  y: number,
  expected: ClickHitExpectation | null,
): string {
  const px = Number.isFinite(x) ? Math.round(x) : 0;
  const py = Number.isFinite(y) ? Math.round(y) : 0;
  return `(() => {
  /* gacode:click-hit-probe —— T-338 click 命中校验（只读，不改 DOM） */
  var X = ${px}, Y = ${py};
  var EXP = ${JSON.stringify(expected ?? null)};
  try {
    var norm = function (v) { return String(v == null ? '' : v).replace(/\\s+/g, ' ').trim(); };
    // 与 INTERACTIVE_COLLECTOR_JS 的 __ownText 同源（定位步骤的 text 就是这么算出来的）
    var own = function (el) {
      var t = '';
      try { t = el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || ''; } catch (e) {}
      try {
        var pes = ['::before', '::after'];
        for (var i = 0; i < pes.length; i++) {
          var c = getComputedStyle(el, pes[i]).content;
          if (c && c !== 'none' && c !== 'normal') t = t + ' ' + c.replace(/^["']|["']$/g, '');
        }
      } catch (e) {}
      return norm(t);
    };
    // 判定用「全集」：textContent / innerText / value / aria-label / placeholder / title / alt / 伪元素
    var hay = function (el) {
      var t = '';
      try { t += ' ' + (el.textContent || ''); } catch (e) {}
      try { t += ' ' + (el.innerText || ''); } catch (e) {}
      try { t += ' ' + (el.value == null ? '' : el.value); } catch (e) {}
      var keys = ['aria-label', 'placeholder', 'title', 'alt'];
      for (var k = 0; k < keys.length; k++) {
        try { t += ' ' + (el.getAttribute(keys[k]) || ''); } catch (e) {}
      }
      try {
        var pes2 = ['::before', '::after'];
        for (var j = 0; j < pes2.length; j++) {
          var c2 = getComputedStyle(el, pes2[j]).content;
          if (c2 && c2 !== 'none' && c2 !== 'normal') t += ' ' + c2.replace(/^["']|["']$/g, '');
        }
      } catch (e) {}
      return norm(t);
    };

    if (typeof document.elementFromPoint !== 'function') {
      return { ok: false, code: 'probe_unavailable', detail: '这个页面环境没有 document.elementFromPoint' };
    }
    var el = document.elementFromPoint(X, Y);
    if (!el) {
      return { ok: false, code: 'unreachable', detail: 'elementFromPoint 返回 null（坐标可能在视口外，或该处被特殊层占用）' };
    }
    // shadow DOM：document.elementFromPoint 只给 host ⇒ 往里取真正被点到的元素（坐标系相同）
    var guard = 0;
    while (el && el.shadowRoot && guard < 6) {
      guard++;
      var inner = null;
      try { inner = el.shadowRoot.elementFromPoint(X, Y); } catch (e) { inner = null; }
      if (!inner || inner === el) break;
      el = inner;
    }

    // 祖先链（跨 shadow host 边界，最多 10 层）
    var chain = [];
    var seen = [];
    var n = el, depth = 0;
    while (n && depth < 10) {
      if (seen.indexOf(n) !== -1) break;
      seen.push(n);
      var rect = null;
      try { var b = n.getBoundingClientRect(); rect = { left: b.left, top: b.top, width: b.width, height: b.height }; } catch (e) {}
      var h = hay(n), o = own(n);
      chain.push({
        tag: String(n.tagName || '').toLowerCase(),
        text: (o || h).slice(0, 60),
        hay: h + ' ' + o,
        rect: rect,
      });
      var next = null;
      try { next = n.parentElement; } catch (e) { next = null; }
      if (!next) {
        try { var root = n.getRootNode ? n.getRootNode() : null; if (root && root.host) next = root.host; } catch (e) {}
      }
      n = next;
      depth++;
    }

    var uncertain = '';
    if (depth >= 10) uncertain = '祖先链超过 10 层仍未到顶';
    var hitTag = chain.length ? chain[0].tag : '';
    var hitRect = chain.length ? chain[0].rect : null;
    var pe = '';
    try { pe = getComputedStyle(el).pointerEvents || ''; } catch (e) {}

    var expText = EXP && EXP.text ? norm(EXP.text) : '';
    var expRect = EXP && EXP.rect ? EXP.rect : null;
    var matched = null, matchedBy = null;

    if (hitTag === 'iframe') {
      // 命中的是 iframe：内部元素读不到（可能跨域）⇒ 期望框不在这个 iframe 里才敢报 covered
      if (expRect && hitRect) {
        var inside = expRect.left >= hitRect.left - 4 && expRect.top >= hitRect.top - 4 &&
                     expRect.left + expRect.width <= hitRect.left + hitRect.width + 4 &&
                     expRect.top + expRect.height <= hitRect.top + hitRect.height + 4;
        if (!inside) matched = false;
        else uncertain = '命中点是 iframe，内部元素读不到 ⇒ 只做 unreachable 判定';
      } else {
        uncertain = '命中点是 iframe，内部元素读不到 ⇒ 只做 unreachable 判定';
      }
    } else if (expRect || expText) {
      matched = false;
      var anyRect = false;
      // ① 几何（**权威**）：命中元素或它的某个祖先的框 ≈ 期望框 ⇒ 这一下确实点在目标里
      if (expRect) {
        for (var i2 = 0; i2 < chain.length; i2++) {
          var r2 = chain[i2].rect;
          if (!r2) continue;
          anyRect = true;
          if (Math.abs(r2.left - expRect.left) <= 4 && Math.abs(r2.top - expRect.top) <= 4 &&
              Math.abs(r2.width - expRect.width) <= 4 && Math.abs(r2.height - expRect.height) <= 4) {
            matched = true; matchedBy = i2 === 0 ? 'rect-self' : 'rect-ancestor'; break;
          }
        }
      }
      // ② 文本兜底：**只在整条链都拿不到框**时才用。
      //    ⛔ 有框时绝不用文字判命中 —— 遮罩层自己就常写着目标文字（「请先登录」vs 目标「登录」），
      //      拿文字当"命中"会把最典型的遮挡场景漏掉；body/html 整页容器更是必然含目标文字。
      if (!matched && expText && !anyRect) {
        for (var i3 = 0; i3 < chain.length && i3 < 3; i3++) {
          var t3 = chain[i3].tag;
          if (t3 === 'body' || t3 === 'html') break;
          if (chain[i3].hay.indexOf(expText) !== -1) { matched = true; matchedBy = i3 === 0 ? 'text-self' : 'text-ancestor'; break; }
        }
      }
    }

    return {
      ok: true,
      hit: {
        tag: hitTag,
        id: el.id || '',
        cls: (typeof el.className === 'string' ? el.className : '').slice(0, 80),
        text: chain.length ? chain[0].text : '',
        role: (el.getAttribute && el.getAttribute('role')) || '',
        pointerEvents: pe,
      },
      matched: matched,
      matchedBy: matchedBy,
      uncertain: uncertain || null,
      chainDepth: chain.length,
    };
  } catch (e) {
    return { ok: false, code: 'probe_error', detail: String((e && e.message) || e) };
  }
})()`;
}

/**
 * 把探针回传判成「放行 / unreachable / covered」（纯函数，可单测）。
 *
 * ⚠️ 只有 `matched === false`（严格 false）才报 `covered`；`null`/`undefined` 一律放行。
 */
export function judgeClickHit(
  raw: unknown,
  opts: { via?: string; expected?: ClickHitExpectation | null },
): ClickHitVerdict {
  if (!raw || typeof raw !== 'object') return { code: null, verified: false, reason: 'probe-unparseable' };
  const p = raw as ClickHitProbeResult;
  if (p.ok !== true) {
    if (p.code === 'unreachable') {
      return { code: 'unreachable', verified: true, reason: p.detail || 'elementFromPoint 返回 null' };
    }
    // 探针自己没跑成（老环境 / 页面正在导航）⇒ 放行，但如实标注未校验
    return { code: null, verified: false, reason: p.code || 'probe-failed' };
  }
  if (!p.hit || typeof p.hit !== 'object') return { code: null, verified: false, reason: 'probe-no-hit' };
  if (String(p.hit.pointerEvents || '').toLowerCase() === 'none') {
    return { code: 'unreachable', verified: true, reason: '命中元素的 pointer-events 是 none（点不到）', hit: p.hit };
  }
  // 只有坐标的定位方式（@x,y / @shot:px,py）⇒ 不知道"期望是谁" ⇒ ⛔ 不判 covered
  if (!opts.via || !COVER_CHECK_VIAS.has(opts.via)) {
    return { code: null, verified: true, reason: 'only-unreachable', hit: p.hit };
  }
  if (p.uncertain) return { code: null, verified: true, reason: p.uncertain, hit: p.hit };
  if (p.matched === false) return { code: 'covered', verified: true, hit: p.hit };
  return { code: null, verified: true, hit: p.hit, matchedBy: p.matchedBy ?? null };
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
 * ★ [T-338] click 注入**前**还要过一遍**命中校验**（`buildClickHitProbeScript` + `judgeClickHit`）：
 *   点空了（unreachable）/ 被遮罩挡住（covered）⇒ 如实报错，不假装点成功。
 */
/**
 * [T-060] 浏览器**回退**：固定脚本 history.back()（模型参数不进 JS）。
 * 不开放 Alt+Left 组合键（会误触系统/地址栏快捷键），只在当前活 tab 内回退一步。
 *
 * ★ [T-338] 拆成「读状态 → back → 再读状态 → 判定」四步：旧版脚本
 *   `history.back(); return location.href` 是**同步读**，拿到的一定是 back **之前**的 URL
 *   ⇒ 回退到底有没有生效，模型完全看不出来（没有历史时 history.back() 也不会报错）。
 */
const BACK_SCRIPT = `(() => {
  history.back();
  return true;
})()`;

/**
 * ★ [T-338] 读页面状态（URL / 标题 / `history.length`）。
 *
 * ⚠️ `history.length` 只是**辅助判据**（不是充分条件，见 `judgeBackNavigation` 注释）。
 */
const BACK_PROBE_SCRIPT = `(() => {
  let len = NaN;
  try { len = history.length; } catch (e) { len = NaN; }
  return { url: location.href, title: document.title || '', historyLength: len };
})()`;

/** ★ [T-338] `history.back()` 之后第一拍的等待（异步导航，紧接着同步读必然是旧值）。 */
export const BACK_CONFIRM_DELAY_MS = 300;
/** ★ [T-338] 有历史但 URL 还没变 ⇒ 再多等几拍（慢页面 / 客户端路由）。 */
export const BACK_CONFIRM_POLLS = 4;
/** 每一拍重读的间隔。 */
const BACK_CONFIRM_POLL_MS = 250;

/** `history.back()` 前后各读一次的状态。 */
export interface BackProbeState {
  url: string;
  title: string;
  /** `history.length`（读不到 ⇒ `NaN`）。 */
  historyLength: number;
}

/** 单拍等待（`node --test` 里也走真定时器 —— 300ms 可接受）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * ★ [T-338] 判定「回退到底有没有生效」—— 纯函数（可单测，不碰池）。
 *
 * @returns `null` = 成功（URL 变了）；否则是**给模型看的**人话原因。
 *
 * ## 为什么还要 `history.length` 这一级
 *
 *   `urlAfter === urlBefore` 有两种截然的成因，模型要做的下一步完全相反：
 *   - **没有可回退的历史**（这条 tab 的第一页）⇒ 该改用 `pc_browser_open` 直接开目标页；
 *   - **有历史但回退没生效**（SPA 路由拦截了 `history.back` / 页面自己又跳回来）
 *     ⇒ 该先 `pc_browser_snapshot` 确认页面现在是什么状态。
 *   只报「URL 没变」等于把这两种情况糊成一条，模型只能瞎猜。
 *
 * ⚠️ `history.length` **不是**可靠的判据（如实交代）：
 *   - 它数的是**整个会话**的历史条数，不是这条 tab 可回退的步数；用户在同一 tab
 *     里来回跳几次之后，`length` 可能远大于 1 但**已经退无可退**（长度不随前进/后退缩短）；
 *   - 新开的 tab / `about:blank` 起点在某些情况下报 2 而不是 1；
 *   - 跨域 iframe / SPA（pushState）里长度与真实可回退步数无关。
 *   ⇒ 所以它**只在 `url` 没变时**用来区分上面两种成因；`url` 变了就一律算成功。
 */
export function judgeBackNavigation(input: {
  urlBefore: string;
  urlAfter: string;
  historyLength: number;
}): string | null {
  const { urlBefore, urlAfter, historyLength } = input;
  if (urlAfter && urlAfter !== urlBefore) return null; // 真的换页了 ⇒ 成功
  const noHistory = Number.isFinite(historyLength) && historyLength <= 1;
  if (noHistory) {
    return (
      '没有可回退的历史（当前页就是这条 tab 的第一页）'
      + ' —— history.back() 什么也没做。请改用 pc_browser_open 直接打开目标页。'
    );
  }
  return (
    '回退没有生效：URL 未变化'
    + `（history.length=${Number.isFinite(historyLength) ? historyLength : '未知'}，` +
    '可能页面用 SPA 路由，history.back 被拦截；也可能是慢页面还没跳完）'
    + ' —— 先 pc_browser_snapshot 确认当前页，再决定是重试还是 pc_browser_open 目标页。'
  );
}

/** 读一拍页面状态（脚本没回对象 ⇒ `null`）。 */
async function probeBackState(tabId: string): Promise<BackProbeState | null> {
  if (!pool?.evalInTab) return null;
  const raw = (await pool.evalInTab(tabId, BACK_PROBE_SCRIPT)) as Partial<BackProbeState> | null;
  if (!raw || typeof raw !== 'object') return null;
  const len = Number(raw.historyLength);
  return {
    url: typeof raw.url === 'string' ? raw.url : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    historyLength: Number.isFinite(len) ? len : NaN,
  };
}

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
    // ① 注入**前**读一次（同步读 location.href 是旧值的老 bug 就在这里修：
    //    必须先把「回退前在哪」记下来，才能和「回退后在哪」比）。
    const before = await probeBackState(tabId);
    if (!before) {
      return { status: 'error', error: '回退失败: 读不到页面当前状态（注入脚本没有返回对象）' };
    }

    // ② 发起回退（脚本里只调 history.back()，不回读任何东西 —— 同步读必然拿旧值）。
    await pool.evalInTab(tabId, BACK_SCRIPT);

    // ③ 等一拍再读（`history.back()` 是**异步导航**）。
    await sleep(BACK_CONFIRM_DELAY_MS);
    let after = (await probeBackState(tabId)) ?? before;

    // ④ 有历史但 URL 还没变 ⇒ 再等几拍（慢页面 / 客户端路由）。
    //    ⚠️ 判据是 `judgeBackNavigation`（纯函数）—— 它只在 url 没变时才看 history.length。
    //    ⚠️ 「没有可回退的历史」不再多等 —— 再等也不会变，白让模型多等 1 秒。
    const noHistory = Number.isFinite(after.historyLength) && after.historyLength <= 1;
    if (!noHistory) {
      for (let i = 0; i < BACK_CONFIRM_POLLS; i += 1) {
        const stillStuck = judgeBackNavigation({
          urlBefore: before.url,
          urlAfter: after.url,
          historyLength: after.historyLength,
        }) !== null;
        if (!stillStuck) break;
        await sleep(BACK_CONFIRM_POLL_MS);
        after = (await probeBackState(tabId)) ?? after;
      }
    }

    const urlAfter = after.url || '';
    const reason = judgeBackNavigation({
      urlBefore: before.url,
      urlAfter,
      historyLength: after.historyLength,
    });

    if (reason) {
      // ⛔ 不是 ok：回退**没有生效**。旧版这里回 status:'ok' + 旧 URL + 一句
      //    「请随后 snapshot 确认」 ⇒ 模型以为退成功了（2026-12 真机踩过）。
      return { status: 'error', error: `回退失败: ${reason}` };
    }

    return {
      status: 'ok', exitCode: 0,
      stdout: JSON.stringify({
        tool: 'pc_browser_back', tabId,
        // ★ 保留 urlBefore/urlAfter 两个字段 ⇒ 模型能看出「退了多远」；
        //   `url` = **真实的**新地址（⛔ 不是 urlBefore —— 那是本行改造前的 bug）。
        urlBefore: before.url,
        urlAfter,
        url: urlAfter,
        title: after.title || '',
        message: `已回退到上一页：${urlAfter}`,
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
      /** ★ [T-338] 目标框（viewport 坐标）—— click 命中校验判 `covered` 的主要依据。 */
      rect?: { left: number; top: number; width: number; height: number };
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
          rect: { left: best.left, top: best.top, width: best.width, height: best.height },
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
          rect: { left: el.left, top: el.top, width: el.width, height: el.height },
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
            rect: { left: r.left, top: r.top, width: r.width, height: r.height },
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
      // ★ [T-338] 注入**前**先跑命中探针 —— 点空了必须报错，不能静默成功。
      const expectation: ClickHitExpectation | null = pos.via && COVER_CHECK_VIAS.has(pos.via)
        ? { tag: pos.tag, text: pos.text, rect: pos.rect ?? null }
        : null;
      let verdict: ClickHitVerdict = { code: null, verified: false, reason: 'probe-skipped' };
      let probeRan = false;
      let probeRaw: unknown = null;
      try {
        probeRaw = await pool.evalInTab(tabId, buildClickHitProbeScript(x, y, expectation));
        probeRan = true;
      } catch (e) {
        // 探针跑不起来（页面正在导航等）⇒ 不阻断点击，但如实标注「未校验」
        verdict = { code: null, verified: false, reason: `probe-threw: ${(e as Error).message}` };
      }
      if (probeRan) verdict = judgeClickHit(probeRaw, { via: pos.via, expected: expectation });

      if (verdict.code === 'unreachable') {
        return {
          status: 'error',
          error: `点击落空（unreachable）：坐标 (${x},${y}) 上没有可点元素 —— ${verdict.reason || 'elementFromPoint 返回 null'}。目标可能已被移走、页面正在跳转，或该处被特殊层占用；先 pc_browser_snapshot 确认页面当前状态，再重新定位。`,
        };
      }
      if (verdict.code === 'covered') {
        const hit = verdict.hit || {};
        return {
          status: 'error',
          error: `点击被遮挡（covered）：坐标 (${x},${y}) 命中的是 <${hit.tag || '?'}>「${hit.text || ''}」，不是目标 <${pos.tag || '?'}>「${pos.text || ''}」—— 可能有弹窗/遮罩层挡着，先 pc_browser_snapshot 看是否有需要关闭的遮罩`,
        };
      }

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
          // ★ [T-338] 命中校验结果（如实回报；verified:false = 探针没跑成，点击未校验）
          hit: {
            verified: verdict.verified,
            tag: verdict.hit?.tag ?? null,
            text: verdict.hit?.text ?? null,
            matchedBy: verdict.matchedBy ?? null,
            ...(verdict.verified ? {} : { note: verdict.reason ?? 'probe-unavailable' }),
          },
          message: `已点击 ${pos.tag}（${x},${y}）`,
        }),
      };
    }

    // type：先点击聚焦，再逐字符注入 —— ★ [T-338] 注入后**读回校验真的落地了**
    //   （实现见 typeWithLandingCheck；⛔ 文本不拼进 JS，只在端侧比对）
    const text = typeof args.text === 'string' ? args.text : '';
    return await typeWithLandingCheck(pool, tabId, x, y, text, pos.tag);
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
      // ★ [T-343-pc · 2026-12-08] 三次都空（含自动 bringToFront 重试）⇒ 如实报错。
      //   ⚠️ 旧文案建议「用 pc_browser_focus 重试」是**错的** —— focus 只 dock + 置顶
      //      BrowserView，不 restore/show 最小化的主窗口，救不了 0×0（用户实测确认）。
      return {
        status: 'error',
        error: '截不到图：这个标签页的渲染区尺寸持续为 0。主进程已自动尝试把 Gacode 窗口拉到前台仍失败。'
          + '请检查窗口是否被最小化 / 隐藏，或手动把 Gacode 窗口拉到前台后重试；'
          + 'pc_browser_focus 不解决此问题（它只切 tab，不恢复窗口）。',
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
