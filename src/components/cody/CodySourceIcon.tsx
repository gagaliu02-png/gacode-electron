/**
 * components/cody/CodySourceIcon.tsx — Cody 卡片的**分类图标**（按 source 选形与色）
 *
 * ============================================================================
 * 为什么抽出来
 * ============================================================================
 *
 * 同一套映射现在有**两个使用点**：
 *   · `routes/CodyToday.tsx`（聚合页）
 *   · `components/chat/CardRefBubble.tsx`（会话里转交的卡片）
 *
 * 用户要求「把 Cody Today 的样式搬到 user 发的消息里」⇒ 两边必须**视觉同源**。
 * 复制一份必然漂（改一处忘另一处）⇒ 抽成单一真源。
 *
 * ⚠️ 图标/配色口径逐字对齐安卓 `CodyEventCard`：
 *   · `cron` 完成态 → **绿**（语义「已完成」）
 *   · `cron_failed` → **红**（语义「出错了」）
 *   · 其余 → **品牌橙**
 *   ⛔ 品牌橙**不能**当成功色 —— 本项目 primary 深浅两套恒为品牌橙，
 *     拿来标「已完成」会跟其它卡片的橙色强调撞在一起，看不出「这是好的结果」。
 */

import {
  AlertTriangleIcon,
  BedtimeIcon,
  BotIcon,
  CalendarIcon,
  CircleCheckIcon,
  DocumentIcon,
  RunIcon,
  StockIcon,
} from "../ui/Glyphs";
import { cardAccent, accentTextClass } from "../../lib/cody-ui";

export interface CodySourceIconProps {
  /** 卡片来源（`CodyEvent.source`）。 */
  source: string;
  /** 图标尺寸（聚合页 20；会话内可按需调）。 */
  size?: number;
}

/**
 * 按来源选图标 + 语义色。
 *
 * 未知 source ⇒ 机器人图标 + 品牌橙（与服务端「认不出来源就用兜底档」同精神）。
 */
export function CodySourceIcon({ source, size = 20 }: CodySourceIconProps) {
  const cls = accentTextClass(cardAccent(source));
  switch (source) {
    case "schedule":
      return <CalendarIcon size={size} className={cls} />;
    case "morning":
    case "reply":
    case "email":
      return <DocumentIcon size={size} className={cls} />;
    case "cron":
      return <CircleCheckIcon size={size} className={cls} />;
    case "cron_failed":
      return <AlertTriangleIcon size={size} className={cls} />;
    case "stock":
      return <StockIcon size={size} className={cls} />;
    case "health_workout":
      return <RunIcon size={size} className={cls} />;
    case "health_sleep":
      return <BedtimeIcon size={size} className={cls} />;
    default:
      return <BotIcon size={size} className={cls} />;
  }
}
