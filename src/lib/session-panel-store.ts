/**
 * lib/session-panel-store.ts —— **session 级面板状态账本**（T-335-pc · 第一阶段）
 *
 * ## 这一阶段解决什么
 *
 * 浏览器原先是跟 ChatDetail **同级**的独立路由（`/browser`）⇒ 看浏览器就看不到会话、
 * 消息流也被路由切换打断。这一阶段把「工作区面板 / 侧边栏面板」做成 **ChatDetail 内部
 * 的并排容器**，浏览器随后变成侧边栏面板里的一个 tab（第一阶段只放占位）。
 *
 * ## 为什么是模块级 store（不是 useState）
 *
 * `ChatDetail` 在 `/chat/:id` 之间**不重挂载**（见 test/pc-cross-session-state-reset.test.mjs
 * 的前提注释）⇒ 面板状态必须活得比组件渲染久；同时面板要**按 session 隔离** ——
 * A 会话开着侧边栏，切到 B 会话不该看到 A 的面板。
 *
 * ## 状态形状（参考 MiniMax Code 的 session 面板 store）
 *
 *   单 session： `{ workspace: PanelState, sidebar: PanelState }`
 *   单个面板：  `{ isOpen, closedByResize, openTabs, activeTab }`
 *   全局：      `{ activeSessionId, stateBySessionId, openedManually, panelWidths }`
 *
 * ⚠️ 与参考形状的**有意差异**（以实际代码为准）：
 *   - 参考实现切 session 时把当前状态「存回」再「恢复」目标 session 的状态；本实现直接
 *     按 sessionId 建表（`stateBySessionId`）⇒ 不存在「还没存回去」的中间态，也就不需要
 *     `activeSessionId` 做切换握手。`activeSessionId` 这里只当**兜底**用（调用方没给
 *     sessionId 时用谁）。
 *   - 参考实现的 `documents / filesTabDismissed / fileViewStates / cloudResultId` 第一阶段
 *     **没有对应能力**（文件详情、文档预览都还没做）⇒ 不建这些字段，等有真实消费方再加。
 *   - ⚠️ `closedByResize` / `openedManually` **仍然只写不读**：`openedManually` 只有
 *     `openTab` 会置 true；`closedByResize` **没有任何调用点**会置 true（没做「窗口变窄
 *     自动收面板」）。这两个字段是给后续阶段接 resize 自动关开预留的。
 *     窗口 resize 目前只做一件事：**重新 clamp 面板宽度**（`reclampPanelWidths`）。
 *
 * ## 两个面板互斥（第二阶段 · 2026-12-07 用户反馈）
 *
 * 同一 session 同一时刻**只能开一个面板** ⇒ 打开一个时另一个自动关（`applyExclusiveOpen`，
 * 在 `openTab` 里落账，`togglePanel` 走的是同一条路）。
 * 被关面板的 `openTabs` / `activeTab` **原样保留**（只把 `isOpen` 置 false）⇒ 下次打开恢复原 tab。
 * 互斥只在**本 session 内**生效（A 会话开工作区不会关掉 B 会话的侧边栏）。
 *
 * ## 面板宽度（第二阶段 · 2026-12-07 用户反馈）
 *
 * `panelWidths` = **全局偏好**（px，不按 session 分 —— 跟第一阶段的 `widePanels` 同口径）。
 * 拖拽手柄的交互在组件侧（`lib/use-session-panels.ts` 的 `usePanelWidthDrag`），
 * 这里只管**账 + clamp**：
 *
 *   最小 `PANEL_MIN_WIDTH`(240)
 *   最大 `min(PANEL_MAX_WIDTH`(800)`, 视口宽 − APP_SIDEBAR_WIDTH`(256)` − CHAT_MIN_WIDTH`(480)`)`
 *
 * 窗口 resize 时由 `useSessionPanels` 调 `reclampPanelWidths` 重新 clamp（面板不许把聊天列挤没）。
 *
 * ## 纯逻辑 vs 副作用
 *
 * 纯函数（`applyOpenTab` / `applyClosePanel` / `applyExclusiveOpen` / `resolveActiveTab` /
 * `clampPanelWidth` …）不碰模块状态，可以直接进 node 单测；只有 `openTab` / `closePanel` /
 * `togglePanel` / `setPanelWidth` / `resetPanelWidth` / `reclampPanelWidths` 这几个 mutator
 * 会改模块级 `snapshot` 并广播。
 *
 * ⛔ 本文件**不 import react** —— React 绑定在 `lib/use-session-panels.ts`，
 *    这样 `node --test` 可以直接 import 本模块（react 的 CJS 具名导出在 node ESM 下不稳）。
 */

