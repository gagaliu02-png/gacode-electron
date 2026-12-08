/**
 * components/chat/panels/TaskProgressList.tsx —— **任务进度（只读）**（T-335-pc · 第一阶段）
 *
 * ## 这一阶段做什么 / 不做什么
 *
 * ✅ 只做「能渲染 `todos: {content, status, priority}[]` 的只读列表」，四种状态
 *    （pending / in_progress / completed / cancelled）各有自己的视觉。
 * ❌ **不接数据**：不调后端、不加 IPC、不发明工具协议 —— MiniMax 那套是
 *    `todowrite` 工具 + `todo_updated` SystemEvent + 刷新时从历史恢复，
 *    这些留到后续阶段（届时本组件的 `todos` prop 由面板容器从 session 事件里喂）。
 *
 * ⚠️ `todos` 为空数组是**第一阶段的常态**（数据源还没接）⇒ 空态必须能看，不能白屏。
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TodoPriority = "low" | "medium" | "high";

export interface TodoItem {
  content: string;
  status: TodoStatus;
  priority: TodoPriority;
}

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
          任务进度数据尚未接入（第一阶段占位）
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
