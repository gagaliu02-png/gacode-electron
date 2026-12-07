// =========================================================================
// lib/markdown/render-bucket.ts
//   ★ [PC-20261207-11] **Markdown 块切分的长度桶节流**（对齐安卓
//   `yinian-android/.../sse/StreamingTextRenderPolicy.kt`）
//
// ---------------------------------------------------------------------------
// 为什么需要（这是「流式期间内容持续微抖」的首要原因）
// ---------------------------------------------------------------------------
//   PC 现状 `renderer.tsx` 的 useMemo 依赖是 `[src, cutCodeBlocks]`，
//   而流式期间 `src` **每帧都变** ⇒ 每帧都重新切块。
//
//   块切分不是廉价操作，而且**块结构会翻转**：
//     · 半截表格（分隔行未到）先当 Text，分隔行补齐才变 Table；
//     · 未闭合围栏先当 Text，闭合后……（chat 场景仍在 Text 内，见下）；
//     · `---` 打到第 3 个 `-` 才变 HR。
//   ⇒ 每帧重切 = 块结构每帧可能变一次 = 视觉上持续微抖。
//
//   安卓不是这么做的：它把「块切分」挂在一个**长度桶号**上
//   （`MarkdownRichText.kt:180` 的 `remember(blockKey, cutCodeBlocks)`），
//   短文本逐字、长文本每 512 字才重切一次 ⇒ 块结构稳定。
//
// ---------------------------------------------------------------------------
// 口径（与安卓逐字一致）
// ---------------------------------------------------------------------------
//   · `n <= FULL_RENDER_CHARS`（4000）⇒ 桶号 = 精确长度 ⇒ 逐字更新
//     （短回复照旧"一个字一个字在动"，手感不牺牲）；
//   · `n > FULL_RENDER_CHARS` ⇒ 每 `RENDER_STEP_CHARS`（512）字才换一次桶。
//
//   ⚠️ 用 **长度** 而不是内容当 key：内容每帧都变，拿内容当 key 等于没节流。
//
// ---------------------------------------------------------------------------
// 终态必须强制全量重切一次（安卓同款）
// ---------------------------------------------------------------------------
//   流式期靠桶号复用旧块 ⇒ 表格/代码块可能**停在旧块上**。
//   ⇒ 终态那一帧传 `Int.MAX_VALUE`（等价的大数）当桶号 ⇒ remember 必然失效
//     ⇒ 用定稿正文重切一次 ⇒ 显示正确。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import。
// =========================================================================

/** 短文本阈值：≤ 此长度逐字更新（对齐安卓 `FULL_RENDER_CHARS`）。 */
export const FULL_RENDER_CHARS = 4000;

/** 长文本节流步长：每攒够 N 字符才重切一次块（对齐安卓 `RENDER_STEP_CHARS`）。 */
export const RENDER_STEP_CHARS = 512;

/** 终态强制重切用的哨兵桶号（对齐安卓传 `Int.MAX_VALUE` 的做法）。 */
export const FORCE_RENDER_BUCKET = Number.MAX_SAFE_INTEGER;

/**
 * 桶号 —— 给 `useMemo` / `remember` 当依赖用。
 *
 * @param text    当前正文（流式累积）
 * @param streaming 是否仍在流式中。
 *   · `true`  ⇒ 按长度分桶（节流）；
 *   · `false` ⇒ 返回 `FORCE_RENDER_BUCKET`（终态强制全量重切一次）。
 *
 * ⚠️ 非流式恒返回同一个哨兵值 ⇒ 若正文在终态之后又变了（reconcile / 历史刷新），
 *   光靠桶号**不会**触发重切。`renderer.tsx` 里必须把 `text` 也放进依赖，
 *   或者用「哨兵 + 内容长度」的组合。见该文件里的说明。
 */
export function renderBucketOf(text: string, streaming: boolean): number {
  if (!streaming) return FORCE_RENDER_BUCKET;
  const n = typeof text === "string" ? text.length : 0;
  return n <= FULL_RENDER_CHARS
    ? n
    : FULL_RENDER_CHARS + Math.floor((n - FULL_RENDER_CHARS) / RENDER_STEP_CHARS);
}
