// =========================================================================
// lib/phases-request.ts
//   ★ [T-452-pc] 「按需拉思考明细」的**请求闸口**（纯函数 · 零副作用）
//
// ---------------------------------------------------------------------------
// 解决什么（2026-12-23 真机事故）
// ---------------------------------------------------------------------------
//   现象：PC 展开「思考 / 工具明细」⇒ 服务端 500 ⇒ diag.log 里三条
//         `[T-175] 拉思考明细失败`（10:37:17 / 10:37:21 / 10:38:18）。
//
//   根因链（端侧可查证的完整链路）：
//     ① 终态时**本地冻结行被转正**进 history 缓存（ChatDetail.tsx 的 done 分支：
//        `localHistoryRow.id = frozen.id`）⇒ 它的 id 是**本地稳定 id**
//        `local-assistant-<ts>-<hash>`（lib/row-identity.ts）⇒ **不是服务端 id**；
//     ② `baseMessages` 把每一行 history 行映射成 `serverId: m.id`
//        ⇒ 这一行于是「服务端真 id = local-assistant-…」（⚠️ 端侧把本地 id
//        当成了服务端 id —— 这就是漏出去的源头）；
//     ③ `MessageList` 按 `m.serverId` 挂 `onExpandPhases`
//        ⇒ `ChatDetail.loadPhasesFor(local-assistant-…)`
//        ⇒ `GET /yinian/messages/local-assistant-…/phases`；
//     ④ 服务端把 :id 当 **BigInt** 解析 ⇒ `SyntaxError: Cannot convert … to a BigInt`
//        ⇒ 500。
//
// ---------------------------------------------------------------------------
// 判据（口径只有这一处）
// ---------------------------------------------------------------------------
//   **只有服务端真 id 才发这个请求**，两条都必要：
//     ① 不是端侧合成的行 id —— 本地行（`local-…`）还没落库 ⇒ 没有服务端 id；
//     ② 长得像服务端 id —— 服务端把 :id 当 BigInt 解析 ⇒ 只有十进制整数字符串合法
//        （别的形状必然 500：本地行 id / `supplement:<inbox_id>` / `cut:…` / 纯字母…）。
//
//   ⛔ 服务端**不动**（⛔ 不改 unified-api、不部署）—— 端侧自己别发非法请求。
//
// ---------------------------------------------------------------------------
// 边界（T-175 / T-180 既有行为不变）
// ---------------------------------------------------------------------------
//   · 历史行（已落库）serverId 是十进制数字串 ⇒ 照旧能拉到明细；
//   · `phasesDetailCache` 的**键口径不变**（仍是传进来的那个 id）；
//   · 闸口在**缓存读之前**⇒ 不合法的 id 既不进缓存也不进 loading 集合。
//
// ⛔ 纯函数、零副作用 ⇒ 离线单测直接 import（跟 lib/row-identity.ts 同款约定）。
// =========================================================================

import { isLocalRowId } from "./row-identity";

/**
 * 这个 id 能不能拿去打服务端的「按需拉思考明细」端点
 * （`GET /yinian/messages/:id/phases`）？
 *
 * @param messageId 端侧手上那一条消息的 id（历史行 = 服务端 id；本地行 = `local-…`）
 * @returns true = 可以发请求；false = **一律不发**（静默降级，不重试、不弹错）
 *
 * ## 为什么不能只看「有没有 id」
 *
 *   本地行**有** id（`local-assistant-…`）⇒ 「非空」这个判据放它过去 ⇒
 *   服务端 BigInt 炸 ⇒ 500。⇒ 判据必须是「**是不是服务端 id**」。
 *
 * ## 为什么还要判「长得像数字」
 *
 *   服务端把 :id 当 BigInt 解析 ⇒ 十进制整数字符串之外的一切形状都会 500。
 *   端侧合成的其它 id（`supplement:<inbox_id>` / `cut:tail:…` / `frozen-…`）
 *   同样不是服务端 id ⇒ 这一条把**所有**非法形状一次挡掉。
 */
export function canFetchMessagePhases(messageId: string | null | undefined): boolean {
  if (typeof messageId !== "string") return false;
  const id = messageId.trim();
  if (!id) return false;
  // ① 本地行（`local-assistant-…` / `local-user-…`）⇒ 还没落库 ⇒ 没有服务端 id。
  //    ⚠️ 这一条就是 2026-12-23 事故的真凶（写在前面：意图一眼可见）。
  if (isLocalRowId(id)) return false;
  // ② 服务端 id = BigInt ⇒ 只有十进制整数字符串才是合法 id。
  return /^\d+$/.test(id);
}
