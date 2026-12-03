/**
 * lib/card-ref.ts — 「会话里转交的 Cody 卡片」的**缓存与解析**（纯逻辑层）
 *
 * ============================================================================
 * 这个文件解决什么问题
 * ============================================================================
 *
 * 用户原话（安卓侧设计依据）：
 *   「把 Cody Today 里的样式搬到 user 发的消息里，只不过真实的上下文其实只是
 *     任务 ID，不过前端渲染的时候渲染的是完整的卡片内容」
 *
 * 服务端在 inbox 投递「交给我的 Cody」时，在 user 行 `metadata.card_ref` 写一个
 * **卡片 id**（形如 `ml:<acct>:<uid>` / `st:holdings` / `wk:...` / `bd:...`）。
 * **卡片内容本身不在消息里** —— 上下文只存 ID。
 *
 * ⇒ 端侧要独立拉一份 `GET /assistant/events`（与 Cody Today 聚合页**同一份数据**），
 *   建 `eventId → CodyEvent` 的映射；渲染 user 行时按 `card_ref` 查表：
 *     · 命中 ⇒ 渲染**完整卡片**（与聚合页同款）
 *     · 未命中 ⇒ 退化成占位（「Cody 卡片：{id}」）—— 老行为，逐字不变
 *
 * ============================================================================
 * 为什么单独一个文件（而不是写进组件里）
 * ============================================================================
 *
 * ① **可单测** —— 项目里没有 React 组件渲染测试基建，但「查表命中没命中」
 *    是**决策**，可以纯算 ⇒ 抽出来用 `node --test` 钉住（见
 *    `test/card-ref-render.test.mjs`）。
 * ② **零 import 硬约束** —— 本仓的 `node --test` 跑 `.test.mjs` 时，
 *    Node 的类型剥离**不做模块解析补全**（源码里是 extensionless import，
 *    只有 bundler 能解析）⇒ 被测模块一旦 import 别的模块，`node --test`
 *    就报 "Cannot find module"。
 *    ⇒ 「要能单测的纯逻辑」一律放零依赖文件里（同 `rich-events.ts` /
 *      `cody-events.ts` / `machine-notice.ts` 的文件头规矩）。
 *    本文件要用的类型在这里**结构化地自己定义一份**（编译期擦除，不产生运行时 import）。
 *
 * ============================================================================
 * 缓存粒度：会话级（不是全局）
 * ============================================================================
 *
 * 安卓 `ChatDetailViewModel.kt:5385-5400` 的口径是**每个会话页各自一份**
 * （进会话时拉一次）。理由：
 *   · 卡片会随时间变化（新增/删除/状态变更）⇒ 全局永久缓存会显示过期卡片；
 *   · 一次 `limit=50` 的拉取很轻（实测 ~200ms）⇒ 会话级足够；
 *   · 会话页是主要使用场景，切走再回来重拉一次反而更准。
 *
 * ⚠️ 拉取失败**静默**（缓存为空 ⇒ 全部走占位分支，与改动前逐字一致）：
 *   用户还没要求看卡片，不该因为一个辅助数据拉不到就弹错或让对话崩。
 */

// ───────────────────────────────────────────────────────────────────────────
// 类型（结构化最小集 —— 零 import）
// ───────────────────────────────────────────────────────────────────────────

/**
 * 缓存里需要的**最小字段**。
 *
 * ⚠️ 用结构化类型而不是 `import type { CodyEvent }` —— 零 import 硬约束
 *   （见文件头 ② ）。`cody-api.ts` 的完整 `CodyEvent` 天然满足本结构
 *   ⇒ 可直接传进来（TypeScript 结构类型）。
 */
export interface CardRefEventLike {
  /** 事件唯一 id（与服务端 `metadata.card_ref` 的值**逐字相等**才命中）。 */
  id: string;
  /** `card` / `reply`（卡片都是 `card`）。 */
  kind: string;
  /** 事件来源（决定图标/配色；卡片渲染层用）。 */
  source: string;
  /** 卡片标题。 */
  title: string;
  /** 卡片摘要。 */
  summary: string;
  /** ISO8601 时间。 */
  createdAt: string;
  /** 卡片状态（可空 = 普通告知卡）。 */
  state?: string | null;
  /** 是否已读。 */
  isRead?: boolean | null;
  /** 转交给 Cody 后的目标会话。 */
  handoffSessionId?: string | null;
  /** 结果摘要（Cody 处理结果首段）。 */
  resultSummary?: string | null;
  /** 下钻动作。 */
  action?: { type: string; value?: string | null } | null;
  /** 是否显示「交给我的 Cody」。 */
  canHandoff?: boolean;
  /** reply 专属：所在会话。 */
  sessionId?: string | null;
  /** reply 专属：消息 id。 */
  messageId?: string | null;
}

