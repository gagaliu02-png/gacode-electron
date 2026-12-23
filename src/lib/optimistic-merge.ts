// =========================================================================
// lib/optimistic-merge.ts
//   ★ [PC-阶段4 · 2026-12-07] **乐观屏按身份合并（mergeKey upsert）**
//
// ---------------------------------------------------------------------------
// 这个文件解决什么
// ---------------------------------------------------------------------------
//   「先双写后愈合」：发一条消息，屏幕上先出现**本地乐观行 + 服务端行**两条，
//   过一会儿 history 刷新才合成一条。
//
//   根因不是 UI 魔法缺失，是**身份没对上**：
//     · 服务端早就给了「这条就是那一条」的身份（`client_msg_id` / `turnKey` /
//       `metadata.inbox_id`），并且会推 `user_row_created`；
//     · 但 PC 端在终态时 `clearLocalRow()` 后**整表重拉 history**，再靠
//       「正文相同」去**猜**认亲 ⇒ 猜的窗口里就是两条。
//
//   ⇒ 这里把「一条消息的身份」收敛成**唯一一个函数** `mergeKeyOf`：
//       用户消息   → `cid:<client_msg_id>`
//       助手消息   → `tk:<turnKey>`（含 `#N` 段号，天然区分同轮的两段）
//       补充消息   → `supp:<inbox_id>`（与 `supplement:<id>` 的合成 id 同源）
//     身份相同 ⇒ 服务端行**顶替**本地行（原地 upsert，不删不插）。
//
// ---------------------------------------------------------------------------
// 为什么是纯函数 + 零运行时 import
// ---------------------------------------------------------------------------
//   · 判据只有一份（别处不许再写第二套「正文相等」的猜法）；
//   · `node --test` 能直接 import 它跑行为断言（不需要 React / 网络 / DOM）；
//   · ChatDetail 的 `messages` 派生层只**接线**，不 inline 判据。
//
//   ⚠️ 本文件**不许** import React / api / 任何有副作用的模块。
// =========================================================================

/** 参与合并的最小行形状（历史行 / 乐观行 / 切开段都满足它）。 */
export interface MergeableRow {
  id: string;
  /** role 可缺省（类型上允许）；但 mergeKeyOf 判 cid:/tk: 身份时要求 role 匹配
   *  （user 要 role==="user"、assistant 要 role==="assistant"），缺了只能靠 supp: 那条走通。 */
  role?: "user" | "assistant" | string;
  content: string;
  /** ★ [T-040] 客户端身份（ULID）—— 服务端 `client_msg_id` 原样带回。 */
  clientMsgId?: string | null;
  /** ★ v2 (契约订正 16) 轮次身份 —— assistant 行的 `metadata.turnKey`。 */
  turnKey?: string | null;
  /** ★ [订正 28 · L-28r] 收件箱行 id —— 补充那条的 `metadata.inbox_id`。 */
  inboxId?: string | null;
}

/** 合成 id 前缀（与 `lib/supplement-boundary.ts` 的 `SUPPLEMENT_ROW_ID_PREFIX` 同源）。 */
const SUPPLEMENT_ID_PREFIX = "supplement:";

/**
 * 一条消息的**合并身份**。
 *
 * 优先顺序（**越精确越优先**，因为同一行可能同时带多个身份）：
 *   1. `supp:<inbox_id>` —— 补充行：服务端写的 `metadata.inbox_id` 与端侧合成
 *      id `supplement:<inbox_id>` **同源** ⇒ 两者必然合并成一条；
 *   2. `cid:<client_msg_id>` —— 用户消息：物理同一条（不是「看着像」）；
 *   3. `tk:<turnKey>` —— 助手消息：同一轮（含 `#N` ⇒ 同轮不同段不误合）。
 *
 * @returns 身份串；**null = 没有可用身份**（老服务端 / 老数据 / 系统注记行）
 *          ⇒ 调用方必须退回老行为，⛔ 不许拿正文去猜。
 */
