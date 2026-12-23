// [订正 32] 会话级「一条流」常驻订阅 —— PC 端 (chat-subscribe.ts + sendNoStream)
//
// ---------------------------------------------------------------------------
// 钉什么 (契约订正 32 §3.1 / §3.3 / §4 / §5.4)
// ---------------------------------------------------------------------------
//   · **S1** 常驻订阅走 **GET** `/yinian/sessions/:id/chat/subscribe` —— 跨轮收帧。
//   · **S2** 有合法游标 ⇒ 带 `Last-Event-ID: <seq>`；无/非法游标 ⇒ 一个都不带
//           （⛔ 绝不带 `X-Resume-Turn` —— 那是「接回在跑轮次」，订阅无游标 = 只 live）。
//   · **S3** `subscribed` 控制帧 ⇒ 触发 onOpen，但**不喂渲染层**（控制帧没内容）。
//   · **S4** `sendNoStream`（发消息建轮不建流）⇒ POST /chat/stream + `X-Stream-Mode: none`；
//           有图片/附件/知识库时 body 照带；返回 JSON `{ ok, turnKey }`。
//   · **S5** 服务端老版本（subscribe 404/409）⇒ 端侧**降级**：onError + 不重连
//           （调用方回落 attach / turn_started 老路径）。
//   · **S6** 断线重连：EOF 后记最新游标，退避重连时**带回去**（补缺口）。
//   · **S7** 老路径（start / attach / X-Client-Id 三条路）**不受影响**——不删，测试仍绿。
//
// ⛔ 不连网、不渲染 React —— chat-subscribe.ts 的 `start` 里 fetch 由测试桩接管。
// ⛔ 游标非法值绝不外发（L-33 同款）。
//
// 运行: node --test test/chat-subscribe.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";
import { stripComments } from "../scripts/lib/strip-comments.mjs";
import { extractFunction } from "../scripts/lib/source-scan.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const SUBSCRIBE_FILE = "src/lib/chat-subscribe.ts";
const STREAM_FILE = "src/lib/chat-stream.ts";

// ---------------------------------------------------------------------------
// 加载 共享层 + 常驻订阅实现 (转译器 + 桩)
// ---------------------------------------------------------------------------
const dir = makeTmpDir("verify-chat-subscribe");

// 桩：chat-subscribe.ts 的依赖链 —— 只留纯函数与解析器
writeModule(
  dir,
  "turn-key-header",
  `export const TURN_EPOCH_HEADER = "X-Turn-Epoch";`,
);
writeModule(
  dir,
  "notifications-sse",
  // 忠实的最小 SSE 解析器（与 notifications-sse.ts 的 SseFrameParser 同语义）——
  // T-447 行为用例要真的读帧（subscribed 控制帧 / 内容帧）。
  `export class SseFrameParser {
  constructor() { this.buffer = ""; }
  push(chunk) {
    this.buffer += chunk;
    const frames = [];
    let sep = this.buffer.indexOf("\\n\\n");
    while (sep !== -1) {
      const raw = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      const frame = parseSseFrame(raw);
      if (frame) frames.push(frame);
      sep = this.buffer.indexOf("\\n\\n");
    }
    return frames;
  }
  flush() {
    const raw = this.buffer.trim();
    this.buffer = "";
    return raw ? parseSseFrame(raw) : null;
  }
}
function parseSseFrame(raw) {
  let id = null;
  const dataLines = [];
  for (const line of raw.split("\\n")) {
    const trimmed = line.replace(/\\r$/, "");
    if (!trimmed || trimmed.startsWith(":")) continue;
    const colon = trimmed.indexOf(":");
    const field = colon === -1 ? trimmed : trimmed.slice(0, colon);
    const value = colon === -1 ? "" : trimmed.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }
  if (id === null && dataLines.length === 0) return null;
  return { id, data: dataLines.join("\\n") };
}`,
);
writeModule(
  dir,
  "rich-events",
  `export function normalizeRichEvent(e) { return { event: e }; }
export function normalizeRichEvents(es) { return { events: es, skipped: [] }; }`,
);
const clientIdUrl = writeModule(dir, "client-id", repoSrc("src/lib/sse/client-id.ts"));
const CI = await import(clientIdUrl);