export type PanelId = "workspace" | "sidebar";

/** 第一阶段只有这三个 tab（其余 MiniMax tab 后续阶段再评估）。 */
export type PanelTabKey = "progress" | "browser" | "files";

export interface PanelTabDef {
  key: PanelTabKey;
  label: string;
}

/** 每个面板**允许**挂哪些 tab（有序；`openTabs` 是它的子集）。 */
export const PANEL_TABS: Readonly<Record<PanelId, readonly PanelTabDef[]>> = {
  workspace: [{ key: "progress", label: "任务进度" }],
  sidebar: [
    { key: "browser", label: "浏览器" },
    { key: "files", label: "文件" },
  ],
};

export interface PanelState {
  /** 面板当前是否展开。 */
  isOpen: boolean;
  /**
   * 面板是被「窗口变窄自动收」关掉的（预留：**当前恒为 false**，见文件头注释）。
   * 区分它是为了后续「resize 自动关 ⇒ 用户手动开」时不误判用户意图。
   */
  closedByResize: boolean;
  /** 已打开的 tab，**有序**（打开顺序），不重复。 */
  openTabs: PanelTabKey[];
  /** 当前显示的 tab；面板关着时仍留着（下次打开原样恢复）。 */
  activeTab: PanelTabKey | null;
}

export interface SessionPanelState {
  workspace: PanelState;
  sidebar: PanelState;
}

export interface PanelStoreSnapshot {
  /** 全局「当前在哪个 session」（调用方没显式给 sessionId 时的兜底）。 */
  activeSessionId: string | null;
  /** 按 session 隔离的面板状态；没碰过的 session 不在表里（读时回落默认）。 */
  stateBySessionId: Record<string, SessionPanelState>;
  /**
   * 用户**主动**开过面板（`openTab` 会置 true）。
   * ⚠️ 目前**只写不读**：resize 监听只重新 clamp 宽度（`reclampPanelWidths`），没有
   *   「自动关开面板」这回事，也就没有第二个人把它跟「用户主动开」区分开。
   *   留着是给后续阶段接 resize 自动关开时不用改状态形状。
   */
  openedManually: boolean;
  /**
   * 面板宽度（px）——**全局偏好**，不按 session 分。
   * 写进来的一律已经 clamp 过（`setPanelWidth`）；读出来时 `useSessionPanels` 还会按当前
   * 视口再 clamp 一次（防窗口变窄后第一帧还按旧宽度画）。
   */
  panelWidths: Record<PanelId, number>;
}

// ===========================================================================
// 纯逻辑（可单测，不碰模块状态）
// ===========================================================================

export function createDefaultPanelState(): PanelState {
  return {
    isOpen: false,
    closedByResize: false,
    openTabs: [],
    activeTab: null,
  };
}

export function createDefaultSessionPanels(): SessionPanelState {
  return {
    workspace: createDefaultPanelState(),
    sidebar: createDefaultPanelState(),
  };
}

/**
 * 读不到该 session 时的**稳定回落值**（引用恒定 ⇒ 可直接进 useSyncExternalStore 的返回值）。
 * ⚠️ 只读：所有写入都走 `applyXxx` 生成新对象，绝不原地改它。
 */
export const DEFAULT_SESSION_PANELS: SessionPanelState =
  createDefaultSessionPanels();

/** 这个 tab 是不是该面板允许挂的（挡掉乱传的 key）。 */
export function isKnownPanelTab(panelId: PanelId, tab: string): tab is PanelTabKey {
  return PANEL_TABS[panelId].some((d) => d.key === tab);
}

/**
 * 打开面板 + 把 tab 挂进 `openTabs`（有序、去重）+ 设为 active。
 * 面板已经开着 ⇒ 只做「挂 tab + 切 active」。
 */
