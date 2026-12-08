/**
 * components/chat/panels/TaskProgressList.tsx —— **任务进度（只读）**（T-335-pc）
 *
 * ## 数据从哪来（第三阶段 · 2026-12-08 已接通路）
 *
 * `todos` 由面板容器（`WorkspacePanel`）从 **`lib/session-todo-store.ts`** 喂
 * ⇒ store 由流式消费层的 `todo_updated` 富事件驱动（`ChatDetail.handleStreamChunk`）。
 * ⚠️ 服务端 `gaclaw` **暂时还不产出**这个事件（没有 `todowrite` 工具）
 *   ⇒ 正常情况下 `todos` 仍是空数组，本组件显示空态。
 *   ⚠️ **空数组是当前常态**，空态必须能看，不能白屏。
 *
 * ## 类型从哪来
 *
 * `TodoItem` / `TodoStatus` / `TodoPriority` 的**唯一定义**在 `lib/rich-events.ts`
 * （`RichTodoUpdated` 是契约模型的一部分，那边不能反过来 import 组件）。
 * 本文件只 **re-export** 一次，保持既有 import 路径不变（`./TaskProgressList`
 * 仍能拿到 `TodoItem`）⇒ 没有循环依赖：`rich-events.ts` ← 本文件（单向）。
 */

import type { TodoItem } from "../../../lib/rich-events";

export type { TodoItem, TodoPriority, TodoStatus } from "../../../lib/rich-events";

interface StatusMeta {
  label: string;
  glyph: string;
  className: string;
  /** 已完成 / 已取消 ⇒ 正文加删除线。 */
  strike: boolean;
}

/**
 * ⚠️ 索引用 `string` 而不是 `TodoStatus`：这份数据将来是**工具吐出来的**，
 * 端侧不该假设它一定合法 ⇒ 认不出来就按 `pending` 兜底，绝不渲染成 undefined。
 */
const STATUS_META: Record<string, StatusMeta> = {
  pending: { label: "待办", glyph: "○", className: "text-fg-muted", strike: false },
  in_progress: { label: "进行中", glyph: "◐", className: "text-brand", strike: false },
  completed: { label: "已完成", glyph: "●", className: "text-brand-green", strike: true },
  cancelled: { label: "已取消", glyph: "✕", className: "text-fg-subtle", strike: true },
};

interface PriorityMeta {
  label: string;
  className: string;
}

const PRIORITY_META: Record<string, PriorityMeta> = {
  high: { label: "高", className: "text-danger border-danger/40" },
  medium: { label: "中", className: "text-warning border-warning/40" },
  low: { label: "低", className: "text-fg-subtle border-border" },
};

function statusMetaOf(status: string): StatusMeta {
  return STATUS_META[status] ?? STATUS_META.pending;
}

function priorityMetaOf(priority: string): PriorityMeta {
  return PRIORITY_META[priority] ?? PRIORITY_META.low;
}

export interface TaskProgressListProps {
  /** 只读数据源；第一阶段由面板容器传空数组。 */
  todos: TodoItem[];
}

export function TaskProgressList({ todos }: TaskProgressListProps) {
  if (!todos || todos.length === 0) {
    return (
      <div
        data-testid="task-progress-empty"
        className="rounded-md border border-dashed border-border px-3 py-6 text-center"
      >
        <p className="text-sm text-fg-muted">暂无任务进度</p>
        <p className="mt-1 text-xs text-fg-subtle">
          本会话还没有任务清单（模型开始拆任务后会显示在这里）
        </p>
      </div>
    );
  }

  return (
    <ul data-testid="task-progress-list" className="space-y-2">
      {todos.map((todo, idx) => {
        const status = statusMetaOf(todo.status);
        const priority = priorityMetaOf(todo.priority);
        return (
          <li
            // ⚠️ 没有稳定 id（工具协议里目前只有 content/status/priority）⇒ 退用下标。
            key={`${idx}-${todo.content}`}
            data-testid="task-progress-item"
            data-status={todo.status}
            className="rounded-md border border-border bg-bg-sunken px-3 py-2"
          >
            <div className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={`shrink-0 text-sm leading-5 ${status.className}`}
              >
                {status.glyph}
              </span>
              <span
                className={`flex-1 min-w-0 text-sm break-words ${
                  status.strike ? "line-through text-fg-muted" : "text-fg"
                }`}
              >
                {todo.content}
              </span>
              <span
                className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] leading-none ${priority.className}`}
                title={`优先级：${priority.label}`}
              >
                {priority.label}
              </span>
            </div>
            <p className={`mt-1 pl-6 text-[11px] ${status.className}`}>{status.label}</p>
          </li>
        );
      })}
    </ul>
  );
}
