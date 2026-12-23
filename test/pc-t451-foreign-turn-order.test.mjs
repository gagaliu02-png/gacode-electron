// [T-451-pc · 2026-12-23] **别端发起的轮**（服务端起轮 / 安卓用户轮）在 PC 上倒挂 —— 回归钉。
//
// ---------------------------------------------------------------------------
// 报障（真机截图）
// ---------------------------------------------------------------------------
//   PC 停在会话页时：
//     · 服务端起轮（后台任务回报 / agent_message / cron），或
//     · 安卓端发起的用户轮
//   ⇒ 消息顺序倒挂：用户气泡跑到助手气泡**下面**；或新回复接着上一条回复显示 / 顺序错乱。
//
// ---------------------------------------------------------------------------
// 病根（三条，都落在常驻订阅那条流上）
// ---------------------------------------------------------------------------
//   ① 切轮（`claimPersistentFrame().switched`）时**只换 turnKey**，per-turn 渲染态
//      （正文 / 阶段 / 事件累加器、计时、行 id 锚点）**没复位**
//      ⇒ 上一轮的残留漏给这一轮（`beginSubscribedTurn` 修）。
//   ② 别端发起的 user 行（`user_row_created`）原来**直接 return** ⇒ PC 看不到那条 user 消息；
//      终态转正时又拿本端**上一条**乐观行当「本轮 user 行」⇒ 顺序错乱。
//   ③ 切轮那一帧与复位在**同一个 tick** ⇒ React state 还没 flush
//      ⇒ 闭包里的迟到帧闸判据还是上一轮的 ⇒ **新轮第一帧正文被整帧吞掉**。
//
// ---------------------------------------------------------------------------
// 钉住的判据
// ---------------------------------------------------------------------------
//   A  位置语义（纯函数 `src/lib/optimistic-merge.ts`）：
//      别端 user 行插在本轮 assistant **前**；别端轮终态时 assistant 插在**本轮** user 行后；
//      本端轮（乐观行 + cid）行为逐字不变。
//   B  切轮判据 + 新轮首帧（纯函数 `src/lib/foreign-turn.ts`）：
//      本端轮不复位 / 别端轮复位 / 本端在飞时（回放旧轮）不复位 / 新轮首帧不被迟到帧闸吞掉。
//   C  接线（源码断言，仓库同款手法）：
//      切轮复位、ref 镜像归零、别端 user 行放行、终态只认本端乐观行 + 传本轮 cid。
//
// 运行: node --test test/pc-t451-foreign-turn-order.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";
import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

import {
  upsertHistoryRow,
  promoteTurnToHistory,
} from "../src/lib/optimistic-merge.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const DETAIL = "src/routes/ChatDetail.tsx";
const rawDetail = readFileSync(join(REPO, DETAIL), "utf8");
const code = stripComments(rawDetail, DETAIL);

// `src/lib/foreign-turn.ts` 有运行时 import（`./sse/late-frame` + `./optimistic-merge`）
// ⇒ Node ESM 的相对导入必须带扩展名 ⇒ 走仓库同款 loader（编译成 .mjs 落临时目录再 import）。
const dir = makeTmpDir("verify-pc-t451-foreign-turn");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");
writeModule(dir, "late-frame", repoSrc("src/lib/sse/late-frame.ts"));
writeModule(dir, "optimistic-merge", repoSrc("src/lib/optimistic-merge.ts"));
const foreignTurnUrl = writeModule(dir, "foreign-turn", repoSrc("src/lib/foreign-turn.ts"), {
  rewriteImports: [
    ["./sse/late-frame", "./late-frame.mjs"],
    ["./optimistic-merge", "./optimistic-merge.mjs"],
  ],
});
const {
  shouldResetSubscribedTurn,
  decideSubscribedFrameWrite,
  turnIdentityOf,
  setHasTurnIdentity,
  sameTurnIdentity,
  findTurnCid,
} = await import(foreignTurnUrl);

