// =========================================================================
// lib/dedupe-by-id.ts
//   ★ [PC-20261207-08 · P0] **同 id 只留一条** —— 列表身份的最后一道闸
//   （对齐安卓 `MessageMerger.dedupeByIdKeepingRicher`）
//
// ---------------------------------------------------------------------------
// 为什么需要它（安卓真机崩溃实证，PC 上是同一个根因的温和版）
// ---------------------------------------------------------------------------
//   安卓真机 session 960（2284 版）：
//     `IllegalArgumentException: Key "supplement:8" was already used.`
//     ⇒ Compose LazyColumn 的 key 唯一性是**硬约束** ⇒ **App 崩**。
//
//   PC 用的 React：重复 key **只警告不崩** —— 但会**渲染出两条气泡**
//   （React 不合并，它只抱怨）。用户看到的就是「同一条消息出现两遍」。
//
//   根因是同一个：**上面各层归并各按各的口径判重**（正文 / client_msg_id /
//   turnKey / inbox_id）。只要两边的口径对不上，同一条就会漏过去。
//   ⇒ 这里做一道**与判据无关**的兜底：同 id 必留一条。
//
// ---------------------------------------------------------------------------
// 留哪一条
// ---------------------------------------------------------------------------
//   保留**信息更全**的那条，并把另一条独有的字段回填进去 ⇒ 一份信息都不丢：
//     1. 正文更长者优先（e28e725「停止时正文不丢」同款口径）；
//     2. 其次「有正文」优先于空正文；
//     3. 全平手时**先到的那条赢**（first-wins，不改变既有行为）。
//
//   ⚠️ 只动**id 重复**的行 ⇒ 老行为逐字不变。
//
// ⛔ 纯函数、零依赖 ⇒ 离线单测直接 import。
// =========================================================================

/** 参与去重的最小行形状（历史行 / 乐观行 / 切开段 / 流式行都满足）。 */
export interface DedupeRow {
  id: string;
  content?: string;
  /** 可选的「完整性」加权项——存在且有值者优先。 */
  turnKey?: string | null;
  clientMsgId?: string | null;
  inboxId?: string | null;
}

/** `candidate` 是不是比 `current` 更完整（口径见文件头）。 */
function isMoreComplete<T extends DedupeRow>(candidate: T, current: T): boolean {
  const cText = typeof candidate.content === "string" ? candidate.content : "";
  const kText = typeof current.content === "string" ? current.content : "";
  if (cText.length !== kText.length) return cText.length > kText.length;
  if ((cText.length > 0) !== (kText.length > 0)) return cText.length > 0;
  // 有身份者优先（身份是"这条是真行"的证据）。
  const cId = !!(candidate.turnKey || candidate.clientMsgId || candidate.inboxId);
  const kId = !!(current.turnKey || current.clientMsgId || current.inboxId);
  if (cId !== kId) return cId;
  return false;
}

/**
 * 把两份同 id 的行合成一条：**以更完整的那条为底**，另一条独有的字段补进来。
 *
 * 只补「空则取另一份」的字段（⛔ 不覆盖已有的非空值 —— 覆盖就会让内容倒退）。
 */
function mergeSameId<T extends DedupeRow>(a: T, b: T): T {
  const winner = isMoreComplete(b, a) ? b : a;
  const loser = winner === a ? b : a;
  const out: Record<string, unknown> = { ...(winner as Record<string, unknown>) };
  for (const [k, v] of Object.entries(loser as Record<string, unknown>)) {
    const cur = out[k];
    const curEmpty = cur == null || (typeof cur === "string" && cur === "");
    const vEmpty = v == null || (typeof v === "string" && v === "");
    if (curEmpty && !vEmpty) out[k] = v;
  }
  // 正文取更长的那份（两份都可能只有一半 —— 服务端增量落库就是这么来的）。
  const wText = typeof winner.content === "string" ? winner.content : "";
  const lText = typeof loser.content === "string" ? loser.content : "";
  if (lText.length > wText.length) out.content = lText;
  return out as T;
}

/**
 * 同 id 只留一条。
 *
 * @param rows 已经排好序的列表（顺序**逐字保留**：去重只在原位合并，不重排）
 * @returns 新数组；没有重复时**原样返回入参**（同一引用 ⇒ 上层 memo 不会白失效）
 */
export function dedupeByIdKeepingRicher<T extends DedupeRow>(
  rows: readonly T[],
): readonly T[] {
  if (!Array.isArray(rows) || rows.length < 2) return rows;
  const indexById = new Map<string, number>();
  const out: T[] = [];
  let changed = false;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const id = typeof row.id === "string" ? row.id : "";
    const at = id ? indexById.get(id) : undefined;
    if (at === undefined) {
      if (id) indexById.set(id, out.length);
      out.push(row);
      continue;
    }
    // 同 id ⇒ 原位合并（位置保留第一次出现的地方 ⇒ 顺序稳定）。
    out[at] = mergeSameId(out[at], row);
    changed = true;
  }
  return changed ? out : rows;
}