/** `card_ref → 事件` 的映射表。 */
export type CardRefMap<T extends CardRefEventLike = CardRefEventLike> = Map<string, T>;

// ───────────────────────────────────────────────────────────────────────────
// 建表
// ───────────────────────────────────────────────────────────────────────────

/**
 * 把 `GET /assistant/events` 的 `items` 建成 `id → 事件` 的映射。
 *
 * @param events 服务端返回的事件数组（null/undefined 视为空）。
 * @returns 映射表。**重复 id 保留第一条**（服务端理论上不会重复；防御性取先到的）。
 *
 * ⚠️ 为什么保留第一条而不是最后一条：`items` 已按 `createdAt DESC` 排好，
 *   同 id 只可能出现在分页重叠的边界；取先到的与列表展示顺序一致，不会跳变。
 */
export function buildCardRefMap<T extends CardRefEventLike>(
  events: readonly T[] | null | undefined,
): CardRefMap<T> {
  const map: CardRefMap<T> = new Map();
  if (!events || events.length === 0) return map;
  for (const ev of events) {
    if (!ev || typeof ev.id !== "string" || ev.id === "") continue;
    if (map.has(ev.id)) continue;
    map.set(ev.id, ev);
  }
  return map;
}

// ───────────────────────────────────────────────────────────────────────────
// 查表
// ───────────────────────────────────────────────────────────────────────────

/**
 * 按 `card_ref` 查缓存里的事件。
 *
 * @param cardRef 消息行上的 `metadata.card_ref`（可能为 null / 空串）。
 * @param map     {@link buildCardRefMap} 的产物。
 * @returns 命中的事件；**未命中/输入非法一律 null**（调用方走占位分支）。
 *
 * ⚠️ **精确逐字匹配**（不做前缀/大小写/去空白处理）——
 *   服务端写的就是事件 id 原文（实测 `ml:232b5f97-…:3111` / `st:holdings`），
 *   端侧自作聪明地「容错」只会让本该占位的行错误命中另一张卡。
 */
export function resolveCardRef<T extends CardRefEventLike>(
  cardRef: string | null | undefined,
  map: CardRefMap<T>,
): T | null {
  if (!cardRef || typeof cardRef !== "string") return null;
  if (cardRef === "") return null;
  return map.get(cardRef) ?? null;
}

// ───────────────────────────────────────────────────────────────────────────
// 渲染分支判据
// ───────────────────────────────────────────────────────────────────────────

/** 卡片引用这一行该怎么渲染。 */
export type CardRefRenderMode =
  /** 命中缓存 ⇒ 渲染完整卡片 */
  | "card"
  /** 未命中（或缓存还没回来）⇒ 渲染占位文本（老行为） */
  | "placeholder"
  /** 这一行根本不是卡片引用 ⇒ 交给后续分支（系统注记 / 普通气泡） */
  | "none";

/**
 * 决定 `card_ref` 这一行走哪个渲染分支。
 *
 * ⚠️ 契约 §4.2 的判据顺序（安卓 T-201 踩过坑）：
 *   ```
 *   ① card_ref 有值 → 卡片（**最先判**，别被系统注记分支抢走）
 *   ② isSystemNotice → 系统注记条
 *   ③ 其它 → 普通气泡
 *   ```
 *   卡片转交走 `agent_message` ⇒ 同时满足 ② ⇒ 必须 ① 先判。
 *
 * @param cardRef 消息行上的 `card_ref`。
 * @param map     缓存（可为 null = 还没拉回来）。
 */
export function cardRefRenderMode<T extends CardRefEventLike>(
  cardRef: string | null | undefined,
  map: CardRefMap<T> | null | undefined,
): CardRefRenderMode {
  if (!cardRef || cardRef === "") return "none";
  if (!map || map.size === 0) return "placeholder";
  return map.has(cardRef) ? "card" : "placeholder";
}
