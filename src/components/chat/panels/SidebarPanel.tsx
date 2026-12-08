/**
 * components/chat/panels/SidebarPanel.tsx —— **侧边栏面板容器**（T-335-pc · 第一阶段）
 *
 * ## 定位
 *
 * 跟 `WorkspacePanel` 同款的**并排容器**，第一阶段挂两个 tab：
 *
 *   - `browser` —— **占位**。⛔ 这一阶段**没有**把 `routes/Browser.tsx` 搬进来：
 *     它靠 `reportDockRect()` 把内容区矩形上报给主进程、让 `BrowserView` 停靠在那块矩形里
 *     （见 `Browser.tsx` 的 `contentRef` + `electron/browser-views.ts` 的 `dock`），
 *     搬进来要连主进程停靠契约一起改 ⇒ 留给后续阶段。这里只放说明 + 一个跳旧 `/browser`
 *     路由的按钮（⛔ 旧路由第一阶段**保留不动**）。
 *   - `files` —— **占位**（文件详情后续阶段再接）。
 *
 * ## 边界
 *
 * 面板状态按 session 隔离；关闭时整个组件返回 null，不占聊天区宽度。
 */

import { useNavigate } from "react-router-dom";
import { CloseIcon } from "../../ui/Glyphs";
import { Tabs } from "../../ui/Tabs";
import {
  PANEL_TABS,
  closePanel,
  openTab,
  resolveActiveTab,
  setPanelWide,
  type PanelTabKey,
} from "../../../lib/session-panel-store";
import { useSessionPanels } from "../../../lib/use-session-panels";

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
  const { sessionId: sid, state, widePanels } = useSessionPanels(sessionId);
  const panel = state.sidebar;

  // ⚠️ early return 必须放在**所有 hook 之后**（React #310，见 test/t299-react-hook-order.test.mjs）。
  if (!panel.isOpen) return null;

  const wide = widePanels.sidebar;
  const activeTab = resolveActiveTab(panel, "sidebar");
  const tabs = PANEL_TABS.sidebar
    .filter((d) => panel.openTabs.includes(d.key) || d.key === activeTab)
    .map((d) => ({ key: d.key, label: d.label }));

  return (
    <aside
      data-testid="sidebar-panel"
      aria-label="侧边栏面板"
      className={[
        "shrink-0 h-full flex flex-col border-l border-border bg-background",
        wide ? "w-[560px]" : "w-[400px]",
      ].join(" ")}
    >
      <div className="shrink-0 h-12 px-3 flex items-center gap-2 border-b border-border">
        <span className="text-sm font-medium text-fg truncate">侧边栏</span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="切换侧边栏面板宽度"
          data-testid="sidebar-panel-width"
          onClick={() => setPanelWide("sidebar", !wide)}
          className="px-2 py-1 rounded text-xs text-fg-muted hover:text-fg hover:bg-bg-elevated transition-colors duration-150"
        >
          {wide ? "收窄" : "加宽"}
        </button>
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
