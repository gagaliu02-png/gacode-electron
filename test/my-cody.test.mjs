// [B4 · PC 端补齐「我的 Cody」] 「我的 Cody」固定会话的**纯逻辑层**断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-CODY-S1  isCodySession 判据（kind / id 兜底 / 两者皆非）
//   GC-CODY-S2  splitSessionsForSidebar：Cody 会话**不进**置顶/最近（只出现一次）
//   GC-CODY-S3  splitSessionsForSidebar：置顶/最近切分本身不变（回归）
//   GC-CODY-S4  codySessionTitle：Cody 会话显示**本地常量**「我的 Cody」
//   GC-CODY-S5  codySessionTitle：普通会话用服务端 title，兜底「新对话」
//   GC-CODY-S6  安卓口径对照：Cody 会话 pinned=true 时也不进「置顶」组
//   GC-CODY-S7  api.ts 的 getChats 必须带出 `kind`（否则端侧认不出 Cody 会话）
//
// 运行: node --test test/my-cody.test.mjs  (完全离线, 不渲染 React)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const dir = makeTmpDir("verify-my-cody");

// ⚠️ `src/lib/cody-session.ts` **零 import** ⇒ 直接加载即可。
const mod = await import(
  writeModule(dir, "cody-session", repoSrc("src/lib/cody-session.ts"))
);
const {
  CODY_SESSION_KIND,
  CODY_DISPLAY_NAME,
  isCodySession,
  splitSessionsForSidebar,
  codySessionTitle,
} = mod;

// ---------------------------------------------------------------------------
// GC-CODY-S1 · isCodySession 判据
// ---------------------------------------------------------------------------
test("GC-CODY-S1 · isCodySession 判据（kind / id 兜底 / 两者皆非）", () => {
  // ① 服务端权威标记 kind='cody'
  assert.equal(isCodySession({ id: "7", kind: "cody" }), true);
  // ② 普通会话
  assert.equal(isCodySession({ id: "7", kind: "normal" }), false);
  // ③ 老服务端 / 老数据 ⇒ kind 缺失 ⇒ 不判（除非 id 兜底命中）
  assert.equal(isCodySession({ id: "7" }), false);
  // ④ id 兜底：深链直进时 currentChat 还没加载出来，只有 id 能认
  assert.equal(isCodySession({ id: "42" }, "42"), true);
  // ⑤ kind 缺失 + id 兜底命中 ⇒ 仍是 Cody 会话
  assert.equal(isCodySession({ id: "42" }, "42"), true);
  // ⑥ id 兜底不命中 ⇒ 不是
  assert.equal(isCodySession({ id: "43" }, "42"), false);
  // ⑦ 空值安全
  assert.equal(isCodySession(null), false);
  assert.equal(isCodySession(undefined), false);
  assert.equal(isCodySession(null, "42"), false);
  // ⑧ 枚举字面量是跨端协议，勿改
  assert.equal(CODY_SESSION_KIND, "cody");
  // ⑨ 显示名是端侧本地常量（契约 §5.4：服务端 title 不渲染）
  assert.equal(CODY_DISPLAY_NAME, "我的 Cody");
});

// ---------------------------------------------------------------------------
// GC-CODY-S2 · Cody 会话不进置顶/最近（**侧栏只出现一条**）
// ---------------------------------------------------------------------------
test("GC-CODY-S2 · splitSessionsForSidebar：Cody 会话不进置顶/最近", () => {
  const chats = [
    { id: "cody-1", title: "Cody 助理", kind: "cody", pinned: true },
    { id: "a", title: "置顶的", kind: "normal", pinned: true },
    { id: "b", title: "普通的", kind: "normal", pinned: false },
  ];
  const pinnedIds = new Set(["cody-1", "a"]); // 服务端 seed 时 Cody 是 pinned=true
  const { pinned, recent } = splitSessionsForSidebar(chats, {
    pinnedIds,
    codySessionId: "cody-1",
  });
  // ⭐ Cody 会话被排除 ⇒ 侧栏里**只有顶部那个橙色入口**（安卓用户报过「看到两个」）
  assert.deepEqual(
    pinned.map((c) => c.id),
    ["a"],
    "Cody 会话不得出现在「置顶」组",
  );
  assert.deepEqual(
    recent.map((c) => c.id),
    ["b"],
  );
  // 全局断言：任何一组里都没有 Cody 会话
  assert.ok(
    ![...pinned, ...recent].some((c) => c.id === "cody-1"),
    "Cody 会话不得出现在任何一组",
  );
});

