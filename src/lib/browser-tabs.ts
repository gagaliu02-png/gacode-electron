/**
 * lib/browser-tabs.ts —— 渲染层的「浏览器 tab」对外账本（T-027-d0ck → T-339-pc **scope 化**）
 *
 * [2026-11-17] PC 浏览器统一：agent 开的 BrowserView tab 与用户自己的
 * `<webview>` tab **合并进同一条 tab 条**（`/browser` 页顶部那条）。
 *
 * ## 为什么要有这个模块
 *
 * 渲染层的用户 tab 是**纯 React state**（`BrowserPane.tsx` 里的 `tabs`）⇒ 切走路由
 * 组件卸载 ⇒ tab 没了（这是 webview 的天然行为：`<webview>` 元素被卸载即销毁）。
 * 而 agent 开的 tab 活在**主进程**的池里 ⇒ 用户切走路由再回来，agent 的 tab
 * 还在池里活着，但渲染层不知道它 ⇒ 两条 tab 条对不上。
 *
 * ⇒ 本模块只管一件事：**主进程那边有哪些 BrowserView tab**。
 *   - 数据源 = 主进程（`listBrowserTabs`）+ 事件（`onBrowserTabOpened` / `onBrowserTabClosed`）
 *   - 生命周期 = **模块级**（跨路由存活）⇒ 切走再回来不丢
 *
 * ## ★ [T-339-pc · 2026-12-08] scope（作用域）隔离 —— 本文件的核心约束
 *
 * 病根：本模块原先是**单例** store ⇒ 用户在 A 会话侧边栏开的浏览器 tab，切到
 * 抽屉的 `/browser` 路由也看得见（两边读同一份账），并且切 session 后旧 tab 还在。
 *
 * 现在的口径：账本按 **scope 字符串**分表（`stateByScope`），scope 只有两种形态：
 *
 * ```
 * "session:<chatId>"   侧边栏面板（每个会话独立）
 * "drawer"             /browser 路由（抽屉）—— 也是 **默认 scope**
 * ```
 *
 * ⛔ 默认值是 `drawer`：所有 `scope` 参数都可省略，省略 ⇒ 落到 `drawer`（旧调用等价）。
 *
 * ## 纯逻辑部分（可单测）
 *
 * `computeDockRect` —— 把 DOM 矩形换算成主进程能用的停靠矩形。
 * ⚠️ 坐标系：**窗口内容区**左上角（不是屏幕左上角）⇒ BrowserView.setBounds
 *    与 `getBoundingClientRect()` 同源 ⇒ 直接用，不需要换算缩放。
 *
 * ## 两类「用户 tab」的归属（以代码为准）
 *
 * - **主进程 BrowserView tab**（agent 开的 / 渲染层 `openBrowserTab` 开的）⇒ 归本模块，
 *   按 scope 分表。
 * - **用户自己的 `<webview>` tab** ⇒ 仍然是 `BrowserPane` 的 React state（本模块不管它的
 *   渲染）。但**关面板再开要恢复原网页** ⇒ 这里额外按 scope 存一份「pane tab 清单」
 *   （`paneTabsByScope`，只有 id/title/url，没有 webview 句柄），`BrowserPane` 挂载时
 *   拿它重建 tab 列表（webview 会重新加载该 url）。
 *
 * ⛔ 本文件**不 import react** —— React 绑定在组件侧，这样 `node --test` 可以直接
 *    import 本模块（react 的 CJS 具名导出在 node ESM 下不稳）。
 */

import type { BrowserDockRect, BrowserTabSummary } from "@shared/types";

// ===========================================================================
// scope 常量 / 帮助函数
// ===========================================================================

/** 默认 scope = `/browser` 路由（抽屉）。所有 `scope` 参数省略时落到这里。 */
export const DEFAULT_BROWSER_SCOPE = "drawer";

/** 侧边栏面板的 scope —— 每个会话一份（`session:<chatId>`）。 */
export function sessionBrowserScope(chatId: string): string {
  return `session:${chatId}`;
}

