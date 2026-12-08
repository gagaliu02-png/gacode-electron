/**
 * lib/session-todo-store.ts —— **session 级的任务进度（todo）账本**（T-335-pc · 第三阶段）
 *
 * ## 为什么另起一个 store（不塞进 `session-panel-store.ts`）
 *
 * `session-panel-store` 管的是**面板 UI 状态**（开合 / 宽度 / tab）——它随「用户点没点
 * 那个按钮」变化，面板关掉就该「没有」。todo 是**业务数据**：面板关着的时候任务照样在跑、
 * 清单照样在变，下次打开必须原样看到。
 *
 *   | | 面板状态 | todo 数据 |
 *   |---|---|---|
 *   | 生命周期 | 跟 UI 交互走 | 跟**一轮任务**走（面板开合与它无关） |
 *   | 数据来源 | 用户点击 | 服务端事件（`todo_updated`）|
 *   | 关面板时 | 保留但无所谓 | **必须留着** |
 *
 * ⇒ 两个账本分开，谁也不污染谁。⛔ 别把 todo 塞回 `session-panel-store`。
 *
 * ## 形状
 *
 *   `{ todosBySessionId: Record<string, TodoItem[]> }`
 *
 * 按 session 隔离（同 `session-panel-store` 的口径）：A 会话的清单不会出现在 B。
 * 没写过的 session **不在表里**（读时回落 `EMPTY_TODOS`，引用恒定）。
 *
 * ## 浅比较（避免无谓重渲染）
 *
 * `setTodos` 收到跟账本里**逐项 content / status / priority 全等**的清单 ⇒ **不写账、
 * 不广播**。服务端可能因为别的原因重发同一份清单（重连回放 / 幂等重放），
 * 每次都广播会让面板白白重渲染一遍。判据在 `todosEqual`，纯函数，可单测。
 *
 * ## 纯逻辑 vs 副作用
 *
 * 纯函数（`todosEqual` / `normalizeTodosForStore` / `EMPTY_TODOS`）不碰模块状态
 * ⇒ 可以直接进 `node --test`；只有 `setTodos` / `clearTodos` 会改 `snapshot` 并广播。
 *
 * ⛔ 本文件**不 import react** —— React 绑定在 `lib/use-session-todos.ts`
 *   （与 `session-panel-store.ts` + `use-session-panels.ts` 的拆法一致：
 *    react 的 CJS 具名导出在 node ESM 下不稳，纯逻辑要能直接进 `node --test`）。
 * ⚠️ 本文件 import 的 `lib/rich-events.ts` 也是纯模块（无 react / 无 DOM）
 *   ⇒ 不破坏上面那条约束。
 */

import { normalizeTodoItems, type TodoItem } from "./rich-events";

/**
 * 读不到该 session 时的**稳定回落值**（引用恒定 ⇒ 可直接进 `useSyncExternalStore`）。
 * ⚠️ 只读：`Object.freeze` 防误改（`setTodos` 永远写新数组，绝不原地改它）。
 */
export const EMPTY_TODOS: TodoItem[] = Object.freeze(
  [] as TodoItem[],
) as TodoItem[];

export interface TodoStoreSnapshot {
  /** 按 session 隔离的任务清单；没碰过的 session 不在表里（读时回落 `EMPTY_TODOS`）。 */
  todosBySessionId: Record<string, TodoItem[]>;
}

// ===========================================================================
// 纯逻辑（可单测，不碰模块状态）
// ===========================================================================

/**
 * 两份清单是不是**逐项全等**（content / status / priority 三项都比）。
 *
 * ⚠️ 只看这三项 —— 那是 `TodoItem` 的**全部**字段（没有 id / 时间戳），
 *   所以「三项全等」 ≡ 「清单没变」。
 */
export function todosEqual(a: readonly TodoItem[], b: readonly TodoItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x.content !== y.content) return false;
    if (x.status !== y.status) return false;
    if (x.priority !== y.priority) return false;
  }
  return true;
}

/**
 * 写账前的**归一**（挡住任何形状不对的入参）。
 *
 * 为什么 store 自己还要归一 —— 上游（`normalizeRichEvent`）已经归过一次：
 *   ① 这个 store 是**公开 mutator**，将来别的调用方（mock 开关 / 测试 / 别的端的事件通路）
 *      也会直接 `setTodos`，不能假设它们都过了归一层；
 *   ② 归一后写进账本的数组**只含** `content/status/priority` 三个键
 *      ⇒ `todosEqual` 的「三项全等 ≡ 清单没变」这个前提才成立。
 */
export function normalizeTodosForStore(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return EMPTY_TODOS;
  const items = normalizeTodoItems(raw);
  // 空清单 ⇒ 统一回落那个冻结常量（引用恒定，面板不必重渲染）
  return items.length === 0 ? EMPTY_TODOS : items;
}

// ===========================================================================
// 模块级 store
// ===========================================================================

type Listener = () => void;

let snapshot: TodoStoreSnapshot = { todosBySessionId: {} };

const listeners = new Set<Listener>();

function emit(): void {
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch (err) {
      console.warn("[session-todo-store] listener failed:", err);
    }
  }
}

/** 当前快照（**引用稳定** ⇒ 可直接进 `useSyncExternalStore`）。 */
export function getTodoStoreSnapshot(): TodoStoreSnapshot {
  return snapshot;
}

/** 订阅变化（返回退订函数）。 */
export function subscribeTodoStore(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** 读某个 session 的清单（没写过 ⇒ 稳定常量 `EMPTY_TODOS`）。 */
export function getSessionTodos(sessionId: string | null | undefined): TodoItem[] {
  if (!sessionId) return EMPTY_TODOS;
  return snapshot.todosBySessionId[sessionId] ?? EMPTY_TODOS;
}

/**
 * 覆盖写某个 session 的清单（**全量覆盖**，不是增量 —— 与 `todo_updated` 的语义一致）。
 *
 * - `sessionId` 为空 ⇒ 什么都不做（没有会话就没有清单可挂）；
 * - 归一后跟账本里逐项全等 ⇒ **不写账、不广播**（浅比较）；
 * - 空清单 ⇒ 写 `EMPTY_TODOS`（跟 `clearTodos` 等价的存储形态，但不删 key）。
 */
export function setTodos(
  sessionId: string | null | undefined,
  todos: unknown,
): void {
  if (!sessionId) return;
  const next = normalizeTodosForStore(todos);
  const cur = snapshot.todosBySessionId[sessionId] ?? EMPTY_TODOS;
  if (todosEqual(cur, next)) return;
  snapshot = {
    ...snapshot,
    todosBySessionId: { ...snapshot.todosBySessionId, [sessionId]: next },
  };
  emit();
}

/**
 * 清掉某个 session 的清单（**连 key 一起删** —— 与 `setTodos(id, [])` 不同：
 * 这个表达的是「这份清单不存在」，用于「会话结束 / 新一轮开始」这类语义）。
 *
 * 本来就空 / 压根没写过 ⇒ 不写账、不广播。
 */
export function clearTodos(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  if (!(sessionId in snapshot.todosBySessionId)) return;
  const next = { ...snapshot.todosBySessionId };
  delete next[sessionId];
  snapshot = { ...snapshot, todosBySessionId: next };
  emit();
}

// ===========================================================================
// 测试专用：把账本清回初始态（单测之间互不串）
// ===========================================================================

/** ⚠️ 只给单测用 —— 业务代码不要调（会把用户正在看的清单清掉）。 */
export function __resetTodoStoreForTest(): void {
  snapshot = { todosBySessionId: {} };
  emit();
}
