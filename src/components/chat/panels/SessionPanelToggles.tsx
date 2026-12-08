/**
 * components/chat/panels/SessionPanelToggles.tsx —— **面板开合入口**（T-335-pc · 第一阶段）
 *
 * 挂在 ChatDetail header 右侧（标题和「+ 新建聊天」之间）。两个按钮分别开/合
 * 「工作区面板」与「侧边栏面板」，状态按 session 隔离（切会话不会串）。
 *
 * ⚠️ 本组件**自己订阅 store**，不通过 props 拿状态 ⇒ ChatDetail 那边不用加任何 hook，
 *    只多一行 JSX。
 *
 * [2026-12-07 · 视觉优化] 用户真机验收后提「这两个按钮好好优化一下」：
 *   1. 加前置图标 —— 纯文字看不出是「面板开关」，像两个普通标签。
 *   2. 激活态去掉 `border border-border` —— 粗描边方框显笨重、像被框住的异物；
 *      改为「淡背景 + 全对比文字」。两态的尺寸 / 圆角 / 字重 / 过渡完全一致，
 *      只差颜色与背景 ⇒ 切换时不跳动。
 *   3. 末尾加一条纯装饰竖分隔线（aria-hidden）—— 把「面板开关」与右侧
 *      「+ 新建聊天 / ⋮ 菜单」两组操作在视觉上分层。
 *   ⛔ data-testid ×3 / aria-pressed / aria-label / togglePanel 互斥语义全部不变。
 */

import { togglePanel, type PanelId } from "../../../lib/session-panel-store";
import { useSessionPanels } from "../../../lib/use-session-panels";
import { LayoutGridIcon, ListTodoIcon } from "../../ui/Glyphs";

const TOGGLES: ReadonlyArray<{
  panelId: PanelId;
  label: string;
  testId: string;
  /** 前置图标（Glyphs 里的现成导出，未新增图标）。 */
  Icon: typeof ListTodoIcon;
}> = [
  {
    panelId: "workspace",
    label: "工作区",
    testId: "session-panel-toggle-workspace",
    // 工作区面板放的是任务进度 ⇒ list-todo（方框勾 + 三条横线）。
    Icon: ListTodoIcon,
  },
  {
    panelId: "sidebar",
    label: "侧边栏",
    testId: "session-panel-toggle-sidebar",
    // 侧边栏当前是「浏览器 + 文件」两个 tab ⇒ layout-grid（中性「面板」感）。
    Icon: LayoutGridIcon,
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
        const { Icon } = t;
        return (
          <button
            key={t.panelId}
            type="button"
            aria-pressed={isOpen}
            aria-label={`${isOpen ? "关闭" : "打开"}${t.label}面板`}
            data-testid={t.testId}
            onClick={() => togglePanel(sid, t.panelId)}
            className={[
              // 两态共用：尺寸 / 圆角 / 字重 / 过渡完全一致 ⇒ 切换不跳动。
              "h-8 px-2.5 rounded text-xs transition-colors duration-150",
              // 图标在文字左侧，间距 gap-1.5 = 6px（同 Tabs 的图标↔文案口径）。
              "inline-flex items-center gap-1.5",
              // 只有颜色 / 背景随状态变；激活态**无 border**。
              isOpen
                ? "bg-bg-elevated text-fg"
                : "text-fg-muted hover:text-fg hover:bg-bg-elevated",
            ].join(" ")}
          >
            <Icon className="w-4 h-4 shrink-0" />
            {t.label}
          </button>
        );
      })}
      {/* 纯装饰竖分隔线：把「面板开关」与右侧「+ 新建聊天 / ⋮」分成两组。
          aria-hidden ⇒ 读屏不念；是 span 不是 button ⇒ 不占焦点、不进 tab 序。
          ml-1：容器 gap-1(4px) + ml-1(4px) = 分隔线左侧 8px；
          右侧是 ChatDetail header 自己的 gap-2(8px) ⇒ 左右各 8px 对称。 */}
      <span aria-hidden="true" className="ml-1 h-4 w-px bg-border" />
    </div>
  );
}
