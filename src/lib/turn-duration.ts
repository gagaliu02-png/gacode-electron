/**
 * lib/turn-duration.ts — 「本轮执行过程」时间行的**文案口径**（MiniMax Code 同款）。
 *
 * ## 为什么单独一个文件
 *
 *   2026-12-07 用户要求：PC 的思考行要「彻底学透」MiniMax —— 那一行**就是执行时间**
 *   （截图：「共执行 1 分 14 秒 ›」），而且「就算没有思考，格式也是保持统一的」。
 *   文案有四档 + 三种时长格式 + 一条隐藏判据，散在组件里迟早各写各的
 *   ⇒ 收成纯函数，组件只渲染，测试直接 import。
 *
 * ## 口径来源（MiniMax mcode 解包源码，逐条对齐）
 *
 *   `message.item.turn_process.processed_duration`   = "共执行 {{duration}}"（已结束）
 *   `message.item.turn_process.processing_duration`  = "已执行 {{duration}}"（进行中）
 *   `message.item.turn_process.processing`           = "执行中"（进行中、还没有可显示的耗时）
 *   `message.item.turn_process.worked`               = "已执行"（已结束、但没有耗时）
 *   `message.item.turn_process.duration_seconds`             = "{{seconds}} 秒"
 *   `message.item.turn_process.duration_minutes_seconds`     = "{{minutes}} 分 {{seconds}} 秒"
 *   `message.item.turn_process.duration_hours_minutes_seconds` = "{{hours}} 小时 {{minutes}} 分 {{seconds}} 秒"
 *   不足 1 秒 **且** 没有可展开内容 ⇒ 整行不渲染（`y < 1 && !content && !paused` → null）。
 *
 * ⚠️ 本文件是**纯函数、无依赖**：既给 `MessageBubble.tsx` 用，也给离线测试直接 import。
 */

/**
 * 秒 → MiniMax 同款时长文案。
 *
 *   74    → "1 分 14 秒"
 *   59    → "59 秒"
 *   3725  → "1 小时 2 分 5 秒"
 *
 * 非法值（NaN / Infinity / 负数）一律按 0 处理 —— 时间行宁可显示「0 秒」也不要「NaN 秒」。
 */
export function formatTurnDuration(totalSec: number): string {
  const sec = Number.isFinite(totalSec) ? Math.max(0, Math.floor(totalSec)) : 0;
  if (sec < 60) return `${sec} 秒`;
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  if (hours > 0) return `${hours} 小时 ${minutes} 分 ${seconds} 秒`;
  return `${minutes} 分 ${seconds} 秒`;
}

export interface TurnProcessLabelInput {
  /** 有没有可显示的耗时（服务端 `elapsedMs` 或本地 `startedAt`）。 */
  hasTiming: boolean;
  /** 这一轮还在跑（流式中、且没有 `finishedAt`）。 */
  isRunning: boolean;
  /** 已执行的秒数（服务端权威值优先，否则本地时钟）。 */
  elapsedSec: number;
}

/**
 * 时间行的那一行字。
 *
 *   已结束 + 有耗时  → "共执行 1 分 14 秒"
 *   进行中 + 有耗时  → "已执行 1 分 14 秒"
 *   不足 1 秒 / 没耗时 → 进行中 "执行中"，已结束 "已执行"（不给「共执行 0 秒」）
 */
export function turnProcessLabel(input: TurnProcessLabelInput): string {
  const { hasTiming, isRunning, elapsedSec } = input;
  if (hasTiming && elapsedSec >= 1) {
    return `${isRunning ? "已执行" : "共执行"} ${formatTurnDuration(elapsedSec)}`;
  }
  return isRunning ? "执行中" : "已执行";
}

export interface TurnProcessVisibilityInput {
  hasTiming: boolean;
  isRunning: boolean;
  elapsedSec: number;
  /** 有没有可展开内容（思考 / 工具）。 */
  expandable: boolean;
}

/**
 * 整行要不要**不渲染**。
 *
 * MiniMax 判据：`elapsed < 1s && 没有内容 && 没暂停` ⇒ null。
 *
 * ⚠️ 与 MiniMax 的**唯一**有意差异：**进行中**的行我们不隐藏。
 *   MiniMax 那一行自己订阅秒表，1 秒到点会重渲染、于是行自己冒出来；
 *   我们的秒表订阅被刻意下沉到行内的子组件（见 `MessageBubble` 的 `ExecutionTimerLive`，
 *   否则长会话里所有气泡每秒重渲染）⇒ 父层拿不到「跳到 1 秒」这个时刻，
 *   隐藏就会卡到下一帧才出现。所以进行中直接显示「执行中」。
 */
export function shouldHideTurnProcess(input: TurnProcessVisibilityInput): boolean {
  const { hasTiming, isRunning, elapsedSec, expandable } = input;
  if (isRunning) return false;
  return hasTiming && elapsedSec < 1 && !expandable;
}