// ── 夹具 ────────────────────────────────────────────────────────────────
const oldUserRow = {
  id: "m-old-user",
  role: "user",
  content: "上一轮的问题",
  createdAt: "2026-12-23T00:00:00.000Z",
  clientMsgId: "01JCIDOLD0001",
};
const oldAsstRow = {
  id: "m-old-asst",
  role: "assistant",
  content: "上一轮的回答",
  createdAt: "2026-12-23T00:00:02.000Z",
  turnKey: "tk_old_1",
};
/** 别端（安卓）发起的 user 行 —— 服务端那一行，带自己的 cid。 */
const foreignUserRow = {
  id: "9001",
  role: "user",
  content: "检查一下",
  createdAt: "2026-12-23T01:00:00.000Z",
  clientMsgId: "01JCIDANDROID1",
};
/** 本端乐观行（本端自己发的那条）。 */
const ownPendingUser = {
  id: "local-user-1",
  role: "user",
  content: "检查一下",
  createdAt: "2026-12-23T02:00:00.000Z",
  clientMsgId: "01JCIDOWN0001",
};

const roles = (rows) => rows.map((r) => r.role);
const ids = (rows) => rows.map((r) => r.id);

// ═══════════════════════════════════════════════════════════════════════════
// A · 位置语义（纯函数）
// ═══════════════════════════════════════════════════════════════════════════
test("A1 别端 user 行 upsert：本轮 assistant 已在缓存 ⇒ 插在它前面", () => {
  const asst = {
    id: "local-asst-1",
    role: "assistant",
    content: "后台任务回报…",
    createdAt: "2026-12-23T01:00:05.000Z",
    turnKey: "tk_android_1",
  };
  const next = upsertHistoryRow([oldUserRow, oldAsstRow, asst], foreignUserRow, {
    turnKey: "tk_android_1",
    clientMsgId: foreignUserRow.clientMsgId,
  });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[2].id, "9001");
  assert.ok(
    next.findIndex((r) => r.id === "9001") <
      next.findIndex((r) => r.id === "local-asst-1"),
    "★ 别端 user 行必须在本轮 assistant 之前",
  );
});

test("A2 别端 user 行 upsert：本轮 assistant 不在缓存 ⇒ 追加末尾（老行为）", () => {
  const next = upsertHistoryRow([oldUserRow, oldAsstRow], foreignUserRow, {
    turnKey: "tk_android_1",
    clientMsgId: foreignUserRow.clientMsgId,
  });
  assert.deepEqual(roles(next), ["user", "assistant", "user"]);
  assert.equal(next[2].id, "9001");
});

test("A3 别端轮终态：assistant 插在**本轮** user 行后面（不是旧 user 行后面 / 不是末尾）", () => {
  // 缓存：上一轮的 user/assistant + 别端那一轮的 user 行（事件先到）
  const cache = [oldUserRow, oldAsstRow, foreignUserRow];
  const asst = {
    id: "local-asst-1",
    role: "assistant",
    content: "我看看",
    createdAt: "2026-12-23T01:00:05.000Z",
    turnKey: "tk_android_1",
  };
  const next = promoteTurnToHistory(cache, {
    userRow: null, // 别端轮：本端没有乐观行
    assistantRow: asst,
    clientMsgId: foreignUserRow.clientMsgId, // 本轮 user 行的 cid
  });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(
    next[3].id,
    "local-asst-1",
    "★ assistant 必须紧跟在本轮 user 行后面",
  );
  assert.ok(
    next.findIndex((r) => r.id === "local-asst-1") >
      next.findIndex((r) => r.id === "9001"),
    "★ assistant 必须在别端那条 user 行之后",
  );
});

test("A4 别端轮终态：缓存里 user 行排在 assistant 后面（倒挂残留）⇒ 收尾归一挪回前面", () => {
  const asst = {
    id: "local-asst-1",
    role: "assistant",
    content: "我看看",
    createdAt: "2026-12-23T01:00:05.000Z",
    turnKey: "tk_android_1",
  };
  const bad = [oldUserRow, oldAsstRow, asst, foreignUserRow];
  const next = promoteTurnToHistory(bad, {
    userRow: null,
    assistantRow: asst,
    clientMsgId: foreignUserRow.clientMsgId,
  });
  const uIdx = next.findIndex((r) => r.id === "9001");
  const aIdx = next.findIndex((r) => r.id === "local-asst-1");
  assert.ok(uIdx >= 0 && aIdx >= 0, "两行都要在缓存里");
  assert.ok(uIdx < aIdx, `★ user 必须在 assistant 前（user=${uIdx}, assistant=${aIdx}）`);
});

