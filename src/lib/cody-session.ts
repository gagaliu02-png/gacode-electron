/**
 * lib/cody-session.ts — 「我的 Cody」固定会话的端侧判据（**纯逻辑，零 import**）
 *
 * ============================================================================
 * 为什么要有这个文件
 * ============================================================================
 *
 * 「我的 Cody」= 服务端 `kind='cody'` 的那一条**固定会话**（每用户恰好一条，
 * partial unique index 兜着；不可删 / 不可取消置顶 / 不可改名）。
 * 服务端已经上线（`unified-api/src/modules/assistant/cody-session.service.js`），
 * 安卓端已完整实现 —— PC 端此前**零实现**。
 *
 * ## 端侧要做三件事（都在这个文件里）
 *
 *   ① **判据**：这条会话是不是「我的 Cody」？
 *   ② **切分**：侧栏的「置顶 / 最近」两组里**要把 Cody 会话排除掉**。
 *   ③ **标题**：会话页顶栏显示什么？
 *
 * ============================================================================
 * ⭐ 为什么必须排除（安卓踩过的坑）
 * ============================================================================
 *
 * 安卓 `DrawerSessionListViewModel.kt:230-248` 的 `excludingCodyPinned()` 记着
 * 用户实测的原话：
 *
 *   「安卓 session 就有两个：一个固定的橙色入口叫我的 Cody，还有一个叫 cody 助理
 *     —— 其实是同一个」
 *
 * 病根：服务端那条 `kind='cody'` 的会话 `pinned=true` ⇒ 它**自己**就会出现在
 * 「置顶」组里 ⇒ 用户看到**两个**「我的 Cody」（一个橙色固定入口 + 一个列表条目）。
 * ⇒ 安卓的修法 = 列表里排除 `kind='cody'`，只留顶部那个橙色入口。
 * ⇒ **PC 端照此办理**（PC 侧栏的置顶/最近切分逻辑与安卓同构）。
 *
 * ============================================================================
 * 判据为什么用「kind + id 双保险」
 * ============================================================================
 *
 * 安卓 `ChatDetailViewModel.kt:2236-2239` 用的是 **id 比对**（跟
 * `GET /assistant/cody/session` 返回的 id 比），注释写的是「比一次 id 比读 kind
 * 更可靠：Room 缓存行是老 schema（没有 kind 列）」。
 *
 * PC 端**没有** Room 那层本地缓存（会话表直接从服务端 `GET /yinian/sessions` 拿，
 * 而该端点经 `sessionToApi()` 返回 `kind`）⇒ `kind` 在 PC 端是可靠的。
 * 但仍保留 id 比对做兜底：
 *   · 用户可能**直接深链**进 `/chat/<codyId>`，此时会话列表还没加载完
 *     ⇒ `currentChat` 为 null ⇒ 判不出 kind ⇒ id 比对能救回来；
 *   · 老服务端没有 `kind` 列时（`sessionToApi` 会 `?? 'normal'` 兜底）
 *     ⇒ 只有 id 比对能认出 Cody 会话。
 *
 * ⚠️ `kind` 的字面量 `'cody'` 是**跨端协议** —— 与服务端
 *    `YinianChatSession.kind` 的取值逐字一致，改名即破坏兼容。
 *
 * ============================================================================
 * ⭐ 为什么零 import
 * ============================================================================
 *
 * 本仓的 `node --test` 跑 `.test.mjs`，Node 的类型剥离**不做模块解析补全**
 * （源码里是 extensionless import，只有 bundler 能解析）⇒ 被测模块一旦 import
 * 别的模块，`node --test` 就报 "Cannot find module"。
 * ⇒ 「要能单测的纯逻辑」一律放零依赖文件里（同 `src/lib/rich-events.ts` 的
 *    文件头规矩）。
 */

/** 服务端 `YinianChatSession.kind` 里「我的 Cody」那一档的取值（跨端协议，勿改）。 */
export const CODY_SESSION_KIND = "cody";

/**
 * 「我的 Cody」的**端侧本地常量**显示名。
 *
 * ⚠️ 服务端 `title` 字段只作文档用途、**不渲染**（契约 §5.4）——
 *    三端显示名统一是这个本地常量 ⇒ 端侧不读服务端 title。
 */
export const CODY_DISPLAY_NAME = "我的 Cody";

/** 会话行里判「是不是 Cody 会话」需要的最小形状（不绑死 ChatSession 类型）。 */
export interface CodySessionLike {
  id: string;
  title?: string | null;
  /** 服务端 `sessionToApi()` 返回的 `kind`；老服务端/老数据可能没有 ⇒ 可空。 */
  kind?: string | null;
}

