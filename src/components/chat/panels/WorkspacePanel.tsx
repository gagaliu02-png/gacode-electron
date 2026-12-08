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
 * ⚠️ 服务端 `gaclaw` 暂时**不产出**这个事件 ⇒ 正常情况是空数组 ⇒ 面板显示空态；
 *   想肉眼验收列表渲染，改动本文件的 `DEV_MOCK_TODOS`（默认空数组）即可。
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

import { useEffect } from "react";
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
import {
  getSessionTodos,
  setTodos as setSessionTodos,
} from "../../../lib/session-todo-store";
import { TaskProgressList, type TodoItem } from "./TaskProgressList";

/**
 * ★ **[开发态 mock 开关]** 服务端 `gaclaw` 还没接 `todowrite` / `todo_updated`
 * （2026-12-08 实测零命中）⇒ 生产环境**永远**收不到这份数据。
 *
 * 为了让「列表真的能画出来」可以**肉眼验收**，这里留一个手动开关：把下面的值
 * 改成那几条 mock（默认 `[]`），面板立刻显示列表 + 删除线效果。
 *
 * ⛔ 默认**必须**是空数组（不污染正常体验）；⛔ 别在运行时把它读出来用
 *   —— 这只是编译期的常量，改完重启 dev 生效。
 * 🗑️ **服务端接入 `todo_updated` 之后整块删掉**（含 `DEV_MOCK_TODOS` 与
 *   `applyDevMockTodos`）。
 */
const DEV_MOCK_TODOS: TodoItem[] = [
  // 想肉眼验收 ⇒ 把这几行后面的 `[]` 换成下面这个数组：
  // [
  //   { content: "梳理聊天流的事件通路", status: "completed", priority: "high" },
  //   { content: "新建 todo store 并接通面板", status: "in_progress", priority: "high" },
  //   { content: "补单元测试", status: "pending", priority: "medium" },
  //   { content: "已被否决的方案", status: "cancelled", priority: "low" },
  // ]
];

/**
 * 开发态把 mock 清单灌进 todo store（**默认不生效** —— `DEV_MOCK_TODOS` 是空数组）。
 *
 * ⚠️ 挂在 `useEffect` 里（而不是在渲染期直接调 store）—— 渲染期改外部 store 会
 *   触发 React 的「渲染中更新外部状态」警告，且 `useSyncExternalStore` 会立刻重渲染。
 * ⚠️ **只在 store 里还没有数据时**才灌（`getSessionTodos(sid)` 为空）—— 将来服务端
 *   真的发 `todo_updated` 了，这个 dev 开关也**不会**把真数据覆盖掉。
 * ⛔ 不许放进默认路径：`DEV_MOCK_TODOS` 为空 ⇒ 本函数是个什么都不做的空转。
 */
function applyDevMockTodos(sessionId: string | null): void {
  if (!sessionId || DEV_MOCK_TODOS.length === 0) return;
  if (getSessionTodos(sessionId).length > 0) return;
  setSessionTodos(sessionId, DEV_MOCK_TODOS);
}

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

  // ★ 开发态 mock（默认空数组 ⇒ 空转）。见 `DEV_MOCK_TODOS` 的注释。
  useEffect(() => {
    applyDevMockTodos(sid);
  }, [sid]);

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