const chatSseUrl = writeModule(dir, "chat-sse", repoSrc("src/lib/chat-sse.ts"), {
  rewriteImports: [
    ["notifications-sse", "./notifications-sse.mjs"],
    ["rich-events", "./rich-events.mjs"],
    ["sse/turn-key-header", "./turn-key-header.mjs"],
  ],
});
const SS = await import(chatSseUrl);

const chatStreamCode = stripComments(repoSrc(STREAM_FILE), STREAM_FILE);
const streamFile = writeModule(dir, "chat-stream", chatStreamCode, {
  rewriteImports: [
    ["./chat-sse", "./chat-sse.mjs"],
    ["./notifications-sse", "./notifications-sse.mjs"],
    ["./rich-events", "./rich-events.mjs"],
    ["./sse/client-id", "./client-id.mjs"],
    ["./sse/turn-key-header", "./turn-key-header.mjs"],
    ["./sse/terminal", "./terminal.mjs"],
    ["./sse/concurrent", "./concurrent.mjs"],
    ["./sse-reconnect", "./sse-reconnect.mjs"],
    ["./client-capabilities", "./client-capabilities.mjs"],
  ],
});
// 桩掉 chat-stream.ts 的下游 (cancel / auth-refresh / turn-key …) —— 测试只用
// 它的 `sendNoStream` 构造逻辑 → 但我们只做**源码扫描断言**, 不真 import (依赖太重)。
// 上面 import 是为了共享层；sendNoStream 的行为断言走「源码抠出来求值」。
const {
  buildChatStreamHeaders,
} = CI;
const code = {
  subscribe: stripComments(repoSrc(SUBSCRIBE_FILE), SUBSCRIBE_FILE),
  stream: chatStreamCode,
};

// ---------------------------------------------------------------------------
// S1 / S2 · 常驻订阅的请求形状 (源码级 —— 不真 import react hook)
// ---------------------------------------------------------------------------
test("S1 常驻订阅走 GET /yinian/sessions/:id/chat/subscribe", () => {
  assert.match(code.subscribe, /SUBSCRIBE_PATH\s*=\s*\(id:\s*string\)\s*=>\s*`\/yinian\/sessions\/\$\{id\}\/chat\/subscribe`/, "必须打到 subscribe 端点");
  assert.match(code.subscribe, /method:\s*"GET"/, "订阅是 GET (服务端是常驻 SSE GET)");
});

test("S2 合法游标 ⇒ Only Last-Event-ID；无/非法游标 ⇒ 一个都不带", () => {
  assert.match(code.subscribe, /if\s*\(\s*resumeCursor\s*\)\s*base\["Last-Event-ID"\]\s*=\s*resumeCursor;/, "有游标才带 Last-Event-ID");
  assert.match(code.subscribe, /isValidEventCursor\(opts\.cursor\)/, "游标合法判定必须复用 L-33 判据 (非法绝不上路)");
  assert.ok(!/X-Resume-Turn/.test(code.subscribe), "⛔ 订阅绝不带 X-Resume-Turn (那是接回在跑轮次, 订阅无游标=只 live)");
  // 游标是**循环变量** —— 重连用最新值 (闭包捕获的 opts 不会更新 ⇒ 必须本地持有)
  assert.match(code.subscribe, /let cursor: string \| null = isValidEventCursor\(opts\.cursor\)/, "游标存本地, 重连时用最新值");
});

test("S3 subscribed 控制帧 ⇒ onOpen, 不进渲染层", () => {
  assert.match(code.subscribe, /"subscribed"/, "必须认 subscribed 帧");
  assert.match(code.subscribe, /opts\.onOpen\?\.\(\)/, "subscribed 触发 onOpen");
  // ⚠️ stripComments 抹掉了注释 ⇒ 直接检查「isSubscribed → return → onChunk」这段结构。
  const subBlock = code.subscribe.slice(
    code.subscribe.indexOf("const isSubscribed"),
    code.subscribe.indexOf("opts.onChunk(normalizeChatChunk"),
  );
  assert.match(subBlock, /return;/, "subscribed 帧必须 return (不上屏)");
  assert.ok(
    subBlock.indexOf("return;") < subBlock.length,
    "return 必须在 onChunk 之前 (控制帧不喂渲染层)",
  );
});

