// [PC-20261207-11/12] 消息链路契约 v1 的两条核心改造的回归钉。
//
// 契约：`docs/design/2026-12-07-客户端消息链路契约-v1.md`
//   · §3.1 行 id 必须从创建那刻起确定（纯函数、不用随机数）
//   · §3.2 服务端行到达时必须**写进本地行**（继承 id），不许新建
//   · §6.3 块切分必须按长度桶节流（不是每帧重切）
//
// 这两条一起决定了「终态那一刻会不会整块重新排版」。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  stableLocalRowId,
  assistantAnchorAfter,
  isLocalRowId,
  isLegacyStreamingId,
  LOCAL_ROW_PREFIX,
} from "../src/lib/row-identity.ts";
import {
  renderBucketOf,
  FULL_RENDER_CHARS,
  RENDER_STEP_CHARS,
  FORCE_RENDER_BUCKET,
} from "../src/lib/markdown/render-bucket.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const raw = (p) => readFileSync(join(HERE, "..", p), "utf8");
const code = (p) => stripComments(raw(p), p);

const DETAIL = "src/routes/ChatDetail.tsx";
const RENDERER = "src/lib/markdown/renderer.tsx";
const BUBBLE = "src/components/chat/MessageBubble.tsx";

// ══════════════════════════════════════════════════════════════
// A. 行 id 稳定化
// ══════════════════════════════════════════════════════════════

test("A1 同一个 (session, role, anchor) 永远得到同一个 id", () => {
  const a = stableLocalRowId("s1", "assistant", 1733551234567);
  const b = stableLocalRowId("s1", "assistant", 1733551234567);
  assert.equal(a, b, "★ 纯函数 —— 锚点相同必须同 id（否则终态换 key = 卸载重建）");
  // 调用十次也全都一样
  for (let i = 0; i < 10; i += 1) {
    assert.equal(stableLocalRowId("s1", "assistant", 1733551234567), a);
  }
});

test("A2 不同 session / role / 锚点 ⇒ 不同 id", () => {
  const base = stableLocalRowId("s1", "assistant", 1000);
  assert.notEqual(stableLocalRowId("s2", "assistant", 1000), base, "换会话要换 id");
  assert.notEqual(stableLocalRowId("s1", "user", 1000), base, "换角色要换 id");
  assert.notEqual(stableLocalRowId("s1", "assistant", 1001), base, "换锚点要换 id");
});

test("A3 必须以 local- 开头，且能被 isLocalRowId 认出", () => {
  const id = stableLocalRowId("s1", "assistant", 1000);
  assert.ok(id.startsWith(LOCAL_ROW_PREFIX), `id 必须以 ${LOCAL_ROW_PREFIX} 开头：${id}`);
  assert.equal(isLocalRowId(id), true);
  assert.equal(isLocalRowId("hist-8251"), false, "服务端行不是本地行");
  assert.equal(isLocalRowId("supplement:17"), false, "补充行不是本地行");
  assert.equal(isLocalRowId(null), false);
});

test("A4 旧的随机式流式 id 能被识别出来（迁移期告警用）", () => {
  assert.equal(isLegacyStreamingId("streaming-1733551234567-a8f2"), true);
  assert.equal(isLegacyStreamingId(stableLocalRowId("s1", "assistant", 1000)), false);
});

test("A5 assistant 锚点必须严格晚于 user 锚点（同毫秒也不颠倒）", () => {
  const userAnchor = 1733551234567;
  const asst = assistantAnchorAfter(userAnchor);
  assert.ok(asst > userAnchor, `★ assistant 锚点必须 > user 锚点（${asst} vs ${userAnchor}）`);
  assert.equal(asst, userAnchor + 1, "安卓同款：+1ms（ChatDetailViewModel.kt:3668）");
});

test("A6 非法输入不炸", () => {
  assert.ok(stableLocalRowId("", "user", Number.NaN).startsWith(LOCAL_ROW_PREFIX));
  assert.ok(stableLocalRowId(null, "user", 0).startsWith(LOCAL_ROW_PREFIX));
  assert.equal(assistantAnchorAfter(Number.NaN), 1);
});

// ══════════════════════════════════════════════════════════════
// B. 块切分长度桶
// ══════════════════════════════════════════════════════════════

test("B1 常量与安卓逐字一致（4000 / 512）", () => {
  assert.equal(FULL_RENDER_CHARS, 4000, "对齐安卓 StreamingTextRenderPolicy.FULL_RENDER_CHARS");
  assert.equal(RENDER_STEP_CHARS, 512, "对齐安卓 StreamingTextRenderPolicy.RENDER_STEP_CHARS");
});