export function applyOpenTab(panel: PanelState, tab: PanelTabKey): PanelState {
  const openTabs = panel.openTabs.includes(tab)
    ? panel.openTabs
    : [...panel.openTabs, tab];
  return {
    ...panel,
    isOpen: true,
    closedByResize: false,
    openTabs,
    activeTab: tab,
  };
}

/**
 * 关面板 —— `openTabs` / `activeTab` **原样留着**，下次打开原样恢复。
 * 已经关着 ⇒ 原样返回（引用不变，调用方据此判断「有没有真的变」）。
 */
export function applyClosePanel(panel: PanelState): PanelState {
  if (!panel.isOpen) return panel;
  return { ...panel, isOpen: false, closedByResize: false };
}

/**
 * 面板此刻该显示哪个 tab。
 *
 * 正常路径 = `activeTab`；它不在 `openTabs` 里（不该发生，防御性）或压根为 null 时
 * 回落「第一个已开的 tab」；面板开着但一个 tab 都没开 ⇒ 回落该面板的默认 tab。
 * 面板关着且没 tab ⇒ `null`（面板不渲染，调用方不必处理）。
 */
export function resolveActiveTab(
  panel: PanelState,
  panelId: PanelId,
): PanelTabKey | null {
  if (panel.activeTab && panel.openTabs.includes(panel.activeTab)) {
    return panel.activeTab;
  }
  const firstOpen = panel.openTabs[0];
  if (firstOpen) return firstOpen;
  if (!panel.isOpen) return null;
  return PANEL_TABS[panelId][0]?.key ?? null;
}

function withPanel(
  cur: SessionPanelState,
  panelId: PanelId,
  next: PanelState,
): SessionPanelState {
  return panelId === "workspace"
    ? { workspace: next, sidebar: cur.sidebar }
    : { workspace: cur.workspace, sidebar: next };
}

/** 另一个面板（两个面板互斥 ⇒ 开一个就得关另一个）。 */
export function otherPanelId(panelId: PanelId): PanelId {
  return panelId === "workspace" ? "sidebar" : "workspace";
}

/**
 * **互斥地**打开 `panelId` + 挂 tab：另一个面板同时被关掉。
 *
 * 被关面板只把 `isOpen` 置 false —— `openTabs` / `activeTab` **原样保留**（走
 * `applyClosePanel`），下次打开恢复原 tab。另一个面板本来就关着 ⇒ 原引用返回。
 */
export function applyExclusiveOpen(
  panels: SessionPanelState,
  panelId: PanelId,
  tab: PanelTabKey,
): SessionPanelState {
  const opened = applyOpenTab(panels[panelId], tab);
  const closedOther = applyClosePanel(panels[otherPanelId(panelId)]);
  return panelId === "workspace"
    ? { workspace: opened, sidebar: closedOther }
    : { workspace: closedOther, sidebar: opened };
}

// ===========================================================================
// 纯逻辑：面板宽度 clamp
// ===========================================================================

/**
 * 面板默认宽度（px）—— 双击拖拽手柄回到这里。
 *
 * workspace 320 / sidebar 480：取第一阶段窄档（280 / 400）与宽档（360 / 560）的中间值
 * （PM 2026-12-07 拍板）。
 */
export const PANEL_DEFAULT_WIDTH: Readonly<Record<PanelId, number>> = {
  workspace: 320,
  sidebar: 480,
};

/** 面板最窄能拖到多宽（px）。 */
export const PANEL_MIN_WIDTH = 240;

/** 面板最宽能拖到多宽（px）—— 与窗口宽度无关的硬上限。 */
export const PANEL_MAX_WIDTH = 800;

/** 聊天列至少要留多宽（px）—— 面板再宽也不许把消息流挤没。 */
export const CHAT_MIN_WIDTH = 480;

