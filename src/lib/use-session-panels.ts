/**
 * lib/use-session-panels.ts —— `session-panel-store` 的 **React 绑定**（T-335-pc · 第一阶段）
 *
 * ## 为什么单独一个文件
 *
 * `lib/session-panel-store.ts` 刻意不 import react（纯逻辑要能直接进 `node --test`）。
 * 这里是唯一把它接到 React 的地方：订阅 + 按 sessionId 取那一份状态 + 把「当前 session」
 * 记进全局兜底指针。
 *
 * ## 读状态用调用方传的 sessionId，不是全局 `activeSessionId`
 *
 * ⚠️ 面板组件的 `sessionId` prop 来自 `useParams()` ⇒ ChatDetail 换会话时**下一帧**就变了。
 *   如果读全局 `activeSessionId`（要等 effect 跑完才更新）⇒ 会闪一帧「上一个会话的面板状态」。
 *   ⇒ 这里直接 `stateBySessionId[sessionId]`，`activeSessionId` 只在调用方没给 id 时兜底。
 */

import { useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_SESSION_PANELS,
  getPanelStoreSnapshot,
  setActiveSession,
  subscribePanelStore,
  type PanelId,
  type SessionPanelState,
} from "./session-panel-store";

export interface SessionPanelsView {
  /** 实际生效的 session id（调用方没传 ⇒ 回落全局 `activeSessionId`；都没有 ⇒ null）。 */
  sessionId: string | null;
  /** 该 session 的面板状态（没碰过 ⇒ 稳定的默认态：两个面板都关着）。 */
  state: SessionPanelState;
  /** 面板宽度档位（全局偏好）。 */
  widePanels: Record<PanelId, boolean>;
}

/**
 * 订阅面板账本，返回**该 session** 那一份。
 *
 * ⚠️ 返回的 `state` 引用稳定（没被改过就是模块级常量 `DEFAULT_SESSION_PANELS`），
 *   不会因为每次渲染新建对象而把 `useSyncExternalStore` 打进无限重渲染。
 */
export function useSessionPanels(sessionId: string | null): SessionPanelsView {
  const snapshot = useSyncExternalStore(
    subscribePanelStore,
    getPanelStoreSnapshot,
    getPanelStoreSnapshot,
  );

  // 记全局兜底指针（幂等）—— 后续阶段把 Browser 迁进面板时，主进程 tab 桥需要一个
  // 「当前在看哪个 session」的全局读数。
  useEffect(() => {
    setActiveSession(sessionId);
  }, [sessionId]);

  const id = sessionId ?? snapshot.activeSessionId;
  const state = (id ? snapshot.stateBySessionId[id] : undefined) ?? DEFAULT_SESSION_PANELS;
  return { sessionId: id, state, widePanels: snapshot.widePanels };
}
