// =========================================================================
// lib/row-identity.ts
//   ★ [PC-20261207-12] **本地行的稳定 id**（对齐安卓 `stableOptimisticId`）
//
// ---------------------------------------------------------------------------
// 为什么需要（这是「终态后整块重新排版」的直接原因）
// ---------------------------------------------------------------------------
//   PC 原先的流式行 id 是：
//       function streamingId() { return `streaming-${Date.now()}-${Math.random()...}`; }
//
//   时间戳 + 随机数 ⇒ **每次起流都是新 id**。终态后服务端行以服务端裸 id
//   （api.ts mapHistoryRows: `String(m.id)`）进列表 ⇒ React 看到 key 变了 ⇒
//   **卸载旧子树 + 挂载新子树** ⇒
//   `MdMarkdown` 的 `cacheRef` 被销毁 ⇒ 全量重解析 ⇒ 用户看到「重新排版」。
//
//   安卓不是这样：它的行 id 是 `stableOptimisticId(sessionId, role, anchorTs)`
//   算出来的**纯函数结果**，从发消息那一刻到该行退休**全程不变**
//   （`YinianChatRepository.kt:1526`）。Compose 的 `key = { it.id }` 因此从不变化。
//
// ---------------------------------------------------------------------------
// 口径
// ---------------------------------------------------------------------------
//   · 输入只有 `(sessionId, role, anchorTs)` ⇒ 同一轮算多少次都得同一个 id；
//   · **锚点必须当场确定并存进 ref**，不能事后重算（`Date.now()` 每次都不同）；
//   · 前缀 `local-` 与服务端行 id（纯数字串）隔离（安卓用负数 vs 正数达到同样目的）。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import。
// =========================================================================

/** 本地行 id 前缀（与服务端行 id 隔离）。 */
export const LOCAL_ROW_PREFIX = "local-";

/**
 * 历史遗留常量 —— 当前 api.ts 的 mapHistoryRows 用的是服务端裸 id（`String(m.id)`），
 * 不再拼 `hist-` 前缀；本常量仅为旧引用/单测保留（无生产使用点）。
 */
export const SERVER_ROW_PREFIX = "hist-";

/**
 * 32 位 FNV-1a 哈希 → base36。比 `hashCode()` 短，且实现稳定（不依赖运行时）。
 */
function hash36(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    // FNV 质数 16777619，用移位避免 32 位溢出精度问题
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return h.toString(36);
}

/**
 * 本地行的稳定 id —— 对齐安卓 `stableOptimisticId`。
 *
 * @param sessionId 会话 id
 * @param role      `user` / `assistant`
 * @param anchorTs  锚点（毫秒）。取值见下面的 `anchorFor*`。
 * @returns 形如 `local-assistant-1733551234567-1a2b3c` 的稳定 id。
 *
 * ⚠️ 同一 `(sessionId, role, anchorTs)` **永远**得到同一个 id。
 *   若锚点被重算（用了新的 `Date.now()`），id 就会变 ⇒ 退回「卸载重建」的老问题。
 */
export function stableLocalRowId(
  sessionId: string,
  role: "user" | "assistant",
  anchorTs: number,
): string {
  const sid = typeof sessionId === "string" ? sessionId : "";
  const ts = Number.isFinite(anchorTs) ? Math.floor(anchorTs) : 0;
  const seed = `${sid}_${role}_${ts}`;
  return `${LOCAL_ROW_PREFIX}${role}-${ts}-${hash36(seed)}`;
}

/**
 * assistant 行的锚点 —— **必须严格晚于** 同一轮的 user 行锚点。
 *
 * 安卓同款（`ChatDetailViewModel.kt:3668` 的 `nowMs + 1L`）：
 * 保证排序时 user 行在 assistant 行前面（同一毫秒内也不会颠倒）。
 */
export function assistantAnchorAfter(userAnchorTs: number): number {
  const base = Number.isFinite(userAnchorTs) ? Math.floor(userAnchorTs) : 0;
  return base + 1;
}

/**
 * 这一行是不是**本地行**（而不是服务端行）。
 *
 * ⚠️ 用前缀判，不要用 `role` 或内容判 —— 前缀是唯一的身份标记。
 */
export function isLocalRowId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(LOCAL_ROW_PREFIX);
}

/**
 * 这个 id 是不是**旧的随机式流式行 id**（`streaming-<ts>-<rand>`）。
 *
 * 用途：迁移期兼容 —— 若发现列表里还有这种 id，说明有路径没改到，可据此告警。
 */
export function isLegacyStreamingId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith("streaming-");
}