/** 空串 / 纯空白 / null ⇒ 默认 scope（挡掉调用方传错）。 */
export function normalizeBrowserScope(scope?: string | null): string {
  const s = (scope ?? "").trim();
  return s || DEFAULT_BROWSER_SCOPE;
}

// ===========================================================================
// 纯逻辑：矩形换算
// ===========================================================================

/** 只实现 `getBoundingClientRect` 的最小形状（单测用假对象）。 */
export interface RectSource {
  getBoundingClientRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

/**
 * 把元素的 DOM 矩形换算成**停靠矩形**。
 *
 * ⚠️ 必须加 `window.scrollX/scrollY` —— `getBoundingClientRect()` 是**视口**坐标，
 *    页面滚动了就偏了（BrowserView 的 bounds 是**内容区**坐标）。
 *
 * @returns 尺寸非正 ⇒ `null`（调用方**如实说**，不许拿 0×0 去糊弄主进程）。
 */
export function computeDockRect(
  el: RectSource,
  scroll?: { x: number; y: number },
): BrowserDockRect | null {
  const r = el.getBoundingClientRect();
  const sx = scroll?.x ?? 0;
  const sy = scroll?.y ?? 0;
  const width = Math.round(r.width);
  const height = Math.round(r.height);
  if (!(width > 0) || !(height > 0)) return null;
  return {
    x: Math.round(r.left) + Math.round(sx),
    y: Math.round(r.top) + Math.round(sy),
    width,
    height,
  };
}

// ===========================================================================
// 模块级 store（按 scope 分表）
// ===========================================================================

export interface ExternalTabState {
  /** = 主进程的 tabId。 */
  id: string;
  title: string;
  url: string;
  origin: "agent" | "renderer";
  active: boolean;
}

export interface BrowserTabsSnapshot {
  tabs: ExternalTabState[];
  activeId: string | null;
}

/** `upsertExternalTab` 的入参（主进程 `BrowserTabSummary` 的子集）。 */
export interface BrowserTabInput {
  tabId: string;
  url: string;
  title: string;
  origin: "agent" | "renderer";
}

/** 用户自己 `<webview>` tab 的**可重建**摘要（不含 webview 句柄 / 加载态）。 */
export interface BrowserPaneTab {
  id: string;
  title: string;
  url: string;
}

export interface BrowserPaneTabsSnapshot {
  tabs: BrowserPaneTab[];
  activeId: string | null;
}

type Listener = (snap: BrowserTabsSnapshot) => void;

/**
 * 读不到该 scope 时的**稳定回落值**（引用恒定 ⇒ 可直接进 `useSyncExternalStore`，
 * 不会因为每次渲染新建对象而无限重渲染）。⚠️ 只读，绝不原地改。
 */
const EMPTY_BROWSER_TABS: BrowserTabsSnapshot = { tabs: [], activeId: null };

const stateByScope: Record<string, BrowserTabsSnapshot> = {};

/**
 * ★ [T-027] 「等着被选中」的 agent tab（**按 scope 分**）。
 *
 * 场景：agent 开了 tab ⇒ 用户当时**不在**对应的浏览器视图 ⇒ 等视图挂载时
 * 才知道该选哪个 ⇒ 这里记一笔，`BrowserPane` 消费掉。
 * ⚠️ 每个 scope 只记**最新**那个（多个 agent tab 排队时，最后开的优先）。
 */
const pendingSelectByScope: Record<string, string | null> = {};

const listenersByScope: Record<string, Set<Listener>> = {};

/** 关面板再开要恢复原网页 ⇒ 按 scope 存一份用户 tab 清单（`clearScope` 会一并清掉）。 */
const paneTabsByScope: Record<string, BrowserPaneTabsSnapshot> = {};

function snapshotOf(scope: string): BrowserTabsSnapshot {
  return stateByScope[scope] ?? EMPTY_BROWSER_TABS;
}

function commit(scope: string, next: BrowserTabsSnapshot): void {
  stateByScope[scope] = next;
  emit(scope);
}

function emit(scope: string): void {
  const set = listenersByScope[scope];
  if (!set) return;
  const snap = snapshotOf(scope);
  for (const cb of [...set]) {
    try {
      cb(snap);
    } catch (err) {
      console.warn("[browser-tabs] listener failed:", err);
    }
  }
}

/** 当前快照（**引用稳定** ⇒ 可直接进 `useSyncExternalStore`）。 */
export function getBrowserTabsSnapshot(
  scope: string = DEFAULT_BROWSER_SCOPE,
): BrowserTabsSnapshot {
  return snapshotOf(normalizeBrowserScope(scope));
}

/** 订阅**某个 scope** 的变化（返回退订函数）。别的地方的 scope 变化不会通知你。 */
export function subscribeBrowserTabs(scope: string, cb: Listener): () => void {
  const key = normalizeBrowserScope(scope);
  const set = listenersByScope[key] ?? new Set<Listener>();
  listenersByScope[key] = set;
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/** 整表替换（主进程 `listBrowserTabs` 的结果）。 */
export function setExternalTabs(
  scope: string,
  list: BrowserTabSummary[],
): void;
export function setExternalTabs(list: BrowserTabSummary[]): void;
export function setExternalTabs(
  a: string | BrowserTabSummary[],
  b?: BrowserTabSummary[],
): void {
  const key = normalizeBrowserScope(typeof a === "string" ? a : undefined);
  const list = (typeof a === "string" ? b : a) ?? [];
  commit(key, {
    tabs: list.map((t) => ({
      id: t.tabId,
      title: t.title || hostFromUrl(t.url),
      url: t.url,
      origin: t.origin,
      active: !!t.active,
    })),
    activeId: list.find((t) => t.active)?.tabId ?? null,
  });
}

/**
 * 新开一个 tab（`onBrowserTabOpened`）。
 *
 * 两个签名都支持：`upsertExternalTab(scope, tab)`（契约）与 `upsertExternalTab(tab)`
 * （旧调用 ⇒ 落到默认 scope `drawer`）。
 */
export function upsertExternalTab(scope: string, tab: BrowserTabInput): void;
export function upsertExternalTab(tab: BrowserTabInput): void;
export function upsertExternalTab(
  a: string | BrowserTabInput,
  b?: BrowserTabInput,
): void {
  const key = normalizeBrowserScope(typeof a === "string" ? a : undefined);
  const tab = typeof a === "string" ? b : a;
  if (!tab) return;

  const cur = snapshotOf(key);
  const exists = cur.tabs.some((t) => t.id === tab.tabId);
  const next: ExternalTabState = {
    id: tab.tabId,
    title: tab.title || hostFromUrl(tab.url),
    url: tab.url,
    origin: tab.origin,
    active: cur.activeId === tab.tabId,
  };
  commit(key, {
    tabs: exists
      ? cur.tabs.map((t) => (t.id === tab.tabId ? next : t))
      : [...cur.tabs, next],
    activeId: cur.activeId,
  });
  // ★ agent 开的 ⇒ 记一笔「等着被选中」（对应 scope 的视图挂载时消费）
  if (tab.origin === "agent") pendingSelectByScope[key] = tab.tabId;
}

/**
 * ★ [T-338 Step1.6] 改一个外部 tab 在账本里记的 url（用户在地址栏让它导航之后）。
 *
 * 为什么必须跟：主进程那边 `gacode:navigate-browser-tab` 只改**池里**的 url，
 *   渲染层账本还留着旧地址 ⇒ 用户切到别的 tab 再切回来，地址栏会显示**旧 url**
 *   （页面其实已经在新地址了）。
 *
 * ⚠️ 只改 url，**不碰** `scope` / `origin` / `active` —— 导航不改变归属。
 * ⚠️ tab 不在这个 scope 的账里 ⇒ 静默无操作（可能已被关掉）。
 */
export function setExternalTabUrl(
  scope: string,
  tabId: string,
  url: string,
): void {
  const key = normalizeBrowserScope(scope);
  const cur = snapshotOf(key);
  if (!cur.tabs.some((t) => t.id === tabId && t.url !== url)) return;
  commit(key, {
    tabs: cur.tabs.map((t) => (t.id === tabId ? { ...t, url } : t)),
    activeId: cur.activeId,
  });
}

/** 取出（并清掉）该 scope「等着被选中」的 tab id。 */
export function consumePendingSelectId(
  scope: string = DEFAULT_BROWSER_SCOPE,
): string | null {
  const key = normalizeBrowserScope(scope);
  const id = pendingSelectByScope[key] ?? null;
  pendingSelectByScope[key] = null;
  return id;
}

/** 该 scope 当前「等着被选中」的 tab id（只读）。 */
export function peekPendingSelectId(
  scope: string = DEFAULT_BROWSER_SCOPE,
): string | null {
  return pendingSelectByScope[normalizeBrowserScope(scope)] ?? null;
}

// ===========================================================================
// ★ [T-338 Step1.5] 「等着给用户展示」的 scope（窗口失焦时不抢屏，切回来补开）
// ===========================================================================

/**
 * ★ [T-338 Step1.5] 「等着给用户展示」的 scope。
 *
 * 场景：agent 在 session A 开了浏览器，但窗口不在前台 ⇒ 不能强行抢屏，
 *   先记下来；用户把窗口切回来时再打开该 session 的侧边栏面板。
 * ⚠️ 只记**最新**一个（同 `pendingSelectId` 的策略），避免堆积。
 *
 * 与 `pendingSelectByScope` 的区别（别混）：
 *   - `pendingSelectByScope` = 「面板**已经**开着，但还没选到那个 tab」⇒ 面板内消费；
 *   - `pendingRevealScope`  = 「面板**还没**打开，因为窗口不在前台」⇒ 宿主层消费。
 */
let pendingRevealScope: string | null = null;

/** 记下「有东西等着给用户展示」（窗口失焦时由宿主层调用）。 */
export function setPendingReveal(scope: string): void {
  pendingRevealScope = normalizeBrowserScope(scope);
}

/**
 * 取出（并清掉）pending reveal —— **只在自己这个 scope 上消费**。
 * 传别的 scope ⇒ 返回 `null` 且**不动**原来的记录（不是这个用户的）。
 */
export function consumePendingReveal(scope?: string): string | null {
  const key = normalizeBrowserScope(scope);
  if (pendingRevealScope !== key) return null;
  const out = pendingRevealScope;
  pendingRevealScope = null;
  return out;
}

/** 当前 pending reveal 的 scope（只读，不消费）。 */
export function peekPendingReveal(): string | null {
  return pendingRevealScope;
}

/**
 * 判断「有没有等着展示、且属于指定 session 的」。
 * 返回 `true` 时**不消费**（由调用方真正打开面板后再 `consumePendingReveal`）。
 */
export function hasPendingRevealFor(scope: string): boolean {
  return pendingRevealScope === normalizeBrowserScope(scope);
}

/**
 * 关掉一个 tab（`onBrowserTabClosed`）。
 *
 * `removeExternalTab(scope, tabId)`（契约）/ `removeExternalTab(tabId)`（旧调用 ⇒ drawer）。
 */
export function removeExternalTab(scope: string, tabId: string): void;
export function removeExternalTab(tabId: string): void;
export function removeExternalTab(a: string, b?: string): void {
  const key = normalizeBrowserScope(b === undefined ? undefined : a);
  const tabId = b === undefined ? a : b;
  const cur = snapshotOf(key);
  if (!cur.tabs.some((t) => t.id === tabId)) return;
  commit(key, {
    tabs: cur.tabs.filter((t) => t.id !== tabId),
    activeId: cur.activeId === tabId ? null : cur.activeId,
  });
  if (pendingSelectByScope[key] === tabId) pendingSelectByScope[key] = null;
}

/**
 * 从**所有** scope 里摘掉这个 tab（主进程没告诉我们 scope 时的兜底）。
 * tabId 在主进程池里全局唯一 ⇒ 按 id 摘是安全的。
 */
export function removeExternalTabEverywhere(tabId: string): void {
  for (const key of Object.keys(stateByScope)) {
    removeExternalTab(key, tabId);
  }
  for (const key of Object.keys(pendingSelectByScope)) {
    if (pendingSelectByScope[key] === tabId) pendingSelectByScope[key] = null;
  }
}

/**
 * 记某个 scope 当前 active 的外部 tab。
 * `setExternalActiveTab(scope, tabId)` / `setExternalActiveTab(tabId)`（旧 ⇒ drawer）。
 */
export function setExternalActiveTab(scope: string, tabId: string | null): void;
export function setExternalActiveTab(tabId: string | null): void;
export function setExternalActiveTab(
  a: string | null,
  b?: string | null,
): void {
  const key = normalizeBrowserScope(b === undefined ? undefined : (a as string));
  const tabId = b === undefined ? (a as string | null) : b;
  const cur = snapshotOf(key);
  if (cur.activeId === tabId) return;
  commit(key, {
    tabs: cur.tabs.map((t) => ({ ...t, active: t.id === tabId })),
    activeId: tabId,
  });
}

/**
 * ★ [T-339] 清掉某个 scope 的账（关面板 / 切 session / 抽屉卸载时用）。
 *
 * 清三样：主进程 tab 表、pending 选中项、以及 pane tab 清单。
 * 有实际清理才广播（没写过就不打扰订阅方）。
 */
export function clearScope(scope: string = DEFAULT_BROWSER_SCOPE): void {
  const key = normalizeBrowserScope(scope);
  const had = key in stateByScope || key in pendingSelectByScope || key in paneTabsByScope;
  delete stateByScope[key];
  delete pendingSelectByScope[key];
  delete paneTabsByScope[key];
  // ★ [T-338 Step1.5] 作用域被销毁 ⇒ 「等着展示」的记录一并作废
  //   （否则切回这个 session 时会弹出一次早已过期的面板）。
  if (pendingRevealScope === key) pendingRevealScope = null;
  if (had) emit(key);
}

/** 该 scope 上次存下的用户 tab 清单（没存过 ⇒ `null`）。 */
export function getBrowserPaneTabs(scope: string): BrowserPaneTabsSnapshot | null {
  const snap = paneTabsByScope[normalizeBrowserScope(scope)];
  return snap ?? null;
}

/** 存下该 scope 的用户 tab 清单（关面板再开据此恢复原网页）。 */
export function setBrowserPaneTabs(
  scope: string,
  snap: BrowserPaneTabsSnapshot,
): void {
  paneTabsByScope[normalizeBrowserScope(scope)] = {
    tabs: snap.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url })),
    activeId: snap.activeId,
  };
}

