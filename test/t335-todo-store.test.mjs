// [T-335-pc · 第三阶段] **session 级 todo 账本**（任务进度）的纯逻辑 + 隔离回归
// （离线，不渲染 React、不连网）。
//
// 断言：
//   T1  归一：缺 content / 非对象 / 非数组 ⇒ 丢掉或回落 []
//   T2  status / priority 认不出来 ⇒ 夹回 pending / low（不给 UI 递 undefined）
//   T3  **按 session 隔离**：A 的清单不会出现在 B
//   T4  **浅比较**：逐项 content/status/priority 全等 ⇒ 不广播、不换引用
//   T5  任意一项变了（含只改 priority）⇒ 广播 + 换引用
//   T6  读不到 ⇒ 稳定的 `EMPTY_TODOS` 引用（useSyncExternalStore 不会死循环）
//   T7  `clearTodos` 删 key + 广播；本来就没写过 ⇒ 不广播
//   T8  `setTodos(id, [])` 与 `clearTodos` 的语义差异
//   T9  sessionId 为空 ⇒ 什么都不做
//   T10 入参不被原地改
//   T11 端到端：rich 事件 `todo_updated` → 归一层 → store → 该 session 的清单
//   T12 ★ `todo_updated` 在**活类型名单**里，且不会被当成未知事件丢掉
//
// 运行: node --test test/t335-todo-store.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// ⚠️ 本仓源码**一律不写导入扩展名**（tsconfig Bundler + vite 负责解析），而 node 的
//   ESM 解析器要求显式扩展名 ⇒ `session-todo-store.ts` 里那句 `from "./rich-events"`
//   直接 import 会 ERR_MODULE_NOT_FOUND。
//   ⇒ 用仓里已有的测试专用 resolve hook（`test/helpers/ts-resolve.mjs`）+ 动态 import。
//   ⛔ 不改源码风格（`rich-events.ts` 还必须能不带 hook 被别的测试直接跑）。
register("./helpers/ts-resolve.mjs", new URL("./", import.meta.url));

import {
  LIVE_RICH_EVENT_TYPES,
  normalizeRichEvent,
  normalizeTodoItems,
} from "../src/lib/rich-events.ts";

const {
  EMPTY_TODOS,
  __resetTodoStoreForTest,
  clearTodos,
  getSessionTodos,
  getTodoStoreSnapshot,
  normalizeTodosForStore,
  setTodos,
  subscribeTodoStore,
  todosEqual,
} = await import("../src/lib/session-todo-store.ts");

const SESSION_A = "sess-a";
const SESSION_B = "sess-b";

const LIST_1 = [
  { content: "梳理事件通路", status: "completed", priority: "high" },
  { content: "新建 todo store", status: "in_progress", priority: "high" },
  { content: "补单测", status: "pending", priority: "medium" },
];

/** 订阅计数（每次测试自己 off）。 */
function countNotifications() {
  let n = 0;
  const off = subscribeTodoStore(() => {
    n += 1;
  });
  return { count: () => n, off };
}

// ===========================================================================
// T1 · 归一
// ===========================================================================

test("T1 归一：非数组 / 非对象项 / 空 content 一律挡住", () => {
  assert.deepEqual(normalizeTodoItems(null), []);
  assert.deepEqual(normalizeTodoItems(undefined), []);
  assert.deepEqual(normalizeTodoItems("x"), []);
  assert.deepEqual(normalizeTodoItems({ length: 1 }), []);
  // 非对象项 / 空 content 项 ⇒ 丢掉那**一项**，其余照常
  const out = normalizeTodoItems([
    null,
    42,
    "字符串",
    [],
    { status: "pending", priority: "high" }, // 没 content
    { content: "   ", status: "pending", priority: "high" }, // 空白 content
    { content: "真的一项", status: "pending", priority: "high" },
  ]);
  assert.equal(out.length, 1, "只有那一条有正文的要留下");
  assert.equal(out[0].content, "真的一项");
});

