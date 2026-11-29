/**
 * components/cody/CodyEventCard.tsx — Cody 聚合页的单张卡片
 *
 * ## 形态（对齐安卓 `CodyAssistantScreen.kt` 的 CodyEventCard）
 *   [类型标签]                    [右上角常驻 ×]
 *   标题（未读加粗）
 *   摘要（两行截断）
 *   结果摘要（若有，浅色小字）
 *   ────────────────────────────
 *   [交给我的 Cody]  ← 仅 canHandoff 且未交过时显示
 *
 * ## 用户拍板（2026-11-29）
 *   删除交互 = **右上角常驻 ×**（不做悬停显示、不做右键菜单）。
 *   ⚠️ 点 × 不直接删 —— 冒到上层弹二次确认（与安卓「删除二次提醒」同口径）。
 *
 * ## 为什么 × 要 stopPropagation
 *   整张卡可点（跳转/进详情），× 在卡内 ⇒ 不拦事件会「点删除顺手把页面跳走」。
 */

import type { MouseEvent } from "react";
import { Card } from "../ui/Card";
import { Button } from "../ui/Button";
import { CloseIcon } from "../ui/Glyphs";
import {
  canShowHandoff,
  sourceLabel,
  type CodyEvent,
} from "../../lib/cody-events";

export interface CodyEventCardProps {
  event: CodyEvent;
  /** 已交给 Cody 的 id 集合（用于隐藏按钮 + 显示已交状态）。 */
  handedOffIds?: ReadonlySet<string>;
  /** 点卡片本体（跳转 / 进详情）。 */
  onOpen: (ev: CodyEvent) => void;
  /** 点右上角 ×（上层弹二次确认，这里只上报）。 */
  onRequestDelete: (ev: CodyEvent) => void;
  /** 点「交给我的 Cody」。 */
  onHandoff?: (ev: CodyEvent) => void;
  /** 交接请求进行中（禁用按钮防连点）。 */
  handoffPending?: boolean;
  /** 多选模式：显示勾选框，点卡片 = 切换选中。 */
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (ev: CodyEvent) => void;
}

/** 来源标签配色 —— 语义化 token，深浅色都跟主题走。 */
function sourceTone(source: string): string {
  switch (source) {
    case "cron_failed":
      return "text-danger";
    case "cron":
    case "schedule":
      return "text-fg-muted";
    case "email":
      return "text-brand";
    case "stock":
      return "text-brand";
    case "health_workout":
    case "health_sleep":
      return "text-success";
    case "morning":
    case "daily_brief":
      return "text-brand";
    case "reply":
      return "text-fg-muted";
    default:
      return "text-fg-muted";
  }
}

export function CodyEventCard({
  event,
  handedOffIds,
  onOpen,
  onRequestDelete,
  onHandoff,
  handoffPending = false,
  selectable = false,
  selected = false,
  onToggleSelect,
}: CodyEventCardProps) {
  const showHandoff = canShowHandoff(event, handedOffIds);
  const alreadyHandedOff =
    event.state === "handed_off" || handedOffIds?.has(event.id) === true;
  const unread = event.isRead === false;

  const handleCardClick = () => {
    if (selectable) {
      onToggleSelect?.(event);
      return;
    }
    onOpen(event);
  };

  const handleDelete = (e: MouseEvent) => {
    // ⚠️ 不拦就会「点删除顺手把卡片点开」
    e.stopPropagation();
    onRequestDelete(event);
  };

  const handleHandoff = (e: MouseEvent) => {
    e.stopPropagation();
    onHandoff?.(event);
  };

  return (
    <Card
      className={[
        "group relative cursor-pointer rounded-2xl border p-4 transition-colors",
        selected ? "border-brand bg-brand/10" : "border-border hover:bg-bg-elevated",
      ].join(" ")}
      onClick={handleCardClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCardClick();
        }
      }}
    >
      {/* 右上角常驻 ×（用户拍板） */}
      <button
        type="button"
        aria-label="删除这条"
        title="删除"
        className="absolute right-2 top-2 rounded-md p-1 text-fg-muted/60 hover:bg-bg-sunken hover:text-danger"
        onClick={handleDelete}
      >
        <CloseIcon size={14} strokeWidth={2} />
      </button>

      <div className="flex items-start gap-3 pr-6">
        {selectable ? (
          <span
            className={[
              "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border",
              selected ? "border-brand bg-brand text-white" : "border-border",
            ].join(" ")}
            aria-hidden
          >
            {selected ? "✓" : ""}
          </span>
        ) : null}

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className={["text-xs font-medium", sourceTone(event.source)].join(" ")}>
              {sourceLabel(event.source)}
            </span>
            {alreadyHandedOff ? (
              <span className="rounded bg-bg-sunken px-1.5 py-0.5 text-[10px] text-fg-muted">
                已交给我的 Cody
              </span>
            ) : null}
          </div>

          <div
            className={[
              "mt-1 truncate text-sm",
              unread ? "font-semibold text-fg" : "text-fg",
            ].join(" ")}
            title={event.title}
          >
            {event.title || "（无标题）"}
          </div>

          {event.summary ? (
            <div
              className="mt-1 line-clamp-2 text-xs leading-relaxed text-fg-muted"
              title={event.summary}
            >
              {event.summary}
            </div>
          ) : null}

          {event.resultSummary ? (
            <div className="mt-2 rounded bg-bg-sunken px-2 py-1 text-xs text-fg-muted">
              Cody：{event.resultSummary}
            </div>
          ) : null}
        </div>
      </div>

      {showHandoff && onHandoff ? (
        <div className="mt-3 flex justify-end">
          <Button
            variant="outline"
            size="sm"
            loading={handoffPending}
            onClick={handleHandoff}
          >
            交给我的 Cody
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
