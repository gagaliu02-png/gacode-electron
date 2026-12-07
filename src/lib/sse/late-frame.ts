// =========================================================================
// lib/sse/late-frame.ts
//   ★ [PC-20261207-19] **迟到帧闸 + 终态优先**（对齐安卓 `shouldDropLateFrame`
//   / `decideLateFrame`，T-036 · 2026-11-18）
//
// ---------------------------------------------------------------------------
// 这道闸防什么
// ---------------------------------------------------------------------------
//   「用户点了停止 / 这一轮已经被服务端取消」之后，网络上还可能有**在途的内容帧**
//   晚到。如果照常写进气泡 ⇒ 用户看到**停止之后气泡还在冒字** ⇒ 像是停止没生效。
//
//   判据（安卓同款）：**这一行已经收尾了**（`!streaming && finishedAt != null`）
//   ⇒ 迟到帧的**正文不许写**。
//
// ---------------------------------------------------------------------------
// 为什么不能「整帧丢掉」（这是安卓踩过的坑，T-036）
// ---------------------------------------------------------------------------
//   如果连**收尾**也一起挡掉，会出现这种情况：
//
//     服务端立刻取消某一轮 ⇒ 那一行**永远等不到终态帧**（终态帧就是被挡住的那一帧）
//     ⇒ `finishedAt` 永远 NULL ⇒ 端侧推导出 `streaming = true`
//     ⇒ **空气泡（0 字）+ 停止键常亮 + 点了反复**
//
//   真机现场（安卓 session 1035 · 07:25:34）：
//     `[SSE-LATE-DROP] … CANCELLED_BY_SERVER assistantId=neg--587571156 contentLen=0`
//
//   ⇒ 所以一帧要拆成**两件事**分别判：
//     · **内容**：迟到帧一律不写；
//     · **收尾**：终态帧**一律执行**（⛔ 但只改终态字段，绝不动正文）。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import。
// =========================================================================

/** 参与迟到帧判定的最小行形状。 */
export interface LateFrameRow {
  /** 是否仍在流式中。 */
  streaming: boolean;
  /** 收尾时刻；`null` = 还没收尾。 */
  finishedAt: number | null | undefined;
}

/**
 * 这一行**是否已收尾**（= 该挡迟到帧的正文）。
 *
 * 与安卓 `shouldDropLateFrame` 逐字同口径：`!streaming && finishedAt != null`。
 *
 * ⚠️ 两个条件缺一不可：
 *   · 只看 `finishedAt` ⇒ 还在跑但已有旧时间戳的行会被误挡；
 *   · 只看 `!streaming` ⇒ 终态帧已经清了 streaming 但时间戳还没落时，
 *     紧随其后的迟到帧会被放进来。
 */
export function shouldDropLateFrame(row: LateFrameRow | null | undefined): boolean {
  if (!row || typeof row !== "object") return false;
  return row.streaming === false && row.finishedAt != null;
}

/** 一帧落到「已经收尾的行」上时，内容与收尾分别怎么办。 */
export interface LateFrameDecision {
  /** 内容要不要写（写 ⇒ 可能把正文拼进气泡）。 */
  writeContent: boolean;
  /** 收尾要不要执行（执行 ⇒ 落 `finishedAt` / 置 `streaming=false`）。 */
  finalize: boolean;
}

/**
 * 一帧落到某一行上时，**内容**与**收尾**分别怎么办。
 *
 * 与安卓 `decideLateFrame` 逐字同口径：
 *   · `writeContent = !dropped` —— 迟到帧不写正文；
 *   · `finalize = frameIsTerminal || !dropped` —— 终态帧一律收尾。
 *
 * @param row 这一行当前的样子
 * @param frameIsTerminal 这一帧是不是终态帧（done + messageId / cancelled / error / terminalReason）
 */
export function decideLateFrame(
  row: LateFrameRow | null | undefined,
  frameIsTerminal: boolean,
): LateFrameDecision {
  const dropped = shouldDropLateFrame(row);
  return {
    writeContent: !dropped,
    // ⛔ 非终态帧且未收尾 ⇒ finalize=false（否则「内容帧被当终态」会提前收掉在跑的轮次）
    finalize: frameIsTerminal || !dropped,
  };
}
