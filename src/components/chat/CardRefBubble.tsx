/**
 * components/chat/CardRefBubble.tsx — 会话里「交给 Cody 的卡片」的**只读渲染**
 *
 * ============================================================================
 * 为什么需要它
 * ============================================================================
 *
 * 用户原话（安卓侧设计依据）：
 *   「把 Cody Today 里的样式搬到 user 发的消息里，只不过真实的上下文其实只是
 *     任务 ID，不过前端渲染的时候渲染的是完整的卡片内容」
 *
 * 服务端在 inbox 投递时把卡片 id 写进 user 行 `metadata.card_ref`
 * （如 `ml:<acct>:<uid>` / `st:holdings`），**卡片内容不在消息里**。
 * ⇒ 端侧按 id 查 `GET /assistant/events` 的缓存（见 `lib/card-ref.ts`），
 *   命中就渲染成**跟 Cody Today 聚合页同款**的卡片。
 *
 * ============================================================================
 * 为什么是「只读版」而不是直接复用 CodyToday 的 CodyEventCard
 * ============================================================================
 *
 * 两个场景的**语义不同**：
 *   · 聚合页（`routes/CodyToday.tsx`）：这是「待办中心」⇒ 卡片要能点进详情、
 *     能多选、能滑动删除、能「交给我的 Cody」、能原地审批。
 *   · 会话里（本文件）：这是**历史记录里的一条转交回执** ⇒ 用户已经在对话上下文里，
 *     动作入口属于聚合页，这里**只负责把那张卡长什么样还原出来**。
 *
 * 强行复用会把多选/滑动/审批按钮带进对话流（那些操作在会话里没有上下文支撑），
 * 反而更乱。⇒ 抽一个只读版：**视觉同源、动作收敛**。
 *
 * ⚠️ 视觉 token 与聚合页**保持一致**（圆角 26px / p-5 / 分类图标+分类文字 /
 *   21px 粗体标题 / 15px 摘要 / 语义色走 `cardAccent`）——
 *   用户要求的是「样式搬过来」，不是「再造一套」。
 *
 * ⚠️ 点击行为：**可点**（跳对应详情页 / 会话），与安卓一致
 *   （安卓命中卡片后 `CodyCardTarget.parse` 决定落点）。
 */

import { ChevronRightIcon } from "../ui/Glyphs";
import { cardAccent, accentTextClass } from "../../lib/cody-ui";
import { sourceLabel, stateLabel, cardTime } from "../../lib/cody-events";
import { CodySourceIcon } from "../cody/CodySourceIcon";
import type { CardRefEventLike } from "../../lib/card-ref";

export interface CardRefBubbleProps {
  /** 缓存里命中的那张卡。 */
  ev: CardRefEventLike;
  /** 点整张卡（跳详情 / 跳会话）；不传 ⇒ 卡片不可点（纯展示）。 */
  onClick?: () => void;
}

/**
 * 会话内的只读 Cody 卡片。
 *
 * ⛔ 这里的文案/字段**全部来自服务端写的事件**（`title` / `summary` /
 *   `resultSummary` / `source` / `createdAt`）—— 端侧**不合成正文**（契约 §4.2）。
 */
export function CardRefBubble({ ev, onClick }: CardRefBubbleProps) {
  const accent = cardAccent(ev.source);
  const accentCls = accentTextClass(accent);
  const interactive = typeof onClick === "function";

  const body = (
    <>
      {/* 分类行：图标 + 分类名 + 时间 */}
      <div className="flex items-center gap-1.5">
        <CodySourceIcon source={ev.source} />
        <span className={`text-sm font-semibold ${accentCls}`}>
          {sourceLabel(ev.source)}
        </span>
        <span className="flex-1" />
        <span className="text-xs text-fg-muted shrink-0">
          {cardTime(ev.createdAt)}
        </span>
      </div>

      {/* 标题 + 摘要 */}
      <h3 className="mt-3 text-[21px] font-bold leading-snug line-clamp-3">
        {ev.title}
      </h3>
      {ev.summary ? (
        <p className="mt-2 text-[15px] leading-6 text-fg-muted line-clamp-5">
          {ev.summary}
        </p>
      ) : null}

      {/* 结果摘要（Cody 处理结果首段）*/}
      {ev.resultSummary ? (
        <div className="mt-3 flex items-center gap-1.5 rounded-[14px] bg-bg-sunken px-3 py-2.5">
          <span className="text-2xl leading-none text-brand">“</span>
          <span className="flex-1 text-sm text-fg-muted">
            {ev.resultSummary}
          </span>
        </div>
      ) : null}

      {/* 底部：状态 + （可点时）下钻提示 */}
      <div className="mt-4 flex items-center gap-2">
        {ev.state ? (
          <span className={`flex-1 text-[13px] ${accentCls}`}>
            {stateLabel(ev.state)}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {interactive ? (
          <span className="inline-flex items-center gap-0.5 text-[13px] text-fg-muted">
            查看
            <ChevronRightIcon size={14} strokeWidth={1.6} />
          </span>
        ) : null}
      </div>
    </>
  );

  const shell = [
    "rounded-[26px] p-5 select-none text-left w-full",
    "bg-bg-elevated transition-colors duration-150",
  ].join(" ");

  if (!interactive) {
    return (
      <div data-testid="cody-card-ref" className={shell}>
        {body}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid="cody-card-ref"
      onClick={onClick}
      className={`${shell} hover:bg-bg-sunken`}
    >
      {body}
    </button>
  );
}
