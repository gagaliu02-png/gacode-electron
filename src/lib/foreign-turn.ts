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
import { turnBaseKeyOf } from "./optimistic-merge";

// =========================================================================
// ★ [T-451-pc · 2026-12-24 · PM 复审 M1/M2] **轮次身份比较必须按「基键」**
// ---------------------------------------------------------------------------
// 同一轮的 turnKey 有两种形态：
//   · **基键** `tk_xxx`      —— 服务端给的轮次身份（建轮应答 / `x-turn-key` 头 /
//                               `user_row_created` 事件 / 常驻流帧顶层）；
//   · **段锚点** `tk_xxx#N`  —— 同一轮被补充切开后的段号（T-144），端侧
//                               `applySupplementBoundary` 会把 `streamingTurnKeyRef`
//                               改成 `base#N`。
//
// ⇒ 拿**基键**去和**段锚点**比全等 ⇒ 恒不相等 ⇒
//     · 本端轮被判成「别端轮」⇒ 乐观 user 行不转正（倒挂回归，T-426 的场景）；
//     · 本端在飞的轮被判成「不在飞」⇒ 回放旧轮帧时误复位（丢掉已渲染正文）；
//     · 别端轮的 cid 查不到 ⇒ assistant 定位不到本轮 user 行。
//
// ⇒ 下面三个判据统一按**基键**比较（基键规则只有一份：`optimistic-merge.ts`
//   的 `turnBaseKeyOf`，与共享层 `parseTurnSegment().base` 同口径）。
// =========================================================================

/**
 * `turnIdentityOf` —— 取一个 turnKey 的**轮次身份**（基键）。
 *
 * @returns 基键（`tk_xxx#N` ⇒ `tk_xxx`）；没有 / 非法 ⇒ null。
 */
export function turnIdentityOf(
  turnKey: string | null | undefined,
): string | null {
  if (typeof turnKey !== "string") return null;
  const t = turnKey.trim();
  if (!t) return null;
  return turnBaseKeyOf(t);
}

/**
 * `setHasTurnIdentity` —— 一个 turnKey 集合里有没有「这一轮」。
 *
 *   · 原值命中 ⇒ true；
 *   · **基键**命中 ⇒ true（段锚点 `tk#2` 也能认到集合里的 `tk`）。
 */
export function setHasTurnIdentity(
  turnKeys: ReadonlySet<string> | null | undefined,
  turnKey: string | null | undefined,
): boolean {
  if (!turnKeys || turnKeys.size === 0) return false;
  if (typeof turnKey !== "string") return false;
  const t = turnKey.trim();
  if (!t) return false;
  if (turnKeys.has(t)) return true;
  const base = turnIdentityOf(t);
  return !!base && turnKeys.has(base);
}

/**
 * `sameTurnIdentity` —— 两个 turnKey 是不是**同一轮**（基键口径）。
 *
 *   · 两边都空 ⇒ false；
 *   · 原值相等 ⇒ true；
 *   · 基键相等 ⇒ true（`tk#2` ≡ `tk`）。
 */
export function sameTurnIdentity(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const ta = typeof a === "string" ? a.trim() : "";
  const tb = typeof b === "string" ? b.trim() : "";
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const ba = turnIdentityOf(ta);
  const bb = turnIdentityOf(tb);
  return !!ba && !!bb && ba === bb;
}

/**
 * `findTurnCid` —— 在「轮次 → user 行 cid」表里查**这一轮**的 cid。
 *
 *   · 原值命中 ⇒ 用它；
 *   · **基键**命中 ⇒ 用它（段锚点 `tk#2` 也能查到基键 `tk` 记的那一条）。
 */
export function findTurnCid(
  table: ReadonlyMap<string, string> | null | undefined,
  turnKey: string | null | undefined,
): string | null {
  if (!table || table.size === 0) return null;
  if (typeof turnKey !== "string") return null;
  const t = turnKey.trim();
  if (!t) return null;
  const direct = table.get(t);
  if (direct) return direct;
  const base = turnIdentityOf(t);
  return base ? table.get(base) ?? null : null;
}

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
  // ★ [T-451-pc · M1/M2] 集合命中按**基键**判（帧带 `tk#N` 段锚点时也能认到本端轮）。
  if (setHasTurnIdentity(input.ownTurnKeys, turnKey)) return false;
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