/**
 * 这条会话是不是「我的 Cody」？
 *
 * @param session 会话行（可空）
 * @param codySessionId `GET /assistant/cody/session` 返回的那个 id（可空）
 * @returns true = 是「我的 Cody」
 *
 * 双判据（任一命中即算）：
 *   ① `session.kind === 'cody'` —— 服务端权威标记；
 *   ② `session.id === codySessionId` —— 深链直进 / 老服务端无 kind 时的兜底。
 */
export function isCodySession(
  session: CodySessionLike | null | undefined,
  codySessionId?: string | null,
): boolean {
  if (!session) return false;
  if (session.kind === CODY_SESSION_KIND) return true;
  if (codySessionId && session.id === codySessionId) return true;
  return false;
}

/** 侧栏切分的输入。 */
export interface SplitSidebarInput {
  /**
   * 端侧维护的置顶集合（PC 侧栏 `AppShell` 里的 `pinnedIds`）。
   * ⚠️ 用它而不是 `c.pinned` —— 点 pin 立刻变位、失败回滚（既有口径）。
   * ⚠️ 可空（= 没有置顶集合 ⇒ 全算「最近」）。
   */
  pinnedIds?: ReadonlySet<string> | Set<string> | null;
  /** `GET /assistant/cody/session` 返回的 id（可空 = 还没拿到）。 */
  codySessionId?: string | null;
}

/** 侧栏切分的结果。 */
export interface SplitSidebarResult<T> {
  /** 「置顶」组（已排除 Cody 会话）。 */
  pinned: T[];
  /** 「最近」组（已排除 Cody 会话）。 */
  recent: T[];
}

/**
 * 把会话列表切成侧栏的「置顶 / 最近」两组，**并把 Cody 会话排除掉**。
 *
 * ⚠️ **排除是硬要求**（见文件头「为什么必须排除」）：Cody 会话 `pinned=true`
 *    ⇒ 不排除的话它会出现在「置顶」组里 ⇒ 用户看到两个「我的 Cody」。
 *
 * @param chats 服务端会话列表（`getChats()` 的结果）
 * @param input 见 `SplitSidebarInput`
 */
export function splitSessionsForSidebar<T extends CodySessionLike>(
  chats: readonly T[] | null | undefined,
  input: SplitSidebarInput,
): SplitSidebarResult<T> {
  const list = chats ?? [];
  const { codySessionId } = input;
  const pinnedIds = input.pinnedIds ?? new Set<string>();
  const pinned: T[] = [];
  const recent: T[] = [];
  for (const c of list) {
    // ① Cody 会话 —— 走顶部那个固定橙色入口，**不进列表**
    if (isCodySession(c, codySessionId)) continue;
    // ② 其余按端侧置顶集合切分
    if (pinnedIds.has(c.id)) pinned.push(c);
    else recent.push(c);
  }
  return { pinned, recent };
}

/**
 * 会话页顶栏该显示什么标题。
 *
 * ⚠️ 「我的 Cody」是**本地常量**（契约 §5.4：服务端 title 只作文档用途、不渲染）
 *    ⇒ 命中 Cody 会话时**不读** `session.title`。
 *
 * @param session 当前会话行（可空 —— 深链直进时可能还没加载出来）
 * @param codySessionId `GET /assistant/cody/session` 返回的 id（可空）
 * @param fallback 非 Cody 会话时的兜底标题（通常是服务端持久化的 `title`）
 * @param currentSessionId 当前会话 id（可空）——
 *   ⚠️ **深链直进的兜底**：会话列表还没加载出来时 `session` 是 null
 *      ⇒ 光靠 `session` 认不出「这条是不是 Cody 会话」⇒ 靠 id 比对。
 *      （用户直接打开 `/chat/<codyId>` 时就是这个情形。）
 */
export function codySessionTitle(
  session: CodySessionLike | null | undefined,
  codySessionId: string | null | undefined,
  fallback: string | null | undefined,
  currentSessionId?: string | null,
): string {
  if (isCodySession(session, codySessionId)) return CODY_DISPLAY_NAME;
  // 深链直进兜底：会话行还没加载出来 ⇒ 只能比 id
  if (
    currentSessionId &&
    codySessionId &&
    currentSessionId === codySessionId
  ) {
    return CODY_DISPLAY_NAME;
  }
  return fallback || "新对话";
}