/** 从 url 里取个能看的短名（标题还没拿到时用）。 */
export function hostFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname || url.slice(0, 40);
  } catch {
    return (url || "").slice(0, 40) || "新标签页";
  }
}

// ===========================================================================
// 「切 session ⇒ 销毁上一个 session 的作用域」
// ===========================================================================

/**
 * 上一次记录的「用户正在看的会话」（**模块级**，不是组件 state）。
 *
 * ⚠️ 为什么必须模块级：`ChatDetail` 会**卸载**（去 `/browser` 抽屉、去别的路由），
 *   回来时是**重挂载** —— 组件内的 ref 从 `undefined` 重新开始 ⇒ 拿不到「上一个
 *   会话」，那条 session 的 scope 就永远销毁不掉（泄漏 + 下次切回来还能捡回旧页面）。
 *   放在模块级 ⇒ 跨挂载也能比出「这次和上次不是一个会话」。
 *
 * ⚠️ 但**卸载时不能销毁**：用户从 `/chat/A` 点去抽屉、再回到 `/chat/A`，属于
 *   「面板关闭又打开」⇒ tab 要保留（用户 2026-12-08 拍板）。所以这里只在
 *   `sessionId` **真的换成另一个**时才动手。
 */
let lastPanelBrowserSessionId: string | null = null;