/**
 * AppShell 左侧导航栏的**实际**宽度（px）。
 *
 * 出处：`components/layout/AppShell.tsx:78` `const SIDEBAR_WIDTH = "w-64"`（用在 :550 的
 * `<aside aria-label="主导航">` 上）⇒ tailwind `w-64` = 16rem = **256px**。
 * （`tailwind.config.ts` 没覆盖 `spacing`；`styles/globals.css:189` 的 `html` 也没改根字号
 * ⇒ 1rem = 16px。）
 * ⚠️ 那边改了宽度，这里要跟着改（`Browser.tsx:160` 的注释也写的是 256px，两处一致）。
 */
export const APP_SIDEBAR_WIDTH = 256;

/**
 * 当前视口宽度（px）；拿不到（非浏览器环境 / 0 / NaN）⇒ `null` ⇒ 只受硬上限 800 约束。
 * ⚠️ 纯读 `window`，不订阅变化 —— resize 由 `useSessionPanels` 的监听负责。
 */
export function currentViewportWidth(): number | null {
  if (typeof window === "undefined") return null;
  const w = window.innerWidth;
  return Number.isFinite(w) && w > 0 ? w : null;
}

/**
 * 面板此刻**最宽**能到多少 px：
 *
 *   min(PANEL_MAX_WIDTH, 视口宽 − APP_SIDEBAR_WIDTH − CHAT_MIN_WIDTH)
 *
 * 窗口窄到连最小宽度都放不下（算出来 < 240）时以 `PANEL_MIN_WIDTH` 兜底 ——
 * 此时聊天列会被挤（外层是 `min-w-0` 的 flex 列），比把面板压成一条缝合理。
 */
export function resolvePanelMaxWidth(viewportWidth: number | null): number {
  if (viewportWidth == null || !Number.isFinite(viewportWidth)) {
    return PANEL_MAX_WIDTH;
  }
  const room = Math.floor(viewportWidth - APP_SIDEBAR_WIDTH - CHAT_MIN_WIDTH);
  return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, room));
}

/**
 * 把任意 px 夹进 `[PANEL_MIN_WIDTH, resolvePanelMaxWidth(视口)]` 并取整。
 * 非数字（NaN / ±Infinity）⇒ 落最小宽度（调用方应先挡掉，`setPanelWidth` 就是这么做的）。
 */
export function clampPanelWidth(px: number, viewportWidth: number | null): number {
  if (!Number.isFinite(px)) return PANEL_MIN_WIDTH;
  const max = resolvePanelMaxWidth(viewportWidth);
  return Math.round(Math.min(Math.max(px, PANEL_MIN_WIDTH), max));
}

// ===========================================================================
// 模块级 store
// ===========================================================================

type Listener = () => void;

let snapshot: PanelStoreSnapshot = {
  activeSessionId: null,
  stateBySessionId: {},
  openedManually: false,
  panelWidths: { ...PANEL_DEFAULT_WIDTH },
};

const listeners = new Set<Listener>();

function emit(): void {
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch (err) {
      console.warn("[session-panel-store] listener failed:", err);
    }
  }
}

/** 当前快照（**引用稳定** ⇒ 可直接进 `useSyncExternalStore`）。 */
export function getPanelStoreSnapshot(): PanelStoreSnapshot {
  return snapshot;
}

