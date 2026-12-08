/**
 * components/chat/panels/SidebarPanel.tsx —— **侧边栏面板容器**（T-335-pc · 第一阶段）
 *
 * ## 定位
 *
 * 跟 `WorkspacePanel` 同款的**绝对定位浮层**（`absolute right-0 top-0 bottom-0` +
 * 内联宽度；**[回归修复 2026-12-08]** 曾是聊天列的 `shrink-0` 兄弟，**不要改回去**），
 * 第一阶段挂两个 tab：
 *
 *   - `browser` —— **占位**。⛔ 这一阶段**没有**把 `routes/Browser.tsx` 搬进来：
 *     它靠 `reportDockRect()` 把内容区矩形上报给主进程、让 `BrowserView` 停靠在那块矩形里
 *     （见 `Browser.tsx:163` 的 `contentRef` + `electron/browser-views.ts` 的 `dock`），
 *     搬进来要连主进程停靠契约一起改 ⇒ 留给后续阶段。这里只放说明 + 一个跳旧 `/browser`
 *     路由的按钮（⛔ 旧路由第一阶段**保留不动**）。
 *     ⚠️ **[后续阶段必读 · 2026-12-07]** 面板宽度现在是**可拖拽**的（store 的 `panelWidths`）
 *     ⇒ 迁进来时主进程停靠矩形必须**跟着这个宽度走**：把 `reportDockRect` 挂到面板内容区
 *     （`sidebar-panel-body`）的 `ResizeObserver` 上（`Browser.tsx:185` 已经是这个套路），
 *     且**拖拽过程中**宽度每变 1px 就要重报一次，否则 BrowserView 会停在旧宽度里。
 *     `computeDockRect`（`lib/browser-tabs.ts:50`）本身不用改；主进程那边（`electron/`）
 *     本阶段**一个字都没动**。
 *   - `files` —— **占位**（文件详情后续阶段再接）。
 *
 * ## 边界
 *
 * 面板状态按 session 隔离；关闭时整个组件返回 null（不渲染 ⇒ 根节点也不加 paddingRight）。
 * **两个面板互斥**（第二阶段）：本面板一开，工作区面板自动关（store 的 `openTab` 落账）。
 * 宽度 = store 的 `panelWidths.sidebar`（全局偏好，px），左边缘手柄可拖拽、双击回默认。
 */

import { useNavigate } from "react-router-dom";
import { CloseIcon } from "../../ui/Glyphs";
import { Tabs } from "../../ui/Tabs";
import {
  PANEL_TABS,
  closePanel,
  openTab,
  resolveActiveTab,
  type PanelTabKey,
} from "../../../lib/session-panel-store";
import {
  usePanelWidthDrag,
  useSessionPanels,
} from "../../../lib/use-session-panels";

export interface SidebarPanelProps {
  /** 当前会话 id（来自 `useParams()`；没有 ⇒ 回落 store 里的全局兜底指针）。 */
  sessionId: string | null;
}

/** `browser` tab 的第一阶段占位（后续阶段把 BrowserView 停靠迁进来后替换）。 */
function BrowserTabPlaceholder() {
  const navigate = useNavigate();
  return (
    <div
      data-testid="sidebar-browser-placeholder"
      className="rounded-md border border-dashed border-border px-3 py-6 text-center"
    >
      <p className="text-sm text-fg-muted">浏览器（第一阶段占位）</p>
      <p className="mt-1 text-xs text-fg-subtle">
        浏览器视图尚未迁入面板，暂以独立页打开。
      </p>
      <button
        type="button"
        data-testid="sidebar-browser-open-legacy"
        onClick={() => navigate("/browser")}
        className="mt-3 px-3 py-1.5 rounded border border-border text-xs text-fg hover:bg-bg-elevated transition-colors duration-150"
      >
        打开独立浏览器页
      </button>
    </div>
  );
}

/** `files` tab 的第一阶段占位（文件详情后续阶段再接）。 */
function FilesTabPlaceholder() {
  return (
    <div
      data-testid="sidebar-files-placeholder"
      className="rounded-md border border-dashed border-border px-3 py-6 text-center"
    >
      <p className="text-sm text-fg-muted">文件（第一阶段占位）</p>
      <p className="mt-1 text-xs text-fg-subtle">文件详情后续阶段接入。</p>
    </div>
  );
}

export function SidebarPanel({ sessionId }: SidebarPanelProps) {
  const { sessionId: sid, state, panelWidths } = useSessionPanels(sessionId);
  const panel = state.sidebar;
  const width = panelWidths.sidebar;
  const { dragging, handleProps } = usePanelWidthDrag("sidebar", width);

  // ⚠️ early return 必须放在**所有 hook 之后**（React #310，见 test/t299-react-hook-order.test.mjs）。
  if (!panel.isOpen) return null;

  const activeTab = resolveActiveTab(panel, "sidebar");
  const tabs = PANEL_TABS.sidebar
    .filter((d) => panel.openTabs.includes(d.key) || d.key === activeTab)
    .map((d) => ({ key: d.key, label: d.label }));

  return (
    <aside
      data-testid="sidebar-panel"
      aria-label="侧边栏面板"
      // 宽度走内联 style（px）—— 第一阶段那个写死的 `w-[400px] / w-[560px]` 档位已删，
      // 改成 store 里的 `panelWidths`（拖拽 / 双击 / resize clamp 都在那边）。
      style={{ width: `${width}px` }}
      className={[
        "absolute right-0 top-0 bottom-0 flex flex-col border-l border-border bg-background",
        dragging ? "select-none" : "",
      ].join(" ")}
    >
      {/* 左边缘拖拽手柄（面板在窗口右侧 ⇒ 拖左边缘）。鼠标专用 ⇒ aria-hidden。 */}
      <div
        data-testid="sidebar-panel-resize"
        aria-hidden="true"
        title="拖动调整宽度 · 双击恢复默认宽度"
        {...handleProps}
        className={[
          "absolute inset-y-0 left-0 z-10 w-1.5 -translate-x-1/2 cursor-col-resize touch-none select-none",
          "transition-colors duration-150",
          dragging ? "bg-brand" : "bg-transparent hover:bg-brand/40",
        ].join(" ")}
      />

      <div className="shrink-0 h-14 px-4 bg-background border-b border-border flex items-center gap-2">
        <span className="font-medium text-fg truncate">侧边栏</span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="关闭侧边栏面板"
          data-testid="sidebar-panel-close"
          onClick={() => closePanel(sid, "sidebar")}
          className="w-7 h-7 inline-flex items-center justify-center rounded text-fg-muted hover:text-fg hover:bg-bg-elevated transition-colors duration-150"
        >
          <CloseIcon className="w-4 h-4" />
        </button>
      </div>

      <Tabs
        variant="underline"
        className="shrink-0 px-2"
        tabs={tabs}
        activeKey={activeTab ?? ""}
        onChange={(key) => openTab(sid, "sidebar", key as PanelTabKey)}
      />

      <div
        data-testid="sidebar-panel-body"
        className="flex-1 min-h-0 overflow-y-auto p-3"
      >
        {activeTab === "browser" ? <BrowserTabPlaceholder /> : null}
        {activeTab === "files" ? <FilesTabPlaceholder /> : null}
      </div>
    </aside>
  );
}
