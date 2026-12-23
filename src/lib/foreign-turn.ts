// =========================================================================
// lib/foreign-turn.ts
//   ★ [T-451-pc · 2026-12-23] **「别的端发起的轮」的两个判据**（纯函数 · 零依赖）
//
// ---------------------------------------------------------------------------
// 这个文件解决什么
// ---------------------------------------------------------------------------
//   真机报障（PC 停在会话页时）：
//     · **服务端起轮**（后台任务回报 / agent_message / cron）
//     · **安卓端发起的用户轮**
//   ⇒ 消息顺序倒挂（用户气泡跑到助手气泡下面）/ 新回复接着上一条回复显示。
//
//   根因都在「常驻订阅（GET chat/subscribe）那条流」上：
//     ① 切轮（`claimPersistentFrame().switched`）时**只换 turnKey**，per-turn 的
//        渲染态（正文 / 阶段 / 事件累加器、计时、行 id 锚点）**没复位**
//        ⇒ 上一轮的残留漏给这一轮；
//     ② 切轮那一帧与复位在**同一个 tick** ⇒ React state 还没 flush
//        ⇒ 闭包里的「迟到帧闸」判据还是上一轮的 ⇒ **新轮第一帧正文被整帧吞掉**。
//
//   ⇒ 这里把两条判据抽成纯函数：
//     · `shouldResetSubscribedTurn` —— 这一轮要不要复位 per-turn 渲染态；
//     · `decideSubscribedFrameWrite`  —— 这一帧的正文要不要写（迟到帧闸 + 新轮首帧）。
//
//   ⚠️ 本文件**不许** import React / api / 任何有副作用的模块 ⇒ `node --test` 直接跑。
// =========================================================================

import { decideLateFrame } from "./sse/late-frame";

/**
 * `shouldResetSubscribedTurn` 的输入。
 */
export interface SubscribedTurnResetInput {
  /** 常驻订阅刚认领到的轮次身份（没有 ⇒ 不复位）。 */
  turnKey: string | null | undefined;
  /**
   * **本端发起过**的轮次身份集合（`ownTurnKeysRef`，内存态）。
   *
   * ⚠️ 判据**只有这一条**够用：常驻订阅里「本端轮」= 本端 `POST /chat/stream`
   *   拿到的那一个 turnKey。老口径里的 `ownTurnSessionIdRef === chatId` 是
   *   **会话级**归属（一次发送后一直为真，常驻模式还不进 finally 复位）
   *   ⇒ 会把服务端起轮 / 安卓发起轮误判成「本端轮」⇒ 不复位 ⇒ 倒挂照旧。
   */
  ownTurnKeys: ReadonlySet<string> | null | undefined;
  /**
   * **本端还有一轮在飞**（本端轮的行还在、终态帧还没到）。
   *
   * ⚠️ 断线重连 / T-447 重建订阅时服务端会按游标**回放**，旧轮的帧可能先到
   *   ⇒ 切到旧 turnKey ⇒ 此时**不许**把本端在飞的那一行清掉
   *   （已渲染的正文回放补不回来）。
   */
  ownTurnInFlight?: boolean;
}

/**
 * `shouldResetSubscribedTurn` —— 常驻订阅切到一轮**新轮**时，要不要复位 per-turn 渲染态。
 *
 * 规则（口径与安卓 `SsePipeline.bindPersistentTurn` 一致）：
 *   ① 这一轮是**本端发起**的（turnKey 在 `ownTurnKeys` 里）⇒ **不复位**
 *      （本端轮由 `startStream` 复位过 ⇒ 行为逐字不变）；
 *   ② 本端还有一轮在飞（回放旧轮帧）⇒ **不复位**（别把在飞的那一行清掉）；
 *   ③ 其余（服务端起轮 / 安卓发起轮 / 老服务端无 turnKey）⇒ **复位**。
 *
 * @returns true = 复位 per-turn 渲染态（正文 / 阶段 / 事件累加器、计时、行 id 锚点）。
 */
export function shouldResetSubscribedTurn(
  input: SubscribedTurnResetInput,
): boolean {
  const turnKey = typeof input.turnKey === "string" ? input.turnKey.trim() : "";
  if (!turnKey) return false;
  const own = input.ownTurnKeys;
  if (own && own.has(turnKey)) return false;
  if (input.ownTurnInFlight === true) return false;
  return true;
}

/**
 * `decideSubscribedFrameWrite` 的输入。
 */
export interface SubscribedFrameWriteInput {
  /**
   * 这一帧是不是「常驻订阅刚切到新轮的那一帧」。
   *
   * 切轮与该帧处理在**同一个 tick** ⇒ React state 还没 flush ⇒ 闭包里的
   * `streaming` / `finishedAt` 还是上一轮的 ⇒ 迟到帧闸会整帧吞掉新轮正文。
   */
  freshTurn: boolean;
  /** 当前行是否仍在流式中（`streamingAssistantId && !stalled`）。 */
  streaming: boolean;
  /** 当前行的收尾时刻（`null` = 还没收尾）。 */
  finishedAt: number | null | undefined;
}

/**
 * `decideSubscribedFrameWrite` —— 常驻订阅这一帧的**正文**要不要写。
 *
 *   ① `freshTurn`（刚切轮的那一帧）⇒ **写**（不许被上一轮的收尾态吞掉）；
 *   ② 其余 ⇒ 走共享层的迟到帧闸（`decideLateFrame`，PC / web 同款口径）。
 *
 * ⚠️ 只判**正文**；终态帧的收尾永远照做（见 `late-frame.ts` 的说明）。
 */
export function decideSubscribedFrameWrite(
  input: SubscribedFrameWriteInput,
  frameIsTerminal: boolean,
): { writeContent: boolean } {
  if (input.freshTurn) return { writeContent: true };
  return decideLateFrame(
    { streaming: input.streaming, finishedAt: input.finishedAt ?? null },
    frameIsTerminal,
  );
}