export function mergeKeyOf(row: MergeableRow | null | undefined): string | null {
  if (!row || typeof row !== "object") return null;

  // ① 补充行：inbox_id（历史行）或合成 id（端侧插的那条）任一存在即可。
  const inboxId = normalizeId(row.inboxId);
  if (inboxId) return `supp:${inboxId}`;
  const rowId = typeof row.id === "string" ? row.id : "";
  if (rowId.startsWith(SUPPLEMENT_ID_PREFIX)) {
    const fromId = rowId.slice(SUPPLEMENT_ID_PREFIX.length).trim();
    if (fromId) return `supp:${fromId}`;
  }

  // ② 用户消息：客户端身份（物理同一条的唯一凭据）。
  const cid = normalizeId(row.clientMsgId);
  if (row.role === "user" && cid) return `cid:${cid}`;

  // ③ 助手消息：轮次身份（同轮两段带 `#N` ⇒ 不会互相顶掉）。
  const tk = normalizeId(row.turnKey);
  if (row.role === "assistant" && tk) return `tk:${tk}`;

  return null;
}

/** 去掉首尾空白；空 / 非字符串 ⇒ null（当没有）。 */
function normalizeId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

/**
 * 在服务端行里找出与 `localRow` **身份相同**的那一条。
 *
 * ⚠️ 只在本地行**有身份**时才返回（没有身份 ⇒ null ⇒ 调用方走老路径）。
 * ⚠️ 身份相同但服务端行**正文更短**（增量落库只落了一半）时，**不**直接顶替
 *   —— 见 `mergeContentNoRegress`：正文取较长的那份，永远不会倒退。
 */
export function findServerRowByKey<T extends MergeableRow>(
  serverRows: readonly T[],
  localRow: MergeableRow | null | undefined,
): T | null {
  const key = mergeKeyOf(localRow);
  if (!key) return null;
  for (const row of serverRows) {
    if (mergeKeyOf(row) === key) return row;
  }
  return null;
}

/**
 * 本地行是否该**退休**（= 服务端已经有一模一样身份的那条）。
 *
 * 语义就是「原地 upsert」里的「upsert 发生了」：服务端行才是真值。
 * ⚠️ 返回 true 后**不要再把本地行加回列表** —— 那正是「闪一下就没了」的来源
 *   （见 ChatDetail 的 `pendingUserAdopted` 历史注释）。
 */
export function shouldRetireLocalRow(
  serverRows: readonly MergeableRow[],
  localRow: MergeableRow | null | undefined,
): boolean {
  return findServerRowByKey(serverRows, localRow) !== null;
}

/**
 * 正文不倒退：两份正文取**较长**的那一份。
 *
 * 为什么需要：服务端是**增量落库**的 ⇒ 流还在跑时它那一行可能只有半截正文
 *   ⇒ 直接拿服务端那份会把已经显示出来的字**缩回去**（用户看到正文倒退）。
 * ⚠️ 只在「身份已确认是同一条」时用 —— 不是拿内容去猜身份。
 */
export function mergeContentNoRegress(serverContent: string, localContent: string): string {
  const s = typeof serverContent === "string" ? serverContent : "";
  const l = typeof localContent === "string" ? localContent : "";
  return l.length > s.length ? l : s;
}

/** 本地疑似行的稳定身份（乐观行 / 切开段 / 流式行通用）。 */
export interface LocalSuspenseRow extends MergeableRow {
  /** 本地临时 id（`pending-user-*` / `cut:*` / `streaming-*`）。 */
  id: string;
}

/** `planSettle` 的输入。 */
export interface SettleInput {
  /** 服务端行**是否已经找到**（按身份匹配，不是按正文）。 */
  serverRowFound: boolean;
  /** 终态到现在过了多久（毫秒）。 */
  elapsedMs: number;
  /** 兜底超时（毫秒）—— 到点强制撤本地行并告警。 */
  timeoutMs: number;
}

/** `planSettle` 的结论。 */
export type SettleAction = "wait" | "retire" | "force-retire";

