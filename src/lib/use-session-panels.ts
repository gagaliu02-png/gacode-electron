/**
 * lib/use-session-panels.ts —— `session-panel-store` 的 **React 绑定**（T-335-pc · 第一阶段）
 *
 * ## 为什么单独一个文件
 *
 * `lib/session-panel-store.ts` 刻意不 import react（纯逻辑要能直接进 `node --test`）。
 * 这里是唯一把它接到 React 的地方：订阅 + 按 sessionId 取那一份状态 + 把「当前 session」
 * 记进全局兜底指针 + 面板宽度的**交互**（resize 重新 clamp / 拖拽手柄）。
 *
 * ## 读状态用调用方传的 sessionId，不是全局 `activeSessionId`
 *
 * ⚠️ 面板组件的 `sessionId` prop 来自 `useParams()` ⇒ ChatDetail 换会话时**下一帧**就变了。
 *   如果读全局 `activeSessionId`（要等 effect 跑完才更新）⇒ 会闪一帧「上一个会话的面板状态」。
 *   ⇒ 这里直接 `stateBySessionId[sessionId]`，`activeSessionId` 只在调用方没给 id 时兜底。
 *
 * ## 面板宽度（第二阶段 · 2026-12-07 用户反馈）
 *
 * 宽度是**全局偏好**（不按 session 分），账在 store 的 `panelWidths`：
 *   - `useSessionPanels` 返回的 `panelWidths` 已按**当前视口** clamp 过一遍
 *     （防窗口变窄后第一帧还按旧宽度画）；
 *   - 窗口 resize ⇒ `reclampPanelWidths` 落账（面板不许把聊天列挤没）；
 *   - 拖拽 / 双击 ⇒ `usePanelWidthDrag` 返回的 `handleProps` 直接铺在面板左边缘的手柄上。
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  DEFAULT_SESSION_PANELS,
  clampPanelWidth,
  currentViewportWidth,
  getPanelStoreSnapshot,
  reclampPanelWidths,
  resetPanelWidth,
  setActiveSession,
  setPanelWidth,
  subscribePanelStore,
  type PanelId,
  type SessionPanelState,
} from "./session-panel-store";
import { syncBrowserScopeForSession } from "./browser-tabs";

export interface SessionPanelsView {
  /** 实际生效的 session id（调用方没传 ⇒ 回落全局 `activeSessionId`；都没有 ⇒ null）。 */
  sessionId: string | null;
  /** 该 session 的面板状态（没碰过 ⇒ 稳定的默认态：两个面板都关着）。 */
  state: SessionPanelState;
  /** 面板宽度（px，全局偏好）—— **已按当前视口 clamp**。 */
  panelWidths: Record<PanelId, number>;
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

  /**
   * ★ [T-339-pc · 2026-12-08 用户拍板] **切 session ⇒ 销毁上一个 session 的浏览器作用域**。
   *
   * 生命周期规则（两句话，别写反）：
   *   - 侧边栏面板**关闭** ⇒ tab **保留**（`BrowserPane` 把清单存进 scope 账本，
   *     重开面板恢复原网页）；
   *   - **切到别的 session** ⇒ 销毁**旧 session** 的 scope（主进程销毁 BrowserView +
   *     渲染层账本清空）⇒ 切回来是空白，而不是把上一条会话挂掉的页面捡回来。
   *
   * ⚠️ 「上一次是哪个会话」记在**模块级**（`syncBrowserScopeForSession` 里），不是
   *   effect 里的 ref —— `ChatDetail` 会卸载重挂载（去 `/browser` 抽屉再回来），
   *   组件内的 ref 会跟着归零 ⇒ 就比不出「换了会话」了。
   * ⚠️ 这个 hook 有多个消费方（两个面板 + 入口按钮 + ChatDetail），各挂一次 effect
   *   也没关系 —— `syncBrowserScopeForSession` 幂等（同一个 sessionId 连续调不动手）。
   * ⚠️ 卸载时**不处理**（「面板关闭保留」那条规则）。
   */
  useEffect(() => {
    syncBrowserScopeForSession(sessionId);
  }, [sessionId]);

  // 窗口 resize ⇒ 把账本里的宽度重新 clamp 一遍（面板不许把聊天列挤没）。
  // ⚠️ 挂载时也校一次：账本是模块级的，可能留着「窗口更宽时」拖出来的宽度。
  // ⚠️ 多个消费方（两个面板 + header 开关）各挂一个监听也没关系 ——
  //   `reclampPanelWidths` 幂等，没变化就不写账、不广播。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => reclampPanelWidths(currentViewportWidth());
    window.addEventListener("resize", onResize);
    onResize();
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const id = sessionId ?? snapshot.activeSessionId;
  const state = (id ? snapshot.stateBySessionId[id] : undefined) ?? DEFAULT_SESSION_PANELS;

  // 读的时候再 clamp 一次（`setPanelWidth` 写账时已经 clamp 过，这里只防「视口变了、
  // resize 监听还没落账」的那一帧）。
  const viewportWidth = currentViewportWidth();
  const panelWidths = useMemo<Record<PanelId, number>>(
    () => ({
      workspace: clampPanelWidth(snapshot.panelWidths.workspace, viewportWidth),
      sidebar: clampPanelWidth(snapshot.panelWidths.sidebar, viewportWidth),
    }),
    [snapshot.panelWidths, viewportWidth],
  );

  return { sessionId: id, state, panelWidths };
}

// ===========================================================================
// 拖拽调宽（面板左边缘的手柄）
// ===========================================================================

export interface PanelWidthDragHandleProps {
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: (e: ReactMouseEvent<HTMLElement>) => void;
}

export interface PanelWidthDrag {
  /** 正在拖（手柄高亮 + 面板禁选中用）。 */
  dragging: boolean;
  /** 直接 `{...handleProps}` 铺到手柄元素上。 */
  handleProps: PanelWidthDragHandleProps;
}

/**
 * 面板左边缘拖拽手柄的交互（宽度 clamp 在 store 里，这里只负责「把位移翻译成 px」）。
 *
 * - `pointerdown` ⇒ `setPointerCapture`：拖出窗口 / 拖到别的元素上也不丢 `pointermove/up`。
 * - 面板在窗口**右侧** ⇒ 往左拖 = 变宽：`next = 起点宽 + (起点X − 当前X)`。
 * - 双击 ⇒ `resetPanelWidth`（回默认宽度）。
 * - ⚠️ 只认鼠标左键（`button === 0`）；不拦右键 / 中键。
 *
 * @param currentWidth 面板**当前渲染**的宽度（px）—— 拖拽起点用它。
 */
export function usePanelWidthDrag(
  panelId: PanelId,
  currentWidth: number,
): PanelWidthDrag {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    // ⚠️ 这里**不** `preventDefault()`：取消 pointerdown 会连带吃掉后续的兼容鼠标事件，
    //   双击（`dblclick`）的触发路径不该被拖拽逻辑影响。「拖出一片文本选中」改由 CSS 挡
    //   （手柄常驻 `select-none`，拖拽中整个面板再加 `select-none`）。
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startWidth: currentWidth };
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // 面板在窗口右侧 ⇒ 往左拖（clientX 变小）= 变宽。
    setPanelWidth(panelId, drag.startWidth + (drag.startX - e.clientX));
  };

  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return {
    dragging,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onDoubleClick: () => resetPanelWidth(panelId),
    },
  };
}
