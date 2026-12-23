// [T-448] PC 端 —— 侧栏会话条目的**黄色未读点**跟着通知链路走
//
// ---------------------------------------------------------------------------
// 需求（PM 派工单 T-448）
// ---------------------------------------------------------------------------
//   别的会话（别的设备 / 别的窗口 / 另一台手机）来了新回复 ⇒ 侧栏点亮该会话
//   的黄点（ChatItem 的 bg-warning 圆点）+ 点击系统通知能跳到该会话；
//   用户打开该会话黄点撤掉。已读状态各端本地维护（不改通知中心已读语义）。
//
//   服务端对每条普通回复写一条通知：type='assistant_reply'、
//   actionType='deep_link'、actionValue='session:<sid>'、
//   payload={sessionId, messageId, turnKey}
//   （unified-api/src/modules/yinian/yinian.chat.routes.js:6706-6729）。
//
// ---------------------------------------------------------------------------
// 覆盖断言
// ---------------------------------------------------------------------------
//   T448-1  hintSessionIdFromNotification 纯函数（payload.sessionId / actionValue
//           session:<sid> 兜底 / 非 assistant_reply ⇒ null / 空值 / 非法值拒绝）
//   T448-2  notificationTarget：assistant_reply 的 session:<sid> ⇒ /chat/<sid>；
//           原有 yinian://chat/<sid> 与 cron_result 不回归；防御
//   T448-3  端内广播通道 dispatchSessionHint / subscribeSessionHint（行为级）
//   T448-4  hintedSessionIds 持久化纯函数（按 user key / 上限 / 恢复 / 坏数据）
//   T448-5  源码接线：notifications-sse 广播 / AppShell 订阅并判当前会话 /
//           notification-hints 无重量依赖 / ChatItem 黄点口径没被改坏
//
// 运行: node --test test/t448-notification-hints.test.mjs  (完全离线, 不渲染 React)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";
import { stripComments } from "../scripts/lib/strip-comments.mjs";
import { extractFunction } from "../scripts/lib/source-scan.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");
// ⚠️ 本仓源码是 **CRLF** ⇒ 断言里的 `\n` 匹配不上 ⇒ 统一归一成 LF。
const repoCode = (p) => stripComments(repoSrc(p), p).replace(/\r\n/g, "\n");

const HINTS = "src/lib/notification-hints.ts";
const NOTIFICATIONS = "src/lib/notifications.ts";
const NOTIFY_SSE = "src/lib/notifications-sse.ts";
const TURN_STARTED = "src/lib/turn-started.ts";
const SHELL = "src/components/layout/AppShell.tsx";
const CHAT_ITEM = "src/components/chat/ChatItem.tsx";

const dir = makeTmpDir("verify-t448-notification-hints");

// ---------------------------------------------------------------------------
// 加载生产模块
// ---------------------------------------------------------------------------
// ① notification-hints.ts —— **零运行时 import** ⇒ 直接加载真源码。
const hints = await import(writeModule(dir, "notification-hints", repoSrc(HINTS)));
// ② notifications.ts —— 依赖 date-fns（临时目录里 loader 建了 node_modules junction）。
const notifications = await import(
  writeModule(dir, "notifications", repoSrc(NOTIFICATIONS))
);
// ③ turn-started.ts —— 只有 type import ⇒ 运行时零依赖，加载真源码。
const turnStarted = await import(
  writeModule(dir, "turn-started", repoSrc(TURN_STARTED))
);

// ===========================================================================
// T448-1 · hintSessionIdFromNotification 纯函数
// ===========================================================================

test("T448-1a assistant_reply + payload.sessionId ⇒ 返回 sessionId", () => {
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:abc-1",
      payload: { sessionId: "abc-1" },
    }),
    "abc-1",
    "★ 普通回复通知 ⇒ 点亮 payload.sessionId 那个会话",
  );
  // 去空白
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      payload: { sessionId: "  abc-2  " },
    }),
    "abc-2",
  );
  // 数字 id 也接受
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      payload: { sessionId: 123 },
    }),
    "123",
    "★ 数字 sessionId 要转成字符串",
  );
  // 数字字符串
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      payload: { sessionId: "456" },
    }),
    "456",
  );
});

test("T448-1b payload 没 sessionId ⇒ 兜底解析 actionValue 的 session:<sid>", () => {
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:123",
      payload: null,
    }),
    "123",
    "★ 只有 actionValue session:123 ⇒ 也要认",
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:sess-x?foo=1",
      payload: {},
    }),
    "sess-x",
    "★ 去 query",
  );
  // payload.sessionId 为空串 ⇒ 也走 actionValue 兜底
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:sess-y",
      payload: { sessionId: "   " },
    }),
    "sess-y",
  );
});

