// [B9 · 2026-12-02] 会话里「交给 Cody 的卡片」⇒ `card_ref` 查表渲染的断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-CARDREF-1  buildCardRefMap：正常建表
//   GC-CARDREF-2  buildCardRefMap：空/非法输入 ⇒ 空表（不崩）
//   GC-CARDREF-3  buildCardRefMap：重复 id 保留**先到的**（列表已按时间倒序）
//   GC-CARDREF-4  resolveCardRef：命中 / 未命中 / null / 空串
//   GC-CARDREF-5  resolveCardRef：**精确逐字匹配**（不做前缀/大小写容错）
//   GC-CARDREF-6  cardRefRenderMode：三态分支
//   GC-CARDREF-7  cardRefRenderMode：缓存为空（还没拉回来）⇒ placeholder 不是 none
//   GC-CARDREF-8  契约 §4.2 判据顺序：card_ref 有值就该进卡片分支（与 isSystemNotice 无关）
//   GC-CARDREF-9  接线：MessageBubble / MessageList / ChatDetail 都带上了新字段
//
// 运行: node --test test/card-ref-render.test.mjs   （完全离线）

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

// ⚠️ `card-ref.ts` 是**零 import** 的纯逻辑模块 ⇒ 直接写出来加载即可
//   （不需要铺依赖链 —— 这正是「零 import 硬约束」的价值）。
const dir = makeTmpDir("verify-card-ref");
const cardRef = await import(
  writeModule(dir, "card-ref", repoSrc("src/lib/card-ref.ts"))
);

const { buildCardRefMap, resolveCardRef, cardRefRenderMode } = cardRef;

