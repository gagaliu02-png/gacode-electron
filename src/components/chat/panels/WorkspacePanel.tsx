/**
 * components/chat/panels/WorkspacePanel.tsx —— **工作区面板容器**（T-335-pc · 第一阶段）
 *
 * ## 定位
 *
 * ChatDetail 内部的**绝对定位浮层**（不是路由）—— 贴根节点右侧 `absolute right-0
 * top-0 bottom-0`，宽度走内联 style。面板开着时聊天区照常可见、可滚动、消息流不中断
 * —— 聊天列被面板盖住的那块，由 ChatDetail 根节点的 `paddingRight` 让出来。
 *
 * ⚠️ **[回归修复 2026-12-08]** 第一阶段这里曾是聊天列的 `shrink-0` 兄弟（根节点横向 flex
 *   + 聊天列多包一层壳），真机实测聊天内容**左侧被截断** ⇒ 改成绝对定位浮层，
 *   根节点恢复官方 1.0.7 的 `flex flex-col` 原样。**不要改回 flex 兄弟**。
 *
 * 第一阶段只挂一个 tab：`progress`（任务进度，只读列表）。
 *
 * ## 任务进度数据源（第三阶段 · 2026-12-08）
 *
 * `todos` 来自 **`lib/session-todo-store.ts`**（按 session 隔离的 todo 账本），由
 * 流式消费层（`ChatDetail.handleStreamChunk` 的 `todo_updated` 分支）写入。
 * 服务端 `gaclaw` 已提供 `todowrite` 工具；没收到过事件 ⇒ 稳定空数组 ⇒ 空态。
 *
 * ## 边界
 *
 * - 面板状态**按 session 隔离**（`lib/session-panel-store.ts`），本组件只负责
 *   「读自己那份 + 把点击翻译成 store mutator」。
 * - 面板关闭 ⇒ **整个组件返回 null**（不渲染）⇒ ChatDetail 那边 `isOpen` 也是 false
 *   ⇒ 根节点不加 paddingRight，聊天区拿回全部宽度。
 * - **两个面板互斥**（第二阶段）：本面板一开，侧边栏面板自动关（由 store 的
 *   `openTab` 落账，组件这边不用管）—— 被关面板的 tab 原样留着，下次打开恢复。
 * - 宽度 = store 里的 `panelWidths.workspace`（全局偏好，px），左边缘手柄可拖拽、
 *   双击回默认（`usePanelWidthDrag`）。
 */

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
import { useSessionTodos } from "../../../lib/use-session-todos";
import { TaskProgressList, type TodoItem } from "./TaskProgressList";

export interface WorkspacePanelProps {
  /** 当前会话 id（来自 `useParams()`；没有 ⇒ 回落 store 里的全局兜底指针）。 */
  sessionId: string | null;
}

export function WorkspacePanel({ sessionId }: WorkspacePanelProps) {
  const { sessionId: sid, state, panelWidths } = useSessionPanels(sessionId);
  const panel = state.workspace;
  const width = panelWidths.workspace;
  const { dragging, handleProps } = usePanelWidthDrag("workspace", width);
  // ★ 任务进度数据源 = **session 级 todo 账本**（`todo_updated` 事件驱动）。
  //   没收到过事件 ⇒ 稳定的空数组 ⇒ `TaskProgressList` 显示原空态。
  const todos = useSessionTodos(sid);

  // ⚠️ early return 必须放在**所有 hook 之后**（React #310，见 test/t299-react-hook-order.test.mjs）。
  if (!panel.isOpen) return null;

  const activeTab = resolveActiveTab(panel, "workspace");
  const tabs = PANEL_TABS.workspace
    .filter((d) => panel.openTabs.includes(d.key) || d.key === activeTab)
    .map((d) => ({ key: d.key, label: d.label }));

  return (
    <aside
      data-testid="workspace-panel"
      aria-label="工作区面板"
      // 宽度走内联 style（px）—— 第一阶段那个写死的 `w-[280px] / w-[360px]` 档位已删，
      // 改成 store 里的 `panelWidths`（拖拽 / 双击 / resize clamp 都在那边）。
      style={{ width: `${width}px` }}
      className={[
        "absolute right-0 top-0 bottom-0 flex flex-col border-l border-border bg-background",
        dragging ? "select-none" : "",
      ].join(" ")}
    >
      {/* 左边缘拖拽手柄（面板在窗口右侧 ⇒ 拖左边缘）。鼠标专用 ⇒ aria-hidden。 */}
      <div
        data-testid="workspace-panel-resize"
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
        <span className="font-medium text-fg truncate">工作区</span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="关闭工作区面板"
          data-testid="workspace-panel-close"
          onClick={() => closePanel(sid, "workspace")}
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
        onChange={(key) => openTab(sid, "workspace", key as PanelTabKey)}
      />

      <div
        data-testid="workspace-panel-body"
        className="flex-1 min-h-0 overflow-y-auto p-3"
      >
        {activeTab === "progress" ? <TaskProgressList todos={todos} /> : null}
      </div>
    </aside>
  );
}
