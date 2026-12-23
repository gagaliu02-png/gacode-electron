// [T-426-pc · 2026-12-21] **T-416 回归**：新会话用户气泡显示在 Cody 回复下方（退出重进自愈）。
//
// ---------------------------------------------------------------------------
// 病根链（真机 bug）
// ---------------------------------------------------------------------------
//   1. T-416 删掉了终态后 2s 的 history invalidate，改为 done 分支 `setQueryData`
//      把冻结 assistant 行**追加到缓存末尾**；
//   2. 负责把 user 行进缓存的 `user_row_created` → `handleUserRowCreated` 用闭包
//      `pendingUserMsg?.clientMsgId` 判「是不是我这条」，但常驻订阅 effect 依赖只有
//      `[chatId]`（注册的是挂载时版本，当时 pendingUserMsg=null）⇒ `mine` 恒 false
//      ⇒ user 行永远没进 history 缓存；
//   3. 渲染层 `historyHasSameUser=false` ⇒ 乐观 user 行拼在 `baseWithoutSplitTurn` 末尾
//      ⇒ `[…, assistant, 乐观user]` ⇒ 倒挂。
//
// ---------------------------------------------------------------------------
// 钉住的判据
// ---------------------------------------------------------------------------
//   A  done 分支转正（`promoteTurnToHistory`）：无 user_row_created 事件时，
//      缓存顺序 user 在 assistant 前（模拟真机场景）
//   B  `handleUserRowCreated` 读 `pendingUserMsgRef`（不是闭包 state）+ ref 在每处 setter
//      同步写（两处 setPendingUserMsg + 切会话 reset）
//   C  `user_row_created` 先到、done 后到 ⇒ 不重复 user 行、顺序 [user, assistant]
//   D  已有 user 行在缓存时 done 分支不重复插入
//   E  `upsertHistoryRow` 基础位置语义（用户行插在本轮 assistant 前 / assistant 插在 user 后）
//
// 运行: node --test test/pc-t426-user-row-order.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  upsertHistoryRow,
  promoteTurnToHistory,
} from "../src/lib/optimistic-merge.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const DETAIL = "src/routes/ChatDetail.tsx";
const rawDetail = readFileSync(join(REPO, DETAIL), "utf8");
const code = stripComments(rawDetail, DETAIL);

// ── 夹具 ────────────────────────────────────────────────────────────────
const userRow = (over = {}) => ({
  id: "local-user-1",
  role: "user",
  content: "你好",
  createdAt: "2026-12-21T00:00:00.000Z",
  clientMsgId: "01JCIDUSER0001",
  ...over,
});
const asstRow = (over = {}) => ({
  id: "local-assistant-1",
  role: "assistant",
  content: "在的",
  createdAt: "2026-12-21T00:00:02.000Z",
  turnKey: "tk_t426_1",
  ...over,
});
const oldTurnRow = (over = {}) => ({
  id: "m-old-1",
  role: "user",
  content: "上一轮的问题",
  createdAt: "2026-12-20T00:00:00.000Z",
  clientMsgId: "01JCIDOLD0001",
  ...over,
});
const oldAsstRow = (over = {}) => ({
  id: "m-old-2",
  role: "assistant",
  content: "上一轮的回答",
  createdAt: "2026-12-20T00:00:02.000Z",
  turnKey: "tk_old_1",
  ...over,
});

const roles = (rows) => rows.map((r) => r.role);
const ids = (rows) => rows.map((r) => r.id);

