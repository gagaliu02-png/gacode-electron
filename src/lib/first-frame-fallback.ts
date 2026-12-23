/**
 * lib/first-frame-fallback.ts —— 常驻订阅模式下「发消息后等首帧超时」的兜底判据
 *
 * ## 背景（T-447）
 *
 *   常驻订阅被一次网络瞬断判死后（旧口径 `MAX_RECONNECT=3` 且成功不清零），
 *   用户发消息后服务端建轮跑完落库，但端侧一帧都收不到 ⇒ 屏幕只剩「已执行 N 秒」。
 *
 *   ⇒ 发消息成功的 `FIRST_FRAME_FALLBACK_MS` 秒内一帧都没到 ⇒ 问服务端 `stream-state`：
 *     · 没在跑 ⇒ 这一轮已经结束 ⇒ 收表 + 清本地行 + 刷 history；
 *     · 还在跑 ⇒ 重建常驻订阅（bump `subscribeEpoch`，服务端按游标回放）+ 再武装一次；
 *     · 问不到（null）⇒ 再等等（有限次），不误杀；
 *     · 老路径的流正在跑这一轮 ⇒ 跳过（不许同一轮两条流）。
 *   · 触发次数达到 `FIRST_FRAME_FALLBACK_MAX_ARMS` 上限后不再继续（`give_up`）。
 *
 * ⛔ 本模块**零依赖**（纯函数）⇒ `node --test` 能直接跑。
 */

/** 发消息后等首帧的兜底超时（ms）。 */
export const FIRST_FRAME_FALLBACK_MS = 20_000;

/** 兜底看门狗最多触发几次（含首次；每次触发 = armsUsed +1）。 */
export const FIRST_FRAME_FALLBACK_MAX_ARMS = 3;

/** 兜底动作。 */
export type FirstFrameFallbackAction =
  /** 服务端说没在跑 ⇒ 这一轮已结束 ⇒ 收表 + 清本地行 + 刷 history。 */
  | "finished"
  /** 服务端说还在跑 ⇒ 重建常驻订阅 + 再武装一次。 */
  | "resubscribe"
  /** 服务端问不到（null）且还有名额 ⇒ 再武装一次。 */
  | "wait_again"
  /** 名额用尽 / 问不到 ⇒ 不再武装（只记日志）。 */
  | "give_up"
  /** 老路径的流正在跑这一轮 ⇒ 跳过（不许同一轮两条流）。 */
  | "skip_old_stream";

/** 只取决策需要的字段（`StreamState` 结构兼容）。 */
export interface FirstFrameServerState {
  running: boolean;
}

/**
 * decideFirstFrameFallback —— 首帧超时兜底决策（纯函数）。
 *
 * `armsUsed` = 本次等首帧期间看门狗**已触发**次数（首次触发传 1）。
 */
export function decideFirstFrameFallback(
  state: FirstFrameServerState | null,
  opts: { oldPathBusy: boolean; armsUsed: number; maxArms?: number },
): FirstFrameFallbackAction {
  if (opts.oldPathBusy) return "skip_old_stream";
  const maxArms = opts.maxArms ?? FIRST_FRAME_FALLBACK_MAX_ARMS;
  if (opts.armsUsed >= maxArms) return "give_up";
  if (state === null) return "wait_again";
  if (state.running) return "resubscribe";
  return "finished";
}