test("S4 老服务端 (404/409) ⇒ 降级 onError + 不重连", () => {
  assert.match(code.subscribe, /res\.status === 404 \|\| res\.status === 409/, "认 404/409");
  assert.match(code.subscribe, /回落老路径/, "onError 带降级文案 (调用方回落 attach/turn_started)");
  // 404/409 分支里没有 `continue` / `attempt += 1` ⇒ 不重连
  const degradeBlock = code.subscribe.slice(
    code.subscribe.indexOf("if (res.status === 404 || res.status === 409)"),
    code.subscribe.indexOf("if (!res.ok"),
  );
  assert.ok(!degradeBlock.includes("continue"), "404/409 不许重连 (重连也 404)");
  assert.ok(!degradeBlock.includes("attempt += 1"), "404/409 不许累加重连次数");
});

test("S5 EOF 后带最新游标退避重连 (补缺口)", () => {
  assert.match(code.subscribe, /if \(ac\.signal\.aborted\) return;/, "用户退出不重连");
  assert.match(code.subscribe, /1000 \* 2 \*\* attempt/, "退避存在");
  // 游标是循环变量 ⇒ 每次 fetchSubscribe 都传它 ⇒ 重连天然带最新值。
  // ★ [2026-11-18 · T-039] 401 处理改成统一 helper（`fetchWithAuthRetry`）⇒
  //   第一次就带当前 token（不再 `fetchSubscribe(null, cursor)`），重发由 helper 内部做。
  assert.match(code.subscribe, /fetchWithAuthRetry\(\(t\) => fetchSubscribe\(t, cursor\)/,
    "首次请求就走带 token 的统一 helper（401 续期由 helper 负责）");
  assert.match(code.subscribe, /AuthExpiredError/, "登录过期要单独处理（停掉重连）");
  assert.match(code.subscribe, /cursor = c;/, "onCursor 推进本地游标");
  assert.match(code.subscribe, /if \(readResult\.cursor\) cursor = readResult\.cursor;/, "EOF 后落最终游标");
});

// ---------------------------------------------------------------------------
// S6 / S7 · sendNoStream —— 建轮不建流 (chat-stream.ts)
// ---------------------------------------------------------------------------
test("S6 sendNoStream 带 X-Stream-Mode: none (建轮跑轮但不另开 SSE)", () => {
  const sendFn = extractFunction(code.stream, "sendNoStream", STREAM_FILE);
  assert.ok(sendFn, "抠不到 sendNoStream (chat-stream.ts)");
  assert.match(sendFn, /X-Stream-Mode/, "必须带 X-Stream-Mode 头");
  assert.match(sendFn, /"none"/, "值必须是 none");
  // 发的是 JSON, 读回来 { ok, turnKey }
  assert.match(sendFn, /path: "start"/, "走发起路的头构造 (带 Content-Type)");
  assert.match(sendFn, /turnKey/, "应答里读 turnKey");
});

test("S7 useChatStream handle 把 sendNoStream 挂出去 (宿主接得到)", () => {
  assert.match(code.stream, /sendNoStream/, "handle 里必须有 sendNoStream");
  assert.match(code.stream, /start, attach, sendNoStream, abort/, "handle 组合了 sendNoStream");
});

// ---------------------------------------------------------------------------
// S8 · 老路径不受影响 (回归锚点)
// ---------------------------------------------------------------------------
test("S8 老路径 (start / attach / 头构造) 仍在, 没被删", () => {
  assert.match(chatStreamCode, /const start = useCallback/, "start 还在");
  assert.match(chatStreamCode, /const attach = useCallback/, "attach 还在");
  for (const path of ["start", "resume", "attach"]) {
    const h = buildChatStreamHeaders({ path, clientId: CI.CLIENT_ID_PC });
    assert.equal(h["X-Client-Id"], "pc", `${path} 路 X-Client-Id 还在`);
  }
});

// ---------------------------------------------------------------------------
// S9 · ChatDetail 没被破坏 (它没 import subscribe —— 改造是纯增量, 由开关接)
// ---------------------------------------------------------------------------
test("S9 chat-subscribe 是纯新文件 (老文件不被它改坏)", () => {
  // 常驻订阅不该碰老文件里那些契约常量
  assert.ok(!code.subscribe.includes("STREAM_PATH"), "订阅文件不该引用发起流路径");
  assert.ok(!code.subscribe.includes("ATTACH_PATH"), "订阅文件不该引用 attach 路径");
});

// ---------------------------------------------------------------------------
// ★ [T-447] 订阅瞬断可恢复 —— 行为级用例（真跑 usePersistentSubscribe().start）
// ---------------------------------------------------------------------------
// 桩掉 React（只需要 useCallback/useRef/useState 的最小子集），真实加载
// chat-subscribe.ts + chat-sse.ts + auth-retry.ts + sse-reconnect.ts。
writeModule(
  dir,
  "react-shim",
  `export function useCallback(fn) { return fn; }
export function useRef(v) { return { current: v }; }
export function useState(v) { return [v, () => {}]; }
export function useEffect() {}`,
);
writeModule(dir, "auth-retry", repoSrc("src/lib/auth-retry.ts"));
writeModule(dir, "client-capabilities", repoSrc("src/lib/client-capabilities.ts"));
writeModule(dir, "session-events", repoSrc("src/lib/session-events.ts"));
writeModule(dir, "sse-reconnect", repoSrc("src/lib/sse-reconnect.ts"));
// 看门狗开关全关（只记 warn 不掐流）⇒ 行为用例只验证重连预算本身。
writeModule(
  dir,
  "p2-features",
  `export function readP2Flags() {
  return { watchdogGraded: false, watchdogSleepSuppression: false, watchdogJudgeDead: false };
}`,
);
const subscribeUrl = writeModule(dir, "chat-subscribe", repoSrc(SUBSCRIBE_FILE), {
  rewriteImports: [
    ["react", "./react-shim.mjs"],
    ["./auth-retry", "./auth-retry.mjs"],
    ["./chat-sse", "./chat-sse.mjs"],
    ["./sse/client-id", "./client-id.mjs"],
    ["./client-capabilities", "./client-capabilities.mjs"],
    ["./session-events", "./session-events.mjs"],
    ["./sse-reconnect", "./sse-reconnect.mjs"],
    ["./p2-features", "./p2-features.mjs"],
  ],
});
const SUB = await import(subscribeUrl);

const enc = new TextEncoder();
/** 造一个只发这些 SSE 文本然后 EOF 的 200 响应。 */
function sseResponse(frames) {
  const body = new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  });
  return { ok: true, status: 200, body };
}
const SUBSCRIBED_FRAME = 'data: {"type":"subscribed"}\n\n';