/**
 * 记下「当前在看哪个会话」，并在**换了会话**时销毁**旧会话**的浏览器作用域。
 *
 * 生命周期（两句话，别写反）：
 *   - 侧边栏面板**关闭** ⇒ tab **保留**（`setBrowserPaneTabs` 存着，重开恢复原网页）；
 *   - **切到别的 session** ⇒ 销毁**旧 session** 的 scope（主进程销毁 BrowserView +
 *     渲染层账本清空）⇒ 下次回到那个会话是空白，而不是把旧页面捡回来。
 *
 * @returns 这次调用是否真的销毁了某个 scope（测试用）。
 */
export function syncBrowserScopeForSession(
  chatId: string | null,
): string | null {
  const next = chatId && chatId.trim() ? chatId : null;
  const prev = lastPanelBrowserSessionId;
  lastPanelBrowserSessionId = next;
  if (!prev || prev === next) return null;
  const deadScope = sessionBrowserScope(prev);
  destroyBrowserScope(deadScope);
  return deadScope;
}

/** ⚠️ 只给单测用 —— 清掉「上一个会话」指针（否则跨测试串台）。 */
export function __resetBrowserScopeSessionForTest(): void {
  lastPanelBrowserSessionId = null;
}

// ===========================================================================
// IPC 桥（scope 化）
// ===========================================================================

