// [T-387 · 2026-12-18] PC 端「停止 / 插话请求带 turnKey」单测
//
// 服务端 unified-api 的 DELETE /chat/cancel/:sessionId 接受可选 turnKey:
//   · query `turnKey` + header `x-gaclaw-turn-key` 双带（实际是 x-gaclaw-turn-key）
//   · 有 key ⇒ 服务端按 key 精确停那一轮（终态轮 = 完全 no-op，查不到 = 404 不碰连接）
//   · 没 key ⇒ 旧逻辑逐字不变
//
// 覆盖：
//   T387-1 sendCancelDelete 有 turnKey ⇒ URL 带 `turnKey=` + header 带 `x-gaclaw-turn-key`
//   T387-2 sendCancelDelete 无 turnKey ⇒ 两处都不带（旧行为不变）
//   T387-3 空白 / null turnKey ⇒ 也不带（老状态 / 首帧未到的安全兜底）
//   T387-4 STOP_TURN 两个调用点（用户停止：发起流收尾 + attach 立即发）都传 turnKey；
//          ACK_DONE 不传（服务端 ACK 路径不看 turnKey）
//   T387-5 常驻订阅（现网默认路）红色停止键传 stream 的 turnKey（来自 sendNoStream / 帧）
//
// 运行: node --test test/pc-cancel-turnkey.test.mjs（完全离线，不连网、不渲染 React）

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");
const repoCode = (p, f) => stripComments(repoSrc(p), f ?? p);

// ── 真逻辑: 把 cancel.ts 转译到临时目录，只给 terminal 一个零依赖桩 ──────────
const dir = makeTmpDir("verify-cancel-turnkey");
writeModule(dir, "terminal", "export function isTerminalFrame(){return false;}");
const cancelUrl = writeModule(dir, "cancel", repoSrc("src/lib/cancel.ts"), {
  rewriteImports: [["./sse/terminal", "./terminal.mjs"]],
});
const { sendCancelDelete } = await import(cancelUrl);

/** 装一个 fetch 桩，返回一次 DELETE 的 (url, init)，然后恢复。 */
function captureFetch() {
  const calls = [];
  const old = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 200 };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = old;
    },
  };
}

// ── T387-1 / 2 / 3: sendCancelDelete 的线上字节 ──────────────────────────────

test("T387-1 有 turnKey ⇒ DELETE URL 带 turnKey= 且 header 带 x-gaclaw-turn-key（与 intent 同双带风格）", async () => {
  const cap = captureFetch();
  try {
    sendCancelDelete("12345", "STOP_TURN", "tk_0123456789abcdef");
    assert.equal(cap.calls.length, 1, "只发一条 DELETE");
    const { url, init } = cap.calls[0];
    const parsed = new URL(url);
    assert.equal(init.method, "DELETE");
    assert.equal(parsed.searchParams.get("intent"), "stop_turn", "intent 仍照发");
    assert.equal(parsed.searchParams.get("turnKey"), "tk_0123456789abcdef", "query 带 turnKey");
    assert.equal(
      init.headers["x-gaclaw-turn-key"],
      "tk_0123456789abcdef",
      "header 双带 turnKey",
    );
    assert.equal(init.keepalive, true, "keepalive 不变");
  } finally {
    cap.restore();
  }
});

test("T387-2 无 turnKey ⇒ URL / header 都不带（旧行为逐字不变）", async () => {
  const cap = captureFetch();
  try {
    sendCancelDelete("12345", "STOP_TURN");
    assert.equal(cap.calls.length, 1);
    const { url, init } = cap.calls[0];
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("turnKey"), null, "⛔ 不许带 query turnKey");
    assert.equal(init.headers["x-gaclaw-turn-key"], undefined, "⛔ 不许带 header");
    assert.equal(parsed.searchParams.get("intent"), "stop_turn", "intent 仍在");
    assert.equal(init.keepalive, true, "keepalive 不变");
  } finally {
    cap.restore();
  }
});

test("T387-3 空串 / 只有空白的 turnKey 也不带（老状态 / 首帧未到的安全兜底）", async () => {
  for (const bad of [null, undefined, "", "   "]) {
    const cap = captureFetch();
    try {
      sendCancelDelete("12345", "STOP_TURN", bad);
      const { url, init } = cap.calls[0];
      assert.equal(new URL(url).searchParams.get("turnKey"), null, `bad=${JSON.stringify(bad)}`);
      assert.equal(init.headers["x-gaclaw-turn-key"], undefined, `bad=${JSON.stringify(bad)}`);
    } finally {
      cap.restore();
    }
  }
});

test("T387-3b 段号锚点 tk_xxx#2 ⇒ 剥成基键（服务端 turnStore 只认基键，带 #N 会 404 且完全不停）", async () => {
  const cap = captureFetch();
  try {
    sendCancelDelete("12345", "STOP_TURN", "tk_abc123#2");
    const { url, init } = cap.calls[0];
    assert.equal(new URL(url).searchParams.get("turnKey"), "tk_abc123");
    assert.equal(init.headers["x-gaclaw-turn-key"], "tk_abc123");
  } finally {
    cap.restore();
  }
});

// ── 源码断言: 调用点传参 ──────────────────────────────────────────────────────

test("T387-4 两条 STOP_TURN 调用点都传本轮 turnKey；ACK_DONE 不传", () => {
  const stream = repoCode("src/lib/chat-stream.ts");
  const stopCalls = [
    ...stream.matchAll(/sendCancelDelete\([^)]*"STOP_TURN"[^)]*\)/g),
  ].map((m) => m[0]);
  assert.ok(stopCalls.length >= 2, `至少要 2 条 STOP_TURN 调用点，实测 ${stopCalls.length}`);
  for (const call of stopCalls) {
    assert.ok(
      /active\.turnKey/.test(call),
      `STOP_TURN 必须带当前轮身份: ${call}`,
    );
  }
  assert.ok(
    /sendCancelDelete\(opts\.sessionId, "ACK_DONE"\)/.test(stream),
    "ACK_DONE 不传 turnKey（服务端 ACK 路径不看，保持旧字节）",
  );
});

test("T387-5 常驻模式停止键带 streamingTurnKeyRef（来自 sendNoStream 应答 / 帧）", () => {
  const detail = repoCode("src/routes/ChatDetail.tsx");
  assert.ok(
    /sendCancelDelete\(chatId, "STOP_TURN", stopTurnKey\)/.test(detail),
    "常驻模式停止键必须带当前轮 turnKey",
  );
  assert.ok(
    /const stopTurnKey = streamingTurnKeyRef\.current/.test(detail),
    "turnKey 必须只取本轮流式身份（帧 / sendNoStream 应答）；⛔ 不读跨轮存活的 persistentTurnRef",
  );
  assert.ok(
    /streamingTurnKeyRef\.current = sent\.turnKey/.test(detail),
    "sendNoStream 应答 turnKey 必须立刻写进 ref（首帧之前也能停得准）",
  );
});