test("T2 status / priority 认不出来 ⇒ 夹回 pending / low（不给 UI 递 undefined）", () => {
  const out = normalizeTodoItems([
    { content: "a", status: "DONE", priority: "urgent" },
    { content: "b", status: 42, priority: null },
    { content: "c" }, // 两个键都没有
  ]);
  assert.deepEqual(out, [
    { content: "a", status: "pending", priority: "low" },
    { content: "b", status: "pending", priority: "low" },
    { content: "c", status: "pending", priority: "low" },
  ]);
  // 合法值必须原样保留（不许被兜底吃掉）
  const ok = normalizeTodoItems([
    { content: "x", status: "cancelled", priority: "medium" },
  ]);
  assert.deepEqual(ok, [{ content: "x", status: "cancelled", priority: "medium" }]);
});

test("T2b normalizeTodosForStore：空清单统一回落冻结常量", () => {
  assert.equal(normalizeTodosForStore(null), EMPTY_TODOS);
  assert.equal(normalizeTodosForStore([]), EMPTY_TODOS);
  assert.equal(normalizeTodosForStore([{ content: "" }]), EMPTY_TODOS);
  assert.deepEqual(normalizeTodosForStore(LIST_1), LIST_1);
});

// ===========================================================================
// T3 · 按 session 隔离
// ===========================================================================

test("T3 ★ 按 session 隔离：A 的 todo 不会出现在 B", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);

  assert.deepEqual(getSessionTodos(SESSION_A), LIST_1);
  assert.equal(
    getSessionTodos(SESSION_B),
    EMPTY_TODOS,
    "没写过的 session 必须读到稳定的空常量",
  );
  assert.equal(getSessionTodos(null), EMPTY_TODOS);
  assert.equal(getSessionTodos(undefined), EMPTY_TODOS);
  assert.equal(getSessionTodos(""), EMPTY_TODOS);

  // B 写自己的 ⇒ 两份互不影响
  setTodos(SESSION_B, [{ content: "B 的任务", status: "pending", priority: "low" }]);
  assert.equal(getSessionTodos(SESSION_A).length, 3);
  assert.equal(getSessionTodos(SESSION_B).length, 1);

  // 清 B ⇒ A 原样
  clearTodos(SESSION_B);
  assert.equal(getSessionTodos(SESSION_A).length, 3);
  assert.equal(getTodoStoreSnapshot().todosBySessionId[SESSION_B], undefined);
});

// ===========================================================================
// T4 / T5 · 浅比较
// ===========================================================================

test("T4 ★ 浅比较：逐项 content/status/priority 全等 ⇒ 不广播、不换引用", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);
  const before = getSessionTodos(SESSION_A);

  const { count, off } = countNotifications();
  // 内容完全一样，但是**另一个数组对象**（模拟服务端重发 / 重连回放）
  setTodos(SESSION_A, LIST_1.map((t) => ({ ...t })));
  assert.equal(count(), 0, "全等 ⇒ 不许广播（面板不该白重绘）");
  assert.equal(getSessionTodos(SESSION_A), before, "引用必须保持不变");

  // 属性顺序不同但值相同 ⇒ 仍然是一次「没变」
  setTodos(
    SESSION_A,
    LIST_1.map((t) => ({ priority: t.priority, status: t.status, content: t.content })),
  );
  assert.equal(count(), 0, "键顺序不影响判等");
  off();
});

test("T5 任意一项变了（含只改 priority / 顺序）⇒ 广播 + 换引用", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);
  const before = getSessionTodos(SESSION_A);
  const { count, off } = countNotifications();

  // 只改 status
  setTodos(SESSION_A, [{ ...LIST_1[0], status: "in_progress" }, ...LIST_1.slice(1)]);
  assert.equal(count(), 1, "status 变了要广播");
  assert.notEqual(getSessionTodos(SESSION_A), before, "引用要换");

  // 只改 priority
  setTodos(SESSION_A, [{ ...LIST_1[0], priority: "low" }, ...LIST_1.slice(1)]);
  assert.equal(count(), 2, "priority 变了要广播");

  // 只改 content
  setTodos(SESSION_A, [{ content: "改过的", ...LIST_1[0] }, ...LIST_1.slice(1)]);
  assert.equal(count(), 3, "content 改了要广播");

  // 顺序变了（内容集合一样但序列不同）⇒ 也算变
  const reordered = [LIST_1[1], LIST_1[0], LIST_1[2]];
  setTodos(SESSION_A, reordered);
  assert.equal(count(), 4, "顺序不同 ⇒ 按位置比 ⇒ 视为变化");
  assert.deepEqual(getSessionTodos(SESSION_A), reordered);

  // 条数变了
  setTodos(SESSION_A, reordered.slice(0, 2));
  assert.equal(count(), 5, "少一条要广播");
  off();
});