/**
 * preload 的 scope 化能力。
 *
 * ⚠️ [T-339] 主进程侧正在并行把 preload / shared 类型改成「可选 scope 参数」。
 *   这里用**带可选参数的本地类型**兜一层（而不是在调用点写 `as any`）：
 *   - 老 preload（没有 scope 参数）⇒ 多传的参数被忽略，行为退化到 drawer 单例；
 *   - 新 preload ⇒ 正常按 scope 分流。
 *   ⛔ 一旦 `shared/types.ts` 的 `GacodeBridge` 补上 scope，这里的本地类型可以删。
 */
export interface ScopedBrowserBridgeApi {
  openBrowserTab?: (
    url: string,
    scope?: string,
  ) => Promise<{ tabId: string; title: string }>;
  reportBrowserRect?: (rect: BrowserDockRect | null, scope?: string) => void;
  listBrowserTabs?: (scope?: string) => Promise<BrowserTabSummary[]>;
  destroyBrowserScope?: (scope: string) => void;
  setBrowserActiveTab?: (tabId: string | null, scope?: string) => void;
  focusBrowserTab?: (tabId: string) => void;
  closeBrowserTab?: (tabId: string) => void;
  onBrowserTabOpened?: (
    cb: (event: BrowserTabOpenedEventWithScope) => void,
  ) => () => void;
  onBrowserTabClosed?: (
    cb: (event: BrowserTabClosedEventWithScope) => void,
  ) => () => void;
}