test("B2 流式态：≤4000 字逐字变，之后每 512 字才变一次桶", () => {
  const at = (n) => renderBucketOf("x".repeat(n), true);
  for (const n of [0, 1, 100, 4000]) {
    assert.equal(at(n), n, `length=${n} 应逐字（桶号=长度）`);
  }
  assert.equal(at(4001), at(4000), "刚超一点点不应换桶");
  assert.equal(at(4000 + 512), at(4000) + 1, "满一个步长换一次桶");
  assert.equal(at(4000 + 511), at(4000), "差一个字不换桶");
});

test("B3 桶号是「4000 + n/512」量级，不是 n（否则等于没节流）", () => {
  // 桶号是「长度 → 整数」的单调映射。它本身是个大数（4000 + 超出部分/512），
  // 真正的节流效果在于**触发重切的次数** = 从 0 长到 n 跨过多少个不同的桶。
  const n = 100_000;
  const recomputes = FULL_RENDER_CHARS + Math.floor((n - FULL_RENDER_CHARS) / RENDER_STEP_CHARS);
  assert.equal(renderBucketOf("x".repeat(n), true), recomputes, "桶号公式必须与实现一致");
  assert.ok(
    recomputes < n / 10,
    `10 万字的**重切次数** ${recomputes} 必须比字数小一个量级以上`,
  );
});

test("B4 非流式（终态）恒返回哨兵 ⇒ 强制全量重切一次", () => {
  assert.equal(renderBucketOf("x".repeat(10), false), FORCE_RENDER_BUCKET);
  assert.equal(renderBucketOf("x".repeat(99999), false), FORCE_RENDER_BUCKET);
  assert.notEqual(
    renderBucketOf("x".repeat(10), false),
    renderBucketOf("x".repeat(10), true),
    "★ 终态必须与流式态返回不同的桶号（否则不会强制重切）",
  );
});

test("B5 非法输入不炸", () => {
  assert.equal(renderBucketOf(undefined, true), 0);
  assert.equal(renderBucketOf(null, true), 0);
});

// ══════════════════════════════════════════════════════════════
// W. 接线形状（防被悄悄删掉）
// ══════════════════════════════════════════════════════════════

test("W1 ChatDetail 不再用随机 id 生成流式行", () => {
  const c = code(DETAIL);
  assert.ok(
    !/function streamingId\(\)/.test(c),
    "★ `streamingId()`（时间戳+随机）必须删掉 —— 它导致终态卸载重建",
  );
  assert.ok(
    !/streaming-\$\{Date\.now\(\)\}/.test(c),
    "★ 不许再拼 `streaming-${Date.now()}` 形式的 id",
  );
  assert.ok(
    c.includes("stableLocalRowId("),
    "★ 必须用 stableLocalRowId 生成行 id",
  );
});

test("W2 ChatDetail 有本轮锚点 ref，且流式行 id 从它派生", () => {
  const c = code(DETAIL);
  assert.ok(c.includes("turnAnchorRef"), "★ 必须有 turnAnchorRef（锚点只取一次）");
  assert.ok(
    /localRowIdRef\.current = stableLocalRowId\(/.test(c),
    "★ 流式行 id 必须从锚点派生",
  );
  // 锚点的落定点必须存在（否则每次都是新的 Date.now()）
  assert.ok(
    /turnAnchorRef\.current = turnUserAnchor/.test(c),
    "★ 锚点必须当场落进 ref",
  );
});

test("W3 服务端行会继承本地 id（adoptLocalIds）", () => {
  const c = code(DETAIL);
  assert.ok(c.includes("adoptLocalIds"), "★ 必须有 adoptLocalIds（对齐安卓 target 选本地行）");
  assert.ok(
    /const finish = \(rows: ChatMessageModel\[\]\): ChatMessageModel\[\] =>\s*\n\s*finalize\(adoptLocalIds\(rows\)\)/.test(c),
    "★ finish 必须 = finalize(adoptLocalIds(rows))（先继承 id 再去重）",
  );
  // 判据只认身份，不认正文
  assert.ok(
    !/adoptLocalIds[\s\S]{0,600}content\s*===/.test(c),
    "★ 继承判据不许拿「正文相同」去猜（只认 mergeKeyOf）",
  );
});

test("W4 Markdown 组件把 streaming 透传给 MdMarkdown", () => {
  const r = code(RENDERER);
  assert.ok(r.includes("renderBucketOf("), "★ 块切分必须用长度桶");
  assert.ok(
    /\[blockKey, cutCodeBlocks\]/.test(r),
    "★ useMemo 依赖必须是 [blockKey, cutCodeBlocks]（不能是 [src, ...]，否则没节流）",
  );
  assert.ok(
    r.includes("srcRef.current"),
    "★ 必须用 ref 读最新 src（否则桶号不变时闭包捕获旧文本）",
  );
  // 气泡侧必须真的传 streaming
  assert.ok(
    code(BUBBLE).includes("<Markdown streaming={showCursor}>"),
    "★ 流式气泡必须传 streaming={showCursor} —— 不传则块切分每帧重切",
  );
});