// ═══════════════════════════════════════════════════════════════════════════
// A · done 分支转正（无 user_row_created 事件）⇒ user 在 assistant 前
// ═══════════════════════════════════════════════════════════════════════════
test("A1 done 转正（无 user_row_created）⇒ 缓存顺序 […, user, assistant]", () => {
  const cache = [oldTurnRow(), oldAsstRow()];
  const next = promoteTurnToHistory(cache, {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(ids(next), ["m-old-1", "m-old-2", "local-user-1", "local-assistant-1"]);
  // 本轮 user 必须紧贴在本轮 assistant 前面
  const uIdx = next.findIndex((m) => m.clientMsgId === "01JCUSER0001" || m.id === "local-user-1");
  const aIdx = next.findIndex((m) => m.turnKey === "tk_t426_1");
  assert.ok(uIdx >= 0 && aIdx >= 0, "本轮 user / assistant 都必须在缓存里");
  assert.ok(uIdx < aIdx, `★ user 必须在 assistant 前（实际 user=${uIdx}, assistant=${aIdx}）`);
  // 老数据保持原顺序
  assert.equal(next[0].id, "m-old-1");
  assert.equal(next[1].id, "m-old-2");
  // 不改入参
  assert.equal(cache.length, 2);
});

test("A2 done 转正：空缓存 ⇒ [user, assistant]", () => {
  const next = promoteTurnToHistory([], {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.deepEqual(roles(next), ["user", "assistant"]);
});

test("A3 done 转正：没有 pendingUser（服务端起轮）⇒ 不补 user 行，只写 assistant", () => {
  const cache = [oldTurnRow(), oldAsstRow()];
  const next = promoteTurnToHistory(cache, {
    userRow: null,
    assistantRow: asstRow(),
  });
  assert.deepEqual(roles(next), ["user", "assistant", "assistant"]);
  assert.equal(next.length, 3);
});

test("A4 转正后的 user 行不带 turnKey（不污染同轮身份 / 切开段过滤）", () => {
  const next = promoteTurnToHistory([], {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  const u = next[0];
  // 输入没有 turnKey ⇒ 转正后也不应被补上（api.mapHistoryRows 口径：user 行 turnKey 恒空）
  assert.equal(u.turnKey ?? null, null, "⛔ user 行不许盖本轮 turnKey");
  // 如果输入 user 行已带 turnKey，转正也不动它（不覆盖成 assistant 的）
  const withTk = promoteTurnToHistory([], {
    userRow: { ...userRow(), turnKey: "tk_t426_1" },
    assistantRow: asstRow(),
  });
  assert.equal(withTk[0].turnKey, "tk_t426_1", "输入自带 turnKey 时原样保留（不篡改）");
});

// ═══════════════════════════════════════════════════════════════════════════
// B · handleUserRowCreated 读 ref（不读闭包 state）+ 每处 setter 同步写 ref
// ═══════════════════════════════════════════════════════════════════════════
test("B1 存在 pendingUserMsgRef 镜像", () => {
  assert.match(
    code,
    /const pendingUserMsgRef\s*=\s*useRef<typeof pendingUserMsg>\(null\)/,
    "★ 必须有 pendingUserMsg 的 ref 镜像（handleUserRowCreated 要读到最新值）",
  );
});

test("B2 切会话 reset：setPendingUserMsg(null) 后同步置 ref 为 null", () => {
  const at = code.indexOf("setPendingUserMsg(null)");
  assert.ok(at > 0, "reset 里必须有 setPendingUserMsg(null)");
  const window = code.slice(at, at + 900);
  assert.match(
    window,
    /pendingUserMsgRef\.current\s*=\s*null/,
    "★ 切会话时 ref 也要置 null（旧会话乐观行不许再被 handler 认领）",
  );
});

test("B3 两处 setPendingUserMsg({...}) 之前都同步写 ref", () => {
  // startStream 一处 + enqueueIntoQueue(disposition==='started') 一处
  const setterRe = /setPendingUserMsg\(\{/g;
  const matches = [...code.matchAll(setterRe)];
  assert.equal(matches.length, 2, "应有且仅有两处 setPendingUserMsg({...}) 写入");
  for (const m of matches) {
    const before = code.slice(Math.max(0, m.index - 1200), m.index);
    assert.match(
      before,
      /pendingUserMsgRef\.current\s*=\s*nextPendingUser/,
      "★ 每处 setPendingUserMsg 前必须同步写 ref 镜像",
    );
    assert.match(before, /const nextPendingUser\s*=\s*\{/, "乐观行对象先构造再同时写 state + ref");
  }
});

test("B4 handleUserRowCreated 读 ref，不再用闭包 pendingUserMsg state 判 mine", () => {
  const start = code.indexOf("const handleUserRowCreated = useCallback(");
  assert.ok(start > 0, "找不到 handleUserRowCreated");
  const end = code.indexOf("useEffect(() => {", start);
  assert.ok(end > start, "找不到 handleUserRowCreated 结尾");
  const body = code.slice(start, end);
  // 判 mine 必须走 ref
  assert.match(
    body,
    /pendingUserMsgRef\.current/,
    "★ handleUserRowCreated 必须读 ref 镜像",
  );
  assert.ok(
    !/pendingUserMsg\?\.clientMsgId/.test(body),
    "⛔ 不许再读闭包 state pendingUserMsg?.clientMsgId（常驻订阅 effect 依赖只有 [chatId]，会拿挂载时版本）",
  );
  // deps 里不再有 pendingUserMsg?.clientMsgId ⇒ 回调引用稳定
  assert.ok(
    !/\[\s*chatId\s*,\s*pendingUserMsg\?\.clientMsgId/.test(body),
    "⛔ handleUserRowCreated 的 deps 不许依赖 pendingUserMsg?.clientMsgId（闭包过期根因）",
  );
});

test("B5 handleUserRowCreated 写缓存走 upsertHistoryRow（带 turnKey + clientMsgId 位置上下文）", () => {
  const start = code.indexOf("const handleUserRowCreated = useCallback(");
  const body = code.slice(start, code.indexOf("useEffect(() => {", start));
  assert.match(body, /upsertHistoryRow\(\s*existing\s*,\s*row\s*,/);
  assert.match(body, /turnKey:\s*evTurnKey/);
  assert.match(body, /clientMsgId:\s*cid/);
  // 拉不到服务端行时也要用乐观行兜底写进缓存（不许静默丢）
  // ★ [T-451-pc · L1] 原来的 `fetched ?? (… ? … : …)` 嵌套三元已拆成 if/else
  //   （规则禁止嵌套三元）⇒ 判据改成「兜底分支还在」。
  assert.match(
    body,
    /if \(!row && pending && mine\) \{/,
    "★ 拉不到服务端行时也要用乐观行兜底写进缓存（不许静默丢）",
  );
});

test("B6 done 分支转正走 promoteTurnToHistory（user 行取 ref 里的 pendingUserMsg）", () => {
  const doneAt = code.indexOf("if (isTerminalDone(chunk)) {");
  assert.ok(doneAt > 0);
  // 窗口覆盖整个终态分支（T-451 之后分支里多了「本轮轮次归属」判定 ⇒ 窗口调大）。
  const tail = code.slice(doneAt, doneAt + 9000);
  // ★ [T-451-pc] 判据从「无条件取 pendingUser」收窄为「**本端发起的轮**才取」
  //   （别端 / 服务端起的轮拿本端**上一条**乐观行当本轮 user 行 ⇒ 顺序错乱）。
  assert.match(tail, /const pendingUser = (ownTurn \? )?pendingUserMsgRef\.current/);
  assert.match(tail, /promoteTurnToHistory\(\s*list\s*,\s*\{/);
  assert.match(tail, /userRow:\s*localUserRow/);
  assert.match(tail, /assistantRow:\s*localHistoryRow/);
  assert.match(tail, /if \(pendingUser\) setPendingUserAdopted\(true\)/);
  // T-416 铁律：done 分支不许刷 history
  assert.ok(
    !/invalidateQueries\(\{\s*queryKey:\s*\[\s*"history"\s*,\s*chatId\s*\]/.test(tail),
    "⛔ T-416：done 分支不许 invalidate history",
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// C · user_row_created 先到、done 后到 ⇒ 不重复 user 行、顺序正确
// ═══════════════════════════════════════════════════════════════════════════
test("C1 user_row_created 先写进缓存（末尾），done 转正后 assistant 排在 user 后、不重复", () => {
  const base = [oldTurnRow(), oldAsstRow()];
  // ① 事件先到 ⇒ upsert user 行（此时本轮 assistant 还不在 ⇒ 追加末尾）
  const serverUser = {
    id: "9001",
    role: "user",
    content: "你好",
    createdAt: "2026-12-21T00:00:00.500Z",
    clientMsgId: "01JCIDUSER0001",
  };
  const afterEvent = upsertHistoryRow(base, serverUser, {
    turnKey: "tk_t426_1",
    clientMsgId: "01JCIDUSER0001",
  });
  assert.deepEqual(roles(afterEvent), ["user", "assistant", "user"]);
  assert.equal(ids(afterEvent)[2], "9001");

  // ② done 后到 ⇒ 本地乐观行转正（同 cid）
  const afterDone = promoteTurnToHistory(afterEvent, {
    userRow: userRow(), // 本地乐观行
    assistantRow: asstRow(),
  });
  assert.deepEqual(
    roles(afterDone),
    ["user", "assistant", "user", "assistant"],
    "★ 不重复 user 行（服务端那条保留），assistant 在 user 后",
  );
  assert.equal(
    afterDone.filter((m) => m.role === "user" && m.clientMsgId === "01JCIDUSER0001").length,
    1,
    "★ 同 clientMsgId 只能有一条 user 行",
  );
  // 保留的是服务端那条（id=9001，字段更新鲜）
  assert.equal(afterDone[2].id, "9001");
  assert.equal(afterDone[3].id, "local-assistant-1");
});

test("C2 user_row_created 先到、assistant 也已在缓存（乱序残留）⇒ 归一后 user 在 assistant 前", () => {
  // 模拟旧 bug 留下的倒挂缓存：[..., assistant, user]
  const bad = [oldTurnRow(), oldAsstRow(), asstRow(), {
    id: "9001",
    role: "user",
    content: "你好",
    createdAt: "2026-12-21T00:00:00.500Z",
    clientMsgId: "01JCIDUSER0001",
  }];
  const fixed = promoteTurnToHistory(bad, {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.deepEqual(roles(fixed), ["user", "assistant", "user", "assistant"]);
  assert.equal(fixed[2].id, "9001");
  assert.equal(fixed.filter((m) => m.clientMsgId === "01JCIDUSER0001").length, 1);
});

test("C3 user_row_created 后到（done 已先转正）⇒ 同 cid 原位替换，不重复、不挪位置", () => {
  const afterDone = promoteTurnToHistory([], {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.deepEqual(roles(afterDone), ["user", "assistant"]);
  const serverUser = {
    id: "9001",
    role: "user",
    content: "你好",
    createdAt: "2026-12-21T00:00:00.500Z",
    clientMsgId: "01JCIDUSER0001",
  };
  const afterEvent = upsertHistoryRow(afterDone, serverUser, {
    turnKey: "tk_t426_1",
    clientMsgId: "01JCIDUSER0001",
  });
  assert.deepEqual(roles(afterEvent), ["user", "assistant"], "★ 不重复，且顺序不变");
  assert.equal(afterEvent[0].id, "9001", "原位替换成服务端行");
  assert.equal(afterEvent[1].id, "local-assistant-1");
});

test("C4 事件重复到达（幂等）⇒ 原地替换，不重复", () => {
  const base = [userRow()];
  const first = upsertHistoryRow(base, { ...userRow(), id: "9001" }, {
    turnKey: "tk_t426_1",
    clientMsgId: "01JCIDUSER0001",
  });
  const second = upsertHistoryRow(first, { ...userRow(), id: "9001" }, {
    turnKey: "tk_t426_1",
    clientMsgId: "01JCIDUSER0001",
  });
  assert.equal(second.length, 1);
  assert.equal(second[0].id, "9001");
});

// ═══════════════════════════════════════════════════════════════════════════
// D · 已有 user 行在缓存 ⇒ done 转正不重复插入
// ═══════════════════════════════════════════════════════════════════════════
test("D1 缓存已有同 cid 的 user 行 ⇒ done 不重复插 user，assistant 排在它后面", () => {
  const cache = [
    oldTurnRow(),
    oldAsstRow(),
    {
      id: "9001",
      role: "user",
      content: "你好",
      createdAt: "2026-12-21T00:00:00.500Z",
      clientMsgId: "01JCIDUSER0001",
    },
  ];
  const next = promoteTurnToHistory(cache, {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.equal(
    next.filter((m) => m.role === "user" && m.clientMsgId === "01JCIDUSER0001").length,
    1,
    "★ 已有 user 行不许重复插",
  );
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[2].id, "9001");
  assert.equal(next[3].id, "local-assistant-1");
});

test("D2 缓存已有同 turnKey 的 assistant 行 ⇒ 不重复插 assistant（服务端真值优先）", () => {
  const cache = [
    oldTurnRow(),
    oldAsstRow(),
    {
      id: "9002",
      role: "assistant",
      content: "服务端回复",
      createdAt: "2026-12-21T00:00:02.000Z",
      turnKey: "tk_t426_1",
    },
  ];
  const next = promoteTurnToHistory(cache, {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.equal(
    next.filter((m) => m.role === "assistant" && m.turnKey === "tk_t426_1").length,
    1,
    "★ 已有同 turnKey assistant ⇒ 不重复",
  );
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[2].id, "local-user-1", "user 插在已有 assistant 前");
  assert.equal(next[3].id, "9002");
});

test("D3 重复调用（幂等）：同一 done 转正两次结果一致、长度不变", () => {
  const once = promoteTurnToHistory([oldTurnRow(), oldAsstRow()], {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  const twice = promoteTurnToHistory(once, {
    userRow: userRow(),
    assistantRow: asstRow(),
  });
  assert.deepEqual(ids(twice), ids(once));
  assert.equal(twice.length, once.length);
  assert.equal(twice, once, "完全相同的行 ⇒ 返回原数组引用（不再通知订阅者）");
});

test("D4 同轮多段（turnKey 带 #N）⇒ user 排在整轮最前那个 assistant 前", () => {
  const cache = [oldTurnRow(), oldAsstRow()];
  const seg1 = {
    id: "h-1",
    role: "assistant",
    content: "第一段",
    createdAt: "2026-12-21T00:00:03.000Z",
    turnKey: "tk_t426_2#1",
  };
  const seg2 = {
    id: "h-2",
    role: "assistant",
    content: "第二段",
    createdAt: "2026-12-21T00:00:04.000Z",
    turnKey: "tk_t426_2#2",
  };
  const next = promoteTurnToHistory([...cache, seg1, seg2], {
    userRow: userRow(),
    assistantRow: asstRow({ turnKey: "tk_t426_2#1" }),
  });
  const uIdx = next.findIndex((m) => m.clientMsgId === "01JCIDUSER0001");
  const s1Idx = next.findIndex((m) => m.turnKey === "tk_t426_2#1");
  assert.ok(uIdx >= 0 && uIdx < s1Idx, "★ user 必须在同轮第一段 assistant 前");
});

// ═══════════════════════════════════════════════════════════════════════════
// E · upsertHistoryRow 基础位置语义
// ═══════════════════════════════════════════════════════════════════════════
test("E1 user 行：本轮 assistant 已在 ⇒ 插在它前面（不能 append 末尾）", () => {
  const list = [oldTurnRow(), oldAsstRow(), asstRow()];
  const u = userRow();
  const next = upsertHistoryRow(list, u, { turnKey: "tk_t426_1", clientMsgId: u.clientMsgId });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[2].id, u.id);
  assert.equal(list.length, 3, "不改入参");
});

test("E2 user 行：没有本轮 assistant ⇒ 追加末尾", () => {
  const list = [oldTurnRow(), oldAsstRow()];
  const u = userRow();
  const next = upsertHistoryRow(list, u, { turnKey: "tk_t426_1", clientMsgId: u.clientMsgId });
  assert.equal(next.length, 3);
  assert.equal(next[2].id, u.id);
});

test("E3 assistant 行：本轮 user 已在 ⇒ 插在它后面", () => {
  const list = [oldTurnRow(), oldAsstRow(), userRow()];
  const a = asstRow();
  const next = upsertHistoryRow(list, a, { turnKey: "tk_t426_1", clientMsgId: userRow().clientMsgId });
  assert.deepEqual(roles(next), ["user", "assistant", "user", "assistant"]);
  assert.equal(next[3].id, a.id);
});

test("E4 同身份（mergeKeyOf 相等）⇒ 原地替换，不重复、不挪位置", () => {
  const list = [oldTurnRow(), userRow(), asstRow()];
  const replacement = { ...userRow(), id: "9001", content: "你好（服务端）" };
  const next = upsertHistoryRow(list, replacement, {
    turnKey: "tk_t426_1",
    clientMsgId: userRow().clientMsgId,
  });
  assert.equal(next.length, 3);
  assert.equal(next[1].id, "9001");
  assert.equal(next[2].id, "local-assistant-1", "位置不变");
});

test("E5 无身份老数据 ⇒ 追加末尾（老行为不变）", () => {
  const list = [oldTurnRow(), oldAsstRow()];
  const legacy = { id: "local-legacy", role: "user", content: "老消息", createdAt: "2026-12-21T00:00:00.000Z" };
  const next = upsertHistoryRow(list, legacy, { turnKey: null, clientMsgId: null });
  assert.equal(next.length, 3);
  assert.equal(next[2].id, "local-legacy");
});