test("T5b todosEqual 纯函数直测", () => {
  assert.equal(todosEqual([], []), true);
  assert.equal(todosEqual(LIST_1, LIST_1), true, "同一个引用直接 true");
  assert.equal(todosEqual(LIST_1, LIST_1.map((t) => ({ ...t }))), true);
  assert.equal(todosEqual(LIST_1, LIST_1.slice(1)), false, "长度不同");
  assert.equal(
    todosEqual([{ content: "a", status: "pending", priority: "low" }], [
      { content: "a", status: "pending", priority: "high" },
    ]),
    false,
  );
});

// ===========================================================================
// T6 · 引用稳定
// ===========================================================================

test("T6 引用稳定：没变更时 getSnapshot 必须返回同一个对象", () => {
  __resetTodoStoreForTest();
  const s1 = getTodoStoreSnapshot();
  const s2 = getTodoStoreSnapshot();
  assert.equal(s1, s2, "getSnapshot 必须是稳定引用（useSyncExternalStore 依赖它）");
  assert.equal(getSessionTodos(SESSION_A), EMPTY_TODOS);

  setTodos(SESSION_A, LIST_1);
  const s3 = getTodoStoreSnapshot();
  assert.notEqual(s3, s1, "有变更 ⇒ 新快照对象");
  assert.equal(getTodoStoreSnapshot(), s3, "之后又稳定了");

  // 无变更的 set ⇒ 快照对象也不许换（否则订阅者会被叫醒再比一次，白费）
  setTodos(SESSION_A, LIST_1.map((t) => ({ ...t })));
  assert.equal(getTodoStoreSnapshot(), s3);
});

// ===========================================================================
// T7 / T8 · clearTodos
// ===========================================================================

test("T7 clearTodos：删 key + 广播；本来没写过 ⇒ 不广播", () => {
  __resetTodoStoreForTest();
  const { count, off } = countNotifications();

  clearTodos(SESSION_A); // 压根没写过
  assert.equal(count(), 0, "没写过的 session 清一次不该广播");

  setTodos(SESSION_A, LIST_1);
  assert.equal(count(), 1);
  clearTodos(SESSION_A);
  assert.equal(count(), 2, "清掉已存在的清单要广播");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      getTodoStoreSnapshot().todosBySessionId,
      SESSION_A,
    ),
    false,
    "clearTodos 是**删 key**（不是写空数组）",
  );
  assert.equal(getSessionTodos(SESSION_A), EMPTY_TODOS);
  off();
});

test("T7b clearTodos 幂等：第二次不广播", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);
  clearTodos(SESSION_A);
  const { count, off } = countNotifications();
  clearTodos(SESSION_A);
  assert.equal(count(), 0, "已经没 key 了 ⇒ 不广播");
  off();
});

test("T7c setTodos(id, []) 之后再 clearTodos ⇒ 仍要广播（key 还在）", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);
  setTodos(SESSION_A, []); // key 保留，值是 EMPTY_TODOS
  const { count, off } = countNotifications();
  clearTodos(SESSION_A); // key 存在 ⇒ 删 key + 广播
  assert.equal(count(), 1, "key 还在 ⇒ 删它是一次真实变更");
  off();
});

test("T8 setTodos(id, []) vs clearTodos：存储形态不同，读出来都是空", () => {
  __resetTodoStoreForTest();
  setTodos(SESSION_A, LIST_1);
  setTodos(SESSION_A, []);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      getTodoStoreSnapshot().todosBySessionId,
      SESSION_A,
    ),
    true,
    "setTodos(id, []) 保留 key（表达「这份清单是空的」）",
  );
  assert.equal(getSessionTodos(SESSION_A), EMPTY_TODOS, "但读出来是同一个冻结常量");

  setTodos(SESSION_B, LIST_1);
  clearTodos(SESSION_B);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      getTodoStoreSnapshot().todosBySessionId,
      SESSION_B,
    ),
    false,
    "clearTodos 删 key（表达「这份清单不存在」）",
  );
});