/** 挂 fetch 桩 + 假定时器；`plan[i]` 依次控制第 i 次 fetch 的行为。 */
function setupSubscribe(t, plan) {
  const calls = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const i = calls.length;
    calls.push({ url: String(url), init });
    const step = plan[Math.min(i, plan.length - 1)];
    if (step === "throw") throw new TypeError("Failed to fetch");
    return step;
  };
  t.after(() => {
    globalThis.fetch = oldFetch;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const { start, abort } = SUB.usePersistentSubscribe();
  const errors = [];
  const opened = [];
  const ac = new AbortController();
  const run = start({
    sessionId: "s1",
    signal: ac.signal,
    onChunk: () => {},
    onOpen: () => opened.push(Date.now()),
    onError: (e) => errors.push(e),
  });
  return { calls, errors, opened, abort, run, ac };
}

/** 推进假时钟 + 排空微任务（await 链）。 */
async function tick(t, ms) {
  if (ms > 0) t.mock.timers.tick(ms);
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
}

const BACKOFF = "nextSubscribeBackoffMs";

test("S10 [T-447] 退避序列 1s→2s→4s→8s→16s→30s 封顶，窗口 ≥ 2 分钟", () => {
  const seq = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((a) => SUB[BACKOFF](a));
  assert.deepEqual(seq.slice(0, 6), [1000, 2000, 4000, 8000, 16000, 30000]);
  assert.equal(seq[9], 30000, "封顶 30s");
  // 总窗口（每次失败后的等待之和）= 1+2+4+8+16+30*4 = 151s ≥ 2 分钟
  const totalWindowMs = seq
    .slice(0, SUB.SUBSCRIBE_MAX_FAILURES)
    .reduce((a, b) => a + b, 0);
  assert.ok(totalWindowMs >= 120_000, `总重试窗口要 ≥ 2 分钟（实际 ${totalWindowMs}ms）`);
  assert.equal(SUB.shouldGiveUpReconnect(0), false);
  assert.equal(SUB.shouldGiveUpReconnect(SUB.SUBSCRIBE_MAX_FAILURES - 1), true);
});

test("S11 [T-447] 连续失败 4 次（超过旧预算 3）仍在窗口内重试，不 onError", async (t) => {
  const s = setupSubscribe(t, ["throw"]);
  // 第 1 次 fetch 失败（同步发生）⇒ 等 1s 再试
  await tick(t, 0);
  assert.equal(s.calls.length, 1);
  await tick(t, 1000);
  assert.equal(s.calls.length, 2, "1s 后重试");
  await tick(t, 2000);
  assert.equal(s.calls.length, 3, "2s 后重试");
  await tick(t, 4000);
  assert.equal(s.calls.length, 4, "4s 后重试");
  await tick(t, 8000);
  assert.equal(s.calls.length, 5, "8s 后重试（已超过旧的 3 次预算）");
  assert.equal(s.errors.length, 0, "瞬时失败 4 次不该判死");
  s.ac.abort();
  await tick(t, 16000);
});

test("S12 [T-447] 失败 2 次 → 成功连接(subscribed) ⇒ attempt 清零 ⇒ 再失败 2 次不 onError", async (t) => {
  const s = setupSubscribe(t, [
    "throw",
    "throw",
    sseResponse([SUBSCRIBED_FRAME]),
    "throw",
    "throw",
  ]);
  await tick(t, 0);
  assert.equal(s.calls.length, 1);
  await tick(t, 1000);
  assert.equal(s.calls.length, 2);
  await tick(t, 2000);
  assert.equal(s.calls.length, 3, "第三次成功连接");
  assert.equal(s.errors.length, 0);
  // 成功收到 subscribed ⇒ onOpen
  assert.equal(s.opened.length, 1, "subscribed 帧触发 onOpen");
  // EOF ⇒ 重连（attempt 已清零 ⇒ 退避回到 1s）
  await tick(t, 1000);
  assert.equal(s.calls.length, 4, "EOF 后 1s 重连（attempt 已清零）");
  await tick(t, 2000);
  assert.equal(s.calls.length, 5, "再失败一次 ⇒ 2s 后重试");
  await tick(t, 4000);
  assert.equal(s.calls.length, 6, "第二次失败 ⇒ 4s 后重试");
  assert.equal(s.errors.length, 0, "★ 失败2→成功→失败2 不应触发 onError（旧口径成功不清零会误判）");
  s.ac.abort();
  await tick(t, 8000);
});

test("S13 [T-447] 404 / 409 仍然立刻 onError + 不重试", async (t) => {
  for (const status of [404, 409]) {
    await t.test(`HTTP ${status}`, async (tt) => {
      const s = setupSubscribe(tt, [{ ok: false, status }]);
      await tick(tt, 0);
      assert.equal(s.calls.length, 1, `HTTP ${status} 只发一次`);
      assert.equal(s.errors.length, 1, `HTTP ${status} 立刻 onError`);
      assert.match(String(s.errors[0]?.message), /回落老路径/, "带降级文案");
      await tick(tt, 60_000);
      assert.equal(s.calls.length, 1, `HTTP ${status} 不重试`);
    });
  }
});

test("S14 [T-447] 401 续期失败仍然立刻 onError（不重试）", async (t) => {
  const s = setupSubscribe(t, [{ ok: false, status: 401 }]);
  await tick(t, 0);
  assert.equal(s.calls.length, 1);
  assert.equal(s.errors.length, 1, "401 续期失败立刻 onError");
  assert.equal(s.errors[0]?.name, "AuthExpiredError");
  await tick(t, 60_000);
  assert.equal(s.calls.length, 1, "AuthExpired 不重试");
});

test("S15 [T-447] abort 后不再重连（不 onError）", async (t) => {
  const s = setupSubscribe(t, ["throw"]);
  await tick(t, 0);
  assert.equal(s.calls.length, 1);
  s.ac.abort();
  s.abort("navigate");
  await tick(t, 30_000);
  assert.equal(s.calls.length, 1, "abort 后不再发请求");
  assert.equal(s.errors.length, 0, "abort 不触发 onError");
});
