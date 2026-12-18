// =========================================================================
// lib/turn-output.ts —— 「本轮有没有已产出内容」的判据（★ [T-402]）
// ---------------------------------------------------------------------------
// 为什么有这个文件
//
//   用户拍板 **A 口径**（2026-12-18 · PC T-402 / 安卓 T-401 同一口径）：
//     · 点「停止」时，本轮**什么都没产出** ⇒ **不建 / 不保留占位气泡**（不留空气泡）；
//     · 已有产出 ⇒ 照常保留（冻结已输出正文 + 「已停止」徽章）。
//
//   ⇒ 判据必须**一处**、且**能离线单测**。
//     原来判据散在 `ChatDetail.tsx` 的 `freezeLocalRow` 里（`hasMarkers` 那行）
//     ⇒ 只能靠「源码形状断言」守着 ⇒ 改错没人拦。
//
//   ## 判据覆盖什么
//
//     ① 正文（text）—— 空（只有空白字符也算空）⇒ 没产出；
//     ② 事件（richEvents）—— 工具 / 思考等富事件；
//     ③ 阶段（phases）—— 思考 / 工具时间线。
//
//   ⛔ 附件 / 交付物在 PC 端**不走独立字段**：交付物事件就落在 richEvents / phases 里
//     （见 `ChatDetail.tsx` 的 `filterDeletedDeliverableEvents` / `...Phases`）
//     ⇒ 上面 ②③ 已经覆盖 ⇒ 不用再单判（别在别处再写一份「附件判据」）。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import（`test/pc-t402-stop-placeholder.test.mjs`）。
// =========================================================================

/** 一轮「已产出内容」的探针（只认正文 / 事件 / 阶段三样）。 */
export interface TurnOutputProbe {
  /** 本轮正文（流式累计）。 */
  content?: string | null;
  /** 本轮富事件（工具 / 思考等）。 */
  richEvents?: readonly unknown[] | null;
  /** 本轮阶段（思考 / 工具时间线）。 */
  phases?: readonly unknown[] | null;
}

/**
 * hasTurnOutput —— 本轮**有没有已产出内容**。
 *
 *   判据（三条任一成立即算「有产出」）：
 *     ① 正文 `trim()` 后还有东西；
 *     ② 有富事件；
 *     ③ 有阶段。
 *
 *   ⚠️ 正文用 `trim()` 判 —— 只有空白字符的正文**不算产出**（渲染出来也是空气泡）。
 *   ⚠️ 与 `ChatDetail.freezeLocalRow` 里老闸 `if (!content && !hasMarkers) return;`
 *     的 `!content`（**不** trim）不同：那条老闸管的是「正常终态 / 空回复标记」，
 *     逐字不动；本函数只服务 A 口径（被停止这一轮）。
 */
export function hasTurnOutput(probe: TurnOutputProbe): boolean {
  const content = typeof probe.content === "string" ? probe.content : "";
  if (content.trim() !== "") return true;
  if ((probe.richEvents?.length ?? 0) > 0) return true;
  if ((probe.phases?.length ?? 0) > 0) return true;
  return false;
}

/**
 * shouldDropEmptyCancelledTurn —— **被停止 / 被取消**这一轮，要不要丢掉占位气泡。
 *
 *   A 口径（用户拍板 2026-12-18）：
 *     · 本轮被取消（`reason === "cancelled"`）**且**什么都没产出 ⇒ **true**
 *       ⇒ 端侧**不建冻结行**、清掉本地流式行 ⇒ 屏幕上不留空气泡；
 *     · 本轮被取消但**有**产出 ⇒ **false** ⇒ 照常冻结正文 + 「已停止」徽章；
 *     · 本轮**不是**被取消（正常终态 done / 天眼 / 出错）⇒ **false**
 *       ⇒ 正常终态路径逐字不变（「本轮没有内容」「未收到服务端回复」等标记照旧）。
 *
 *   ⚠️ 只判「被取消」这一轮 —— 别把它扩成「所有终态都清空气泡」，
 *     那样会把「空回复提示」「接不回来提示」一起干掉（T-399 的功能）。
 *
 *   @param reason 本轮终态分类（`cancelled` = 被停止 / 被取消）
 */
export function shouldDropEmptyCancelledTurn(input: TurnOutputProbe & {
  reason?: string | null;
}): boolean {
  if (input.reason !== "cancelled") return false;
  return !hasTurnOutput(input);
}
