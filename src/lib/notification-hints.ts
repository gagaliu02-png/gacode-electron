/**
 * lib/notification-hints.ts — 「通知帧 ⇒ 侧栏会话黄色未读点」的纯逻辑（T-448）
 *
 * ---------------------------------------------------------------------------
 * 为什么单独一个文件
 * ---------------------------------------------------------------------------
 *   `src/lib/notifications.ts` 运行时 import 了 date-fns（相对时间文案），
 *   而且被多条既有断言用 `writeModule(..., repoSrc("src/lib/notifications.ts"))`
 *   直接加载（不带 import 改写）⇒ **不能**给 notifications.ts 加新的相对 import。
 *   ⇒ 本文件**零运行时 import**（可被 `node --test` 直接加载真源码），
 *     `notifications.ts` 里 `session:<sid>` 的解析与这里同口径（各写一份小函数，
 *     测试同时断言两边一致）。
 *
 * ---------------------------------------------------------------------------
 * 背景（PM 已复核）
 * ---------------------------------------------------------------------------
 *   - 服务端对**每条**普通回复都写一条通知：type='assistant_reply'、
 *     actionType='deep_link'、actionValue='session:<sid>'、
 *     payload={ sessionId, messageId, turnKey }
 *     （unified-api/src/modules/yinian/yinian.chat.routes.js:6706-6729）。
 *   - 端侧 `NotificationSSEBridge` 收到 `notification` 帧 ⇒ 广播
 *     `{ sessionId, notificationId }`（见 lib/turn-started.ts 的
 *     `dispatchSessionHint`）⇒ AppShell 点亮该会话的黄色未读点。
 *   - 已读状态**各端本地维护**：这里只认「本端收到的通知帧」，不读服务端已读态，
 *     也不改通知中心的已读语义。
 *
 * ⛔ 本文件不发任何请求、不碰 React 状态、不弹 Toast。
 */

/** 服务端普通回复通知的 type（yinian.chat.routes.js:6706-6729）。 */
export const NOTIFICATION_TYPE_ASSISTANT_REPLY = "assistant_reply";

/** `actionValue` 的会话前缀 —— 服务端写的是 `session:<sid>`。 */
export const SESSION_ACTION_PREFIX = "session:";

/** 通知帧里本模块用得到的字段（结构化类型，不依赖 NotificationItem 的运行时 import）。 */
export interface NotificationHintSource {
  type?: string | null;
  actionValue?: string | null;
  payload?: { sessionId?: unknown; [key: string]: unknown } | null;
}

/**
 * parseSessionActionValue — 解析 `session:<sid>`。
 *
 * 防御（与 lib/notifications.ts 里的同名实现同口径）：
 *   - 必须以 `session:` 开头；
 *   - 去掉 `?query` 后再 trim；
 *   - 空串 / 含 `/`（多余路径段）⇒ null。
 */
export function parseSessionActionValue(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(SESSION_ACTION_PREFIX)) return null;
  const rest = trimmed.slice(SESSION_ACTION_PREFIX.length);
  const clean = rest.split("?")[0].trim();
  if (!clean || clean.includes("/")) return null;
  return clean;
}

/**
 * hintSessionIdFromNotification — 这条通知帧该点亮哪个会话的黄色未读点。
 *
 * 仅当 `n.type === "assistant_reply"` 时生效：
 *   ① 取 `payload.sessionId`（数字 / 字符串都转成去空白字符串）；
 *   ② 取不到再兜底解析 `actionValue` 的 `session:<sid>`。
 * 其它 type（cron_result / schedule_reminder / cody_card_* 等）⇒ null
 * （它们各自已有的链路不动）。
 */
export function hintSessionIdFromNotification(
  n: NotificationHintSource | null | undefined,
): string | null {
  if (!n || typeof n !== "object") return null;
  if (n.type !== NOTIFICATION_TYPE_ASSISTANT_REPLY) return null;

  const payload = n.payload && typeof n.payload === "object" ? n.payload : null;
  const raw = payload ? payload.sessionId : undefined;
  if (typeof raw === "string") {
    const sid = raw.trim();
    if (sid) return sid;
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    return String(raw);
  }

  return parseSessionActionValue(n.actionValue);
}

