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
 *   全局：      `{ activeSessionId, stateBySessionId, openedManually, widePanels }`
 *
 * ⚠️ 与参考形状的**有意差异**（以实际代码为准）：
 *   - 参考实现切 session 时把当前状态「存回」再「恢复」目标 session 的状态；本实现直接
 *     按 sessionId 建表（`stateBySessionId`）⇒ 不存在「还没存回去」的中间态，也就不需要
 *     `activeSessionId` 做切换握手。`activeSessionId` 这里只当**兜底**用（调用方没给
 *     sessionId 时用谁）。
 *   - 参考实现的 `documents / filesTabDismissed / fileViewStates / cloudResultId` 第一阶段
 *     **没有对应能力**（文件详情、文档预览都还没做）⇒ 不建这些字段，等有真实消费方再加。
 *   - ⚠️ `closedByResize` / `openedManually` 第一阶段**没有 resize 监听**（面板宽度是
 *     固定/可切换，不做拖拽、不做窗口变窄自动收面板）⇒ 没有任何调用点会把
 *     `closedByResize` 置 true。这两个字段是给后续阶段接 resize 自动关开预留的。
 *
 * ## 纯逻辑 vs 副作用
 *
 * 纯函数（`applyOpenTab` / `applyClosePanel` / `resolveActiveTab` …）不碰模块状态，
 * 可以直接进 node 单测；只有 `openTab` / `closePanel` / `togglePanel` / `setPanelWide`
 * 这几个 mutator 会改模块级 `snapshot` 并广播。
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
   * 面板是被「窗口变窄自动收」关掉的（预留：第一阶段恒为 false，见文件头注释）。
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
   * ⚠️ 第一阶段**只写不读**：没有 resize 监听 ⇒ 没有「自动关开」这回事，也就没有第二个人
   *   把它跟「用户主动开」区分开。留着是给后续阶段接 resize 时不用改状态形状。
   */
  openedManually: boolean;
  /** 面板宽度档位（窄/宽）——全局偏好，不按 session 分。 */
  widePanels: Record<PanelId, boolean>;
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

// ===========================================================================
// 模块级 store
// ===========================================================================

type Listener = () => void;

let snapshot: PanelStoreSnapshot = {
  activeSessionId: null,
  stateBySessionId: {},
  openedManually: false,
  widePanels: { workspace: false, sidebar: false },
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
 * 打开面板并显示某个 tab。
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
  commitSession(id, withPanel(cur, panelId, applyOpenTab(panel, wanted)), {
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

/** 开 ⇄ 合（header 上的入口按钮用）。 */
export function togglePanel(sessionId: string | null, panelId: PanelId): void {
  const id = resolveSessionId(sessionId);
  if (!id) return;
  const cur = snapshot.stateBySessionId[id] ?? DEFAULT_SESSION_PANELS;
  if (cur[panelId].isOpen) closePanel(id, panelId);
  else openTab(id, panelId);
}

/** 切面板宽度档位（窄 ⇄ 宽）。全局偏好，不按 session 分。 */
export function setPanelWide(panelId: PanelId, wide: boolean): void {
  if (snapshot.widePanels[panelId] === wide) return;
  snapshot = {
    ...snapshot,
    widePanels: { ...snapshot.widePanels, [panelId]: wide },
  };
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
    widePanels: { workspace: false, sidebar: false },
  };
  emit();
}
