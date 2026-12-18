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
