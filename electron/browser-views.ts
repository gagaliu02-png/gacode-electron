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
}