/**
 * 终态后「本地行什么时候撤」的状态机（纯函数，可断言）。
 *
 *   · `serverRowFound` ⇒ `retire`（身份对上了，服务端行顶替，立刻撤本地）；
 *   · 还没对上且**没超时** ⇒ `wait`（继续等 —— ⛔ 不许提前撤，撤了就是气泡凭空消失）；
 *   · 还没对上且**超时** ⇒ `force-retire`（兜底：history 已是权威，不能让本地行永久粘着）。
 *
 * ⚠️ 这就是「2s 超时」的全部语义 —— 判据只有这一处，别在调用点再写一份。
 */
export function planSettle({ serverRowFound, elapsedMs, timeoutMs }: SettleInput): SettleAction {
  if (serverRowFound) return "retire";
  const waited = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  const limit = Number.isFinite(timeoutMs) ? timeoutMs : 0;
  return waited >= limit ? "force-retire" : "wait";
}

/** 默认兜底超时：2s（服务端落库实测 ~1s，留一倍余量）。 */
export const SETTLE_TIMEOUT_MS = 2000;

// =========================================================================
// ★ [T-426-pc · 2026-12-21] **history 缓存按身份就地 upsert**（纯函数）
// =========================================================================
//
// ## 解决什么（T-416 回归：新会话 user 气泡显示在 assistant 下方）
//
//   T-416 之后正常完成路径不再 invalidate history ⇒ 终态后每一行（user + assistant）
//   都得**本地写进 `["history", chatId]` 缓存**。旧实现有两个断点：
//     · done 分支只把冻结的 assistant 行 append 到缓存末尾 ⇒ user 行不在缓存里
//       ⇒ 渲染层 `withPendingUser` 把乐观 user 行拼在末尾 ⇒ [assistant, user] 倒挂；
//     · `user_row_created` 回调拿到服务端行后也 append 到末尾（同样不含位置语义）。
//
//   ⇒ 把「往 history 缓存里放一行」的**位置语义**收成唯一一份纯函数：
//     · 已有同身份（`mergeKeyOf` 相等，或同 id）⇒ **原地替换**（不重复、不动位置）；
//     · 没有 ⇒ 插入位置按**本轮身份**定：
//         - user 行：本轮 assistant 行（同 turnKey 基键）已在缓存 ⇒ **插在它前面**；
//         - assistant 行：本轮 user 行（同 clientMsgId）已在缓存 ⇒ **插在它后面**；
//         - 都没有锚点 ⇒ 追加末尾（老行为逐字不变）。
//
//   ⚠️ 身份判据只用 `mergeKeyOf` + `turnKey` 基键，绝不拿正文猜。
//   ⚠️ turnKey 基键 = 去掉 `#N` 后缀（同轮各段共用基键；规则与共享层排序一致）。
// =========================================================================

/** 参与 history 缓存 upsert 的最小行形状（`ChatMessage` 满足它）。 */
export interface CacheRow extends MergeableRow {
  id: string;
  role?: "user" | "assistant" | string;
  content: string;
  turnKey?: string | null;
  clientMsgId?: string | null;
  inboxId?: string | null;
  createdAt?: string;
}

/** turnKey 基键（去掉段后缀 `#N`）—— 同轮各段共用。空 ⇒ null。 */
export function turnBaseKeyOf(turnKey: string | null | undefined): string | null {
  const tk = normalizeId(turnKey);
  if (!tk) return null;
  const hash = tk.lastIndexOf("#");
  if (hash < 0) return tk;
  const suffix = tk.slice(hash + 1);
  return /^\d+$/.test(suffix) ? tk.slice(0, hash) : tk;
}

/** 两条 turnKey 是否属于同一轮（同基键；任一方无 turnKey ⇒ false）。 */
function sameTurnBase(a: string | null | undefined, b: string | null | undefined): boolean {
  const ba = turnBaseKeyOf(a);
  const bb = turnBaseKeyOf(b);
  return !!ba && !!bb && ba === bb;
}

/** 在行数组里找「本轮 assistant 行」下标（没有 ⇒ -1）。只认 turnKey 基键，不猜。 */
function indexOfTurnAssistant(
  rows: readonly CacheRow[],
  turnKey: string | null | undefined,
): number {
  if (!turnBaseKeyOf(turnKey)) return -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row?.role === "assistant" && sameTurnBase(row.turnKey, turnKey)) return i;
  }
  return -1;
}

