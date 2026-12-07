// =========================================================================
// lib/sse/start-timeout.ts
//   ★ [PC-20261207-17] **启动看门狗**（对齐安卓 `SsePipeline.armStartTimeoutJob`）
//
// ---------------------------------------------------------------------------
// 与「静默看门狗」的区别（两者是**两件不同的事**，不能合并）
// ---------------------------------------------------------------------------
//   · **静默看门狗**（已有，`sse-reconnect.ts` 的 `createSseWatchdog`）：
//       管「流跑到一半不出声了」⇒ 分级 15/30/60/120s，最后一档才判死。
//       它刻意宽容，因为「模型在想很久」是正常的。
//
//   · **启动看门狗**（本文件）：
//       管「建连之后**一个字节都没收到**」⇒ 阈值 30s，**远短于静默判死**。
//       理由：连上了却一点动静都没有，几乎一定是网络层/反代/服务端建连出了问题，
//       继续等 120s 只是让用户白等。
//
//   安卓是两条独立的定时器（`armStartTimeoutJob` :1973 与静默 watcher :2448），
//   PC 之前只有后者 ⇒ 建连卡死要等 120s。
//
// ---------------------------------------------------------------------------
// 三道闸门（安卓同款，缺一不可）
// ---------------------------------------------------------------------------
//   ① 有 attempt 在飞（`attemptInFlight`）—— 退避等待期间不算；
//   ② 这把定时器还是**当前 attempt** 的（`attemptSeqIsCurrent`）——
//      上一 attempt 的定时器晚到时不许误杀新 attempt；
//   ③ 本次 attempt **一个字节都没收到**（`attemptActivityMs < attemptStartMs`）——
//      用 **per-attempt** 的活动时间戳，不是全局的 `lastEventAt`。
//      ⚠️ 用全局的会把「上一次 attempt 收到的数据」算进这一次 ⇒ 启动超时永远判不出来。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import。
// =========================================================================

/** 启动超时阈值（ms）—— 对齐安卓 `startTimeoutMs`。 */
export const DEFAULT_START_TIMEOUT_MS = 30_000;

export interface StartTimeoutInput {
  /** 本次 attempt 是否仍在飞（退避等待期间为 false）。 */
  attemptInFlight: boolean;
  /** 这把定时器对应的 attempt 序号是否还是当前序号。 */
  attemptSeqIsCurrent: boolean;
  /** 本次 attempt 的启动时刻（ms）。 */
  attemptStartMs: number;
  /** 本次 attempt **收到最后一个字节**的时刻（ms）；一次都没收到 ⇒ 0 或 < attemptStartMs。 */
  attemptActivityMs: number;
  /** 当前时刻（ms）。 */
  nowMs: number;
  /** 阈值（ms），默认 30s。 */
  timeoutMs?: number;
}

/**
 * 这一次 attempt 是否该判「启动超时」。
 *
 * @returns true ⇒ 应当收网（与安卓 `canJudgeStartTimeout` 同口径）
 */
export function shouldJudgeStartTimeout(input: StartTimeoutInput): boolean {
  const {
    attemptInFlight,
    attemptSeqIsCurrent,
    attemptStartMs,
    attemptActivityMs,
    nowMs,
    timeoutMs = DEFAULT_START_TIMEOUT_MS,
  } = input;

  // ① 没有 attempt 在飞（退避中 / 已结束）⇒ 不判
  if (!attemptInFlight) return false;
  // ② 定时器属于旧 attempt ⇒ 不判（否则会误杀新 attempt）
  if (!attemptSeqIsCurrent) return false;
  // ③ 本次 attempt **已经收到过**东西 ⇒ 交给静默看门狗管，这里不判
  //    ⚠️ `attemptActivityMs > attemptStartMs` 就说明收到过
  if (attemptActivityMs > attemptStartMs) return false;

  // 三项都满足 ⇒ 看是否超时
  const elapsed = nowMs - attemptStartMs;
  if (!Number.isFinite(elapsed)) return false;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_START_TIMEOUT_MS;
  return elapsed >= limit;
}