test("T448-1c 非 assistant_reply ⇒ null（其它 type 的链路不动）", () => {
  for (const type of [
    "cron_result",
    "schedule_reminder",
    "cody_card_mail",
    "cody_card_stock",
    null,
    undefined,
    "",
    "assistant_reply_v2",
  ]) {
    assert.equal(
      hints.hintSessionIdFromNotification({
        type,
        actionValue: "session:123",
        payload: { sessionId: "123" },
      }),
      null,
      `★ type=${JSON.stringify(type)} 不是 assistant_reply ⇒ 必须返回 null`,
    );
  }
});

test("T448-1d 空 / 非法值 ⇒ null（防御）", () => {
  assert.equal(hints.hintSessionIdFromNotification(null), null);
  assert.equal(hints.hintSessionIdFromNotification(undefined), null);
  assert.equal(
    hints.hintSessionIdFromNotification({ type: "assistant_reply" }),
    null,
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: null,
      payload: null,
    }),
    null,
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:",
      payload: null,
    }),
    null,
    "★ 空 sessionId ⇒ null",
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:   ",
      payload: null,
    }),
    null,
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "session:a/b",
      payload: null,
    }),
    null,
    "★ 多余路径段（含 /）⇒ 拒绝",
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      payload: { sessionId: 0 },
    }),
    "0",
    "数字 0 是合法 id",
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      payload: { sessionId: NaN },
    }),
    null,
    "NaN ⇒ null",
  );
  assert.equal(
    hints.hintSessionIdFromNotification({
      type: "assistant_reply",
      actionValue: "yinian://chat/123",
      payload: null,
    }),
    null,
    "★ 只认 session:<sid>，不认 yinian://（那是另一条链路）",
  );
});

test("T448-1e shouldHintSession：当前正看着的会话不点亮", () => {
  assert.equal(hints.shouldHintSession("s1", "s2"), true, "★ 别的会话 ⇒ 点亮");
  assert.equal(hints.shouldHintSession("s1", null), true, "★ 没在看会话 ⇒ 点亮");
  assert.equal(hints.shouldHintSession("s1", ""), true);
  assert.equal(hints.shouldHintSession("s1", "s1"), false, "★ 当前正看着的 ⇒ 不点亮");
  assert.equal(hints.shouldHintSession("", "s1"), false, "★ 空 sessionId ⇒ 不点亮");
  assert.equal(hints.shouldHintSession(null, "s1"), false);
});

// ===========================================================================
// T448-2 · notificationTarget：assistant_reply 的 session:<sid> ⇒ /chat/<sid>
// ===========================================================================