/**
 * shouldHintSession — 该不该给这个会话点亮黄色未读点。
 *
 * 判据（与 turn_started 的「当前正看着的会话不提示」同口径）：
 *   - sessionId 为空 ⇒ false；
 *   - 当前正看着的就是这个会话 ⇒ false；
 *   - 其它（没在看会话 / 在看别的会话）⇒ true。
 */
export function shouldHintSession(
  sessionId: string | null | undefined,
  viewingChatId: string | null | undefined,
): boolean {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) return false;
  const viewing = typeof viewingChatId === "string" ? viewingChatId.trim() : "";
  if (viewing && viewing === id) return false;
  return true;
}

// =========================================================================
// hintedSessionIds 本地持久化（localStorage，按 user id 分 key）
// =========================================================================

/** localStorage key 前缀；完整 key = `<前缀>:<userId>`。 */
export const HINTED_SESSIONS_STORAGE_PREFIX = "gacode.hinted-sessions.v1";

/** 持久化上限：超出丢最旧的（Set 按插入顺序迭代 ⇒ 保留最近插入的）。 */
export const MAX_HINTED_SESSIONS = 200;

/** 最小存储接口（便于测试注入；默认取全局 localStorage）。 */
export interface HintedSessionsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 按 user id 算 key；拿不到 user id ⇒ null（不落盘，避免匿名串号）。 */
export function hintedSessionsStorageKey(
  userId: string | number | null | undefined,
): string | null {
  if (userId == null) return null;
  const id = String(userId).trim();
  if (!id) return null;
  return `${HINTED_SESSIONS_STORAGE_PREFIX}:${id}`;
}

/** 序列化：去空白 / 去重 / 只留最后 max 个。 */
export function encodeHintedSessions(
  ids: Iterable<string>,
  max: number = MAX_HINTED_SESSIONS,
): string {
  const cap =
    Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_HINTED_SESSIONS;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return JSON.stringify(out.slice(-cap));
}

/** 反序列化：坏数据 / 非数组 ⇒ 空集合（不抛异常）；同样只留最后 max 个。 */
export function decodeHintedSessions(
  raw: string | null | undefined,
  max: number = MAX_HINTED_SESSIONS,
): Set<string> {
  if (typeof raw !== "string" || !raw) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const cap =
    Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_HINTED_SESSIONS;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawId of parsed) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return new Set(out.slice(-cap));
}

function defaultHintedStorage(): HintedSessionsStorage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读某用户的已点亮集合；无存储 / 无 user id / 坏数据 ⇒ 空集合。 */
export function loadHintedSessions(
  userId: string | number | null | undefined,
  storage: HintedSessionsStorage | null = defaultHintedStorage(),
): Set<string> {
  const key = hintedSessionsStorageKey(userId);
  if (!key || !storage) return new Set();
  try {
    return decodeHintedSessions(storage.getItem(key));
  } catch {
    return new Set();
  }
}

/** 写回某用户的已点亮集合；失败 swallow（返回 false）。 */
export function saveHintedSessions(
  userId: string | number | null | undefined,
  ids: Iterable<string>,
  storage: HintedSessionsStorage | null = defaultHintedStorage(),
): boolean {
  const key = hintedSessionsStorageKey(userId);
  if (!key || !storage) return false;
  try {
    storage.setItem(key, encodeHintedSessions(ids));
    return true;
  } catch {
    return false;
  }
}

/** 清空某用户的已点亮集合（登出 / 切账号时用）。 */
export function clearHintedSessions(
  userId: string | number | null | undefined,
  storage: HintedSessionsStorage | null = defaultHintedStorage(),
): boolean {
  const key = hintedSessionsStorageKey(userId);
  if (!key || !storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * addHintedSession — 不可变地往集合里加一个会话 id（已在 ⇒ 原样返回同一引用）。
 * 超出 max ⇒ 丢最旧的（Set 迭代顺序 = 插入顺序）。
 */
export function addHintedSession(
  prev: Set<string>,
  sessionId: string,
  max: number = MAX_HINTED_SESSIONS,
): Set<string> {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!id) return prev;
  if (prev.has(id)) return prev;
  const cap =
    Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_HINTED_SESSIONS;
  const next = new Set(prev);
  next.add(id);
  if (next.size > cap) {
    let excess = next.size - cap;
    for (const old of next) {
      if (excess <= 0) break;
      next.delete(old);
      excess -= 1;
    }
  }
  return next;
}