test("A5 本端轮不受影响：乐观行 + assistant ⇒ user 在 assistant 前（老行为逐字不变）", () => {
  const asst = {
    id: "local-asst-2",
    role: "assistant",
    content: "好的",
    createdAt: "2026-12-23T02:00:05.000Z",
    turnKey: "tk_own_1",
  };
  const next = promoteTurnToHistory([oldUserRow, oldAsstRow], {
    userRow: ownPendingUser,
    assistantRow: asst,
  });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[2].id, "local-user-1");
  assert.equal(next[3].id, "local-asst-2");
});

test("A6 本端轮不传 clientMsgId 时（老调用点）行为与传了的一样", () => {
  const asst = {
    id: "local-asst-3",
    role: "assistant",
    content: "好的",
    createdAt: "2026-12-23T03:00:05.000Z",
    turnKey: "tk_own_2",
  };
  const a = promoteTurnToHistory([], { userRow: ownPendingUser, assistantRow: asst });
  const b = promoteTurnToHistory([], {
    userRow: ownPendingUser,
    assistantRow: asst,
    clientMsgId: null,
  });
  assert.deepEqual(ids(a), ids(b));
  assert.deepEqual(ids(a), ["local-user-1", "local-asst-3"]);
});

test("A7 幂等：同一轮转正两次 ⇒ 长度不变、顺序不变", () => {
  const asst = {
    id: "local-asst-4",
    role: "assistant",
    content: "我看看",
    createdAt: "2026-12-23T01:00:05.000Z",
    turnKey: "tk_android_1",
  };
  const once = promoteTurnToHistory([oldUserRow, oldAsstRow, foreignUserRow], {
    userRow: null,
    assistantRow: asst,
    clientMsgId: foreignUserRow.clientMsgId,
  });
  const twice = promoteTurnToHistory(once, {
    userRow: null,
    assistantRow: asst,
    clientMsgId: foreignUserRow.clientMsgId,
  });
  assert.deepEqual(ids(twice), ids(once));
  assert.equal(twice.length, once.length);
});

// ═══════════════════════════════════════════════════════════════════════════
// B · 切轮判据 + 新轮首帧（纯函数 `src/lib/foreign-turn.ts`）
// ═══════════════════════════════════════════════════════════════════════════
test("B1 本端发起的轮 ⇒ 不复位（startStream 已复位过）", () => {
  const own = new Set(["tk_own_1"]);
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_own_1", ownTurnKeys: own }),
    false,
  );
});

test("B2 服务端起轮 / 安卓发起的轮 ⇒ 复位 per-turn 渲染态", () => {
  const own = new Set(["tk_own_1"]);
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_android_1", ownTurnKeys: own }),
    true,
  );
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_machine_1", ownTurnKeys: own }),
    true,
  );
  // 连「本端发起过哪些轮」都不知道 ⇒ 仍按「不是本端轮」处理（宁可复位，别漏残留）
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_x", ownTurnKeys: null }),
    true,
  );
});

test("B3 本端还有一轮在飞（回放旧轮帧）⇒ 不复位（别把在飞的那一行清掉）", () => {
  const own = new Set(["tk_own_1"]);
  assert.equal(
    shouldResetSubscribedTurn({
      turnKey: "tk_old_replay",
      ownTurnKeys: own,
      ownTurnInFlight: true,
    }),
    false,
  );
});

test("B4 帧不带 turnKey（老服务端）⇒ 不复位（老行为逐字不变）", () => {
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: null, ownTurnKeys: new Set() }),
    false,
  );
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "   ", ownTurnKeys: new Set() }),
    false,
  );
});