const mkItem = (over) => ({
  id: "1",
  title: "t",
  type: "assistant_reply",
  actionType: "deep_link",
  actionValue: null,
  payload: null,
  isRead: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

test("T448-2a assistant_reply 的 session:<sid> ⇒ chatTarget (/chat/<sid>)", () => {
  const t = notifications.notificationTarget(
    mkItem({ actionValue: "session:123", payload: { sessionId: "123" } }),
  );
  assert.equal(t.kind, "chat", "★ 必须算成 chat 落点");
  assert.equal(t.sessionId, "123");
  assert.equal(t.href, "/chat/123");
  // sessionId 带需要编码的字符 ⇒ encodeURIComponent
  const t2 = notifications.notificationTarget(
    mkItem({ actionValue: "session:a b", payload: null }),
  );
  assert.equal(t2.kind, "chat");
  assert.equal(t2.href, "/chat/a%20b");
});

test("T448-2b 防御：session: 空值 / 含 / ⇒ none", () => {
  for (const v of ["session:", "session:   ", "session:a/b", "session:?x=1"]) {
    const t = notifications.notificationTarget(mkItem({ actionValue: v }));
    assert.equal(t.kind, "none", `★ actionValue=${JSON.stringify(v)} ⇒ 不认`);
    assert.equal(t.href, null);
  }
});

test("T448-2c 不回归：yinian://chat/<sid> 仍 ⇒ /chat/<sid>", () => {
  const t = notifications.notificationTarget(
    mkItem({ type: "cron_result", actionValue: "yinian://chat/sess-9", payload: null }),
  );
  assert.equal(t.kind, "chat");
  assert.equal(t.href, "/chat/sess-9");
  // 任意 type，只要 actionValue 是 yinian://chat/ 也走原路
  const t2 = notifications.notificationTarget(
    mkItem({ type: "other", actionValue: "yinian://chat/sess-10" }),
  );
  assert.equal(t2.kind, "chat");
  assert.equal(t2.href, "/chat/sess-10");
});

test("T448-2d 不回归：cron_result 的 payload.sessionId / originSessionId", () => {
  const t = notifications.notificationTarget(
    mkItem({ type: "cron_result", actionValue: null, payload: { sessionId: "cron-s" } }),
  );
  assert.equal(t.kind, "chat");
  assert.equal(t.href, "/chat/cron-s");
  const t2 = notifications.notificationTarget(
    mkItem({ type: "cron_result", actionValue: null, payload: { originSessionId: 77 } }),
  );
  assert.equal(t2.kind, "chat");
  assert.equal(t2.href, "/chat/77");
});

test("T448-2e 不回归：schedule_reminder 仍 ⇒ /schedule/schedule/<id>", () => {
  const t = notifications.notificationTarget(
    mkItem({
      type: "schedule_reminder",
      actionType: "none",
      actionValue: null,
      payload: { scheduleId: "sch-1", reminderId: "r-1" },
    }),
  );
  assert.equal(t.kind, "schedule");
  assert.match(t.href, /^\/schedule\/schedule\/sch-1\?reminderId=r-1/);
});

test("T448-2f 两处 parseSessionActionValue 同口径（hints 与 notifications）", () => {
  const cases = [
    "session:123",
    "session: abc ?x=1",
    "session:",
    "session:   ",
    "session:a/b",
    "yinian://chat/1",
    "session:a?b=c",
    "",
    null,
    undefined,
  ];
  for (const c of cases) {
    assert.equal(
      hints.parseSessionActionValue(c),
      notifications.parseSessionActionValue(c),
      `★ ${JSON.stringify(c)} 两处口径必须一致`,
    );
  }
});

// ===========================================================================
// T448-3 · 端内广播通道
// ===========================================================================

test("T448-3 dispatchSessionHint ⇒ subscribeSessionHint（独立事件名，不影响 turn_started）", () => {
  const fakeWindow = new EventTarget();
  const prevWindow = globalThis.window;
  globalThis.window = fakeWindow;
  try {
    assert.notEqual(
      turnStarted.SESSION_HINT_EVENT,
      turnStarted.TURN_STARTED_EVENT,
      "★ 两个事件必须不同名（互不串台）",
    );
    const got = [];
    const turnGot = [];
    const off = turnStarted.subscribeSessionHint((info) => got.push(info));
    const offTurn = turnStarted.subscribeTurnStarted((i) => turnGot.push(i));

    turnStarted.dispatchSessionHint({ sessionId: "sess-1", notificationId: "n-1" });
    assert.equal(got.length, 1, "★ 订阅者必须收到");
    assert.equal(got[0].sessionId, "sess-1");
    assert.equal(got[0].notificationId, "n-1");
    assert.equal(turnGot.length, 0, "⛔ session hint 不许触发 turn_started 订阅者");

    // 空 sessionId ⇒ 不广播
    turnStarted.dispatchSessionHint({ sessionId: "  ", notificationId: "n-2" });
    assert.equal(got.length, 1, "空 sessionId ⇒ 不广播");

    // 退订
    off();
    turnStarted.dispatchSessionHint({ sessionId: "sess-2", notificationId: "n-3" });
    assert.equal(got.length, 1, "★ 退订之后不许再收到");

    // 订阅者抛异常不影响别人
    const other = [];
    const offBad = turnStarted.subscribeSessionHint(() => {
      throw new Error("boom");
    });
    const off2 = turnStarted.subscribeSessionHint((info) => other.push(info));
    turnStarted.dispatchSessionHint({ sessionId: "sess-3", notificationId: "n-4" });
    assert.equal(other.length, 1, "★ 一个订阅者抛异常不许影响别的订阅者");
    offBad();
    off2();
    offTurn();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

// ===========================================================================
// T448-4 · hintedSessionIds 持久化纯函数
// ===========================================================================

function mkStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

test("T448-4a 按 user id 分 key（不同用户互不串）", () => {
  const k1 = hints.hintedSessionsStorageKey("user-1");
  const k2 = hints.hintedSessionsStorageKey("user-2");
  assert.ok(k1 && k1.includes("user-1"));
  assert.ok(k2 && k2 !== k1);
  assert.equal(hints.hintedSessionsStorageKey(null), null, "★ 拿不到 user id ⇒ 不落盘");
  assert.equal(hints.hintedSessionsStorageKey("  "), null);
  assert.equal(hints.hintedSessionsStorageKey(123), `${hints.HINTED_SESSIONS_STORAGE_PREFIX}:123`);

  const st = mkStorage();
  assert.equal(hints.saveHintedSessions("user-1", ["a", "b"], st), true);
  assert.equal(hints.saveHintedSessions("user-2", ["z"], st), true);
  assert.deepEqual([...hints.loadHintedSessions("user-1", st)], ["a", "b"]);
  assert.deepEqual([...hints.loadHintedSessions("user-2", st)], ["z"]);
  // 不落盘: 无 user id
  assert.equal(hints.saveHintedSessions(null, ["a"], st), false);
  assert.equal(st._map.size, 2, "★ 无 user id 不许写任何 key");
});

test("T448-4b 序列化 / 反序列化 / 坏数据 / 去重 / 去空白", () => {
  const raw = hints.encodeHintedSessions([" a ", "", "a", "b", 123, null]);
  assert.equal(raw, JSON.stringify(["a", "b"]));
  assert.deepEqual([...hints.decodeHintedSessions(raw)], ["a", "b"]);
  assert.deepEqual([...hints.decodeHintedSessions("not json")], []);
  assert.deepEqual([...hints.decodeHintedSessions(JSON.stringify({ a: 1 }))], []);
  assert.deepEqual([...hints.decodeHintedSessions(null)], []);
  assert.deepEqual([...hints.decodeHintedSessions("")], []);
});

test("T448-4c 上限：超出取最近（丢最旧的）", () => {
  assert.equal(hints.MAX_HINTED_SESSIONS, 200);
  const many = Array.from({ length: 250 }, (_, i) => `s-${i}`);
  const decoded = hints.decodeHintedSessions(hints.encodeHintedSessions(many));
  assert.equal(decoded.size, 200, "★ 最多 200 个");
  assert.ok(decoded.has("s-249"), "★ 最近的保留");
  assert.ok(!decoded.has("s-0"), "★ 最旧的丢");

  // addHintedSession 也不超上限
  let cur = new Set();
  for (let i = 0; i < 205; i++) cur = hints.addHintedSession(cur, `x-${i}`);
  assert.equal(cur.size, 200);
  assert.ok(cur.has("x-204"));
  assert.ok(!cur.has("x-0"));
  // 已在集合里 ⇒ 返回同一引用（不触发写盘）
  assert.equal(hints.addHintedSession(cur, "x-204"), cur);
});

test("T448-4d 恢复 / 清空（登出）", () => {
  const st = mkStorage();
  hints.saveHintedSessions("u1", ["a", "b"], st);
  const restored = hints.loadHintedSessions("u1", st);
  assert.deepEqual([...restored], ["a", "b"], "★ 刷新/重启后能恢复");
  assert.equal(hints.clearHintedSessions("u1", st), true);
  assert.equal(hints.loadHintedSessions("u1", st).size, 0, "★ 登出清空");
  // 无 storage ⇒ 空集合（不崩）
  assert.equal(hints.loadHintedSessions("u1", null).size, 0);
});

// ===========================================================================
// T448-5 · 源码接线（去注释 + 归一 LF）
// ===========================================================================

const notifySseCode = repoCode(NOTIFY_SSE);
const hintsCode = repoCode(HINTS);
const shellCode = repoCode(SHELL);
const shellComponent = extractFunction(shellCode, "AppShell", SHELL) ?? "";
const shellListPanel = extractFunction(shellCode, "ChatListPanel", SHELL) ?? "";
const itemCode = repoCode(CHAT_ITEM);

test("T448-5a notifications-sse 在 handleIncoming 里广播（且只 import 零依赖模块）", () => {
  const handle = extractFunction(notifySseCode, "handleIncoming", NOTIFY_SSE);
  assert.ok(handle, "抠不出 handleIncoming");
  assert.ok(
    /hintSessionIdFromNotification\(n\)/.test(handle),
    "★ handleIncoming 必须调用 hintSessionIdFromNotification(n)",
  );
  assert.ok(
    /dispatchSessionHint\(\s*\{\s*sessionId: hintedSessionId/.test(handle),
    "★ 有 sessionId ⇒ 必须 dispatchSessionHint 广播",
  );
  // ⛔ 不许 import AppShell / React 状态类重模块
  assert.ok(
    !/from\s+["'][^"']*AppShell/.test(notifySseCode),
    "⛔ notifications-sse 不许 import AppShell",
  );
  assert.ok(
    /from\s+["']\.\/notification-hints["']/.test(notifySseCode),
    "★ 只允许从零依赖模块 notification-hints 取纯函数",
  );
  // 判在 invalidateQueries 之后、Toast 之前（不动 Toast 逻辑）
  const idxInvalidate = handle.indexOf("invalidateQueries");
  const idxHint = handle.indexOf("hintSessionIdFromNotification(n)");
  const idxPrefs = handle.indexOf("loadNotificationPrefs()");
  assert.ok(idxInvalidate >= 0 && idxHint > idxInvalidate && idxHint < idxPrefs);
});

test("T448-5b notification-hints.ts 零运行时依赖（可被 node --test 直接加载）", () => {
  assert.ok(
    !/^\s*import\s/m.test(hintsCode),
    "⛔ notification-hints.ts 不许有任何 import（必须零运行时依赖）",
  );
  assert.ok(!/\bfetch\(/.test(hintsCode), "⛔ 纯函数模块不许发请求");
});

test("T448-5c AppShell 订阅 session hint 并判当前会话（不弹 Toast）", () => {
  assert.ok(
    /subscribeSessionHint\(/.test(shellComponent),
    "★ AppShell 必须订阅会话未读点广播",
  );
  assert.ok(
    /shouldHintSession\(info\.sessionId, viewingChatIdRef\.current\)/.test(
      shellComponent,
    ),
    "★ 必须把「当前正看着的会话」交给判据（当前会话 ⇒ 不点亮）",
  );
  // session hint 那块回调里不许出现 notificationSSESend（不重复弹 Toast）
  const hintSub = shellComponent.slice(
    shellComponent.indexOf("subscribeSessionHint("),
    shellComponent.indexOf("subscribeSessionHint(") + 600,
  );
  assert.ok(
    !/notificationSSESend/.test(hintSub),
    "⛔ session hint 回调里不许再弹 Toast（通知帧的 Toast 已由 notifications-sse 负责）",
  );
  // turn_started 现有逻辑保留
  assert.ok(/subscribeTurnStarted\(/.test(shellComponent));
  assert.ok(/buildTurnStartedHint\(/.test(shellComponent));
  assert.ok(/notificationSSESend\?\.\(/.test(shellComponent));
});

test("T448-5d AppShell 持久化接线（load/save/clear 按 userId，进会话撤黄点）", () => {
  assert.ok(/loadHintedSessions\(userId\)/.test(shellComponent), "★ 初始/切号恢复");
  assert.ok(/saveHintedSessions\(userIdRef\.current, next\)/.test(shellComponent), "★ 变更写回");
  assert.ok(/clearHintedSessions\(userId\)/.test(shellComponent), "★ 登出清空");
  assert.ok(/addHintedSession\(/.test(shellComponent));
  assert.ok(/next\.delete\(currentChatId\)/.test(shellComponent), "★ 进会话撤黄点");
  // ⛔ 不调服务端接口（已读各端本地维护）
  assert.ok(
    !/markNotificationRead|notifications\/read|invalidateQueries\(\{ queryKey: \["notifications"\] \}\)/.test(
      shellComponent,
    ),
    "⛔ AppShell 不许改通知中心已读语义",
  );
});

test("T448-5e ChatItem 黄点口径没被改坏 + 取或接线仍在", () => {
  assert.ok(/bg-warning/.test(itemCode), "★ 黄点样式 bg-warning 仍在");
  assert.ok(/aria-label="有新消息"/.test(itemCode), "★ aria-label 仍在");
  assert.ok(
    /c\.hasNewMessage \|\| hintedSessionIds\?\.has\(c\.id\) === true/.test(
      shellListPanel,
    ),
    "★ 取或接线仍在（既有测试 pc-turn-started-hint 也断言这一行）",
  );
});

test("T448-5f notificationTarget 里接了 session:<sid> 分支", () => {
  const nt = extractFunction(notifySseCode, "notificationClickTarget", NOTIFY_SSE);
  assert.ok(nt && /notificationTarget\(n\)/.test(nt), "点击落点仍走 notificationTarget");
  const notifCode = repoCode(NOTIFICATIONS);
  const targetFn = extractFunction(notifCode, "notificationTarget", NOTIFICATIONS);
  assert.ok(targetFn, "抠不出 notificationTarget");
  assert.ok(
    /parseSessionActionValue\(actionValue\)/.test(targetFn),
    "★ notificationTarget 必须认 session:<sid>",
  );
  assert.ok(
    /if \(sessionAction\) return chatTarget\(sessionAction\)/.test(targetFn),
    "★ session:<sid> ⇒ chatTarget（/chat/<sid>）",
  );
});
