// =========================================================================
// src/lib/history-diff.ts
//   ★ [T-416-pc] history 增量合并层（纯函数 + 零副作用 import）
//
// ---------------------------------------------------------------------------
// 为什么需要
// ---------------------------------------------------------------------------
//   异常降级路径（attach_failed / 断流 / 取消 / 撤回等）仍然必须刷 history，
//   但 React Query 每刷一次，服务端历史都会被重新 map 成全新对象 ⇒
//   即使正文一字未变，全部气泡都会重渲染 ⇒ 排版跳动。
//
//   ⇒ 这里在 map 之前逐条比对：**身份相同且签名相同 ⇒ 直接复用上一版对象引用**；
//     只有真变化的行才替换为新对象。React 的引用相等让 memo 的气泡真正跳过重渲染。
//
//   ⚠️ 判据只认身份（`mergeKeyOf` + `serverId`），绝不拿正文去猜身份。
//     本文件不许 import React / api / 任何有副作用的模块 —— `node --test` 可直接加载。
// =========================================================================

import { mergeKeyOf, type MergeableRow } from "./optimistic-merge";
import type { ChatMessage } from "./api";

/** `historyQuery.data.messages` 的形状 —— 服务端行字段 + 本地模型可能带的真 id。 */
export type HistoryRow = Pick<ChatMessage, "id" | "role" | "content"> &
  Partial<ChatMessage> & {
    serverId?: string | null;
  };

export interface HistoryDiffResult<T extends HistoryRow = HistoryRow> {
  /** 合并后的历史数组：未变行复用 `prev` 的旧对象引用，变化行用 `next` 的新对象。 */
  messages: T[];
  /** 发生变化的身份（`mergeKeyOf` 或 `serverId`）；没有身份的行用 `id:`。 */
  changedIds: string[];
}

/**
 * 参与内容签名的字段（施工图改动 3 的口径）。
 * ★ [T-423-pc] 线 B 加入 `segments`：段变化（服务端首次落库/补全骨架）⇒ 换对象，
 *   否则会复用旧模型、交错视图永远拿不到新段。只签「形状摘要」（kind + 文本长度 +
 *   引用下标），不整段复制 content 文本 —— 长消息也能 O(段数) 算完。
 */
function signatureOf(row: HistoryRow): string {
  const len = (v: unknown): number => (Array.isArray(v) ? v.length : -1);
  const segs = Array.isArray(row.segments)
    ? row.segments.map((s) => [
        s.kind,
        typeof s.text === "string" ? s.text.length : -1,
        s.thinkingIndex ?? null,
        s.phaseRef ?? null,
      ])
    : null;
  return JSON.stringify([
    typeof row.content === "string" ? row.content : "",
    len(row.phases),
    len(row.richEvents),
    row.terminalReason ?? null,
    row.recalled === true,
    row.thinkingCount ?? null,
    row.toolCallCount ?? null,
    segs,
  ]);
}

/** 业务身份：优先 `mergeKeyOf` 三套键，其次服务端真 id，最后本地 id。 */
function identityOf(row: HistoryRow): string {
  return (
    mergeKeyOf(row as MergeableRow) ??
    (typeof row.serverId === "string" && row.serverId
      ? `sid:${row.serverId}`
      : `id:${row.id}`)
  );
}

/**
 * 逐条 diff 历史消息：旧行原样复用（引用相等），新行/变化行才替换。
 *
 * 身份匹配按 `mergeKeyOf` + `serverId`（见 `identityOf`）；签名相同即认为内容未变。
 * 服务端行数量变化 / 顺序变化时按**位置序列**比较 —— 这与现有 `baseMessages` 的顺序口径一致。
 */
export function diffHistory<T extends HistoryRow>(
  prev: readonly T[],
  next: readonly T[],
): HistoryDiffResult<T> {
  const messages: T[] = new Array(next.length);
  const changedIds: string[] = [];

  for (let i = 0; i < next.length; i += 1) {
    const incoming = next[i];
    const old = prev[i];
    const sameIdentity = old !== undefined && identityOf(old) === identityOf(incoming);
    messages[i] =
      sameIdentity && signatureOf(old) === signatureOf(incoming) ? old : incoming;
    if (messages[i] !== old) changedIds.push(identityOf(incoming));
  }

  return { messages, changedIds };
}
