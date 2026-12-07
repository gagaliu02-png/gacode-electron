// =========================================================================
// lib/thinking-render.ts
//   ★ [PC-20261207-08 · P0] **思考文本的渲染限量 + 节流**（对齐安卓
//   `yinian-android/app/src/main/java/com/yinian/app/sse/ThinkingRenderPolicy.kt`）
//
// ---------------------------------------------------------------------------
// 为什么要有它（安卓的现场数据，PC 同样成立）
// ---------------------------------------------------------------------------
//   安卓真机 ANR（2026-11-08，session 904）：
//     思考文本 **1.98 MB / 10,794 帧**，正文只有 3,577 字；
//     主线程栈一路走到 `Layout.getDesiredWidthWithLimit` —— **把每个段落都量一遍**；
//     单次测量 > 5 秒 ⇒ ANR 两次 ⇒ 进程被杀 ⇒ SSE 真断。
//
//   两个乘数：
//     ① **每帧重解析**（remember key 用了内容本身 ⇒ 每帧都重算）⇒ O(n²)；
//     ② **每帧重量测**（解析结果变了 ⇒ 布局重测整段）。
//
//   PC 这边 `ExecutionTimeline` 展开时把思考原文整段塞进 `<pre>`，
//   `whitespace-pre-wrap` 一样会触发整段排版 ⇒ 同一个病根（只是 JS 引擎更能扛）。
//   而且 PC 的 `phases` 流式期**每帧换引用** ⇒ 展开态每帧重渲染 `<pre>`。
//
// ---------------------------------------------------------------------------
// 两条策略（跟安卓逐条同款）
// ---------------------------------------------------------------------------
//   · `bucketOf`     —— **节流**：≤4096 字逐字更新（短思考照旧"逐字在动"），
//                       超过后每 4096 字才换一次"该显示哪段字"。
//   · `tailForRender`—— **限量**：只画**尾部** 8,000 字，前面给省略标记。
//                       留尾部不留头部：思考是流水，尾部 = 最近刚想出来的。
//
//   ⛔ **只限量"画出来的"，不限量"存着的"** —— 完整思考仍在服务端 `phases_json` 里，
//      `phases` 数组内容一个字都不动（跟 T-15「端侧只渲染不推算」不冲突：
//      那条讲的是**不改数据**，这里也不改数据）。
//
// ⛔ 本文件是**纯函数、零依赖** ⇒ 离线单测直接 import。
// =========================================================================

/**
 * 渲染上限（字符数）。
 *
 * 8,000 字符 ≈ 24 KB UTF-8 ⇒ 单次排版约 20ms 量级 ⇒ 安全。
 * （安卓现场 1.98 MB ⇒ 单次 > 5s ⇒ 必死。）
 */
export const MAX_RENDER_CHARS = 8000;

/** 节流步长（字符数）—— 超过上限后每攒够这么多才换一次显示段。 */
export const RENDER_STEP_CHARS = 4096;

/**
 * 桶号 —— 给 `useMemo` 当依赖用。
 *
 * · `n <= RENDER_STEP_CHARS` ⇒ 桶号 = 精确长度 ⇒ 逐字符变化（短思考逐字可见）；
 * · `n > RENDER_STEP_CHARS` ⇒ 桶号 = 步长 + floor(超出部分 / 步长) ⇒ 每步长才变一次。
 *
 * ⚠️ 用 `text.length` 而不是内容本身当 key：内容每帧都变，拿内容当 key 等于没节流。
 */
export function bucketOf(text: string): number {
  const n = typeof text === "string" ? text.length : 0;
  return n <= RENDER_STEP_CHARS
    ? n
    : RENDER_STEP_CHARS + Math.floor((n - RENDER_STEP_CHARS) / RENDER_STEP_CHARS);
}

/**
 * 限量后的显示文本 —— 只留尾部 `maxChars` 个字符，前面加一行省略标记。
 *
 * 未超限 ⇒ 原样返回（**同一个字符串引用**，不额外复制）。
 *
 * ⚠️ 省略标记里写明「完整内容见服务端」—— 用户看到的不该是"内容丢了"，
 *    而是"这里没有全画出来"。
 */
export function tailForRender(text: string, maxChars: number = MAX_RENDER_CHARS): string {
  const s = typeof text === "string" ? text : "";
  // ⚠️ 非正数 / 非有限值 ⇒ **退回默认上限**，不是「裁到 0 字」。
  //    裁到 0 字等于把思考整段吞掉 —— 那比"多画一点"糟得多。
  const limit =
    Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : MAX_RENDER_CHARS;
  if (s.length <= limit) return s;
  const dropped = s.length - limit;
  return `…（前 ${dropped} 字未显示，完整内容见服务端）\n${s.slice(-limit)}`;
}