test("B5 新轮首帧不被「迟到帧闸」吞掉", () => {
  // 上一轮已收尾（finishedAt != null 且没有流式行）⇒ 老判据会吞掉这一帧
  assert.equal(
    decideSubscribedFrameWrite(
      { freshTurn: false, streaming: false, finishedAt: 123 },
      false,
    ).writeContent,
    false,
  );
  // 刚切轮的那一帧 ⇒ 必须写
  assert.equal(
    decideSubscribedFrameWrite(
      { freshTurn: true, streaming: false, finishedAt: 123 },
      false,
    ).writeContent,
    true,
  );
  // 不是新轮首帧、仍在流式中 ⇒ 照常写
  assert.equal(
    decideSubscribedFrameWrite(
      { freshTurn: false, streaming: true, finishedAt: null },
      false,
    ).writeContent,
    true,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// B6 · ★ [T-451-pc · PM 复审 M1/M2] **轮次身份比较必须按「基键」**
//   （本轮被补充切段后 turnKey 带 `#N`，而集合 / 映射里存的是基键）
// ═══════════════════════════════════════════════════════════════════════════
test("B6a turnIdentityOf 取基键（段锚点 ⇒ 基键）", () => {
  assert.equal(turnIdentityOf("tk_abc"), "tk_abc");
  assert.equal(turnIdentityOf("tk_abc#2"), "tk_abc");
  assert.equal(turnIdentityOf("tk_abc#12"), "tk_abc");
  assert.equal(turnIdentityOf("  tk_abc#2  "), "tk_abc");
  assert.equal(turnIdentityOf(null), null);
  assert.equal(turnIdentityOf(""), null);
});

test("B6b setHasTurnIdentity：段锚点也能命中集合里的基键", () => {
  const own = new Set(["tk_own_1"]);
  assert.equal(setHasTurnIdentity(own, "tk_own_1"), true);
  assert.equal(
    setHasTurnIdentity(own, "tk_own_1#2"),
    true,
    "★ 本端轮被补充切段后（turnKey 带 #2）必须仍认得是本端轮",
  );
  assert.equal(setHasTurnIdentity(own, "tk_other"), false);
  assert.equal(setHasTurnIdentity(own, "tk_other#2"), false);
  assert.equal(setHasTurnIdentity(null, "tk_own_1"), false);
  assert.equal(setHasTurnIdentity(own, null), false);
});

test("B6c sameTurnIdentity：段锚点与基键是同一轮", () => {
  assert.equal(sameTurnIdentity("tk_abc", "tk_abc"), true);
  assert.equal(sameTurnIdentity("tk_abc#2", "tk_abc"), true);
  assert.equal(sameTurnIdentity("tk_abc", "tk_abc#2"), true);
  assert.equal(sameTurnIdentity("tk_abc#2", "tk_abc#3"), true);
  assert.equal(sameTurnIdentity("tk_abc", "tk_other"), false);
  assert.equal(sameTurnIdentity(null, "tk_abc"), false);
  assert.equal(sameTurnIdentity("tk_abc", null), false);
});

test("B6d findTurnCid：按基键查得到（表里存基键、查的是段锚点）", () => {
  const table = new Map([["tk_abc", "01JCIDANDROID1"]]);
  assert.equal(findTurnCid(table, "tk_abc"), "01JCIDANDROID1");
  assert.equal(
    findTurnCid(table, "tk_abc#2"),
    "01JCIDANDROID1",
    "★ 别端轮被切段后（frozenTk 带 #2）也要查得到本轮 cid",
  );
  assert.equal(findTurnCid(table, "tk_other"), null);
  assert.equal(findTurnCid(null, "tk_abc"), null);
  assert.equal(findTurnCid(table, null), null);
});

test("B6e shouldResetSubscribedTurn：帧带段锚点时也认得出「本端轮」⇒ 不复位", () => {
  const own = new Set(["tk_own_1"]);
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_own_1#2", ownTurnKeys: own }),
    false,
    "★ 本端轮被切段后不许被当成别端轮复位",
  );
  assert.equal(
    shouldResetSubscribedTurn({ turnKey: "tk_other#2", ownTurnKeys: own }),
    true,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// C · 接线（源码断言）
// ═══════════════════════════════════════════════════════════════════════════
test("C1 常驻订阅切轮 ⇒ 走 shouldResetSubscribedTurn + beginSubscribedTurn", () => {
  const at = code.indexOf("void persistentSub.start({");
  assert.ok(at > 0, "找不到常驻订阅 effect");
  const body = code.slice(at, at + 9000);
  assert.match(body, /claim\.switched/);
  assert.match(body, /shouldResetSubscribedTurn\(\{/);
  assert.match(body, /beginSubscribedTurnRef\.current\?\.\(\)/);
  // 复位必须在本轮帧处理**之前**（同一 tick ⇒ 累加器先归零）
  assert.ok(
    body.indexOf("beginSubscribedTurnRef.current?.()") <
      body.indexOf("handleStreamChunkRef.current?.(chunk"),
    "★ 切轮复位必须早于帧处理",
  );
});

test("C2 切轮判据不许用会话级归属 ownTurnSessionIdRef（会把别端轮误判成本端轮）", () => {
  const at = code.indexOf("shouldResetSubscribedTurn({");
  assert.ok(at > 0);
  const window = code.slice(Math.max(0, at - 1200), at + 400);
  assert.ok(
    !/shouldResetSubscribedTurn\(\{[^}]*ownTurnSessionIdRef/.test(window),
    "⛔ 切轮判据不许依赖 ownTurnSessionIdRef（会话级归属 ⇒ 别端轮被误判）",
  );
  assert.match(code, /ownTurnKeys:\s*ownTurnKeysRef\.current/);
});

test("C3 beginSubscribedTurn 复位 per-turn 渲染态（累加器 / 行 id / 计时 / 锚点）", () => {
  const start = code.indexOf("const beginSubscribedTurn = useCallback(");
  assert.ok(start > 0, "找不到 beginSubscribedTurn");
  const end = code.indexOf("beginSubscribedTurnRef.current = beginSubscribedTurn;", start);
  const body = code.slice(start, end);
  assert.match(body, /resetStreamingAccumulation\(\)/, "累加器要归零");
  assert.match(body, /localRowIdRef\.current = null/, "流式行身份要归零");
  assert.match(body, /streamingTimingRef\.current = null/, "计时 ref 要归零");
  assert.match(body, /turnAnchorRef\.current = null/, "行 id 锚点要归零（新轮不再复用上一轮的行 id）");
  // 累加器归零必须真的清掉正文 / 阶段的 ref 镜像
  const resetAt = code.indexOf("const resetStreamingAccumulation = useCallback(");
  const resetBody = code.slice(resetAt, resetAt + 1200);
  assert.match(resetBody, /streamingContentRef\.current = ""/);
  assert.match(resetBody, /streamingPhasesRef\.current = \[\]/);
});

test("C4 clearLocalRow 归零正文 / 阶段的 ref 镜像（不只清 state）", () => {
  const start = code.indexOf("const clearLocalRow = useCallback");
  const end = code.indexOf("}, [cancelFirstFrameWatchdog]);", start);
  const body = code.slice(start, end);
  assert.match(
    body,
    /streamingContentRef\.current = ""/,
    "★ clearLocalRow 必须清正文 ref（否则下一轮正文接在上一轮后面）",
  );
  assert.match(
    body,
    /streamingPhasesRef\.current = \[\]/,
    "★ clearLocalRow 必须清阶段 ref（否则下一轮阶段接在上一轮后面）",
  );
});

test("C5 终态分支的冻结长度读**冻结行快照**（不再读已清空的正文 ref）", () => {
  const at = code.indexOf("const frozenLen =");
  assert.ok(at > 0, "找不到 frozenLen");
  const window = code.slice(at, at + 600);
  assert.match(
    window,
    /frozenAssistantRowRef\.current/,
    "★ frozenLen 必须读冻结行快照（clearLocalRow 已把正文 ref 归零）",
  );
  assert.ok(
    !/const frozenLen = streamingContentRef\.current\.length/.test(window),
    "⛔ 不许再读已清空的 streamingContentRef",
  );
});

test("C6 handleUserRowCreated 放行别端 user 行（并按事件内容兜底）", () => {
  const start = code.indexOf("const handleUserRowCreated = useCallback(");
  assert.ok(start > 0);
  const end = code.indexOf("useEffect(() => {", start);
  const body = code.slice(start, end);
  assert.match(
    body,
    /if \(!mine && !cid\) return;/,
    "★ 别端 user 行（带 cid）不许再被直接丢掉",
  );
  assert.match(body, /ev\?\.content != null/, "拉不到服务端行时用事件自带的正文兜底");
  assert.match(
    body,
    /turnUserCidRef\.current\.set\(/,
    "★ 记下「本轮 user 行的 cid」（终态转正时用它定位）",
  );
  // 本地乐观行退休只对本端那条生效
  assert.match(body, /if \(mine\) setPendingUserAdopted\(true\)/);
});

test("C7 终态转正：本端乐观行只在本端轮用 + 传本轮 cid", () => {
  const doneAt = code.indexOf("if (isTerminalDone(chunk)) {");
  assert.ok(doneAt > 0);
  const tail = code.slice(doneAt, doneAt + 8000);
  assert.match(tail, /const ownTurn =/, "★ 终态要判「这一轮是不是本端发起的」");
  assert.match(
    tail,
    /const pendingUser = ownTurn \? pendingUserMsgRef\.current : null/,
    "★ 本端乐观行只在本端轮用（别端轮拿它会把顺序带偏）",
  );
  assert.match(
    tail,
    /clientMsgId: turnUserCid/,
    "★ 别端轮要传本轮 user 行的 cid（assistant 排在它后面）",
  );
  // ★ [T-451-pc · M1] cid 查找按基键（不再直接 get）。
  assert.match(tail, /findTurnCid\(turnUserCidRef\.current, frozenTk\)/);
});

test("C8 新轮首帧：切轮时置标记、帧处理时消费", () => {
  assert.match(code, /const subscribedTurnFreshRef = useRef\(false\)/);
  const setAt = code.indexOf("subscribedTurnFreshRef.current = true;");
  assert.ok(setAt > 0, "切轮时必须置「新轮首帧」标记");
  assert.match(code, /const freshTurn = subscribedTurnFreshRef\.current;/);
  assert.match(code, /subscribedTurnFreshRef\.current = false;/);
  assert.match(code, /decideSubscribedFrameWrite\(\s*\{/);
});

test("C9 「轮次 → user 行 cid」映射切会话清空", () => {
  assert.match(code, /const turnUserCidRef = useRef<Map<string, string>>\(new Map\(\)\)/);
  assert.match(code, /turnUserCidRef\.current\.clear\(\)/);
});

test("C10 本轮没有冻结行（补充切开 / 零产出）⇒ 仍把本端乐观 user 行按身份进缓存", () => {
  const doneAt = code.indexOf("if (isTerminalDone(chunk)) {");
  assert.ok(doneAt > 0);
  const tail = code.slice(doneAt, doneAt + 9000);
  // 冻结行只认「这一轮的」（`frozeThisTurn`）
  assert.match(tail, /const frozeThisTurn\s*=/);
  assert.match(tail, /const localHistoryRow: ChatMessage \| null =/);
  // 没有冻结行 ⇒ 走「只转正 user 行」那条支路（不许把乐观行留在渲染层末尾 ⇒ 倒挂）
  assert.match(tail, /\} else if \(localUserRow\) \{/);
  assert.match(tail, /upsertHistoryRow\(list, localUserRow, \{/);
  // 服务端那一行已经到了 ⇒ 不重复插（保留服务端 id）
  assert.match(
    tail,
    /if \(key && list\.some\(\(m\) => mergeKeyOf\(m\) === key\)\) return old;/,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// C11 · ★ [T-451-pc · PM 复审 M1/M2/L1/L2] 复审项的接线断言
// ═══════════════════════════════════════════════════════════════════════════
test("C11a 终态：本端轮判定 / cid 查找都按**基键**（不许全等比较）", () => {
  const doneAt = code.indexOf("if (isTerminalDone(chunk)) {");
  assert.ok(doneAt > 0);
  const tail = code.slice(doneAt, doneAt + 9000);
  assert.match(
    tail,
    /setHasTurnIdentity\(ownTurnKeysRef\.current, frozenTk\)/,
    "★ 本端轮判定必须按基键（段锚点 tk#N 也要认得）",
  );
  assert.match(
    tail,
    /sameTurnIdentity\(pendingUserTurnKeyRef\.current, frozenTk\)/,
    "★ 乐观行归属判定必须按基键",
  );
  assert.match(
    tail,
    /findTurnCid\(turnUserCidRef\.current, frozenTk\)/,
    "★ 本轮 cid 必须按基键查",
  );
  assert.ok(
    !/ownTurnKeysRef\.current\.has\(frozenTk\)/.test(tail),
    "⛔ 不许再拿基键集合跟段锚点做全等比较（M1）",
  );
  assert.ok(
    !/turnUserCidRef\.current\.get\(frozenTk\)/.test(tail),
    "⛔ 不许再拿基键映射跟段锚点做全等查表（M1）",
  );
});

test("C11b 在飞判定按基键（回放旧轮帧时不许复位掉在飞的那一行）", () => {
  const at = code.indexOf("const ownInFlight =");
  assert.ok(at > 0, "找不到 ownInFlight 判定");
  const window = code.slice(at, at + 400);
  assert.match(
    window,
    /setHasTurnIdentity\(ownTurnKeysRef\.current, prevTurnKey\)/,
    "★ ownInFlight 必须按基键判（M2）",
  );
  assert.ok(
    !/ownTurnKeysRef\.current\.has\(prevTurnKey\)/.test(window),
    "⛔ 不许再拿基键集合跟段锚点做全等比较（M2）",
  );
});

test("C11c turnUserCidRef 按**基键**写（事件带段锚点也认得）", () => {
  const start = code.indexOf("const handleUserRowCreated = useCallback(");
  assert.ok(start > 0);
  const end = code.indexOf("useEffect(() => {", start);
  const body = code.slice(start, end);
  assert.match(
    body,
    /turnUserCidRef\.current\.set\(turnIdentityOf\(evTurnKey\) \?\? evTurnKey, cid\)/,
    "★ 记 cid 必须按基键存",
  );
});

test("C11d handleUserRowCreated 不用嵌套三元（规则禁止）", () => {
  const start = code.indexOf("const handleUserRowCreated = useCallback(");
  assert.ok(start > 0);
  const end = code.indexOf("useEffect(() => {", start);
  const body = code.slice(start, end);
  assert.ok(
    !/fetched\s*\?\?[\s\S]{0,600}\?[\s\S]{0,600}\?/.test(body),
    "⛔ 「拉不到 ⇒ 乐观行兜底 ⇒ 事件正文兜底」不许写成嵌套三元（L1）",
  );
  assert.match(body, /let row: ChatMessage \| null = fetched;/);
  assert.match(body, /if \(!row && pending && mine\) \{/);
  assert.match(body, /if \(!row && ev\?\.content != null\) \{/);
});

test("C11e beginSubscribedTurn 的锚点注释与代码一致（不写死锚点）", () => {
  const start = code.indexOf("const beginSubscribedTurn = useCallback(");
  assert.ok(start > 0);
  const end = code.indexOf("beginSubscribedTurnRef.current = beginSubscribedTurn;", start);
  const body = code.slice(start, end);
  assert.match(body, /turnAnchorRef\.current = null;/);
  assert.ok(
    !/turnAnchorRef\.current = Date\.now\(\)/.test(body),
    "⛔ 锚点不许在切轮时写死（下一帧 ensureRow 自己取）",
  );
  const raw = rawDetail.slice(rawDetail.indexOf("const beginSubscribedTurn = useCallback("));
  const rawBody = raw.slice(0, raw.indexOf("beginSubscribedTurnRef.current = beginSubscribedTurn;"));
  assert.ok(
    /锚点归零/.test(rawBody),
    "★ 注释要写「锚点归零」（与代码一致，L2）",
  );
  assert.ok(
    !/新锚点（毫秒）/.test(rawBody),
    "⛔ 注释不许说「新锚点」（代码是置 null，L2）",
  );
});
