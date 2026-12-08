/**
 * lib/use-session-todos.ts —— `session-todo-store` 的 **React 绑定**（T-335-pc · 第三阶段）
 *
 * ## 为什么单独一个文件
 *
 * `lib/session-todo-store.ts` 刻意不 import react（纯逻辑要能直接进 `node --test`，
 * 与 `session-panel-store.ts` + `use-session-panels.ts` 的拆法一致）。
 * 这里只做一件事：订阅账本 + 按 sessionId 取那一份。
 *
 * ## 读状态用调用方传的 sessionId（不读全局指针）
 *
 * todo 账本**没有** `activeSessionId` 兜底 —— 与面板账本不同，「当前在看哪个会话」
 * 这件事面板那边已经管了，todo 这边只认调用方给的 id（面板组件的 props 来自
 * `useParams()`，换会话下一帧就变，不会闪上一个会话的清单）。
 */

import { useSyncExternalStore } from "react";
import {
  EMPTY_TODOS,
  getTodoStoreSnapshot,
  subscribeTodoStore,
} from "./session-todo-store";
import type { TodoItem } from "./rich-events";

/**
 * 订阅 todo 账本，返回**该 session** 那一份清单。
 *
 * ⚠️ 返回的引用稳定（没被改过就是模块级常量 `EMPTY_TODOS`）⇒ 不会把
 *   `useSyncExternalStore` 打进无限重渲染，也不会让 `TaskProgressList` 白白重绘。
 *   ⇒ 不需要额外 `useMemo`：账本自己保证「没变就是同一个引用」。
 */
export function useSessionTodos(sessionId: string | null): TodoItem[] {
  const snapshot = useSyncExternalStore(
    subscribeTodoStore,
    getTodoStoreSnapshot,
    getTodoStoreSnapshot,
  );
  return sessionId
    ? (snapshot.todosBySessionId[sessionId] ?? EMPTY_TODOS)
    : EMPTY_TODOS;
}