// ===========================================================================
// T9 / T10 · 边界
// ===========================================================================

test("T9 sessionId 为空 ⇒ 什么都不做（不广播、不建 key）", () => {
  __resetTodoStoreForTest();
  const { count, off } = countNotifications();
  setTodos(null, LIST_1);
  setTodos(undefined, LIST_1);
  setTodos("", LIST_1);
  clearTodos(null);
  clearTodos("");
  assert.equal(count(), 0);
  assert.deepEqual(getTodoStoreSnapshot().todosBySessionId, {});
  off();
});

test("T10 入参不被原地改（store 写的是归一后的新数组）", () => {
  __resetTodoStoreForTest();
  const raw = [
    { content: "a", status: "pending", priority: "high" },
    { content: "b", status: "in_progress", priority: "medium" },
  ];
  const snapshotArg = JSON.stringify(raw);
  setTodos(SESSION_A, raw);
  assert.equal(JSON.stringify(raw), snapshotArg, "传进来的数组不许被改");

  const stored = getSessionTodos(SESSION_A);
  assert.notEqual(stored, raw, "账本里存的是新数组（引用不同）");
  // 改账本里的数组**不许**影响原始入参
  stored[0].content = "被改了";
  assert.equal(raw[0].content, "a", "原始入参仍然原样");
});

// ===========================================================================
// T11 / T12 · 端到端（富事件 → 归一层 → store）
// ===========================================================================

test("T12 ★ `todo_updated` 在**活**类型名单里，不会被当未知事件丢掉", () => {
  assert.ok(
    LIVE_RICH_EVENT_TYPES.includes("todo_updated"),
    "活类型名单少了 todo_updated ⇒ 归一层会把它整条丢掉，事件永远到不了 store",
  );
});

test("T11 端到端：`todo_updated` 过归一层 → store → 该 session 的清单", () => {
  __resetTodoStoreForTest();
  const raw = {
    type: "todo_updated",
    ts: 1730000000000,
    // 夹一条坏项 + 一条非法 status ⇒ 应该是「丢一条 + 夹回 pending」
    todos: [
      { content: "第一步", status: "completed", priority: "high" },
      { content: "第二步", status: "in_progress", priority: "high" },
      { content: "坏项", status: "WHAT", priority: "nope" },
      { status: "pending", priority: "low" }, // 没 content ⇒ 丢
    ],
    // 归一层必须丢掉这个（L-12: category 一律忽略）
    category: "todo",
  };

  const r = normalizeRichEvent(raw);
  assert.ok(r.event, "todo_updated 必须被归一成事件");
  assert.equal(r.event.type, "todo_updated");
  assert.equal(r.event.ts, 1730000000000);
  assert.equal(r.event.category, undefined, "category 必须被归一层丢掉");
  assert.equal(r.event.todos.length, 3, "坏项（没 content）被丢，其余 3 条留下");
  assert.deepEqual(r.event.todos[2], {
    content: "坏项",
    status: "pending",
    priority: "low",
  });

  // 事件 → store
  setTodos(SESSION_A, r.event.todos);
  assert.equal(getSessionTodos(SESSION_A).length, 3);
  assert.equal(getSessionTodos(SESSION_A)[0].status, "completed");
  assert.equal(
    getSessionTodos(SESSION_B),
    EMPTY_TODOS,
    "★ 事件只落到 sessionId 对应的那份",
  );
});

test("T11b `todo_updated` 缺 todos / todos 不是数组 ⇒ 归一成 []（不崩、不 undefined）", () => {
  const missing = normalizeRichEvent({ type: "todo_updated" });
  assert.ok(missing.event);
  assert.deepEqual(missing.event.todos, [], "缺键 ⇒ []");

  const bad = normalizeRichEvent({ type: "todo_updated", todos: "不是数组" });
  assert.ok(bad.event);
  assert.deepEqual(bad.event.todos, [], "非数组 ⇒ []");

  // 空清单也照样是一个合法事件（表达「清空」）
  const empty = normalizeRichEvent({ type: "todo_updated", todos: [] });
  assert.ok(empty.event);
  assert.deepEqual(empty.event.todos, []);
});