/** 在行数组里找「本轮 user 行」下标（按 clientMsgId 身份；没有 ⇒ -1）。 */
function indexOfTurnUser(rows: readonly CacheRow[], clientMsgId: string | null | undefined): number {
  const cid = normalizeId(clientMsgId);
  if (!cid) return -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row?.role === "user" && normalizeId(row.clientMsgId) === cid) return i;
  }
  return -1;
}

/**
 * 往 history 缓存数组里**按身份 upsert** 一行（纯函数；返回新数组）。
 *
 * @param list 现有缓存数组（`["history", chatId].messages`）
 * @param row  要写进去的行（服务端行 / 本地转正行 / 本地乐观 user 行）
 * @param opts 本轮位置上下文（不传则退回用 `row` 自身的 turnKey / clientMsgId）：
 *             - `turnKey`    本轮轮次身份（user 行插在它前面用）；
 *             - `clientMsgId` 本轮客户端身份（assistant 行插在 user 行后面用）。
 *
 * 行为（顺序即优先级）：
 *   1. 已有同身份（`mergeKeyOf` 相等）或同 id ⇒ 原地替换（引用未变 ⇒ 原数组返回）；
 *   2. user 行且本轮 assistant 已在 ⇒ 插在它**前面**（⛔ 不许 append 到末尾）；
 *   3. assistant 行且本轮 user 已在 ⇒ 插在它**后面**；
 *   4. 其它 ⇒ 追加末尾（老行为逐字不变，无身份的老数据走这条）。
 *
 * ⚠️ 不修改入参（React Query 需要新数组引用才会通知订阅者）。
 */
export function upsertHistoryRow<T extends CacheRow>(
  list: readonly T[],
  row: T,
  opts?: { turnKey?: string | null; clientMsgId?: string | null },
): T[] {
  const rows = Array.isArray(list) ? list : [];

  // ① 已有同身份 / 同 id ⇒ 原地替换（不重复）。
  const rowKey = mergeKeyOf(row);
  let existingIdx = -1;
  if (rowKey) existingIdx = rows.findIndex((m) => mergeKeyOf(m) === rowKey);
  if (existingIdx < 0) existingIdx = rows.findIndex((m) => m?.id === row.id);
  if (existingIdx >= 0) {
    if (rows[existingIdx] === row) return rows as T[];
    const next = rows.slice();
    next[existingIdx] = row;
    return next;
  }

  const turnKey = opts?.turnKey ?? row.turnKey ?? null;
  const clientMsgId = opts?.clientMsgId ?? row.clientMsgId ?? null;

  // ② user 行：本轮 assistant 已在 ⇒ 插在它前面（T-426 倒挂根因）。
  if (row.role === "user") {
    const asstIdx = indexOfTurnAssistant(rows, turnKey);
    if (asstIdx >= 0) {
      const next = rows.slice();
      next.splice(asstIdx, 0, row);
      return next;
    }
    return [...rows, row];
  }

  // ③ assistant 行：本轮 user 已在 ⇒ 插在它后面。
  if (row.role === "assistant") {
    const userIdx = indexOfTurnUser(rows, clientMsgId);
    if (userIdx >= 0) {
      const next = rows.slice();
      next.splice(userIdx + 1, 0, row);
      return next;
    }
    return [...rows, row];
  }

  return [...rows, row];
}