/** 「主进程新开了一个 tab」事件 + scope（主进程并行补的字段，可能还没有）。 */
export interface BrowserTabOpenedEventWithScope {
  tabId: string;
  url: string;
  title: string;
  origin: "agent" | "renderer";
  scope?: string;
}

/** 「主进程关掉了一个 tab」事件 + scope。 */
export interface BrowserTabClosedEventWithScope {
  tabId: string;
  scope?: string;
}

function browserBridge(): ScopedBrowserBridgeApi | null {
  if (typeof window === "undefined") return null;
  return (window as unknown as { gacode?: ScopedBrowserBridgeApi }).gacode ?? null;
}

/**
 * 把「内容区矩形」上报给主进程（BrowserView 停在这个矩形里）。
 * 省略 scope ⇒ 默认 `drawer`。
 */
export function reportBrowserRect(
  rect: BrowserDockRect | null,
  scope: string = DEFAULT_BROWSER_SCOPE,
): void {
  const api = browserBridge();
  if (!api?.reportBrowserRect) return;
  try {
    api.reportBrowserRect(rect, normalizeBrowserScope(scope));
  } catch (err) {
    console.warn("[browser-tabs] reportBrowserRect failed:", err);
  }
}

/**
 * 让主进程开一个 BrowserView tab（省略 scope ⇒ 默认 `drawer`）。
 *
 * ⚠️ 打开成功后**立刻落一笔账**（`upsertExternalTab`）—— 主进程会再发一条
 * `onBrowserTabOpened`，而 `upsertExternalTab` 是幂等的（同 id 覆盖）⇒ 不会重复。
 * 提前落账的意义：`openExternalTab` 的调用方拿到 tabId 就能马上在自己的 tab 条上画出来。
 */
