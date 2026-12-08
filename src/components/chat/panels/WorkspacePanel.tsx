/**
 * components/chat/panels/WorkspacePanel.tsx —— **工作区面板容器**（T-335-pc · 第一阶段）
 *
 * ## 定位
 *
 * ChatDetail 内部的**并排容器**（不是路由、不是盖住聊天区的抽屉）⇒ 面板开着时聊天区
 * 照常可见、可滚动、消息流不中断 —— 这正是这一阶段的目的。
 *
 * 第一阶段只挂一个 tab：`progress`（任务进度，只读列表，数据源未接）。
 *
 * ## 边界
 *
 * - 面板状态**按 session 隔离**（`lib/session-panel-store.ts`），本组件只负责
 *   「读自己那份 + 把点击翻译成 store mutator」。
 * - 面板关闭 ⇒ **整个组件返回 null**（不占位、不吃宽度），聊天区拿回全部宽度。
 */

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
import { TaskProgressList, type TodoItem } from "./TaskProgressList";

/**
 * 第一阶段的任务进度数据源 —— **空数组**（`todowrite` / `todo_updated` 还没接）。
 *
 * 想肉眼验收列表渲染 ⇒ 临时往这里塞几条 mock（如 `{ content: "示例", status:
 * "in_progress", priority: "medium" }`），验完清回 `[]`。⛔ 不要在这接后端。
 */
const PHASE1_TODOS: TodoItem[] = [];

export interface WorkspacePanelProps {
  /** 当前会话 id（来自 `useParams()`；没有 ⇒ 回落 store 里的全局兜底指针）。 */
  sessionId: string | null;
}

export function WorkspacePanel({ sessionId }: WorkspacePanelProps) {
  const { sessionId: sid, state, widePanels } = useSessionPanels(sessionId);
  const panel = state.workspace;

  // ⚠️ early return 必须放在**所有 hook 之后**（React #310，见 test/t299-react-hook-order.test.mjs）。
  if (!panel.isOpen) return null;

  const wide = widePanels.workspace;
  const activeTab = resolveActiveTab(panel, "workspace");
  const tabs = PANEL_TABS.workspace
    .filter((d) => panel.openTabs.includes(d.key) || d.key === activeTab)
    .map((d) => ({ key: d.key, label: d.label }));

  return (
    <aside
      data-testid="workspace-panel"
      aria-label="工作区面板"
      className={[
        "shrink-0 h-full flex flex-col border-l border-border bg-background",
        wide ? "w-[360px]" : "w-[280px]",
      ].join(" ")}
    >
      <div className="shrink-0 h-12 px-3 flex items-center gap-2 border-b border-border">
        <span className="text-sm font-medium text-fg truncate">工作区</span>
        <div className="flex-1" />
        <button
          type="button"
          aria-label="切换工作区面板宽度"
          data-testid="workspace-panel-width"
          onClick={() => setPanelWide("workspace", !wide)}
          className="px-2 py-1 rounded text-xs text-fg-muted hover:text-fg hover:bg-bg-elevated transition-colors duration-150"
        >
          {wide ? "收窄" : "加宽"}
        </button>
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
        {activeTab === "progress" ? <TaskProgressList todos={PHASE1_TODOS} /> : null}
      </div>
    </aside>
  );
}