/**
 * ★ [T-426-pc] **done 分支：一轮（user + assistant）本地转正进 history 缓存**。
 *
 * 输入现有缓存与「本轮的本地 user 行（可为 null） / 冻结 assistant 行」，
 * 输出新的 messages 数组（未变 ⇒ 返回原数组引用）。
 *
 * 规则（纯函数，行为可由 node --test 直接断言）：
 *   1. assistant 行：已有同 turnKey 的 assistant 行 ⇒ 不重复插；
 *   2. user 行（非 null 时）：
 *        · 缓存里已有同身份（`mergeKeyOf` 相等）⇒ 不重复插，交给 upsert 原位替换；
 *        · 否则 ⇒ 按 `upsertHistoryRow` 插在**本轮 assistant 行前面**；
 *   3. 顺序恒为 `[…, user, assistant]`（先写 user，再写 assistant 排在它后面）。
 *
 * ⚠️ user 行优先带 `turnKey: assistantRow.turnKey`，让排序层（turnKey 同基键
 *   「user 在 assistant 前」的规则）也认它为同一轮。
 * ⚠️ `userRow` 为 null（服务端起轮 / 没有乐观行）⇒ 只写 assistant 行（不补 user 行）。
 *
 * ★ [T-451-pc] `clientMsgId`（可选）—— **本轮 user 行的客户端身份**，用于「assistant 插在
 *   本轮 user 行后面」与收尾归一。缺省时回落 `userRow?.clientMsgId`（老行为逐字不变）。
 *   存在的理由：**别端（安卓 / web）发起的轮**没有本端乐观行可传（`userRow = null`），
 *   本轮 user 行只能靠 `user_row_created` 事件记下的 cid 定位 ⇒ 否则 assistant 会被
 *   追加到缓存末尾 / 被上一条本端 user 行带偏（真机 2026-12-23 顺序错乱）。
 */
export function promoteTurnToHistory<T extends CacheRow>(
  list: readonly T[],
  input: {
    userRow: T | null | undefined;
    assistantRow: T;
    clientMsgId?: string | null;
  },
): T[] {
  const rows = Array.isArray(list) ? list : [];
  const { userRow, assistantRow } = input;
  const turnKey = assistantRow.turnKey ?? null;
  // ★ [T-451-pc] 本轮 user 行身份：显式传入优先，其次本端乐观行自带的 cid。
  const turnClientMsgId = input.clientMsgId ?? userRow?.clientMsgId ?? null;
  let next: T[] = rows as T[];

  const hasAssistant =
    !!turnKey &&
    rows.some(
      (m) => m?.role === "assistant" && m.turnKey != null && sameTurnBase(m.turnKey, turnKey),
    );

  if (userRow) {
    const userKey = mergeKeyOf(userRow);
    const existingUser =
      userKey ? next.find((m) => mergeKeyOf(m) === userKey) : undefined;
    // 缓存里已有同身份 user 行（如 user_row_created 先到）⇒ 保留它（保住服务端 id /
    // 字段更新鲜），不重复插、也不改它；否则用本地乐观行转正。
    // ⚠️ ⛔ 不给 user 行盖 `turnKey`（api.mapHistoryRows 明确不给 user 行 turnKey：
    //   盖了会被当同一轮的两份副本合进 assistant 行 / 被切开段过滤误删）。
    //   顺序靠数组位置保证（插在本轮 assistant 前面）。
    if (!existingUser) {
      next = upsertHistoryRow(next, userRow, {
        turnKey,
        clientMsgId: userRow.clientMsgId ?? null,
      });
    } else {
      // 已有 user 行 ⇒ 不动内容，只在它被排到本轮 assistant 后面时挪回前面（收尾归一）。
      next = upsertHistoryRow(next, existingUser, {
        turnKey,
        clientMsgId: existingUser.clientMsgId ?? null,
      });
    }
  }

  if (!hasAssistant) {
    next = upsertHistoryRow(next, assistantRow, {
      turnKey,
      clientMsgId: turnClientMsgId,
    });
  }

  // 收尾归一：若本轮 user 行被排到了本轮 assistant 行后面（旧缓存残留 / 乱序），
  //   把 user 挪回 assistant 前面（⛔ 倒挂是 T-426 的 bug 本体）。
  const asstIdx = indexOfTurnAssistant(next, turnKey);
  if (asstIdx >= 0) {
    const userIdx = indexOfTurnUser(next, turnClientMsgId);
    if (userIdx > asstIdx) {
      const moved = next.slice();
      const [u] = moved.splice(userIdx, 1);
      moved.splice(asstIdx, 0, u);
      next = moved;
    }
  }

  // 没变 ⇒ 返回原数组引用（React Query 订阅者不必被通知）。
  if (next.length === rows.length && next.every((r, i) => r === rows[i])) {
    return rows as T[];
  }
  return next;
}
