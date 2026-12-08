/**
 * components/chat/panels/SessionPanelToggles.tsx —— **面板开合入口**（T-335-pc · 第一阶段）
 *
 * 挂在 ChatDetail header 右侧（标题和「+ 新建聊天」之间）。两个按钮分别开/合
 * 「工作区面板」与「侧边栏面板」，状态按 session 隔离（切会话不会串）。
 *
 * ⚠️ 本组件**自己订阅 store**，不通过 props 拿状态 ⇒ ChatDetail 那边不用加任何 hook，
 *    只多一行 JSX。
 */

import { togglePanel, type PanelId } from "../../../lib/session-panel-store";
import { useSessionPanels } from "../../../lib/use-session-panels";

const TOGGLES: ReadonlyArray<{ panelId: PanelId; label: string; testId: string }> = [
  {
    panelId: "workspace",
    label: "工作区",
    testId: "session-panel-toggle-workspace",
  },
  {
    panelId: "sidebar",
    label: "侧边栏",
    testId: "session-panel-toggle-sidebar",
  },
];

export interface SessionPanelTogglesProps {
  /** 当前会话 id（来自 `useParams()`）。 */
  sessionId: string | null;
}

export function SessionPanelToggles({ sessionId }: SessionPanelTogglesProps) {
  const { sessionId: sid, state } = useSessionPanels(sessionId);

  return (
    <div
      data-testid="session-panel-toggles"
      className="shrink-0 flex items-center gap-1"
    >
      {TOGGLES.map((t) => {
        const isOpen = state[t.panelId].isOpen;
        return (
          <button
            key={t.panelId}
            type="button"
            aria-pressed={isOpen}
            aria-label={`${isOpen ? "关闭" : "打开"}${t.label}面板`}
            data-testid={t.testId}
            onClick={() => togglePanel(sid, t.panelId)}
            className={[
              "h-8 px-2.5 rounded text-xs transition-colors duration-150",
              isOpen
                ? "bg-bg-elevated text-fg border border-border"
                : "text-fg-muted hover:text-fg hover:bg-bg-elevated",
            ].join(" ")}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}