export async function openBrowserTab(
  url: string,
  scope: string = DEFAULT_BROWSER_SCOPE,
): Promise<{ tabId: string; title: string } | null> {
  const key = normalizeBrowserScope(scope);
  const api = browserBridge();
  if (!api?.openBrowserTab) return null;
  try {
    const res = await api.openBrowserTab(url, key);
    if (res?.tabId) {
      upsertExternalTab(key, {
        tabId: res.tabId,
        url,
        title: res.title || "",
        origin: "renderer",
      });
    }
    return res;
  } catch (err) {
    console.warn("[browser-tabs] openBrowserTab failed:", err);
    return null;
  }
}

/**
 * 切到某个外部 tab / 把该 scope 的外部 tab 全部停泊（`tabId = null`）。
 *
 * ★ [T-339] **必须带 scope** —— 不传 scope 时主进程会 `parkAll()`，
 *   把别的会话 / 抽屉的 BrowserView 一起停掉（正是本次要消除的串台）。
 */
export function setBrowserActiveTab(
  tabId: string | null,
  scope: string = DEFAULT_BROWSER_SCOPE,
): void {
  const api = browserBridge();
  if (!api?.setBrowserActiveTab) return;
  const key = normalizeBrowserScope(scope);
  try {
    api.setBrowserActiveTab(tabId, key);
  } catch (err) {
    console.warn("[browser-tabs] setBrowserActiveTab failed:", err);
  }
  // 账本也跟着走（tabId=null ⇒ 本 scope 没有 active 的外部 tab）
  setExternalActiveTab(key, tabId);
}

/** 让某个外部 tab 拿到焦点（trusted 输入的前提）。tabId 是主进程全局唯一的，不带 scope。 */
export function focusBrowserTab(tabId: string): void {
  const api = browserBridge();
  try {
    api?.focusBrowserTab?.(tabId);
  } catch (err) {
    console.warn("[browser-tabs] focusBrowserTab failed:", err);
  }
}

/** 关掉一个外部 tab（主进程池 + 本 scope 的账）。tabId 全局唯一，不带 scope。 */
export function closeBrowserTab(tabId: string, scope: string = DEFAULT_BROWSER_SCOPE): void {
  const api = browserBridge();
  try {
    api?.closeBrowserTab?.(tabId);
  } catch (err) {
    console.warn("[browser-tabs] closeBrowserTab failed:", err);
  }
  removeExternalTab(normalizeBrowserScope(scope), tabId);
}

/**
 * 销毁某个 scope 在主进程那边的全部 tab（抽屉关闭 / 切 session）。
 *
 * 用户拍板「抽屉关闭以后就关闭了，不保存未关闭的进程」⇒ 这里**同时**清渲染层账本。
 * 老 preload 没有 `destroyBrowserScope` ⇒ 只清本地账（tab 尸体留在主进程池里，不致命）。
 */
export function destroyBrowserScope(scope: string = DEFAULT_BROWSER_SCOPE): void {
  const key = normalizeBrowserScope(scope);
  const api = browserBridge();
  try {
    api?.destroyBrowserScope?.(key);
  } catch (err) {
    console.warn("[browser-tabs] destroyBrowserScope failed:", err);
  }
  clearScope(key);
}

/**
 * 从主进程对一次账（`listBrowserTabs(scope)` ⇒ 落到该 scope 的账本）。
 *
 * 用途：`BrowserPane` 挂载时（关面板再开 / 切回会话）把主进程池里**还活着**的 tab 拉回来。
 */
export async function hydrateBrowserTabs(
  scope: string = DEFAULT_BROWSER_SCOPE,
): Promise<void> {
  const key = normalizeBrowserScope(scope);
  const api = browserBridge();
  if (!api?.listBrowserTabs) return;
  try {
    const list = await api.listBrowserTabs(key);
    setExternalTabs(key, list ?? []);
  } catch (err) {
    console.warn("[browser-tabs] listBrowserTabs failed:", err);
  }
}