// ---------------------------------------------------------------------------
// GC-CODY-S3 · 切分本身不变（回归：非 Cody 场景行为与改动前一致）
// ---------------------------------------------------------------------------
test("GC-CODY-S3 · splitSessionsForSidebar：置顶/最近切分本身不变", () => {
  const chats = [
    { id: "a", title: "置顶的", kind: "normal" },
    { id: "b", title: "普通的", kind: "normal" },
    { id: "c", title: "也普通的", kind: "normal" },
  ];
  const { pinned, recent } = splitSessionsForSidebar(chats, {
    pinnedIds: new Set(["a"]),
    codySessionId: null,
  });
  assert.deepEqual(pinned.map((c) => c.id), ["a"]);
  assert.deepEqual(recent.map((c) => c.id), ["b", "c"]);
  // 空输入安全
  const empty = splitSessionsForSidebar([], { pinnedIds: new Set() });
  assert.deepEqual(empty.pinned, []);
  assert.deepEqual(empty.recent, []);
  const nul = splitSessionsForSidebar(null, { pinnedIds: new Set() });
  assert.deepEqual(nul.pinned, []);
  assert.deepEqual(nul.recent, []);
  // undefined 的 pinnedIds 也不该崩（防御）
  const undef = splitSessionsForSidebar(chats, { pinnedIds: undefined });
  assert.equal(undef.pinned.length, 0);
});

// ---------------------------------------------------------------------------
// GC-CODY-S4 · 标题：Cody 会话显示**本地常量**
// ---------------------------------------------------------------------------
test("GC-CODY-S4 · codySessionTitle：Cody 会话显示本地常量「我的 Cody」", () => {
  // kind 命中
  assert.equal(
    codySessionTitle({ id: "cody-1", title: "Cody 助理", kind: "cody" }, null, "Cody 助理"),
    "我的 Cody",
    "服务端 title 不得被渲染（契约 §5.4）",
  );
  // id 兜底命中（深链直进，currentChat 还没加载）
  assert.equal(
    codySessionTitle(null, "cody-1", "Cody 助理", "cody-1"),
    "我的 Cody",
    "深链直进时也要显示「我的 Cody」",
  );
  // id 兜底命中且 session 有 kind='normal'（老服务端）⇒ 仍按 Cody 显示
  assert.equal(
    codySessionTitle({ id: "cody-1", kind: "normal" }, "cody-1", "随便"),
    "我的 Cody",
  );
  // ⚠️ 深链直进但**不是** Cody 会话 ⇒ 正常显示服务端 title
  assert.equal(
    codySessionTitle(null, "cody-1", "普通会话的标题", "other-9"),
    "普通会话的标题",
  );
});

// ---------------------------------------------------------------------------
// GC-CODY-S5 · 标题：普通会话不受影响（回归）
// ---------------------------------------------------------------------------
test("GC-CODY-S5 · codySessionTitle：普通会话用服务端 title，兜底「新对话」", () => {
  assert.equal(
    codySessionTitle({ id: "9", title: "聊天气泡", kind: "normal" }, "42", "聊天气泡"),
    "聊天气泡",
  );
  // 服务端没给 title ⇒ 兜底「新对话」（与改动前逐字一致）
  assert.equal(codySessionTitle({ id: "9", kind: "normal" }, "42", ""), "新对话");
  assert.equal(codySessionTitle(null, "42", null), "新对话");
  assert.equal(codySessionTitle(null, null, undefined), "新对话");
});

// ---------------------------------------------------------------------------
// GC-CODY-S6 · 安卓口径对照：Cody 会话 pinned=true 也不进「置顶」组
// ---------------------------------------------------------------------------
test("GC-CODY-S6 · 安卓口径：Cody 会话 pinned=true 也不进「置顶」组", () => {
  // 安卓 `DrawerSessionListViewModel.excludingCodyPinned()` 的同款口径：
  //   用户实测「一个固定的橙色入口叫我的 Cody，还有一个叫 cody 助理 —— 其实是同一个」
  const chats = [{ id: "cody-1", kind: "cody", pinned: true }];
  const { pinned, recent } = splitSessionsForSidebar(chats, {
    pinnedIds: new Set(["cody-1"]), // seed 自服务端 pinned=true
    codySessionId: "cody-1",
  });
  assert.equal(pinned.length, 0, "Cody 会话不得进「置顶」组");
  assert.equal(recent.length, 0, "Cody 会话不得进「最近」组");
});

// ---------------------------------------------------------------------------
// GC-CODY-S7 · api.ts 的 getChats 必须带出 `kind`（源码级护栏）
// ---------------------------------------------------------------------------
test("GC-CODY-S7 · api.ts 的 getChats 带出 kind（否则端侧认不出 Cody 会话）", () => {
  const api = repoSrc("src/lib/api.ts");
  // ChatSession 接口要有 kind 字段
  assert.match(
    api,
    /export interface ChatSession \{[\s\S]*?kind\?: string;/,
    "ChatSession 接口必须有 kind?: string",
  );
  // getChats 的映射里要把服务端的 kind 带出来
  assert.match(
    api,
    /kind: s\.kind \?\? "normal"/,
    "getChats 映射必须带出 kind（缺了 ⇒ 侧栏分不出 Cody 会话）",
  );
  // ⛔ 冻结对齐文件：request<T>() 的错误抛法不许被改（会波及 chat/library/notifications 全域）
  assert.match(
    api,
    /throw new Error\(msg\)/,
    "api.ts 的 request<T>() 抛错口径不许改",
  );
});
