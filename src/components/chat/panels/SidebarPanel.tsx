/**
 * components/chat/panels/SidebarPanel.tsx —— **侧边栏面板容器**
 *
 * ## 定位
 *
 * 跟 `WorkspacePanel` 同款的**绝对定位浮层**（`absolute right-0 top-0 bottom-0` +
 * 内联宽度；**[回归修复 2026-12-08]** 曾是聊天列的 `shrink-0` 兄弟，**不要改回去**），
 * 挂两个 tab：
 *
 *   - `browser` —— 渲染完整浏览器 UI（`components/browser/BrowserPane.tsx`，
 *     T-335-pc 迁入）。`contentRef` 在面板内容区里 ⇒ BrowserView 停靠矩形
 *     跟着面板宽度走（拖拽触发 ResizeObserver 重报）；切到别的 tab 时传
 *     `isVisible={false}` ⇒ 立刻 `reportBrowserRect(null)` 停掉 BrowserView。
 *     ⚠️ 用 `display:none` 而不是卸载 ⇒ tabs/urlInput/history/bookmarks 跨切换保留。
 *   - `files` —— **占位**（文件详情后续阶段再接）。
 *
 * ## 边界
 *
 * 面板状态按 session 隔离；关闭时整个组件返回 null（不渲染 ⇒ 根节点也不加 paddingRight）。
 * **两个面板互斥**（第二阶段）：本面板一开，工作区面板自动关（store 的 `openTab` 落账）。
 * 宽度 = store 的 `panelWidths.sidebar`（全局偏好，px），左边缘手柄可拖拽、双击回默认。
 */

import { CloseIcon } from "../../ui/Glyphs";
import { Tabs } from "../../ui/Tabs";
import { BrowserPane } from "../../browser/BrowserPane";
import {
  DEFAULT_BROWSER_SCOPE,
  sessionBrowserScope,
} from "../../../lib/browser-tabs";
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

  /**
   * ★ [T-339-pc] 浏览器的作用域 = **当前会话**（`session:<chatId>`）。
   *
   * 每个会话一份独立的 tab 账 ⇒ A 会话开的网页不会出现在 B 会话的面板里。
   * 没有会话 id（异常态）⇒ 退回抽屉作用域（至少不会串到别处）。
   *
   * ⚠️ **面板关闭不销毁** tab（用户拍板：关面板保留、切 session 销毁）——
   *   本组件不调 `destroyBrowserScope`；`BrowserPane` 卸载时会把自己的 tab 清单
   *   存进 scope 账本（`setBrowserPaneTabs`），重开面板据此**恢复原网页**。
   *   「切 session 销毁」在 `lib/use-session-panels.ts` 里统一处理（chatId 变了 ⇒
   *   销毁**旧** session 的 scope），组件这里不用管。
   */
  const browserScope = sid ? sessionBrowserScope(sid) : DEFAULT_BROWSER_SCOPE;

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

      {/* ⚠️ [2026-12-08 真机 bug 修复] body 必须是 **flex 容器**：
          它是 `flex-1` 的 flex 子项（高度由 flex 算出），但**百分比高度在非 flex
          容器里解析不出来** ⇒ 子元素的 `h-full` 会塌成内容高度 ⇒ webview 的
          `height:100%` 归零 ⇒ 页面**加载了（进度条在动）但白屏**。
          ⇒ 这里改 `flex flex-col`，包装层用 `flex-1 min-h-0` 顺着 flex 链传递高度。
          `p-3` 只给非浏览器 tab（浏览器要自己贴满，见下面条件 className）。 */}
      <div
        data-testid="sidebar-panel-body"
        className={[
          "flex-1 min-h-0 flex flex-col",
          // 浏览器 tab 不要内边距和滚动（BrowserPane 自己管滚动）；files 占位要。
          activeTab === "browser" ? "overflow-hidden" : "overflow-y-auto p-3",
        ].join(" ")}
      >
        {/* ★ T-335-pc: 浏览器常驻挂载（display:none 而非卸载）⇒ 切到 files 再切回来
            不丢 tabs/urlInput/history/bookmarks。`isVisible` 控制停靠矩形的上报与清理。
            ★ T-339-pc: `scope` = 当前会话 ⇒ 每个会话一份独立的浏览器 tab 账。 */}
        <div
          className="flex-1 min-h-0"
          style={{ display: activeTab === "browser" ? undefined : "none" }}
        >
          <BrowserPane isVisible={activeTab === "browser"} scope={browserScope} />
        </div>
        {activeTab === "files" ? <FilesTabPlaceholder /> : null}
      </div>
    </aside>
  );
}