/**
 * agent 开了一个 tab ⇒ 广播一个窗口事件（宿主层据此打开侧边栏浏览器面板）。
 *
 * ⚠️ **只在窗口真的在前台时才跳**（D2 拍板）—— 窗口在后台/最小化时不强抢屏幕，
 *    用户回来时仍能看到那个 tab（tab 在主进程池里活着）。
 * ⚠️ [T-339] `detail.scope` 告诉宿主「这个 tab 属于哪个作用域」——
 *    宿主只在对得上**自己正在看的会话**时才抢屏。
 */
export const AGENT_TAB_OPENED_EVENT = "gacode:agent-tab-opened";

/** `AGENT_TAB_OPENED_EVENT` 的 `detail` 形状。 */
export interface AgentTabOpenedDetail {
  tabId: string;
  url: string;
  scope: string;
}

/**
 * 接上主进程事件（`onBrowserTabOpened` / `onBrowserTabClosed`）。
 *
 * ⚠️ **幂等**：重复调用只多挂一份监听 ⇒ 返回一个清理函数，调用方在卸载时调。
 * ⚠️ 事件里的 `scope` 缺省（老主进程）⇒ 落到默认 scope `drawer`。
 */
export function startBrowserTabBridge(): () => void {
  const api = browserBridge();
  if (!api) return () => undefined;

  const disposers: Array<() => void> = [];

  if (typeof api.onBrowserTabOpened === "function") {
    disposers.push(
      api.onBrowserTabOpened((event) => {
        const scope = normalizeBrowserScope(event?.scope);
        upsertExternalTab(scope, {
          tabId: event.tabId,
          url: event.url,
          title: event.title,
          origin: event.origin,
        });
        if (event.origin === "agent") {
          const detail: AgentTabOpenedDetail = {
            tabId: event.tabId,
            url: event.url,
            scope,
          };
          window.dispatchEvent(
            new CustomEvent<AgentTabOpenedDetail>(AGENT_TAB_OPENED_EVENT, {
              detail,
            }),
          );
        }
      }),
    );
  }
  if (typeof api.onBrowserTabClosed === "function") {
    disposers.push(
      api.onBrowserTabClosed((event) => {
        // ★ [T-339] 主进程给了 scope ⇒ 只摘那一份（精确）；
        //   没给（老主进程）⇒ 全 scope 摘一遍（tabId 在主进程池里全局唯一，按 id 摘安全）。
        const rawScope = event?.scope;
        if (rawScope && rawScope.trim()) {
          removeExternalTab(normalizeBrowserScope(rawScope), event.tabId);
        } else {
          removeExternalTabEverywhere(event.tabId);
        }
      }),
    );
  }
  // 启动时把默认 scope（`/browser` 路由）的账对一遍；其他 scope 由各自的
  // `BrowserPane` 挂载时 `hydrateBrowserTabs(scope)` 拉。
  void hydrateBrowserTabs(DEFAULT_BROWSER_SCOPE);
  return () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        /* ignore */
      }
    }
  };
}

// ===========================================================================
// 测试专用：把账本清回初始态（单测之间互不串）
// ===========================================================================

/** ⚠️ 只给单测用 —— 业务代码不要调（会把用户开着的 tab 账清掉）。 */
export function __resetBrowserTabsForTest(): void {
  for (const key of Object.keys(stateByScope)) delete stateByScope[key];
  for (const key of Object.keys(pendingSelectByScope)) {
    delete pendingSelectByScope[key];
  }
  for (const key of Object.keys(paneTabsByScope)) delete paneTabsByScope[key];
  for (const key of Object.keys(listenersByScope)) {
    listenersByScope[key].clear();
    delete listenersByScope[key];
  }
  lastPanelBrowserSessionId = null;
  // ★ [T-338 Step1.5] pending reveal 也要清（否则跨测试串台）
  pendingRevealScope = null;
}