/** 订阅变化（返回退订函数）。 */
export function subscribePanelStore(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 调用方没给 sessionId 时用谁（空串按「没有」处理）。 */
function resolveSessionId(sessionId: string | null | undefined): string | null {
  const id = sessionId ?? snapshot.activeSessionId;
  return id && id.trim() ? id : null;
}

function commitSession(
  id: string,
  next: SessionPanelState,
  patch?: Partial<PanelStoreSnapshot>,
): void {
  snapshot = {
    ...snapshot,
    ...patch,
    stateBySessionId: { ...snapshot.stateBySessionId, [id]: next },
  };
  emit();
}

/** 记「当前在哪个 session」（幂等；切 session 时由面板组件调）。 */
export function setActiveSession(sessionId: string | null): void {
  const id = sessionId && sessionId.trim() ? sessionId : null;
  if (snapshot.activeSessionId === id) return;
  snapshot = { ...snapshot, activeSessionId: id };
  emit();
}

/**
 * 打开面板并显示某个 tab（**另一个面板同时被关掉** —— 两个面板互斥）。
 *
 * @param tab 不传 / 不是该面板的合法 tab ⇒ 恢复上次的 `activeTab`；一个都没开过 ⇒ 面板默认 tab。
 */
export function openTab(
  sessionId: string | null,
  panelId: PanelId,
  tab?: PanelTabKey,
): void {
  const id = resolveSessionId(sessionId);
  if (!id) return;
  const cur = snapshot.stateBySessionId[id] ?? DEFAULT_SESSION_PANELS;
  const panel = cur[panelId];
  const wanted =
    tab && isKnownPanelTab(panelId, tab)
      ? tab
      : resolveActiveTab(panel, panelId) ?? PANEL_TABS[panelId][0]?.key;
  if (!wanted) return;
  commitSession(id, applyExclusiveOpen(cur, panelId, wanted), {
    openedManually: true,
  });
}

/** 关面板（tab 列表原样留着，下次打开恢复）。 */
export function closePanel(sessionId: string | null, panelId: PanelId): void {
  const id = resolveSessionId(sessionId);
  if (!id) return;
  const cur = snapshot.stateBySessionId[id] ?? DEFAULT_SESSION_PANELS;
  const next = applyClosePanel(cur[panelId]);
  if (next === cur[panelId]) return;
  commitSession(id, withPanel(cur, panelId, next));
}

/**
 * 开 ⇄ 合（header 上的入口按钮用）。
 *
 * 点**已开**的面板 = 只关它自己；点**另一个**面板 = 关当前 + 开它（走 `openTab` ⇒ 互斥）。
 */
export function togglePanel(sessionId: string | null, panelId: PanelId): void {
  const id = resolveSessionId(sessionId);
  if (!id) return;
  const cur = snapshot.stateBySessionId[id] ?? DEFAULT_SESSION_PANELS;
  if (cur[panelId].isOpen) closePanel(id, panelId);
  else openTab(id, panelId);
}

/**
 * 设面板宽度（px）。**全局偏好**，不按 session 分。
 *
 * 写进账本前一律 `clampPanelWidth`（[240, min(800, 视口宽 − 256 − 480)]）；
 * clamp 完跟账本里的值一样 ⇒ 不写账、不广播。
 *
 * @param viewportWidth 不传 ⇒ 读 `window.innerWidth`（单测显式传，node 下没有 window）。
 */
export function setPanelWidth(
  panelId: PanelId,
  px: number,
  viewportWidth: number | null = currentViewportWidth(),
): void {
  if (!Number.isFinite(px)) return;
  const next = clampPanelWidth(px, viewportWidth);
  if (snapshot.panelWidths[panelId] === next) return;
  snapshot = {
    ...snapshot,
    panelWidths: { ...snapshot.panelWidths, [panelId]: next },
  };
  emit();
}

/** 双击拖拽手柄：回到该面板的默认宽度（照样 clamp）。 */
export function resetPanelWidth(
  panelId: PanelId,
  viewportWidth: number | null = currentViewportWidth(),
): void {
  setPanelWidth(panelId, PANEL_DEFAULT_WIDTH[panelId], viewportWidth);
}

/**
 * 窗口 resize 时把**所有**面板宽度重新 clamp 一遍（面板不许把聊天列挤没）。
 * 没变化 ⇒ 不写账、不广播（多个消费方各挂一个 resize 监听也不会互相打架）。
 */
export function reclampPanelWidths(
  viewportWidth: number | null = currentViewportWidth(),
): void {
  const cur = snapshot.panelWidths;
  const workspace = clampPanelWidth(cur.workspace, viewportWidth);
  const sidebar = clampPanelWidth(cur.sidebar, viewportWidth);
  if (workspace === cur.workspace && sidebar === cur.sidebar) return;
  snapshot = { ...snapshot, panelWidths: { workspace, sidebar } };
  emit();
}

// ===========================================================================
// 测试专用：把账本清回初始态（单测之间互不串）
// ===========================================================================

/** ⚠️ 只给单测用 —— 业务代码不要调（会把用户已开的面板状态清掉）。 */
export function __resetPanelStoreForTest(): void {
  snapshot = {
    activeSessionId: null,
    stateBySessionId: {},
    openedManually: false,
    panelWidths: { ...PANEL_DEFAULT_WIDTH },
  };
  emit();
}
