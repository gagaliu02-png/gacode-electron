// =========================================================================
// chat-supplement-drafts —— 「插入本轮」乐观补充行的本机持久化 (T-399)
//
// ---------------------------------------------------------------------------
// 为什么要有这个文件
// ---------------------------------------------------------------------------
//   foldQueueItem 成功后端侧立刻插一条 `supplement:<inboxId>` 的 user 气泡，
//   但服务端是在**下一个工具边界**才把它写进 chat message（带 metadata.inbox_id）。
//   窗口里一刷新，这条乐观行就丢了（安卓落 Room，PC 原本只在内存 cutRows 里）。
//
//   PC 没有 Room / IndexedDB —— 本仓既有本机持久化都走 localStorage
//   （chat-pending-approvals / deliverable-deleted-store / turn-record-store）。
//   这里沿用同一套：只存展示所需的最小字段（身份 + 正文 + 时间），
//   按 sessionId 分键；服务端行到位后按 mergeKeyOf 的 `supp:` 身份收敛。
// =========================================================================

const STORAGE_KEY = "gacode.chat.supplement-drafts.v1";

/** 落盘的一条补充草稿 —— 与 `SupplementRow` 同形状（kind/role/id/content/createdAt/turnKey）。 */
export interface SupplementDraft {
  kind: "supplement";
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  turnKey?: string | null;
}

type StoredShape = Record<string, SupplementDraft[]>;

function storage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function isDraft(v: unknown): v is SupplementDraft {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    o.kind === "supplement" &&
    typeof o.id === "string" &&
    o.id.startsWith("supplement:") &&
    (o.role === "user" || o.role === "assistant") &&
    typeof o.content === "string" &&
    typeof o.createdAt === "string"
  );
}

/** 读全部草稿（坏 JSON ⇒ 空，不打断主链路）。 */
export function readAllSupplementDrafts(): StoredShape {
  const s = storage();
  if (!s) return {};
  try {
    const raw = s.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: StoredShape = {};
    for (const [sid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const kept = list.filter(isDraft);
      if (kept.length > 0) out[sid] = kept;
    }
    return out;
  } catch {
    return {};
  }
}

/** 读某个会话的补充草稿。 */
export function loadSupplementDrafts(sessionId: string): SupplementDraft[] {
  if (!sessionId) return [];
  return readAllSupplementDrafts()[sessionId] ?? [];
}

/** 落盘某个会话的补充草稿（空数组 ⇒ 删掉该 session 的键）。 */
export function saveSupplementDrafts(
  sessionId: string,
  drafts: SupplementDraft[],
): void {
  const s = storage();
  if (!s || !sessionId) return;
  try {
    const all = readAllSupplementDrafts();
    if (drafts.length === 0) {
      delete all[sessionId];
    } else {
      all[sessionId] = drafts;
    }
    s.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch (err) {
    // 隐私模式 / quota 满 ⇒ 只留内存态，不冒泡打断主链路。
    console.warn("[supplement-drafts] 落盘失败, 降级到内存态:", err);
  }
}

/** 加一条草稿（按 id 去重，先到先留）。 */
export function addSupplementDraft(
  drafts: SupplementDraft[],
  draft: SupplementDraft,
): SupplementDraft[] {
  if (!draft.id) return drafts;
  if (drafts.some((d) => d.id === draft.id)) return drafts;
  return [...drafts, draft];
}

/** 移除一条草稿（服务端行到位 / 用户删除队列项时调用）。 */
export function removeSupplementDraft(
  drafts: SupplementDraft[],
  id: string,
): SupplementDraft[] {
  const next = drafts.filter((d) => d.id !== id);
  return next.length === drafts.length ? drafts : next;
}