/** 造一条最小事件。 */
function ev(id, source = "email", extra = {}) {
  return {
    id,
    kind: "card",
    source,
    title: `title-${id}`,
    summary: `summary-${id}`,
    createdAt: "2026-12-02T00:00:00.000Z",
    ...extra,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// buildCardRefMap
// ───────────────────────────────────────────────────────────────────────────

test("GC-CARDREF-1 · buildCardRefMap 正常建表", () => {
  const map = buildCardRefMap([ev("ml:a:1"), ev("st:holdings", "stock")]);
  assert.equal(map.size, 2);
  assert.equal(map.get("ml:a:1").title, "title-ml:a:1");
  assert.equal(map.get("st:holdings").source, "stock");
});

test("GC-CARDREF-2 · buildCardRefMap 空/非法输入 ⇒ 空表（不崩）", () => {
  assert.equal(buildCardRefMap(null).size, 0);
  assert.equal(buildCardRefMap(undefined).size, 0);
  assert.equal(buildCardRefMap([]).size, 0);
  // 脏数据：没有 id / id 是空串 / null 项 —— 全部跳过，不抛
  const map = buildCardRefMap([
    ev("ok:1"),
    { ...ev("x"), id: "" },
    { ...ev("y"), id: 123 },
    null,
  ]);
  assert.equal(map.size, 1);
  assert.ok(map.has("ok:1"));
});

test("GC-CARDREF-3 · 重复 id 保留先到的（items 已按 createdAt 倒序）", () => {
  const first = ev("dup", "email", { title: "先到的" });
  const second = ev("dup", "stock", { title: "后到的" });
  const map = buildCardRefMap([first, second]);
  assert.equal(map.size, 1);
  assert.equal(map.get("dup").title, "先到的");
});

// ───────────────────────────────────────────────────────────────────────────
// resolveCardRef
// ───────────────────────────────────────────────────────────────────────────

test("GC-CARDREF-4 · resolveCardRef 命中 / 未命中 / null / 空串", () => {
  const map = buildCardRefMap([ev("ml:a:1")]);
  assert.equal(resolveCardRef("ml:a:1", map).id, "ml:a:1");
  assert.equal(resolveCardRef("ml:missing", map), null);
  assert.equal(resolveCardRef(null, map), null);
  assert.equal(resolveCardRef(undefined, map), null);
  assert.equal(resolveCardRef("", map), null);
});

test("GC-CARDREF-5 · 精确逐字匹配（不做前缀/大小写容错）", () => {
  const map = buildCardRefMap([ev("ml:ABC:1")]);
  // 大小写不同 ⇒ 不命中（服务端写的是原文，端侧不许自作聪明）
  assert.equal(resolveCardRef("ml:abc:1", map), null);
  // 前缀相同但不完整 ⇒ 不命中
  assert.equal(resolveCardRef("ml:ABC", map), null);
  // 多了空白 ⇒ 不命中
  assert.equal(resolveCardRef(" ml:ABC:1 ", map), null);
  // 原文 ⇒ 命中
  assert.equal(resolveCardRef("ml:ABC:1", map).id, "ml:ABC:1");
});

// ───────────────────────────────────────────────────────────────────────────
// cardRefRenderMode
// ───────────────────────────────────────────────────────────────────────────

test("GC-CARDREF-6 · cardRefRenderMode 三态分支", () => {
  const map = buildCardRefMap([ev("ml:a:1")]);
  assert.equal(cardRefRenderMode("ml:a:1", map), "card");
  assert.equal(cardRefRenderMode("ml:nope", map), "placeholder");
  assert.equal(cardRefRenderMode(null, map), "none");
  assert.equal(cardRefRenderMode("", map), "none");
});

test("GC-CARDREF-7 · 缓存为空/未拉到 ⇒ placeholder（不是 none）", () => {
  // 有 card_ref 但缓存还没回来 ⇒ 必须走占位（保留那一行），不能判成 none
  // （判成 none 会让这一行掉进「普通气泡」分支 ⇒ 用户看到一句莫名其妙的话）。
  assert.equal(cardRefRenderMode("ml:a:1", null), "placeholder");
  assert.equal(cardRefRenderMode("ml:a:1", undefined), "placeholder");
  assert.equal(cardRefRenderMode("ml:a:1", new Map()), "placeholder");
});

test("GC-CARDREF-8 · 契约 §4.2 判据顺序：card_ref 有值必进卡片分支", () => {
  // 卡片转交走 agent_message ⇒ 这一行**同时**满足 isSystemNotice。
  // 判据顺序必须是 ① card_ref → 卡片（最先判）② isSystemNotice → 注记。
  // 这里断言的是：只要 card_ref 有值，cardRefRenderMode 就**不会**返回 none
  // （= 不会把控制权交给后面的系统注记分支）。
  const map = buildCardRefMap([]);
  for (const ref of ["ml:a:1", "st:holdings", "wk:x", "bd:v2:1"]) {
    assert.notEqual(cardRefRenderMode(ref, map), "none", `card_ref=${ref} 不该落到 none`);
  }
});

// ───────────────────────────────────────────────────────────────────────────
// 接线断言（源码级 —— 防「逻辑对了但没接上」）
// ───────────────────────────────────────────────────────────────────────────

test("GC-CARDREF-9 · 接线：MessageBubble / MessageList / ChatDetail 都带上了新字段", () => {
  const bubble = repoSrc("src/components/chat/MessageBubble.tsx");
  // card_ref 分支必须最先判（在 isSystemNotice 之前）
  const cardRefIdx = bubble.indexOf("if (cardRef)");
  const sysIdx = bubble.indexOf("if (isSystemNotice)");
  assert.ok(cardRefIdx > 0, "MessageBubble 应有 cardRef 分支");
  assert.ok(sysIdx > 0, "MessageBubble 应有 isSystemNotice 分支");
  assert.ok(
    cardRefIdx < sysIdx,
    "契约 §4.2：card_ref 必须判在 isSystemNotice **之前**",
  );
  // 真卡片渲染 + 占位降级两条路都要在
  assert.ok(bubble.includes("CardRefBubble"), "MessageBubble 应渲染 CardRefBubble");
  assert.ok(bubble.includes("Cody 卡片："), "未命中时保留占位文案（老行为）");
  assert.ok(bubble.includes("resolveCardRef"), "MessageBubble 应用 resolveCardRef 查表");

  const list = repoSrc("src/components/chat/MessageList.tsx");
  assert.ok(list.includes("cardRefMap"), "MessageList 应透传 cardRefMap");
  assert.ok(list.includes("onCardRefClick"), "MessageList 应透传 onCardRefClick");

  const detail = repoSrc("src/routes/ChatDetail.tsx");
  assert.ok(detail.includes("listCodyEvents"), "ChatDetail 应拉 events 建缓存");
  assert.ok(detail.includes("buildCardRefMap"), "ChatDetail 应用 buildCardRefMap 建表");
  assert.ok(detail.includes("cardRefMap={cardRefMap}"), "ChatDetail 应把缓存透传给列表");
  // 只在确有 card_ref 行时才拉（避免每个会话多打一次接口）
  assert.ok(detail.includes("hasCardRef"), "ChatDetail 应有 hasCardRef 门控");
  assert.ok(
    detail.includes("enabled: !!chatId && hasCardRef"),
    "拉取应被 hasCardRef 门控",
  );
});
